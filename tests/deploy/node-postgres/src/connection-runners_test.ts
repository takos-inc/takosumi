import { cp, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { runnerTestDirectory } from "../../../helpers/runner_test_directory.ts";
import { sha256Digest } from "../../../../core/adapters/source/digest.ts";
import { PartitionedSecretBoundaryCrypto } from "../../../../core/adapters/secret-store/memory.ts";
import { createFileOpenTofuStateArtifactStore, createHttpOpenTofuRunner } from "../../../../deploy/node-postgres/src/local-opentofu-runner.ts";
import { dockerConnectionLauncher } from "../../../../deploy/node-postgres/src/docker-connection-runner.ts";

import { expect, spyOn, test } from "bun:test";
import { createTakosumiService } from "../../../../core/bootstrap.ts";
import { createDefaultRunnerProfiles } from "../../../../core/domains/deploy-control/runner_profiles.ts";
import { SqlOpenTofuControlStore } from "../../../../core/domains/deploy-control/store_sql.ts";
import { SqlAppOwnershipStore } from "../../../../core/domains/app-ownership/store.ts";
import { PGliteSqlClient } from "../../../helpers/deploy-control/pglite_sql_client.ts";
import { composeConnectionRunners, type ConnectionRunnerRegistration } from "../../../../deploy/node-postgres/src/connection-runners.ts";
import { recoverLocalAppliesAtStartup } from "../../../../deploy/node-postgres/src/local-apply-startup-recovery.ts";
import { OpenTofuController, RUN_HEARTBEAT_STALE_MS, applyExpectedGuardFromPlanRun } from "../../../../core/domains/deploy-control/mod.ts";
import { ObjectKeyArtifactReferenceAllocator } from "../../../../core/adapters/storage/artifact-references.ts";
import { claimConnectionLaunch } from "../../../../deploy/node-postgres/src/connection-launch.ts";
import { seedCapsuleModel, fakeProviderVault, fixtureExecutionEvidence, FIXTURE_EXECUTION_EVIDENCE_AUTHORITY as authority } from "../../../helpers/deploy-control/model_fixture.ts";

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
      sqlClient: client, getConnection: (id) => store.getConnection(id),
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
    sqlClient: { query: async () => { throw new Error(); }, transaction: async () => { throw new Error(); } },
    getConnection: async () => undefined, getOwnership: async () => undefined,
  });
  await expect(compose(registration, registration)).rejects.toThrow("conflicting");
  await expect(compose({ ...registration, target: { ...registration.target, executorId: profiles[0]!.executorId } }))
    .rejects.toThrow("conflicting");
  await expect(compose({ ...registration, target: { ...registration.target, imageDigest: authority.executorArtifact.digest } }))
    .rejects.toThrow("conflicting");
});

test("a real SQL Plan claim commits before launch and survives a lost launcher response", async () => {
  const client = await PGliteSqlClient.create();
  try {
    const store = new SqlOpenTofuControlStore({ client });
    const ownership = new SqlAppOwnershipStore(client, store);
    await store.putConnection(connection);
    let launches = 0;
    const approval = { executionApproved: true, spendingApproved: true,
      approvalId: "single-approval", expiresAt: Date.now() + 60_000 };
    const catalog = await composeConnectionRunners([{ ...registration, host: {
      ...registration.host, authorize: async () => approval,
      withIsolatedRunner: async () => { launches++; throw new Error("lost launch response"); },
    } }], profiles, undefined, {
      sqlClient: client, getConnection: (id) => store.getConnection(id),
      getOwnership: (id) => ownership.getOwnership(id),
    });
    const profileId = catalog.runnerProfiles[1]!.id;
    const { capsule } = await seedCapsuleModel(store, {
      workspaceId, environment: "preview", requiredProviders: [], installConfig: { runnerId: profileId },
    });
    await ownership.initializeOwnershipIfMissing({ capsuleId: capsule.id, ownerAccountId, ownershipEpoch: 1,
      managementState: "active", managementEpoch: 1, storageRoot: "apps/" + capsule.id });
    const controller = new OpenTofuController({
      store, appOwnership: ownership, runnerProfiles: catalog.runnerProfiles, runnerExecutors: catalog.runnerExecutors,
      artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(), vault: fakeProviderVault() as never,
      executionEvidenceAuthority: authority, enqueueRun: async () => {},
    });
    const { planRun } = await controller.createCapsulePlan(capsule.id, { actor: ownerAccountId });
    const result = await controller.runQueuedPlan(planRun.id);
    expect(result?.status).toBe("failed");
    expect(launches).toBe(1);
    const records = (await client.query("select * from takosumi_connection_runner_launches")).rows;
    expect(records).toHaveLength(1);
    expect(records[0]?.run_id).toBe(planRun.id);
    expect(JSON.stringify(records)).not.toContain(approval.approvalId);
    const next = await controller.createCapsulePlan(capsule.id, { actor: ownerAccountId });
    expect((await controller.runQueuedPlan(next.planRun.id))?.status).toBe("failed");
    expect(launches).toBe(1);
  } finally { await client.close(); }
});

