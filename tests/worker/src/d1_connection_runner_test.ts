import { expect, test } from "bun:test";
import { acquireControlD1MaintenanceFence, releaseControlD1MaintenanceFence } from "../../../worker/src/d1_schema_maintenance.ts";
import { SqliteFakeD1 } from "../../helpers/deploy-control/sqlite_fake_d1.ts";
import {
  fakeProviderVault, FIXTURE_EXECUTION_EVIDENCE_AUTHORITY as authority, seedCapsuleModel,
} from "../../helpers/deploy-control/model_fixture.ts";
import { D1AppOwnershipStore } from "../../../core/domains/app-ownership/store.ts";
import { ObjectKeyArtifactReferenceAllocator } from "../../../core/adapters/storage/artifact-references.ts";
import { createDefaultRunnerProfiles, OpenTofuController } from "../../../core/domains/deploy-control/mod.ts";
import { stableJsonDigest } from "../../../core/shared/runtime/digest.ts";
import { createCloudflareD1OpenTofuControlStore, ensureD1OpenTofuLedgerSchema } from "../../../worker/src/d1_opentofu_store.ts";
import { claimD1ConnectionLaunch, d1ConnectionRunnerComposition, resolveD1RunnerExecutors, type D1RunnerRegistration } from "../../../worker/src/d1_connection_runner.ts";
import { deployControlServiceOptions } from "../../../worker/src/deploy_control_seam.ts";
import type { CloudflareWorkerEnv } from "../../../worker/src/bindings.ts";

const ownerAccountId = "user_test", workspaceId = "workspace_test";
const time = "2026-12-17T00:00:00Z";
const connection = {
  id: "conn_existing", ownerAccountId, scope: "personal" as const,
  provider: "team/cloud", providerSource: "registry.example/team/cloud",
  displayName: "Existing cloud", status: "verified" as const, materialization: "secret" as const,
  envNames: ["CLOUD_TOKEN"], createdAt: time, updatedAt: time, verifiedAt: time,
  credentialVerification: { kind: "takosumi.credential-verification@v1" as const,
    verifierId: "team.cloud", capabilities: ["runner.oci.launch"] },
};
const target = { connectionId: connection.id, ownerAccountId, workspaceId, executorId: "oci.host",
  imageDigest: authority.executorArtifact.digest };
const approval = () => ({ executionApproved: true, spendingApproved: true,
  approvalId: "single-approval", expiresAt: Date.now() + 60_000 });

async function fixture(
  launcher?: (db: SqliteFakeD1) => D1RunnerRegistration["host"]["withIsolatedRunner"],
  access = () => true,
) {
  const db = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(db);
  const fence = await acquireControlD1MaintenanceFence(db, {
    sourceCommit: "a".repeat(40), manifestDigest: "sha256:" + "b".repeat(64),
    environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
  }, "2026-10-15T00:00:00.000Z");
  await releaseControlD1MaintenanceFence(db, fence, "2026-10-15T00:00:01.000Z");
  const store = createCloudflareD1OpenTofuControlStore(db, { schemaMode: "predeployed" });
  const ownership = new D1AppOwnershipStore(db, store);
  await store.putConnection(connection);
  const launches: string[] = [];
  const registration: D1RunnerRegistration = {
    target, profile: { ...createDefaultRunnerProfiles(1)[0]!, executionEvidenceAuthority: authority },
    host: {
      canRunInWorkspace: async (account, workspace) => account === ownerAccountId && workspace === workspaceId && access(),
      authorize: async () => approval(),
      withIsolatedRunner: launcher?.(db) ?? (async (input) => {
        launches.push(input.runId);
        throw new Error("lost launch acknowledgment");
      }),
    },
  };
  const composition = await d1ConnectionRunnerComposition(db, [registration]);
  const profileId = composition.profiles[0]!.id;
  const options = deployControlServiceOptions({
    TAKOSUMI_ENABLED_RUNNER_PROFILES: "opentofu-default," + profileId,
    TAKOSUMI_RUNNER_HOST_COMPOSITION: { profiles: composition.profiles, connectionRunners: [registration] },
  } as CloudflareWorkerEnv);
  const { capsule } = await seedCapsuleModel(store, {
    workspaceId, environment: "preview", requiredProviders: [], installConfig: { runnerId: profileId },
  });
  await ownership.initializeOwnershipIfMissing({ capsuleId: capsule.id, ownerAccountId, ownershipEpoch: 1,
    managementState: "active", managementEpoch: 1, storageRoot: "apps/" + capsule.id });
  const controller = new OpenTofuController({
    store, appOwnership: ownership, runnerProfiles: options.runnerProfiles, runnerExecutors: await resolveD1RunnerExecutors(db, options),
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(), vault: fakeProviderVault() as never,
    executionEvidenceAuthority: authority, enqueueRun: async () => {},
  });
  return { db, controller, store, registration, profileId, launches, capsule, options };
}

