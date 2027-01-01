import { expect, test } from "bun:test";
import { acquireControlD1MaintenanceFence, releaseControlD1MaintenanceFence } from "../../../worker/src/d1_schema_maintenance.ts";
import { SqliteFakeD1 } from "../../helpers/deploy-control/sqlite_fake_d1.ts";
import {
  fakeProviderVault, fixtureExecutionEvidence, FIXTURE_EXECUTION_EVIDENCE_AUTHORITY as authority, seedCapsuleModel,
} from "../../helpers/deploy-control/model_fixture.ts";
import { D1AppOwnershipStore } from "../../../core/domains/app-ownership/store.ts";
import { customerExecutorPin } from "../../../core/domains/deploy-control/connection_runner.ts";
import { ObjectKeyArtifactReferenceAllocator } from "../../../core/adapters/storage/artifact-references.ts";
import { createDefaultRunnerProfiles, OpenTofuController, RUN_HEARTBEAT_STALE_MS, applyExpectedGuardFromPlanRun } from "../../../core/domains/deploy-control/mod.ts";
import { stableJsonDigest } from "../../../core/shared/runtime/digest.ts";
import { deterministicInitialCapsuleId, deterministicInstallSourceId } from "../../../core/domains/install-plans/source-reservation.ts";
import { createCloudflareD1OpenTofuControlStore, ensureD1OpenTofuLedgerSchema } from "../../../worker/src/d1_opentofu_store.ts";
import { claimD1ConnectionLaunch, unlaunchedMutationRefusal, proposeD1CustomerRunner, d1ConnectionRunnerComposition, resolveD1RunnerExecutors, type D1RunnerRegistration } from "../../../worker/src/d1_connection_runner.ts";
import { createD1CustomerRunnerRegistrationPort, withD1CustomerRunnerEnrollment } from "../../../worker/src/d1_customer_runner_registrations.ts";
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

test("a precomposed customer executor activates through exact D1 enrollment", async () => {
  const { db, store, capsule, launches, registration, profileId } = await fixture();
  const imagePolicy = { standardExecutorId: target.executorId, standardImageDigest: target.imageDigest,
    label: "Customer cloud", verify: async () => ({ imageDigest: target.imageDigest, trusted: true, compatible: true }) };
  const hostOption = { hostOptionId: profileId, destinationLabel: "My cloud", target,
    profileId, imagePolicy, canRunInWorkspace: registration.host.canRunInWorkspace };
  const gated = withD1CustomerRunnerEnrollment(db, hostOption, { ...registration,
    host: { ...registration.host, imagePolicy,
      launchVerifier: { profileId, imageDigest: target.imageDigest, verify: async () => true } } });
  const composed = await d1ConnectionRunnerComposition(db, [gated]);
  const runner = composed.executors!.get(target.executorId)!;
  const profile = composed.profiles[0]!;
  expect(customerExecutorPin(runner, profile)).toBe(target.imageDigest);
  await expect(runner.connectionTarget!(profile, workspaceId)).rejects.toThrow("unavailable");
  const gatedController = new OpenTofuController({ store,
    appOwnership: new D1AppOwnershipStore(db, store), runnerProfiles: [...createDefaultRunnerProfiles(1), profile],
    runnerExecutors: composed.executors, artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    vault: fakeProviderVault() as never, executionEvidenceAuthority: authority, enqueueRun: async () => {} });
  expect((await gatedController.listRunnerProfiles(ownerAccountId)).runnerConnectionNames).toBeUndefined();
  const port = createD1CustomerRunnerRegistrationPort(db, [hostOption]);
  const option = (await port.list(ownerAccountId, workspaceId)).options[0]!;
  const enrolled = await port.register({ subject: ownerAccountId, connectionId: connection.id,
    hostOptionId: profileId, expectedConnectionRevision: option.expectedConnectionRevision,
    workspaceId, acceptedCustomerComputeCost: true });
  expect(await runner.connectionTarget!(profile, workspaceId)).toBe(connection.displayName);
  expect((await gatedController.listRunnerProfiles(ownerAccountId)).runnerConnectionNames).toEqual({
    [profileId]: connection.displayName });
  const first = await gatedController.createCapsulePlan(capsule.id, { actor: ownerAccountId });
  expect((await gatedController.runQueuedPlan(first.planRun.id))?.status).toBe("failed");
  expect(launches).toEqual([first.planRun.id]);
  expect(await port.remove({ subject: ownerAccountId, id: enrolled.registration.id, expectedRevision: 1 })).toBe(true);
  await expect(runner.connectionTarget!(profile, workspaceId)).rejects.toThrow("unavailable");
  expect((await gatedController.listRunnerProfiles(ownerAccountId)).runnerConnectionNames).toBeUndefined();
});