test("SQL launch claims bind Apply and Destroy to the current lease, owner, Plan and approval", async () => {
  const client = await PGliteSqlClient.create();
  try {
    const store = new SqlOpenTofuControlStore({ client });
    const ownership = new SqlAppOwnershipStore(client, store);
    const { capsule } = await seedCapsuleModel(store, { workspaceId, requiredProviders: [] });
    await ownership.initializeOwnershipIfMissing({ capsuleId: capsule.id, ownerAccountId, ownershipEpoch: 1,
      managementState: "active", managementEpoch: 1, storageRoot: "apps/" + capsule.id });
    const profileId = "oci-test";
    const deadline = Date.now() + 60_000;
    for (const phase of ["apply", "destroy"] as const) {
      const runId = "run-" + phase;
      const planRunId = "plan-" + phase;
      const input = { ...registration.target, runId, phase, planRunId, requestedBy: ownerAccountId,
        capsuleId: capsule.id, profileId, connectionRevision: "revision" };
      const approval = { executionApproved: true, spendingApproved: true, approvalId: "approval-" + phase, expiresAt: deadline };
      const control = { runLease: { runId, leaseToken: "current" } };
      const fields = { workspaceId, capsuleId: capsule.id, runnerProfileId: profileId, createdBy: ownerAccountId,
        operation: phase === "destroy" ? "destroy" : "update" };
      const plan = { ...fields, id: planRunId, status: "succeeded", ownershipEpoch: 1, appManagementEpoch: 1,
        runnerAssignment: { runnerProfileId: profileId, executorId: input.executorId, connectionBacked: true, selfManaged: true } };
      const run = { ...fields, id: runId, planRunId, status: "running" };
      await client.query(`insert into takosumi_runs(id,kind,space_id,installation_id,status,lease_token,heartbeat_at,created_at,run_json)
        values ($1,$2,$3,$4,'succeeded',null,null,'1',$5), ($6,$7,$3,$4,'running','current',1,'2',$8)`,
        [planRunId, phase === "destroy" ? "destroy_plan" : "plan", workspaceId, capsule.id,
          JSON.stringify(plan), runId, phase === "destroy" ? "destroy_apply" : "apply", JSON.stringify(run)]);
      const claim = () => claimConnectionLaunch(client, input, control, approval);
      await expect(claim()).rejects.toThrow("not admitted");
      await client.query("update takosumi_runs set heartbeat_at=$1 where id=$2", [Date.now(), runId]);
      for (const change of [{ ownerAccountId: "other" }, { requestedBy: "other" }, { executorId: "other" },
        { phase: "plan" as const }, { profileId: "other" }, { planRunId: "other" }]) {
        await expect(claimConnectionLaunch(client, { ...input, ...change }, control, approval)).rejects.toThrow("not admitted");
      }
      await expect(claimConnectionLaunch(client, input, { runLease: { runId, leaseToken: "old" } }, approval))
        .rejects.toThrow("not admitted");
      for (const change of [{ expiresAt: 0 }, { spendingApproved: false }, { executionApproved: false }, { approvalId: "" }]) {
        await expect(claimConnectionLaunch(client, input, control, { ...approval, ...change })).rejects.toThrow("not admitted");
      }
      const attempts = await Promise.allSettled([claim(), claim()]);
      expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
      await client.query("update takosumi_runs set lease_token='replacement' where id=$1", [runId]);
      const reopened = await PGliteSqlClient.fromDataDirSnapshot(await client.snapshotDataDir());
      try {
        const replacement = { runLease: { runId, leaseToken: "replacement" } };
        await expect(claimConnectionLaunch(reopened, input, replacement,
          { ...approval, approvalId: "fresh-" + phase })).rejects.toThrow("not admitted");
        // A distinct, live Run proves the restored database can accept a claim,
        // while the old approval still cannot be spent on that Run.
        const nextId = runId + "-next";
        await reopened.query(`insert into takosumi_runs(id,kind,space_id,installation_id,status,lease_token,heartbeat_at,created_at,run_json)
          select $2,kind,space_id,installation_id,status,lease_token,heartbeat_at,created_at,
            jsonb_set(run_json,'{id}',to_jsonb($2::text)) from takosumi_runs where id=$1`, [runId, nextId]);
        const next = { ...input, runId: nextId };
        const freshLease = { runLease: { ...replacement.runLease, runId: nextId } };
        await expect(claimConnectionLaunch(reopened, next, freshLease, approval)).rejects.toThrow("not admitted");
        await claimConnectionLaunch(reopened, next, freshLease, { ...approval, approvalId: "fresh-" + phase });
      } finally { await reopened.close(); }
    }
    expect((await client.query("select run_id from takosumi_connection_runner_launches")).rows).toHaveLength(2);
  } finally { await client.close(); }
});