test("Worker D1 catalog isolates the account and consumes approval before a lost launch reply", async () => {
  const { db, controller, store, profileId, launches, capsule } = await fixture();
  expect((await controller.listRunnerProfiles(ownerAccountId)).runnerConnectionNames).toEqual({ [profileId]: "Existing cloud" });
  expect((await controller.listRunnerProfiles("another")).runnerConnectionNames).toBeUndefined();
  for (let i = 0; i < 2; i++) {
    const { planRun } = await controller.createCapsulePlan(capsule.id, { actor: ownerAccountId });
    expect((await controller.runQueuedPlan(planRun.id))?.status).toBe("failed");
    if (!i) expect(launches).toEqual([planRun.id]);
  }
  expect(launches).toHaveLength(1);
  const claims = await db.prepare("select * from connection_runner_launches").all();
  expect(claims.results).toHaveLength(1);
  expect(JSON.stringify(claims.results)).not.toContain(approval().approvalId);
  await store.deleteConnection(connection.id);
  expect((await controller.listRunnerProfiles(ownerAccountId)).runnerConnectionNames).toBeUndefined();
});

test("the Worker requires explicit selection and a fresh profile pin after rotating a connection", async () => {
  const { db, store, profileId, options, registration } = await fixture();
  expect((await resolveD1RunnerExecutors(db, { ...options, runnerProfiles: [] })).size).toBe(0);
  await expect(resolveD1RunnerExecutors(db, { ...options, defaultRunnerProfileId: profileId })).rejects.toThrow("not admitted");
  await store.putConnection({ ...connection, updatedAt: "2026-12-18T00:00:00Z" });
  expect((await resolveD1RunnerExecutors(db, options)).size).toBe(0);
  const current = await d1ConnectionRunnerComposition(db, [registration]);
  expect(current.profiles).toHaveLength(1);
  expect(current.profiles[0]!.id).not.toBe(profileId);
  await store.deleteConnection(connection.id);
  expect((await resolveD1RunnerExecutors(db, options)).size).toBe(0);
  expect(() => deployControlServiceOptions({
    TAKOSUMI_RUNNER_HOST_COMPOSITION: { ...current, connectionRunners: [registration] },
  } as CloudflareWorkerEnv)).toThrow("conflicting");
});

test("a Worker connection pins the OCI executor, never the relay bundle", async () => {
  const { db, registration, profileId } = await fixture();
  const swapped = { ...target, imageDigest: authority.runnerArtifact.digest };
  await expect(d1ConnectionRunnerComposition(db, [{ ...registration, target: swapped }]))
    .rejects.toThrow("not admitted");
  const pins = { ...authority, runnerArtifact: authority.controllerArtifact };
  const record = { ...registration, profile: { ...registration.profile, executionEvidenceAuthority: pins } };
  const composition = await d1ConnectionRunnerComposition(db, [record]);
  const options = deployControlServiceOptions({
    TAKOSUMI_CONTROLLER_ARTIFACT_DIGEST: pins.controllerArtifact.digest,
    TAKOSUMI_RUNNER_ARTIFACT_DIGEST: pins.runnerArtifact.digest,
    TAKOSUMI_EXECUTOR_ARTIFACT_DIGEST: pins.executorArtifact.digest,
    TAKOSUMI_ENABLED_RUNNER_PROFILES: "opentofu-default," + profileId,
    TAKOSUMI_RUNNER_HOST_COMPOSITION: { profiles: composition.profiles, connectionRunners: [record] },
  } as CloudflareWorkerEnv);
  const binding = (await resolveD1RunnerExecutors(db, options)).get(target.executorId)!;
  expect(await binding.connectionTarget!(composition.profiles[0]!, workspaceId)).toBe(connection.displayName);
  await expect(binding.connectionTarget!({ ...composition.profiles[0]!, executionEvidenceAuthority: {
    ...pins, executorArtifact: pins.runnerArtifact,
  } }, workspaceId)).rejects.toThrow("unavailable");
});

