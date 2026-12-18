import { expect, test } from "bun:test";
import { createTakosumiService } from "../../../../core/bootstrap.ts";
import { createDefaultRunnerProfiles } from "../../../../core/domains/deploy-control/runner_profiles.ts";
import { SqlOpenTofuControlStore } from "../../../../core/domains/deploy-control/store_sql.ts";
import { SqlAppOwnershipStore } from "../../../../core/domains/app-ownership/store.ts";
import { PGliteSqlClient } from "../../../helpers/deploy-control/pglite_sql_client.ts";
import { composeConnectionRunners, type ConnectionRunnerRegistration } from "../../../../deploy/node-postgres/src/connection-runners.ts";
import { FIXTURE_EXECUTION_EVIDENCE_AUTHORITY as authority } from "../../../helpers/deploy-control/model_fixture.ts";

const profiles = createDefaultRunnerProfiles(1);
const ownerAccountId = "user_test";
const workspaceId = "workspace_test";
const time = "2026-12-17T00:00:00Z";
const connection = {
  id: "conn_existing", ownerAccountId, scope: "personal" as const,
  provider: "team/cloud", providerSource: "registry.example/team/cloud",
  displayName: "Existing cloud", status: "verified" as const, materialization: "secret" as const,
  envNames: ["CLOUD_TOKEN"], createdAt: time, updatedAt: time, verifiedAt: time,
  credentialVerification: { kind: "takosumi.credential-verification@v1" as const,
    verifierId: "team.cloud", capabilities: ["runner.oci.launch"] },
};
const registration: ConnectionRunnerRegistration = {
  target: { connectionId: connection.id, ownerAccountId, workspaceId, executorId: "oci.host",
    imageDigest: authority.runnerArtifact.digest },
  profile: { ...profiles[0]!, executionEvidenceAuthority: authority },
  host: {
    canRunInWorkspace: async (account, workspace) => account === ownerAccountId && workspace === workspaceId,
    authorize: async () => { throw new Error("listing must not authorize"); },
    withIsolatedRunner: async () => { throw new Error("listing must not launch"); },
  },
};

test("the Node catalog reads the service connection, respects revocation and pins revisions across restarts", async () => {
  const client = await PGliteSqlClient.create();
  try {
    const store = new SqlOpenTofuControlStore({ client });
    const ownership = new SqlAppOwnershipStore(client, store);
    const compose = () => composeConnectionRunners([registration], profiles, undefined, {
      getConnection: (id) => store.getConnection(id),
      getOwnership: (id) => ownership.getOwnership(id),
    });
    await store.putConnection(connection);
    const first = await compose();
    const id = first.runnerProfiles[1]!.id;
    expect(id).toMatch(/^oci-[a-f0-9]{64}$/);
    expect((await compose()).runnerProfiles[1]!.id).toBe(id);
    const { operations } = await createTakosumiService({
      authorizeInterfaceBearer: () => undefined, runtimeEnv: { TAKOSUMI_ENVIRONMENT: "test" },
      sqlClient: client, opentofuControlStore: store, runnerProfiles: first.runnerProfiles,
      opentofuRunnerExecutors: first.runnerExecutors, executionEvidenceAuthority: authority,
    });
    expect((await operations.listRunnerProfiles(ownerAccountId)).runnerConnectionNames).toEqual({ [id]: "Existing cloud" });
    expect((await operations.listRunnerProfiles("another")).runnerProfiles).toEqual([]);
    expect((await operations.listRunnerProfiles(ownerAccountId, "elsewhere")).runnerProfiles).toEqual([]);
    await store.deleteConnection(connection.id);
    expect((await operations.listRunnerProfiles(ownerAccountId)).runnerProfiles).toEqual([]);
    const withdrawn = await compose();
    expect(withdrawn.unavailable).toEqual(["oci.host"]);
    expect(withdrawn.runnerProfiles).toEqual(profiles);
    expect(withdrawn.runnerExecutors.size).toBe(0);
    await store.putConnection({ ...connection, updatedAt: "2026-12-18T00:00:00Z" });
    expect((await compose()).runnerProfiles[1]!.id).not.toBe(id);
    expect((await operations.listRunnerProfiles(ownerAccountId)).runnerProfiles).toEqual([]);
  } finally { await client.close(); }
});

test("the Node catalog reserves executor IDs even when offline and rejects mismatched artifacts", async () => {
  const compose = (...entries: ConnectionRunnerRegistration[]) => composeConnectionRunners(entries, profiles, undefined, {
    getConnection: async () => undefined, getOwnership: async () => undefined,
  });
  await expect(compose(registration, registration)).rejects.toThrow("conflicting");
  await expect(compose({ ...registration, target: { ...registration.target, executorId: profiles[0]!.executorId } }))
    .rejects.toThrow("conflicting");
  await expect(compose({ ...registration, target: { ...registration.target, imageDigest: authority.executorArtifact.digest } }))
    .rejects.toThrow("conflicting");
});