async function restartWithReceipt(snapshot: Blob, directory: string, runId: string, name: string, digest: string,
  outcome: "committed" | "wrong-plan" | "provider-failed", action: "apply" | "destroy", target = registration.target) {
  const client = await PGliteSqlClient.fromDataDirSnapshot(snapshot);
  const resumeAt = Date.now() + RUN_HEARTBEAT_STALE_MS + 2000;
  const clock = spyOn(Date, "now").mockReturnValue(resumeAt);
  try {
    const store = new SqlOpenTofuControlStore({ client });
    const ownership = new SqlAppOwnershipStore(client, store);
    const stateStore = createFileOpenTofuStateArtifactStore(directory,
      new PartitionedSecretBoundaryCrypto({ globalPassphrase: "docker-receipt-synthetic-passphrase-32-bytes" }));
    const reader = createHttpOpenTofuRunner({ stateStore, baseUrl: "http://127.0.0.1:1/unused",
      archiveStore: { write: async () => {}, read: async () => { throw new Error("unexpected read"); } } });
    const commands: string[] = [];
    const catalog = await composeConnectionRunners([{ ...registration, target, dockerRecovery: {
      reader, command: async (args) => {
        commands.push(args[1]);
        const id = "d".repeat(64);
        if (args[1] === "inspect") return [id, "/" + name, registration.target.imageDigest, digest, "running"].join("|");
        if (args[1] === "rm" && args.at(-1) === id) return id;
        throw new Error("unexpected Docker operation");
      },
    } }], profiles, undefined, { sqlClient: client, getConnection: (key) => store.getConnection(key),
      getOwnership: (key) => ownership.getOwnership(key) });
    const controller = new OpenTofuController({
      store, appOwnership: ownership, runnerProfiles: catalog.runnerProfiles, runnerExecutors: catalog.runnerExecutors,
      artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(), vault: fakeProviderVault() as never,
      executionEvidenceAuthority: authority, enqueueRun: async () => {},
    });
    const dispatches: string[] = [];
    const recover = () => recoverLocalAppliesAtStartup({
      store, profiles: catalog.runnerProfiles, executors: catalog.runnerExecutors, dockerRecoveries: catalog.dockerRecoveries,
      startedAt: resumeAt, operations: { controller, dispatchQueuedRun: async (request, control) => {
        dispatches.push(control?.committedApplyReceipt ? "apply" : control?.committedApplyReceiptProbe ? "destroy" : "ordinary");
        await controller.dispatchQueuedRun(request, control);
      } },
    });
    expect((await store.getApplyRun(runId))?.status).toBe("running");
    await client.query("update takosumi_connection_runner_launches set invocation_digest='mismatch' where run_id=$1", [runId]);
    await recover();
    expect(dispatches).toEqual([]);
    expect(commands).toEqual([]);
    await client.query("update takosumi_connection_runner_launches set invocation_digest=$2 where run_id=$1", [runId, digest]);
    const read = spyOn(stateStore, "read").mockResolvedValue(undefined);
    try {
      await recover();
      expect(read).toHaveBeenCalledTimes(1);
      await store.deleteConnection(connection.id);
      await recover();
      expect(read).toHaveBeenCalledTimes(1);
      await store.putConnection(connection);
    } finally { read.mockRestore(); }
    expect(dispatches).toEqual([]);
    expect(commands).toEqual([]);
    expect((await store.getApplyRun(runId))?.status).toBe("running");
    await recover();
    expect(dispatches).toEqual([action]);
    const final = await store.getApplyRun(runId);
    if (outcome === "wrong-plan") {
      expect(final?.status).toBe("running");
      expect(final?.stateVersionId).toBeUndefined();
      expect(commands).toEqual([]);
      return;
    }
    expect(final?.status).toBe(outcome === "committed" ? "succeeded" : "failed");
    const state = await store.getStateVersion(final!.stateVersionId!);
    expect(state?.createdByRunId).toBe(runId);
    expect((await stateStore.read(state!.stateRef))?.stateDigest).toBe(state!.digest);
    if (action === "apply" && outcome === "committed") expect((await store.getOutput(final!.outputId!))?.rawArtifactRef).toBeTruthy();
    else expect(final?.outputId).toBeUndefined();
    await recover();
    expect(dispatches).toEqual([action]);
    expect(commands).toEqual(["inspect", "rm"]);
  } finally { clock.mockRestore(); await client.close(); }
}