test("the Worker rejects a connection Runner before its one-time launch migration", async () => {
  const db = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(db, { throughMigrationVersion: 81 });
  await expect(d1ConnectionRunnerComposition(db, [])).rejects.toThrow("not admitted");
});

test("D1 claims serialize competing Apply and Destroy and reject stale leases and approvals", async () => {
  for (const phase of ["apply", "destroy"] as const) {
    const { db, capsule, profileId } = await fixture();
    const input = { ...target, phase, planRunId: "p", runId: "r", requestedBy: ownerAccountId,
      capsuleId: capsule.id, profileId, connectionRevision: await stableJsonDigest(connection) };
    const common = { workspaceId, capsuleId: capsule.id, runnerProfileId: profileId, createdBy: ownerAccountId,
      operation: phase === "destroy" ? "destroy" : "update" };
    const plan = { ...common, id: "p", status: "succeeded", ownershipEpoch: 1, appManagementEpoch: 1,
      runnerAssignment: { runnerProfileId: profileId, executorId: target.executorId, connectionBacked: true, selfManaged: true } };
    const run = { ...common, id: "r", status: "running", planRunId: "p" };
    await db.prepare(`insert into runs(id,type,space_id,installation_id,status,lease_token,heartbeat_at,run_json)
      values ('p',?1,?2,?3,'succeeded',null,null,?4),('r',?5,?2,?3,'running','live',1,?6)`)
      .bind(phase === "apply" ? "plan" : "destroy_plan", workspaceId, capsule.id, JSON.stringify(plan),
        phase === "apply" ? "apply" : "destroy_apply", JSON.stringify(run)).run();
    const control = { runLease: { runId: "r", leaseToken: "live" } };
    const claim = () => claimD1ConnectionLaunch(db, input, control, approval());
    await expect(claim()).rejects.toThrow("not admitted");
    await db.prepare("update runs set heartbeat_at=? where id='r'").bind(Date.now()).run();
    for (const change of [{ requestedBy: "other" }, { connectionRevision: "changed" }, { profileId: "other" },
      { executorId: "other" }, { computeProvider: "operator" as const }, { planRunId: "missing" }]) {
      await expect(claimD1ConnectionLaunch(db, { ...input, ...change }, control, approval())).rejects.toThrow("not admitted");
    }
    await expect(claimD1ConnectionLaunch(db, input, { runLease: {runId:"r",leaseToken:"old"} }, approval())).rejects.toThrow("not admitted");
    await expect(claimD1ConnectionLaunch(db, input, control, { ...approval(), spendingApproved: false })).rejects.toThrow("not admitted");
    const results = await Promise.allSettled([claim(), claim()]);
    const winners = results.filter(r => r.status === "fulfilled");
    expect(winners).toHaveLength(1);
    const recheck = winners[0]!.value;
    await recheck();
    await db.prepare("update runs set heartbeat_at=1 where id='r'").run();
    await expect(recheck()).rejects.toThrow("not admitted");
    await db.prepare("update runs set heartbeat_at=? where id='r'").bind(Date.now()).run();
    await recheck();
    await db.prepare("update connection_runner_launches set invocation_digest='changed' where run_id='r'").run();
    await expect(recheck()).rejects.toThrow("not admitted");
    await expect(claimD1ConnectionLaunch(db, input, control, { ...approval(), approvalId:"new" })).rejects.toThrow("not admitted");
  }
});

test("D1 rechecks the launch after the host is ready and before sending any Plan data", async () => {
  for (const lost of ["none", "lease", "access"]) {
    let allowed = true;
    const events: string[] = [];
    const { controller, capsule, db } = await fixture(db => async (input, _control, dispatch) => {
      return dispatch({
        async plan() {
          events.push("sent");
          throw Error("stop after dispatch");
        },
        async apply() { throw Error("unexpected apply"); },
      }, { runId: input.runId, profileId: input.profileId, imageDigest: input.imageDigest, isolation: "single-run" },
      async () => {
        events.push("ready");
        if (lost === "access") allowed = false;
        if (lost === "lease") await db.prepare("update runs set lease_token='successor' where id=?").bind(input.runId).run();
      });
    }, () => allowed);
    const { planRun } = await controller.createCapsulePlan(capsule.id, { actor: ownerAccountId });
    await controller.runQueuedPlan(planRun.id).catch(() => undefined);
    expect(events).toEqual(lost === "none" ? ["ready", "sent"] : ["ready"]);
    expect((await db.prepare("select run_id from connection_runner_launches").all()).results)
      .toEqual([{ run_id: planRun.id }]);
  }
});