test("a warm isolate activates its pinned dormant executor after the customer adds a Connection", async () => {
  const { db, store, registration, profileId } = await fixture();
  await store.deleteConnection(connection.id);
  const imagePolicy = { standardExecutorId: target.executorId, standardImageDigest: target.imageDigest,
    label: "Customer cloud", verify: async () => ({ imageDigest: target.imageDigest, trusted: true, compatible: true }) };
  const hostOption = { hostOptionId: profileId, destinationLabel: "My cloud", target,
    profileId, imagePolicy, canRunInWorkspace: registration.host.canRunInWorkspace };
  const gated = withD1CustomerRunnerEnrollment(db, hostOption, { ...registration,
    host: { ...registration.host, imagePolicy,
      launchVerifier: { profileId, imageDigest: target.imageDigest, verify: async () => true } } });
  const composed = await d1ConnectionRunnerComposition(db, [gated]);
  expect(composed.profiles[0]?.id).toBe(profileId);
  const runner = composed.executors!.get(target.executorId)!;
  expect(customerExecutorPin(runner, composed.profiles[0]!)).toBe(target.imageDigest);
  await expect(runner.connectionTarget!(composed.profiles[0]!, workspaceId)).rejects.toThrow("unavailable");
  await store.putConnection(connection);
  const port = createD1CustomerRunnerRegistrationPort(db, [hostOption]);
  const option = (await port.list(ownerAccountId, workspaceId)).options[0]!;
  await port.register({ subject: ownerAccountId, connectionId: connection.id,
    hostOptionId: profileId, expectedConnectionRevision: option.expectedConnectionRevision,
    workspaceId, acceptedCustomerComputeCost: true });
  expect(await runner.connectionTarget!(composed.profiles[0]!, workspaceId)).toBe(connection.displayName);
  await store.putConnection({ ...connection, updatedAt: "2026-12-18T00:00:00Z" });
  await expect(runner.connectionTarget!(composed.profiles[0]!, workspaceId)).rejects.toThrow("unavailable");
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
    const refusal = await claimD1ConnectionLaunch(db, input, control, { ...approval(), spendingApproved: false })
      .then(() => undefined, (error: unknown) => error);
    const classify = (lease = "live") => unlaunchedMutationRefusal(db, input,
      { runLease: { runId: "r", leaseToken: lease } }, refusal);
    // No claim under the live lease proves that nothing reached the provider.
    expect(await classify()).toMatchObject({ reason: "runner_mutation_not_dispatched" });
    expect(await classify("old")).toBe(refusal);
    expect(await unlaunchedMutationRefusal(db, { ...input, phase: "plan" }, control, refusal)).toBe(refusal);
    const other = new Error("lost");
    expect(await unlaunchedMutationRefusal(db, input, control, other)).toBe(other);
    const results = await Promise.allSettled([claim(), claim()]);
    const winners = results.filter(r => r.status === "fulfilled");
    expect(winners).toHaveLength(1);
    const recheck = winners[0]!.value;
    // A redelivered Run may already have sent its work.
    expect(await classify()).toBe(refusal);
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

test("pre-app SourceSync consumes one customer connection approval without a Capsule", async () => {
  const { db, profileId } = await fixture();
  const planId = "gip_source_customer_12345678";
  const sourceId = deterministicInstallSourceId(planId);
  const ownerCapsuleId = deterministicInitialCapsuleId(planId);
  const runId = "sync_customer_1";
  const url = "https://example.test/team/app.git";
  const source = { id: sourceId, workspaceId, ownerCapsuleId,
    createdByInstallPlanId: planId, name: "App", url, defaultRef: "main",
    defaultPath: ".", status: "active", autoSync: false,
    createdAt: time, updatedAt: time };
  const plan = { id: planId, workspaceId, actorSubject: ownerAccountId,
    createdBy: ownerAccountId, operation: "install", mode: "attempt",
    phase: "syncing_source", generation: 1, updatedAt: time,
    sourceId, source: { name: "App", url, ref: "main", path: "." },
    options: { runnerProfileId: profileId },
    expiresAt: new Date(Date.now() + 120_000).toISOString() };
  const run = { id: runId, kind: "source_sync", status: "running", workspaceId,
    sourceId, runnerProfileId: profileId, actorAccountId: ownerAccountId,
    url, ref: "main", path: ".", archiveRef: "sources/customer/archive",
    createdAt: time, updatedAt: time };
  await db.prepare(`insert into sources(id,space_id,status,record_json,created_at,updated_at)
    values (?,?,?,?,?,?)`).bind(sourceId, workspaceId, "active", JSON.stringify(source), time, time).run();
  await db.prepare(`insert into git_install_plans
    (id,workspace_id,actor_subject,idempotency_key_hash,request_digest,phase,generation,record_json,created_at,updated_at)
    values (?,?,?,?,?,?,?,?,?,?)`).bind(planId, workspaceId, ownerAccountId,
      "hash", "digest", "syncing_source", 1,
      // A retained D1 record may encode the integral generation as a JSON real.
      JSON.stringify(plan).replace('"generation":1', '"generation":1.0'), time, time).run();
  await db.prepare(`insert into runs(id,source_id,space_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(runId, sourceId, workspaceId, "source_sync",
      "running", "lease_sync", Date.now(), JSON.stringify(run)).run();
  const invocation = { ...target, phase: "source_sync" as const, sourceId,
    sourceUrl: url, sourceRef: "main", sourcePath: ".",
    sourceArchiveRef: "sources/customer/archive",
    capsuleId: ownerCapsuleId, planRunId: runId, runId, requestedBy: ownerAccountId,
    profileId, connectionRevision: await stableJsonDigest(connection) };
  const control = { runLease: { runId, leaseToken: "lease_sync" } };
  for (const change of [
    { sourceId: "other" }, { capsuleId: "cap_other" }, { profileId: "other" },
    { requestedBy: "other" }, { connectionRevision: "changed" },
    { sourceUrl: "https://example.test/other.git" }, { sourceRef: "other" },
    { sourcePath: "subtree" }, { sourceArchiveRef: "sources/other/archive" },
    { computeProvider: "operator" as const },
  ]) {
    await expect(claimD1ConnectionLaunch(db, { ...invocation, ...change }, control, approval()))
      .rejects.toThrow("not admitted");
  }
  await expect(claimD1ConnectionLaunch(db, invocation,
    { runLease: { runId, leaseToken: "stale" } }, approval()))
    .rejects.toThrow("not admitted");
  await expect(claimD1ConnectionLaunch(db, invocation, control,
    { ...approval(), spendingApproved: false }))
    .rejects.toThrow("not admitted");
  const attempts = await Promise.allSettled([
    claimD1ConnectionLaunch(db, invocation, control, approval()),
    claimD1ConnectionLaunch(db, invocation, control, approval()),
  ]);
  const winners = attempts.filter((attempt): attempt is PromiseFulfilledResult<() => Promise<void>> =>
    attempt.status === "fulfilled");
  expect(winners).toHaveLength(1);
  const check = winners[0]!.value;
  await check();
  await expect(claimD1ConnectionLaunch(db, invocation, control, approval()))
    .rejects.toThrow("not admitted");
  expect((await db.prepare("select run_id from connection_runner_launches").all()).results)
    .toEqual([{ run_id: runId }]);
  // The dashboard reconciles while the task host is starting. The coordinator
  // first claims a new generation, then records this exact run and refreshes idle expiry.
  const updatedAt = new Date().toISOString();
  const observed = { ...plan, generation: 2, updatedAt, sourceSyncRunId: runId,
    expiresAt: new Date(Date.parse(updatedAt) + 86_400_000).toISOString() };
  const update = async (record: unknown) => {
    await db.prepare("update git_install_plans set record_json=?,generation=2,updated_at=? where id=?")
      .bind(JSON.stringify(record), updatedAt, planId).run();
  };
  await update({ ...plan, generation: 2, updatedAt });
  await check();
  await update(observed);
  await check();
  // A poll that could not confirm its step stores only a note.
  const diagnostic = { code: "install_plan_reconcile_retryable", message: "Reconcile again." };
  await update({ ...observed, diagnostic });
  await check();
  for (const change of [
    { diagnostic, sourceId: "changed" },
    { sourceSyncRunId: "other" }, { sourceSyncRunId: null }, { generation: 1 },
    { customerPreparationConsent: { registrationId: "new" } }, { sourceId: "changed" },
    { options: { runnerProfileId: "other" } }, { expiresAt: time },
    { expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString() },
    { updatedAt: time }, { generation: 3 }, { generation: 1.5 },
    { source: { ...plan.source, authConnectionId: "other" } },
  ]) {
    await update({ ...observed, ...change });
    await expect(check()).rejects.toThrow("not admitted");
  }
  await update(observed);
  await check();
  // Multiple reconciliations can overlap a single cold start. The next
  // lease has today's updatedAt and the previous completed poll's expiry.
  const later = new Date(Date.parse(updatedAt) + 2_000).toISOString();
  const held = { ...observed, generation: 3, updatedAt: later };
  const setLease = async (record: typeof held, token: string | null, end: string | null) => {
    await db.prepare(`update git_install_plans set record_json=?, generation=3, updated_at=?,
      reconcile_lease_token=?, reconcile_lease_expires_at=? where id=?`)
      .bind(JSON.stringify(record), later, token, end, planId).run();
  };
  const end = new Date(Date.parse(later) + 30_000).toISOString();
  await setLease(held, "lease_next", end);
  await check();
  for (const change of [
    { ...held, sourceSyncRunId: "someone-else" },
    { ...held, expiresAt: new Date(Date.parse(later) + 86_401_000).toISOString() },
    { ...held, source: { ...held.source, path: "another" } },
  ]) {
    await setLease(change, "lease_next", end);
    await expect(check()).rejects.toThrow("not admitted");
  }
  await setLease(held, null, null);
  await expect(check()).rejects.toThrow("not admitted");
  await setLease({ ...held, expiresAt: new Date(Date.parse(later) + 86_400_000).toISOString() }, null, null);
  await check();
  await db.prepare("update connections set status='revoked' where id=?").bind(connection.id).run();
  await expect(check()).rejects.toThrow("not admitted");
  await db.prepare("update connections set status='verified' where id=?").bind(connection.id).run();
  await db.prepare("update git_install_plans set phase='failed' where id=?").bind(planId).run();
  await expect(check()).rejects.toThrow("not admitted");
  await db.prepare("update git_install_plans set phase='syncing_source' where id=?").bind(planId).run();
  await db.prepare("update sources set status='disabled' where id=?").bind(sourceId).run();
  await expect(check()).rejects.toThrow("not admitted");
});

// Epoch 0 is every app that has never been transferred.
for (const ownershipEpoch of [0, 1]) test(`app-owned SourceSync claim fences live owner and management epochs from ownership epoch ${ownershipEpoch}`, async () => {
  const { db, capsule, profileId } = await fixture();
  const sourceId = "src_owned_connection";
  const runId = "sync_owned_connection";
  const url = "https://example.test/team/owned.git";
  const source = { id: sourceId, workspaceId, ownerCapsuleId: capsule.id,
    name: "Owned", url, defaultRef: "main", defaultPath: ".",
    status: "active", autoSync: false, createdAt: time, updatedAt: time };
  await db.prepare(`insert into sources(id,space_id,status,record_json,created_at,updated_at)
    values (?,?,?,?,?,?)`).bind(sourceId, workspaceId, "active", JSON.stringify(source), time, time).run();
  await db.prepare("update capsules set source_id=?, ownership_epoch=? where id=?")
    .bind(sourceId, ownershipEpoch, capsule.id).run();
  await db.prepare("update capsules set management_epoch=0 where id=?").bind(capsule.id).run();
  const run = { id: runId, kind: "source_sync", status: "running", workspaceId,
    sourceId, runnerProfileId: profileId, actorAccountId: ownerAccountId,
    ownershipEpoch, appManagementEpoch: 0, url, ref: "main", path: ".",
    archiveRef: "sources/owned/archive", createdAt: time, updatedAt: time };
  await db.prepare(`insert into runs(id,source_id,space_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(runId, sourceId, workspaceId,
      "source_sync", "running", "lease_owned", Date.now(), JSON.stringify(run)).run();
  const invocation = { ...target, phase: "source_sync" as const,
    sourceUrl: url, sourceRef: "main", sourcePath: ".",
    sourceArchiveRef: "sources/owned/archive",
    sourceId, capsuleId: capsule.id, planRunId: runId, runId,
    requestedBy: ownerAccountId, profileId, ownershipEpoch, appManagementEpoch: 0,
    connectionRevision: await stableJsonDigest(connection) };
  const control = { runLease: { runId, leaseToken: "lease_owned" } };
  const check = await claimD1ConnectionLaunch(db, invocation, control, approval());
  await check();
  await db.prepare("update capsules set management_epoch=1 where id=?").bind(capsule.id).run();
  await expect(check()).rejects.toThrow("not admitted");
});

test("pre-app compatibility claim pins the physical lease, policy, archive and live installer", async () => {
  const { db, profileId } = await fixture();
  const planId = "gip_0123456789abcdef";
  const sourceId = deterministicInstallSourceId(planId);
  const capsuleId = deterministicInitialCapsuleId(planId);
  const runId = "ccr_customer_1";
  const snapshotId = "snap_customer_1";
  const archiveRef = "sources/customer/compat.tar.zst";
  const archiveDigest = "sha256:" + "c".repeat(64);
  const source = { id: sourceId, workspaceId, ownerCapsuleId: capsuleId,
    createdByInstallPlanId: planId, status: "active", url: "https://example.test/app.git" };
  const snapshot = { id: snapshotId, sourceId, workspaceId, archiveRef, archiveDigest };
  const plan = { id: planId, workspaceId, actorSubject: ownerAccountId, createdBy: ownerAccountId,
    operation: "install", mode: "attempt", phase: "compiling_install", sourceId,
    generation: 1, updatedAt: time, sourceSnapshotId: snapshotId,
    options: { runnerProfileId: profileId }, expiresAt: new Date(Date.now() + 120_000).toISOString() };
  const run = { id: runId, type: "compatibility_check", status: "running", workspaceId,
    sourceId, sourceSnapshotId: snapshotId, runnerProfileId: profileId,
    actorAccountId: ownerAccountId, ownerCapsuleId: capsuleId, sourceArchiveRef: archiveRef,
    installPlanId: planId, modulePath: "infra", requireProviderMirror: true,
    createdBy: `git-install-plan:${planId}:${runId.slice(4)}`,
    allowedProviders: ["registry.terraform.io/hashicorp/random"] };
  await db.prepare(`insert into sources(id,space_id,status,record_json,created_at,updated_at)
    values (?,?,?,?,?,?)`).bind(sourceId, workspaceId, "active", JSON.stringify(source), time, time).run();
  await db.prepare(`insert into source_snapshots(id,source_id,record_json,fetched_at)
    values (?,?,?,?)`).bind(snapshotId, sourceId, JSON.stringify(snapshot), time).run();
  await db.prepare(`insert into git_install_plans
    (id,workspace_id,actor_subject,idempotency_key_hash,request_digest,phase,generation,record_json,created_at,updated_at)
    values (?,?,?,?,?,?,?,?,?,?)`).bind(planId, workspaceId, ownerAccountId, "hash", "digest",
      "compiling_install", 1, JSON.stringify(plan), time, time).run();
  await db.prepare(`insert into runs(id,source_id,space_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?)`).bind(runId, sourceId, workspaceId, "compatibility_check",
      "running", "lease_compat", Date.now(), JSON.stringify(run)).run();
  const invocation = { ...target, phase: "compatibility_check" as const,
    sourceId, sourceSnapshotId: snapshotId, sourceArchiveRef: archiveRef,
    sourceArchiveDigest: archiveDigest, capsuleId, planRunId: runId, runId,
    modulePath: "infra", requireProviderMirror: true,
    allowedProviders: ["registry.terraform.io/hashicorp/random"], installPlanId: planId,
    requestedBy: ownerAccountId, profileId, connectionRevision: await stableJsonDigest(connection) };
  const control = { runLease: { runId, leaseToken: "lease_compat" } };
  for (const change of [
    { sourceId: "other" }, { sourceSnapshotId: "other" }, { sourceArchiveRef: "other" },
    { sourceArchiveDigest: "other" }, { modulePath: "other" },
    { requireProviderMirror: false }, { allowedProviders: [] },
    { installPlanId: "other" }, { profileId: "other" },
  ]) {
    await expect(claimD1ConnectionLaunch(db, { ...invocation, ...change }, control, approval()))
      .rejects.toThrow("not admitted");
  }
  await expect(claimD1ConnectionLaunch(db, invocation,
    { runLease: { runId, leaseToken: "stale" } }, approval())).rejects.toThrow("not admitted");
  const check = await claimD1ConnectionLaunch(db, invocation, control, approval());
  await check();
  await expect(claimD1ConnectionLaunch(db, invocation, control, approval()))
    .rejects.toThrow("not admitted");
  const updatedAt = new Date().toISOString();
  const observed = { ...plan, generation: 2, updatedAt,
    expiresAt: new Date(Date.parse(updatedAt) + 86_400_000).toISOString() };
  await db.prepare("update git_install_plans set generation=2,updated_at=?,record_json=? where id=?")
    .bind(updatedAt, JSON.stringify(observed), planId).run();
  await check();
  for (const change of [{ sourceSnapshotId: "snap_replaced" }, { sourceSyncRunId: "other" },
    { compatibilityCheckRunId: "other" }, { options: { runnerProfileId: "other" } }]) {
    await db.prepare("update git_install_plans set record_json=? where id=?")
      .bind(JSON.stringify({ ...observed, ...change }), planId).run();
    await expect(check()).rejects.toThrow("not admitted");
  }
  await db.prepare("update git_install_plans set record_json=? where id=?")
    .bind(JSON.stringify({ ...plan, sourceSnapshotId: "snap_replaced" }), planId).run();
  await expect(check()).rejects.toThrow("not admitted");
  await db.prepare("update git_install_plans set phase='failed' where id=?").bind(planId).run();
  await expect(check()).rejects.toThrow("not admitted");
});

// Epoch 0 is every app that has never been transferred.
for (const ownershipEpoch of [0, 1]) test(`app-owned compatibility claim fences the current ownership epochs from ownership epoch ${ownershipEpoch}`, async () => {
  const { db, capsule, profileId } = await fixture();
  const sourceId = "src_compat_owned", snapshotId = "snap_compat_owned", runId = "ccr_owned";
  const archiveRef = "apps/owned/source.tar.zst", archiveDigest = "sha256:" + "d".repeat(64);
  const source = { id: sourceId, workspaceId, ownerCapsuleId: capsule.id, status: "active" };
  const snapshot = { id: snapshotId, sourceId, workspaceId, archiveRef, archiveDigest };
  const run = { id: runId, type: "compatibility_check", status: "running", workspaceId,
    sourceId, capsuleId: capsule.id, sourceSnapshotId: snapshotId, runnerProfileId: profileId,
    actorAccountId: ownerAccountId, ownerCapsuleId: capsule.id, sourceArchiveRef: archiveRef,
    ownershipEpoch, appManagementEpoch: 1, modulePath: ".", requireProviderMirror: false };
  await db.prepare(`insert into sources(id,space_id,status,record_json,created_at,updated_at)
    values (?,?,?,?,?,?)`).bind(sourceId, workspaceId, "active", JSON.stringify(source), time, time).run();
  await db.prepare(`insert into source_snapshots(id,source_id,record_json,fetched_at)
    values (?,?,?,?)`).bind(snapshotId, sourceId, JSON.stringify(snapshot), time).run();
  await db.prepare("update capsules set source_id=?, ownership_epoch=? where id=?")
    .bind(sourceId, ownershipEpoch, capsule.id).run();
  await db.prepare(`insert into runs(id,source_id,space_id,installation_id,type,status,lease_token,heartbeat_at,run_json)
    values (?,?,?,?,?,?,?,?,?)`).bind(runId, sourceId, workspaceId, capsule.id,
      "compatibility_check", "running", "lease_owned_compat", Date.now(), JSON.stringify(run)).run();
  const invocation = { ...target, phase: "compatibility_check" as const, sourceId,
    sourceSnapshotId: snapshotId, sourceArchiveRef: archiveRef, sourceArchiveDigest: archiveDigest,
    capsuleId: capsule.id, planRunId: runId, runId, requestedBy: ownerAccountId, profileId,
    ownershipEpoch, appManagementEpoch: 1, modulePath: ".", requireProviderMirror: false,
    connectionRevision: await stableJsonDigest(connection) };
  const control = { runLease: { runId, leaseToken: "lease_owned_compat" } };
  const check = await claimD1ConnectionLaunch(db, invocation, control, approval());
  await check();
  await db.prepare("update capsules set management_epoch=2 where id=?").bind(capsule.id).run();
  await expect(check()).rejects.toThrow("not admitted");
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

test("a restarted RunOwner settles a claimed connection Apply once and never launches on a missing receipt", async () => {
  const { bindRunOwnerDispatch } = await import("../../../worker/src/committed_apply_recovery.ts");
  const { connectionReceiptProbe, registerConnectionReader } = await import("../../../worker/src/connection_recovery.ts");
  const { committedApplyReceiptProbeCommand } = await import("../../../core/domains/deploy-control/committed_apply_receipt.ts");
  let launches = 0, reads = 0, inspections = 0;
  const digest = `sha256:${"6".repeat(64)}` as const;
  const f = await fixture(() => async (input, _control, dispatch) => {
    launches++;
    if (input.phase !== "plan") throw Error("unexpected mutation");
    return dispatch({
      async plan() { return { planDigest: digest, planArtifact: { kind: "runner-local", ref: "opaque", digest }, providerLockArtifact: null }; },
      async apply() { throw Error("not available"); },
    }, { runId: input.runId, profileId: input.profileId, imageDigest: input.imageDigest, isolation: "single-run" });
  });
  const actor = { actor: ownerAccountId };
  const { planRun } = await f.controller.createCapsulePlan(f.capsule.id, actor);
  const plan = await f.controller.runQueuedPlan(planRun.id);
  expect(plan.status).toBe("succeeded");
  const { applyRun } = await f.controller.createApplyRun({ planRunId: plan.id, expected: applyExpectedGuardFromPlanRun(plan) }, actor);
  const runId = applyRun.id;
  const run = { ...applyRun, status: "running" as const, startedAt: Date.now() - RUN_HEARTBEAT_STALE_MS - 10, heartbeatAt: Date.now() };
  await f.store.putApplyRun(run);
  await f.db.prepare("update runs set lease_token='original' where id=?").bind(runId).run();
  const input = { ...target, phase: "apply" as const, planRunId: plan.id, runId, requestedBy: ownerAccountId,
    capsuleId: f.capsule.id, profileId: f.profileId, connectionRevision: await stableJsonDigest(connection) };
  await claimD1ConnectionLaunch(f.db, input, { runLease: {runId, leaseToken:"original"} }, { ...approval(), approvalId: "second" });
  await f.store.putApplyRun({ ...run, heartbeatAt: run.startedAt });
  let state: "completed" | "ordinary" | "dispatch_uncertain" = "ordinary";
  const profile = f.options.runnerProfiles!.find(row => row.id === f.profileId)!;
  registerConnectionReader(f.registration.host.withIsolatedRunner, async id => committedApplyReceiptProbeCommand({
    runner: { plan: async () => { throw Error(); }, apply: async () => { throw Error(); } },
    runId: id,
    async inspect() { inspections++; return state; },
    async read({ rawOutputRef }) {
      reads++;
      const commit = {
        stateVersionId: `state_${(await stableJsonDigest({ kind: "takosumi.state-version-id@v1", applyRunId: id })).slice(7)}`,
        outputId: `out_${(await stableJsonDigest({ kind: "takosumi.output-id@v1", applyRunId: id })).slice(7)}`,
      };
      const executionEvidence = fixtureExecutionEvidence({ applyRun: run, planRun: plan, planArtifact: plan.planArtifact!,
        runnerProfile: profile, executionEvidenceAuthority: authority, executionEvidenceCommit: commit }, "apply");
      return { admittedExecutionAuthority: authority, result: { stateDigest: digest, rawOutputRef, outputs: {}, executionEvidence } };
    },
  }));
  const executors = await resolveD1RunnerExecutors(f.db, f.options);
  const controller = new OpenTofuController({ store: f.store, appOwnership: new D1AppOwnershipStore(f.db, f.store),
    runnerProfiles: f.options.runnerProfiles, runnerExecutors: executors, artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    vault: fakeProviderVault() as never, executionEvidenceAuthority: authority, enqueueRun: async () => {} });
  const dispatch = bindRunOwnerDispatch({ operations: controller }, {
    committedApplyReceiptProbe() { throw Error("wrong Runner"); },
  }, (id, workspace) => connectionReceiptProbe(f.db, executors, id, workspace));
  const resume = () => dispatch({ action: "apply", runId, workspaceId });
  await expect(connectionReceiptProbe(f.db, executors, runId, "other")).rejects.toThrow("scope");
  expect(await connectionReceiptProbe(f.db, new Map(), runId, workspaceId)).toBe("hold");
  const original = await f.db.prepare("select invocation_digest from connection_runner_launches where run_id=?")
    .bind(runId).first<{ invocation_digest: string }>();
  await f.db.prepare("update connection_runner_launches set invocation_digest='changed' where run_id=?").bind(runId).run();
  await resume();
  expect([inspections, reads]).toEqual([0, 0]);
  await f.db.prepare("update connection_runner_launches set invocation_digest=? where run_id=?")
    .bind(original!.invocation_digest, runId).run();
  await resume();
  state = "dispatch_uncertain";
  await resume();
  expect((await f.store.getApplyRun(runId))?.status).toBe("running");
  expect([launches, inspections, reads]).toEqual([1,2,0]);
  state = "completed";
  await resume();
  expect((await f.store.getApplyRun(runId))?.status).toBe("succeeded");
  expect((await f.store.getCapsule(f.capsule.id))?.currentStateGeneration).toBe(1);
  expect([launches, inspections, reads]).toEqual([1,3,1]);
});

test("a private customer enrollment reuses a deployment connection without changing its capabilities", async () => {
  const { db, store, registration } = await fixture();
  const deployment = { ...connection, credentialVerification: {
    ...connection.credentialVerification, capabilities: ["cloudflare.account-workers-subdomain.v1"],
  } };
  await store.putConnection(deployment);
  const profileId = "oci-" + (await stableJsonDigest({ ...target, revision: await stableJsonDigest(deployment) })).slice(7);
  let checks = 0;
  let active = true;
  const host = {
    ...registration.host,
    imagePolicy: { standardExecutorId: target.executorId, standardImageDigest: target.imageDigest, label: "Docker",
      verify: async () => ({ imageDigest: target.imageDigest, trusted: true, compatible: true }) },
    launchVerifier: { profileId, imageDigest: target.imageDigest, async verify() { checks++; return active; } },
  };
  const enrolled = { ...registration, host };
  for (const candidate of [registration, { ...enrolled, target: { ...target, computeProvider: "operator" as const } },
    { ...enrolled, host: { ...host, imagePolicy: undefined } }]) {
    expect((await d1ConnectionRunnerComposition(db, [candidate])).profiles).toHaveLength(0);
  }
  const catalog = await d1ConnectionRunnerComposition(db, [enrolled]);
  const profile = catalog.profiles[0]!;
  expect(profile.id).toBe(profileId);
  expect(checks).toBe(0);
  const runner = catalog.executors!.get(target.executorId)!;
  const release = { ...authority, executorArtifact: { ...authority.executorArtifact, digest: "sha256:" + "d".repeat(64) } };
  const controllerFor = (executor: typeof runner) => new OpenTofuController({
    store, runnerProfiles: [...createDefaultRunnerProfiles(1), profile],
    runnerExecutors: new Map([[target.executorId, executor]]), executionEvidenceAuthority: release,
    vault: fakeProviderVault() as never, artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
  });
  expect(() => controllerFor({ ...runner })).toThrow("conflicts with controller authority");
  const controller = controllerFor(runner);
  expect((await controller.listRunnerProfiles("another")).runnerConnectionNames).toBeUndefined();
  expect(checks).toBe(0);
  expect((await controller.listRunnerProfiles(ownerAccountId)).runnerConnectionNames).toEqual({ [profile.id]: connection.displayName });
  active = false;
  await expect(runner.connectionTarget!(profile, workspaceId)).rejects.toThrow("unavailable");
  expect(checks).toBe(2);
  expect((await store.getConnection(connection.id))?.credentialVerification).toEqual(deployment.credentialVerification);
  await store.putConnection({ ...deployment, updatedAt: "2026-12-20T00:00:00Z" });
  expect((await d1ConnectionRunnerComposition(db, [enrolled])).profiles).toHaveLength(0);
  expect(checks).toBe(2);
});

test("a private launch verification rejects an old response or a different image", async () => {
  const { enrolledRemoteConnection } = await import("../../../worker/src/remote_connection_runner.ts");
  const profileId = "oci-" + "a".repeat(64);
  const imageDigest = target.imageDigest;
  let previous: unknown;
  let mode = "fresh";
  const { launchVerifier } = enrolledRemoteConnection({} as CloudflareWorkerEnv, {
    origin: "https://runner.invalid", profileId, imageDigest,
    contextForRun: async () => { throw Error("no task"); },
    client: { async fetch(request) {
      expect(request.redirect).toBe("manual");
      expect(request.url).toBe("https://runner.invalid/v1/tasks/" + profileId.slice(4) + "/verify");
      if (mode === "redirect") {
        return new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } });
      }
      const { nonce } = await request.json() as { nonce: string };
      const proof = { nonce, capability: "runner.oci.launch", profileId, imageDigest };
      const reply = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
      if (mode === "replay") return reply(previous);
      previous = proof;
      return reply(mode === "other" ? { ...proof, imageDigest: "other" } : proof);
    } },
  });
  expect(await launchVerifier.verify()).toBe(true);
  mode = "replay";
  expect(await launchVerifier.verify()).toBe(false);
  mode = "other";
  expect(await launchVerifier.verify()).toBe(false);
  mode = "redirect";
  expect(await launchVerifier.verify()).toBe(false);
});

test("prepare an ordinary connection once, then bind the reviewed proposal in API and RunOwner", async () => {
  const { customerRunnerComposition } = await import("../../../worker/src/customer_runner_registration.ts");
  const { db, store, registration } = await fixture();
  const deployment = { ...connection, credentialVerification: { ...connection.credentialVerification,
    capabilities: ["cloudflare.account-workers-subdomain.v1"] } };
  await store.putConnection(deployment);
  const policy = {
    canRunInWorkspace: registration.host.canRunInWorkspace,
    imagePolicy: { standardExecutorId: target.executorId, standardImageDigest: target.imageDigest, label: "Docker",
      verify: async () => ({ imageDigest: target.imageDigest, trusted: true, compatible: true }) },
  };
  const approved = await proposeD1CustomerRunner(db, target, policy);
  expect(approved).toEqual({ target, profileId: "oci-" + (await stableJsonDigest({
    ...target, revision: await stableJsonDigest(deployment),
  })).slice(7) });
  expect(Object.isFrozen(approved.target)).toBe(true);
  await expect(proposeD1CustomerRunner(db, target, { ...policy, canRunInWorkspace: async () => false })).rejects.toThrow("unavailable");
  await expect(proposeD1CustomerRunner(db, { ...target, computeProvider: "operator" }, policy)).rejects.toThrow("unavailable");
  await expect(proposeD1CustomerRunner(db, target, { ...policy, imagePolicy: { ...policy.imagePolicy,
    verify: async () => ({ imageDigest: target.imageDigest, trusted: false, compatible: true }) } })).rejects.toThrow("unavailable");
  let probes = 0;
  const record = {
    ...policy, approved, profile: createDefaultRunnerProfiles(1)[0]!, authorize: registration.host.authorize,
    remote: { origin: "https://runner.invalid", contextForRun: async () => { throw Error("no launch"); },
      client: { async fetch(request: Request) {
        probes++;
        const { nonce } = await request.json() as { nonce: string };
        return new Response(JSON.stringify({ nonce, profileId: approved.profileId,
          imageDigest: target.imageDigest, capability: "runner.oci.launch" }), { headers: { "content-type": "application/json" } });
      } } },
  };
  const env = {
    TAKOSUMI_CONTROLLER_ARTIFACT_DIGEST: authority.controllerArtifact.digest,
    TAKOSUMI_RUNNER_ARTIFACT_DIGEST: authority.runnerArtifact.digest,
    TAKOSUMI_EXECUTOR_ARTIFACT_DIGEST: "sha256:" + "f".repeat(64),
    TAKOSUMI_ENABLED_RUNNER_PROFILES: "opentofu-default," + approved.profileId,
  } as CloudflareWorkerEnv;
  expect(() => customerRunnerComposition({} as CloudflareWorkerEnv, [record])).toThrow("release pins");
  expect(() => customerRunnerComposition(env, [record, record])).toThrow("registration");
  const compose = () => deployControlServiceOptions({
    ...env, TAKOSUMI_RUNNER_HOST_COMPOSITION: customerRunnerComposition(env, [record]),
  });
  const api = compose(), owner = compose();
  expect(api.runnerProfiles[1]).toEqual(owner.runnerProfiles[1]);
  expect(api.runnerProfiles[1]?.executionEvidenceAuthority).toEqual(authority);
  const runners = await resolveD1RunnerExecutors(db, api);
  expect(probes).toBe(0);
  expect(await runners.get(target.executorId)!.connectionTarget!(api.runnerProfiles[1]!, workspaceId)).toBe(connection.displayName);
  expect(probes).toBe(1);
  await store.putConnection({ ...deployment, updatedAt: "2026-12-21T00:00:00Z" });
  expect((await resolveD1RunnerExecutors(db, owner)).size).toBe(0);
  expect((await proposeD1CustomerRunner(db, target, policy)).profileId).not.toBe(approved.profileId);
  expect(probes).toBe(1);
  expect((await db.prepare("select * from connection_runner_launches").all()).results).toEqual([]);
});

test("hosted customer execution binds receipts to the dispatching RunOwner across restarts", async () => {
  const { composeTakoserverHostedWorkerEnv, OpenTofuRunOwnerObject } =
    await import("../../../deploy/platform/takoserver_hosted_worker.ts");
  const { runOwnerReceiptContext } = await import("../../../worker/src/run_owner_receipts.ts");
  const { db, registration } = await fixture();
  const policy = {
    canRunInWorkspace: registration.host.canRunInWorkspace,
    imagePolicy: { standardExecutorId: target.executorId, standardImageDigest: target.imageDigest, label: "Docker",
      verify: async () => ({ imageDigest: target.imageDigest, trusted: true, compatible: true }) },
  };
  const approved = await proposeD1CustomerRunner(db, target, policy);
  let approvals = 0;
  const raw = {
    TAKOSUMI_CONTROLLER_ARTIFACT_DIGEST: authority.controllerArtifact.digest,
    TAKOSUMI_RUNNER_ARTIFACT_DIGEST: authority.runnerArtifact.digest,
    TAKOSUMI_EXECUTOR_ARTIFACT_DIGEST: "sha256:" + "f".repeat(64),
    TAKOSUMI_ENABLED_RUNNER_PROFILES: "opentofu-default," + approved.profileId,
    TAKOSUMI_CUSTOMER_RUNNERS: [{
      ...policy, approved, profile: createDefaultRunnerProfiles(1)[0]!,
      authorize: async () => { approvals++; return approval(); },
      remote: { origin: "https://runner.invalid", client: { async fetch() { throw Error("no launch"); } } },
    }],
  };
  const api = composeTakoserverHostedWorkerEnv(raw as never);
  const values = new Map<string, unknown>();
  const memory = {
    async get<T>(key: string) { return values.get(key) as T | undefined; },
    async put<T>(key: string, value: T) { values.set(key, value); },
    async delete(key: string) { return values.delete(key); },
  };
  const storage = {
    ...memory,
    async transaction<T>(fn: (tx: typeof memory) => Promise<T>): Promise<T> { return fn(memory); },
    async sync() {},
  };
  const owner = () => new OpenTofuRunOwnerObject({ storage }, raw as never);
  const host = (env: CloudflareWorkerEnv) => env.TAKOSUMI_RUNNER_HOST_COMPOSITION!.connectionRunners![0]!.host;
  const input = { ...target, workspaceId, runId: "run_a", requestedBy: ownerAccountId, phase: "apply" as const,
    capsuleId: "cap_a", planRunId: "plan_a", profileId: approved.profileId, connectionRevision: await stableJsonDigest(connection) };
  const instance = owner();
  await expect(host(api).authorize(input, {})).rejects.toThrow("requires a RunOwner");
  await expect(host(instance.env).authorize(input, {})).rejects.toThrow("receipt storage");
  const record = { kind: "takosumi.opentofu-run-owner@v1", workspaceId, runId: input.runId, status: "running" };
  await storage.put("run", record);
  await expect(host(instance.env).authorize({ ...input, runId: "run_b" }, {})).rejects.toThrow("receipt storage");
  await expect(host(instance.env).authorize({ ...input, workspaceId: "other" }, {})).rejects.toThrow("scope");
  expect(approvals).toBe(0);
  await host(instance.env).authorize(input, {});
  expect(approvals).toBe(1);
  const open = () => runOwnerReceiptContext(storage as never, workspaceId, input.runId);
  const first = await open();
  const slot = "runner-mutation-authority";
  await first.storage.put(slot, "committed");
  await first.storage.sync();
  expect(() => first.storage.put("run", "other")).toThrow();
  expect(() => first.storage.setAlarm(0)).toThrow();
  expect(values.get("run")).toEqual(record);
  expect(owner().env).not.toBe(instance.env);
  expect(await (await open()).storage.transaction(tx => tx.get(slot))).toBe("committed");
  expect(composeTakoserverHostedWorkerEnv(raw as never)).toBe(api);
  await expect(host(api).authorize(input, {})).rejects.toThrow("requires a RunOwner");
  await storage.put("run", { ...record, status: "succeeded" });
  await expect(open()).rejects.toThrow("receipt storage");
});