for (const [outcome, computeProvider] of [
  ["committed", "customer"], ["committed", "operator"], ["wrong-plan", "customer"], ["provider-failed", "customer"],
] as const) {
  test("Docker mutation loses its reply after encrypted State commit: " + outcome + " " + computeProvider, async () => {
    const client = await PGliteSqlClient.create();
    const root = await mkdtemp(join(runnerTestDirectory(), "docker-receipt-"));
    try {
      const store = new SqlOpenTofuControlStore({ client });
      const ownership = new SqlAppOwnershipStore(client, store);
      await store.putConnection(connection);
      const target = { ...registration.target, computeProvider };
      const liveDirectory = join(root, "live");
      let snapshot: Blob | undefined;
      const stateStore = createFileOpenTofuStateArtifactStore(liveDirectory,
        new PartitionedSecretBoundaryCrypto({ globalPassphrase: "docker-receipt-synthetic-passphrase-32-bytes" }));
      const calls: string[] = [];
      const pending: string[] = [];
      const id = "d".repeat(64);
      let name = "", digest = "";
      const launcher = dockerConnectionLauncher(client, async (_, invocation) => {
        const adapter = createHttpOpenTofuRunner({ stateStore, baseUrl: "http://127.0.0.1:1/unused",
          archiveStore: { write: async () => {}, read: async () => { throw new Error("unexpected read"); } } });
        const hash = "sha256:" + "7".repeat(64);
        spyOn(adapter, "plan").mockImplementation(async () => ({
          planDigest: hash, planArtifact: { kind: "runner-local", digest: hash, ref: "opaque-fixture-plan" },
        }));
        for (const action of ["apply", "destroy"] as const) {
          spyOn(adapter, action).mockImplementation(async (job) => {
            calls.push(action);
            const stateBytes = new TextEncoder().encode(JSON.stringify({
              version: 4, serial: job.stateScope!.generation, lineage: "docker-receipt", outputs: {}, resources: [],
            }));
            const stateDigest = await sha256Digest(stateBytes);
            const failed = outcome === "provider-failed";
            const executionEvidence = { ...fixtureExecutionEvidence(job, action,
              failed ? { outcome: "provider_failed_state_persisted" } : {}), committedAt: new Date().toISOString(),
              ...(outcome === "wrong-plan" ? { planRunId: "different-plan" } : {}) };
            await stateStore.commit({ ...job.stateScope!, action, createdByRunId: invocation.runId,
              stateDigest, stateBytes, result: { stateDigest, executionEvidence,
                ...(failed ? { providerExecutionFailure: { kind: "provider_execution_failed" as const,
                  statePersistence: "persisted" as const } } : action === "apply" ? { outputs: {} } : {}) } });
            await cp(liveDirectory, join(root, action), { recursive: true });
            snapshot = await client.snapshotDataDir();
            throw new Error("simulated response loss after state commit");
          });
        }
        return adapter;
      }, async (args) => {
        if (args[1] === "create") {
          name = args[args.indexOf("--name") + 1];
          digest = args[args.indexOf("--label") + 1].split("=")[1];
        }
        if (args[1] === "inspect") return [id, "/" + name, registration.target.imageDigest, digest, "running"].join("|");
        return id;
      }, (runId) => pending.push(runId));
      const catalog = await composeConnectionRunners([{ ...registration, target, host: {
        ...registration.host, authorize: async (input) => ({ executionApproved: true, spendingApproved: true,
          approvalId: "approval-" + input.runId, expiresAt: Date.now() + 60_000 }),
        withIsolatedRunner: launcher,
      } }], profiles, undefined, { sqlClient: client, getConnection: (key) => store.getConnection(key),
        getOwnership: (key) => ownership.getOwnership(key) });
      const { capsule } = await seedCapsuleModel(store, {
        workspaceId, environment: "preview", requiredProviders: [], installConfig: { runnerId: catalog.runnerProfiles[1]!.id },
      });
      await ownership.initializeOwnershipIfMissing({ capsuleId: capsule.id, ownerAccountId, ownershipEpoch: 1,
        managementState: "active", managementEpoch: 1, storageRoot: "apps/" + capsule.id });
      const controller = new OpenTofuController({
        store, appOwnership: ownership, runnerProfiles: catalog.runnerProfiles, runnerExecutors: catalog.runnerExecutors,
        artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(), vault: fakeProviderVault() as never,
        executionEvidenceAuthority: authority, enqueueRun: async () => {},
      });
      const actor = { actor: ownerAccountId };
      for (const action of ["apply", "destroy"] as const) {
        const { planRun } = action === "apply" ? await controller.createCapsulePlan(capsule.id, actor)
          : await controller.createCapsuleDestroyPlan(capsule.id, actor);
        expect((await store.getPlanRun(planRun.id))?.runnerAssignment?.selfManaged).toBe(computeProvider === "customer");
        const plan = await controller.runQueuedPlan(planRun.id);
        expect(plan.status).toBe(action === "destroy" ? "waiting_approval" : "succeeded");
        if (action === "destroy") await controller.approveRun(plan.id, { approvedBy: ownerAccountId });
        const { applyRun } = await controller.createApplyRun({ planRunId: plan.id, expected: applyExpectedGuardFromPlanRun(plan) }, actor);
        snapshot = undefined;
        const { applyRun: final } = await controller.runQueuedApply(applyRun.id);
        expect(snapshot).toBeDefined();
        await restartWithReceipt(snapshot!, join(root, action), applyRun.id, name, digest, outcome, action, target);
        if (outcome === "wrong-plan") {
          expect(final.status).toBe("failed");
          expect(final.stateVersionId).toBeUndefined();
          expect(final.outputId).toBeUndefined();
          expect(pending).toEqual([final.id]);
          expect(calls).toEqual(["apply"]);
          return;
        }
        if (outcome === "provider-failed") {
          expect(final.status).toBe("failed");
          expect(final.outputId).toBeUndefined();
          expect((await store.getStateVersion(final.stateVersionId!))?.createdByRunId).toBe(final.id);
          expect((await store.getCapsule(capsule.id))?.status).toBe("error");
          expect(pending).toEqual([]);
          expect(calls).toEqual(["apply"]);
          return;
        }
        expect(final.status).toBe("succeeded");
        expect(final.executionEvidence?.action).toBe(action);
        const state = await store.getStateVersion(final.stateVersionId!);
        expect(state?.createdByRunId).toBe(final.id);
        expect(state?.generation).toBe(action === "apply" ? 1 : 2);
        expect((await stateStore.read(state!.stateRef))?.stateDigest).toBe(state!.digest);
        if (action === "apply") expect((await store.getOutput(final.outputId!))?.rawArtifactRef).toBeTruthy();
        else expect(final.outputId).toBeUndefined();
        expect((await controller.runQueuedApply(final.id)).applyRun.status).toBe("succeeded");
      }
      expect(calls).toEqual(["apply", "destroy"]);
      expect(pending).toEqual([]);
      expect((await client.query("select run_id from takosumi_connection_runner_launches where docker_state='removed'")).rows).toHaveLength(4);
    } finally {
      await client.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("reviewed Runner image variants share the connection and refuse an expired or mismatched review", async () => {
  const client = await PGliteSqlClient.create();
  try {
    const store = new SqlOpenTofuControlStore({ client });
    await store.putConnection(connection);
    const customDigest = ("sha256:" + "e".repeat(64)) as `sha256:${string}`;
    const approval = { imageDigest: customDigest, trusted: true, compatible: true };
    const imagePolicy = { standardExecutorId: registration.target.executorId,
      standardImageDigest: registration.target.imageDigest, label: "Standard",
      verify: async () => ({ imageDigest: registration.target.imageDigest, trusted: true, compatible: true }) };
    const standard = { ...registration, host: { ...registration.host, imagePolicy } };
    const custom = {
      ...registration,
      target: { ...registration.target, executorId: "custom.docker", imageDigest: customDigest },
      profile: { ...registration.profile, executionEvidenceAuthority: {
        ...authority, runnerArtifact: { digest: customDigest, immutable: true as const },
      } },
      host: { ...registration.host, imagePolicy: { ...imagePolicy, label: "Team tools", verify: async () => approval } },
    };
    const catalog = await composeConnectionRunners([standard, custom], profiles, undefined, {
      sqlClient: client, getConnection: (key) => store.getConnection(key), getOwnership: async () => undefined,
    });
    const base = catalog.runnerProfiles[1]!, variant = catalog.runnerProfiles[2]!;
    expect(variant.id).not.toBe(base.id);
    const { operations } = await createTakosumiService({
      authorizeInterfaceBearer: () => undefined, runtimeEnv: { TAKOSUMI_ENVIRONMENT: "test" },
      sqlClient: client, opentofuControlStore: store, runnerProfiles: catalog.runnerProfiles,
      opentofuRunnerExecutors: catalog.runnerExecutors,
    });
    const list = () => operations.listRunnerProfiles(ownerAccountId);
    expect((await list()).runnerImages).toEqual({
      [base.id]: { standardProfileId: base.id, digest: registration.target.imageDigest, label: "Standard" },
      [variant.id]: { standardProfileId: base.id, digest: customDigest, label: "Team tools" },
    });
    expect((await operations.listRunnerProfiles("other")).runnerImages).toBeUndefined();
    for (const patch of [{ trusted: false }, { compatible: false }, { imageDigest: authority.runnerArtifact.digest }]) {
      Object.assign(approval, { trusted: true, compatible: true, imageDigest: customDigest }, patch);
      expect((await list()).runnerProfiles.map((profile) => profile.id)).toEqual([base.id]);
      await expect(catalog.runnerExecutors.get("custom.docker")!.connectionTarget!(variant, workspaceId))
        .rejects.toThrow("unavailable");
    }
  } finally { await client.close(); }
});
