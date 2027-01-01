import { afterEach, expect, setDefaultTimeout, test } from "bun:test";

import { ACCOUNT_SESSION_COOKIE_NAME } from "../../../../accounts/service/src/account-session.ts";
import type { ControlPlaneOperations } from "../../../../accounts/service/src/control-operations.ts";
import { handleControlRoute } from "../../../../accounts/service/src/control-routes.ts";
import { InMemoryAccountsStore } from "../../../../accounts/service/src/store.ts";
import { createTakosumiService, type TakosumiOperations } from "../../../../core/bootstrap.ts";
import { ObjectKeyArtifactReferenceAllocator } from "../../../../core/adapters/storage/artifact-references.ts";
import { D1AppOwnershipStore } from "../../../../core/domains/app-ownership/store.ts";
import {
  InMemoryOpenTofuControlStore,
  type OpenTofuControlStore,
} from "../../../../core/domains/deploy-control/store.ts";
import { SqlOpenTofuControlStore } from "../../../../core/domains/deploy-control/store_sql.ts";
import type { EnqueueRun, OpenTofuRunner } from "../../../../core/domains/deploy-control/mod.ts";
import { D1GitInstallPlanStore } from "../../../../core/domains/install-plans/d1_store.ts";
import { InMemoryGitInstallPlanStore } from "../../../../core/domains/install-plans/store.ts";
import { createD1InterfaceStores } from "../../../../core/domains/interfaces/d1_stores.ts";
import { createSqlInterfaceStores } from "../../../../core/domains/interfaces/sql_stores.ts";
import {
  createCloudflareD1OpenTofuControlStore,
  ensureD1OpenTofuLedgerSchema,
} from "../../../../worker/src/d1_opentofu_store.ts";
import {
  FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
  fixtureExecutionEvidence,
} from "../../../helpers/deploy-control/model_fixture.ts";
import { PGliteSqlClient } from "../../../helpers/deploy-control/pglite_sql_client.ts";
import { SqliteFakeD1 } from "../../../helpers/deploy-control/sqlite_fake_d1.ts";
import { retryPlanForRun, type RetryPlanApi } from "../../../../dashboard/src/lib/run-retry.ts";

setDefaultTimeout(180_000);

// An app installed at an exact commit owns its Source (TASK-0118). Its Source
// syncs carry the account that asked for them, so a version change must too.
const OWNER = "tsub_owned_revision";
const SESSION = "sess_owned_revision";
const PINNED = "a17e4f883cb90a1b2c3d4e5f60718293a4b5c6d7";
const MAIN_HEAD = "0123456789abcdef0123456789abcdef01234567";
const MOVED_HEAD = "fedcba9876543210fedcba9876543210fedcba98";
const NEXT_HEAD = "d".repeat(40);
const PLAN_DIGEST = `sha256:${"1".repeat(64)}`;
const LOCK_DIGEST = `sha256:${"2".repeat(64)}`;
const STATE_DIGEST = `sha256:${"3".repeat(64)}`;
const BACKENDS = ["memory", "postgres", "d1"] as const;
type Backend = (typeof BACKENDS)[number];

const clients: PGliteSqlClient[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

async function compose(backend: Backend, runner: OpenTofuRunner, enqueueRun?: EnqueueRun): Promise<{
  readonly deployStore: OpenTofuControlStore;
  readonly operations: TakosumiOperations;
}> {
  const common = {
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api" as const,
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuRunner: runner,
    ...(enqueueRun ? { enqueueRun } : {}),
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
  };
  if (backend === "memory") {
    const memory = new InMemoryOpenTofuControlStore();
    const gitInstallPlanStore = new InMemoryGitInstallPlanStore(memory);
    memory.attachGitInstallPlanStore(gitInstallPlanStore);
    const { operations } = await createTakosumiService({
      ...common,
      opentofuControlStore: memory,
      gitInstallPlanStore,
    });
    return { deployStore: memory, operations };
  }
  if (backend === "postgres") {
    const client = await PGliteSqlClient.create();
    clients.push(client);
    const deployStore = new SqlOpenTofuControlStore({ client });
    const { operations } = await createTakosumiService({
      ...common,
      sqlClient: client,
      opentofuControlStore: deployStore,
      interfaceStores: createSqlInterfaceStores(client),
    });
    return { deployStore, operations };
  }
  // The production Control D1 composition.
  const db = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(db);
  const deployStore = createCloudflareD1OpenTofuControlStore(db);
  const { operations } = await createTakosumiService({
    ...common,
    opentofuControlStore: deployStore,
    appOwnershipStore: new D1AppOwnershipStore(db, deployStore),
    gitInstallPlanStore: new D1GitInstallPlanStore(db),
    interfaceStores: createD1InterfaceStores(db),
  });
  return { deployStore, operations };
}

async function ownedAppFixture(
  kind: Backend,
  installRef: string,
  options: {
    readonly sourceText?: string;
    readonly initialApplyFails?: boolean;
    readonly deferInitialApply?: boolean;
    readonly retryDeliveries?: string[];
  } = {},
) {
  const branchHeads = new Map<string, string>([["main", MAIN_HEAD]]);
  let applyFails = options.initialApplyFails ?? false;
  const syncedRefs: string[] = [];
  const planJobs: Parameters<OpenTofuRunner["plan"]>[0][] = [];
  const applyJobs: Parameters<OpenTofuRunner["apply"]>[0][] = [];
  // Git and OpenTofu execution are the external boundary. Coordinators,
  // Sources, Capsules, ownership and the ledger are production services.
  const runner: OpenTofuRunner = {
    sourceSync: async (job) => {
      syncedRefs.push(job.source.ref);
      const resolvedCommit = /^[0-9a-f]{40}$/u.test(job.source.ref)
        ? job.source.ref
        : branchHeads.get(job.source.ref);
      if (!resolvedCommit) throw new Error(`unknown ref ${job.source.ref}`);
      return {
        resolvedCommit,
        archiveDigest: `sha256:${resolvedCommit.slice(0, 16).padEnd(64, "0")}`,
        archiveSizeBytes: 64,
        repositoryInstallMetadata: { status: "absent" },
        repositoryManifest: { status: "absent" },
        repositoryModules: {
          status: "ready",
          scopePath: ".",
          modules: [{ path: ".", providerPackages: [], rootProviderRequirements: [] }],
        },
      };
    },
    cleanupUnusedSourceArchive: async () => {},
    readCapsuleSourceFiles: async () => [{
      path: "main.tf",
      text: options.sourceText ?? "output \"ready\" { value = \"yes\" }\n",
    }],
    plan: async (job) => {
      planJobs.push(job);
      return ({
      planDigest: PLAN_DIGEST,
      planArtifact: {
        kind: "runner-local",
        ref: "runner-local://plan/tfplan",
        digest: PLAN_DIGEST,
        contentType: "application/vnd.opentofu.plan",
      },
      providerLockDigest: LOCK_DIGEST,
      requiredProviders: [],
      providerInstallation: [],
      planResourceChanges: [],
    });
    },
    // A provider failure can persist state: the StateVersion advances while
    // the Capsule becomes `error`.
    apply: async (job) => {
      applyJobs.push(job);
      return applyFails
      ? {
          providerExecutionFailure: {
            kind: "provider_execution_failed" as const,
            statePersistence: "persisted" as const,
          },
          stateDigest: STATE_DIGEST,
          rawOutputRef: job.rawOutputRef,
          providerInstallation: [],
          executionEvidence: fixtureExecutionEvidence(job, "apply", {
            outcome: "provider_failed_state_persisted",
          }),
        }
      : {
          outputs: {} as never,
          stateDigest: STATE_DIGEST,
          rawOutputRef: job.rawOutputRef,
          providerInstallation: [],
          executionEvidence: fixtureExecutionEvidence(job, "apply"),
        };
    },
  };
  const attempts = options.retryDeliveries;
  const { deployStore, operations } = await compose(kind, runner, attempts ? async (dispatch) => {
    if (dispatch.action === "plan" && planJobs.length >= 1) {
      attempts.push(dispatch.runId);
      if (attempts.length === 1) return; // Commit succeeded but no consumer received the first delivery.
    }
    await operations.dispatchQueuedRun(dispatch);
  } : undefined);
  const appOwnership = operations.appOwnership;
  const appAccess = operations.appAccess;
  if (!appOwnership || !appAccess) throw new Error("owned-app fixture requires the canonical ownership and access ports");
  const workspace = await operations.workspaces.createWorkspace({
    handle: `owned-revision-${kind}`,
    displayName: "Owned revision",
    type: "personal",
    ownerUserId: OWNER,
  });
  const accountStore = new InMemoryAccountsStore();
  const now = Date.now();
  accountStore.saveAccount({
    subject: OWNER,
    email: "owner@example.test",
    displayName: "Owner",
    createdAt: now,
    updatedAt: now,
  });
  accountStore.saveAccountSession({
    sessionId: SESSION,
    subject: OWNER,
    createdAt: now,
    expiresAt: now + 600_000,
  });

  async function route(method: string, path: string, body?: unknown, key?: string, sessionId = SESSION) {
    const url = new URL(`https://app.takosumi.test${path}`);
    const response = await handleControlRoute({
      request: new Request(url, {
        method,
        headers: {
          cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=${sessionId}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(key === undefined ? {} : { "idempotency-key": key }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      url,
      store: accountStore,
      operations,
    });
    expect(response).toBeDefined();
    return response!;
  }

  async function applyPlanRun(planRunId: string) {
    const applied = await route("POST", `/api/v1/runs/${planRunId}/apply`);
    if (applied.status !== 201) {
      throw new Error(`apply ${applied.status}: ${await applied.text()}`);
    }
    return await applied.json();
  }

  async function reconcileRevision(planId: string) {
    const response = await route("POST", `/api/v1/revision-plans/${planId}/reconcile`);
    return { status: response.status, body: await response.json() };
  }

  // Install through the composed install coordinator, then apply.
  const created = await route(
    "POST",
    `/api/v1/workspaces/${workspace.id}/install-plans`,
    {
      source: { name: "yurucommu", url: "https://github.com/takos/yurucommu.git", ref: installRef, path: "." },
      capsule: { name: "yurucommu", environment: "production" },
      options: { modulePath: ".", providerBindings: [] },
    },
    `install-${kind}`,
  );
  if (created.status !== 201) throw new Error(`install ${created.status}: ${await created.text()}`);
  const installPlanId = (await created.json()).installPlan.id as string;
  let installPlan: { phase: string; planRunId?: string; capsuleId?: string; sourceId?: string } = {
    phase: "syncing_source",
  };
  for (let step = 0; step < 10 && !installPlan.planRunId; step += 1) {
    const advanced = await route("POST", `/api/v1/install-plans/${installPlanId}/reconcile`);
    expect(advanced.status).toBe(200);
    installPlan = (await advanced.json()).installPlan;
  }
  expect(installPlan.planRunId).toBeString();
  const initialApply = options.deferInitialApply ? undefined : await applyPlanRun(installPlan.planRunId!);
  const capsuleId = installPlan.capsuleId!;
  const sourceId = installPlan.sourceId!;
  const capsule = await deployStore.getCapsule(capsuleId);
  if (options.deferInitialApply) {
    expect(capsule?.currentStateGeneration).toBe(0);
    expect(capsule?.currentStateVersionId).toBeUndefined();
  } else {
    expect(capsule).toMatchObject({
      status: options.initialApplyFails ? "error" : "active",
      currentStateGeneration: 1,
    });
  }
  expect((await appOwnership.getOwnership(capsuleId))?.ownerAccountId).toBe(OWNER);
  expect(await deployStore.getSource(sourceId)).toMatchObject({
    ownerCapsuleId: capsuleId,
    defaultRef: installRef,
    status: "active",
  });
  syncedRefs.length = 0;

  async function sourceSyncRuns() {
    return (await operations.listRuns(workspace.id)).filter((run) =>
      run.type === "source_sync"
    );
  }

  return {
    operations,
    deployStore,
    accountStore,
    appOwnership,
    appAccess,
    planJobs,
    applyJobs,
    workspace,
    capsuleId,
    sourceId,
    initialApply,
    initialPlanRunId: installPlan.planRunId!,
    syncedRefs,
    branchHeads,
    route,
    applyPlanRun,
    setApplyFails(fails: boolean) {
      applyFails = fails;
    },
    /** Reconciles until the coordinator settles; returns the last response. */
    async settle(planId: string) {
      let response = await reconcileRevision(planId);
      for (let step = 0; step < 8 && response.body.nextAction === "reconcile"; step += 1) {
        expect(response.status).toBe(200);
        response = await reconcileRevision(planId);
      }
      return response;
    },
    sourceSyncRuns,
    async createRevision(ref: string, key: string) {
      const response = await route("POST", `/api/v1/capsules/${capsuleId}/revision-plans`, { ref }, key);
      expect(response.status).toBe(201);
      return (await response.json()).revisionPlan.id as string;
    },
    reconcile: reconcileRevision,
    async appView() {
      const response = await route("GET", `/api/v1/capsules/${capsuleId}/app`);
      expect(response.status).toBe(200);
      return await response.json();
    },
  };
}

test("[memory] Review again after an initial persisted Apply failure reviews the same snapshot and partial state before an explicit Apply", async () => {
  const fixture = await ownedAppFixture("memory", PINNED, { initialApplyFails: true });
  const failed = fixture.initialApply.run;
  const originalPlan = await fixture.deployStore.getPlanRun(fixture.initialPlanRunId);
  const failedLedger = await fixture.deployStore.getApplyRun(failed.id);
  const partial = await fixture.deployStore.getStateVersion(failedLedger!.stateVersionId!);
  expect(failed).toMatchObject({ type: "apply", status: "failed" });
  expect(failed.outputId).toBeUndefined();
  expect(partial).toMatchObject({
    capsuleId: fixture.capsuleId,
    generation: 1,
    digest: STATE_DIGEST,
    createdByRunId: failed.id,
  });
  expect(originalPlan).toMatchObject({ baseStateGeneration: 0, appliedApplyRunId: failed.id });
  expect(failedLedger!.outputId).toBeUndefined();
  const reviewed = await fixture.route("POST",
    `/api/v1/state-versions/${partial!.id}/rollback-plan-if-current-review`,
    undefined, `install-retry:${failed.id}`);
  expect(reviewed.status).toBe(200);
  expect(reviewed.headers.get("cache-control")).toContain("no-store");
  expect(await reviewed.json()).toHaveProperty("executionReview");
  expect(fixture.planJobs).toHaveLength(1);
  const sourceBefore = await fixture.deployStore.getSource(fixture.sourceId);
  const bindingsBefore = await fixture.deployStore.getProviderBindingSetByCapsule(fixture.capsuleId, "production");
  expect(bindingsBefore).toBeDefined();
  const syncsBefore = await fixture.sourceSyncRuns();

  // Use the same owner-authenticated HTTP reads and rollback action as the
  // dashboard. Other retry routes are mistakes for this first partial state.
  const calls: string[] = [];
  const unexpected = async () => { throw new Error("partial initial Apply must review its current StateVersion"); };
  const api: RetryPlanApi = {
    getRun: async (id) => {
      calls.push(`read ${id}`);
      const response = await fixture.route("GET", `/api/v1/runs/${id}`);
      expect(response.status).toBe(200);
      return (await response.json()).run;
    },
    getStateVersion: async (id) => {
      calls.push(`read state ${id}`);
      const response = await fixture.route("GET", `/api/v1/state-versions/${id}`);
      expect(response.status).toBe(200);
      return (await response.json()).stateVersion;
    },
    planRollback: async (stateVersionId, _isCurrent, _currentStateVersionId, requireCurrentState) => {
      calls.push(`rollback ${stateVersionId}`);
      expect(requireCurrentState).toBe(true);
      const response = await fixture.route("POST", `/api/v1/state-versions/${stateVersionId}/rollback-plan-if-current`);
      expect(response.status).toBe(201);
      return await response.json();
    },
    destroyPlanCapsule: unexpected,
    planCapsule: unexpected,
    planRevision: unexpected,
    planTracked: unexpected,
  };
  const freshCapsule = await fixture.route("GET", `/api/v1/capsules/${fixture.capsuleId}`);
  expect(freshCapsule.status).toBe(200);
  const capsule = (await freshCapsule.json()).capsule;
  expect(capsule).toMatchObject({ status: "error", currentStateGeneration: 1, currentStateVersionId: partial!.id });
  expect(capsule.currentOutputId).toBeUndefined();
  const retryPlanId = await retryPlanForRun(await api.getRun(failed.id), capsule, api);
  expect(calls).toEqual([
    `read ${failed.id}`, `read ${originalPlan!.id}`, `read state ${partial!.id}`, `rollback ${partial!.id}`,
  ]);
  expect(retryPlanId).toBeString();
  expect(retryPlanId).not.toBe(originalPlan!.id);
  const retryPlan = await fixture.deployStore.getPlanRun(retryPlanId!);
  expect(retryPlan).toMatchObject({
    capsuleId: fixture.capsuleId,
    status: "succeeded",
    baseStateGeneration: 1,
    sourceSnapshotId: originalPlan!.sourceSnapshotId,
    capsuleCurrentStateVersionId: partial!.id,
    origin: { kind: "rollback", stateVersionId: partial!.id },
  });
  expect(retryPlan!.appliedApplyRunId).toBeUndefined();
  expect(fixture.planJobs).toHaveLength(2);
  expect(fixture.planJobs[0]!.stateScope?.priorState).toBeUndefined();
  expect(fixture.planJobs[1]!.stateScope?.priorState).toEqual({
    generation: 1,
    stateRef: partial!.stateRef,
    digest: partial!.digest,
    createdByRunId: failed.id,
  });
  expect(fixture.planJobs[0]!.sourceArchive).toBeDefined();
  expect(fixture.planJobs[1]!.sourceArchive).toEqual(fixture.planJobs[0]!.sourceArchive);
  expect(retryPlan!.resolvedProviderBindingsDigest).toBe(originalPlan!.resolvedProviderBindingsDigest);
  expect(fixture.applyJobs).toHaveLength(1);
  expect(await fixture.deployStore.getApplyRun(failed.id)).toEqual(failedLedger);
  expect(await fixture.deployStore.getPlanRun(originalPlan!.id)).toEqual(originalPlan);
  expect(await fixture.deployStore.getSource(fixture.sourceId)).toEqual(sourceBefore);
  expect(await fixture.deployStore.getProviderBindingSetByCapsule(fixture.capsuleId, "production")).toEqual(bindingsBefore);
  expect(await fixture.sourceSyncRuns()).toEqual(syncsBefore);
  expect((await fixture.appOwnership.getOwnership(fixture.capsuleId))?.ownerAccountId).toBe(OWNER);

  // Reviewing never dispatches Apply. The owner makes a separate explicit
  // Apply of the new Plan; the failed Plan and its partial state stay intact.
  fixture.setApplyFails(false);
  const repaired = await fixture.applyPlanRun(retryPlanId!);
  const repairedLedger = await fixture.deployStore.getApplyRun(repaired.run.id);
  expect(repaired.run).toMatchObject({ status: "succeeded", planRunId: retryPlanId });
  expect(fixture.applyJobs).toHaveLength(2);
  expect(await fixture.deployStore.getCapsule(fixture.capsuleId)).toMatchObject({
    id: fixture.capsuleId,
    status: "active",
    currentStateGeneration: 2,
    currentStateVersionId: repairedLedger!.stateVersionId,
  });
  expect(await fixture.deployStore.getStateVersion(repairedLedger!.stateVersionId!)).toMatchObject({
    capsuleId: fixture.capsuleId,
    generation: 2,
    createdByRunId: repaired.run.id,
  });
  expect(await fixture.deployStore.getStateVersion(partial!.id)).toEqual(partial);
  expect(await fixture.deployStore.getApplyRun(failed.id)).toEqual(failedLedger);
  expect(await fixture.deployStore.getPlanRun(originalPlan!.id)).toEqual(originalPlan);
  expect(await fixture.deployStore.getSource(fixture.sourceId)).toEqual(sourceBefore);
  expect(await fixture.deployStore.getProviderBindingSetByCapsule(fixture.capsuleId, "production")).toEqual(bindingsBefore);

  const currentCapsule = await fixture.route("GET", `/api/v1/capsules/${fixture.capsuleId}`);
  expect(currentCapsule.status).toBe(200);
  calls.length = 0;
  await expect(retryPlanForRun(await api.getRun(failed.id), (await currentCapsule.json()).capsule, api))
    .rejects.toMatchObject({ code: "retry_plan_review_mismatch" });
  expect(calls).toEqual([`read ${failed.id}`, `read ${originalPlan!.id}`]);
  expect(fixture.planJobs).toHaveLength(2);
  expect(fixture.applyJobs).toHaveLength(2);
});

for (const kind of BACKENDS) {
  test(`[${kind}] a lost paid retry response reuses the exact reviewed work without a new quote`, async () => {
    const retryDeliveries = kind === "d1" ? [] as string[] : undefined;
    const fixture = await ownedAppFixture(kind, PINNED, { deferInitialApply: true, retryDeliveries });
    const capsule = (await fixture.deployStore.getCapsule(fixture.capsuleId))!;
    const body = { compatibilityReportId: capsule.compatibilityReportId };
    const url = new URL(`https://app.takosumi.test/api/v1/capsules/${capsule.id}/retry-initial-plan`);
    let quotes = 0;
    const operations: ControlPlaneOperations = {
      ...fixture.operations,
      listRunnerProfiles: async (...args) => {
        const catalog = await fixture.operations.listRunnerProfiles(...args);
        return { ...catalog, operatorRunnerProfileIds: ["opentofu-default"] };
      },
      readOperatorInstallExecutionReview: async () => {
        quotes++;
        return { status: "ready", priceReviewId: "prep_" + "a".repeat(64) };
      },
    };
    async function retry(reviewId?: string, requestBody = body, sessionId = SESSION) {
      const response = await handleControlRoute({
        request: new Request(url, {
          method: "POST",
          headers: {
            cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=${sessionId}`,
            "content-type": "application/json",
            "idempotency-key": "install-retry:lost-reply",
            ...(reviewId ? { "X-Takosumi-Execution-Approval": "confirm:" + reviewId } : {}),
          },
          body: JSON.stringify(requestBody),
        }),
        url, store: fixture.accountStore, operations,
      });
      if (!response) throw new Error("missing retry response");
      return { status: response.status, body: await response.json() };
    }
    const quote = await retry();
    expect(quote).toMatchObject({ status: 409, body: { error: { code: "app_execution_review_required" } } });
    const reviewId = quote.body.error.details.executionReview.reviewId;
    const accepted = await retry(reviewId);
    expect(accepted.status).toEqual(201);
    const id = accepted.body.run.id;
    expect(id).toMatch(/^plan_[a-f0-9]{64}$/u);
    expect(JSON.stringify(accepted.body)).not.toContain(reviewId);
    const saved = await fixture.deployStore.getPlanRun(id);
    expect(saved?.runnerAssignment?.appExecutionApproval).toMatchObject({
      action: "retry-initial", reviewId, idempotentPlanRunId: id,
    });
    if (retryDeliveries) {
      expect(saved?.status).toBe("queued");
      expect(retryDeliveries).toEqual([id]);
      expect(fixture.planJobs).toHaveLength(1);
      expect((await retry(undefined, { compatibilityReportId: "caprep_other" })).status).toBe(409);
      expect(retryDeliveries).toEqual([id]);
    }
    const quoteCount = quotes;
    expect(quoteCount).toBeGreaterThan(0);
    for (const replay of [await retry(), await retry(reviewId)]) {
      expect(replay).toMatchObject({ status: 201, body: { run: { id } } });
      expect(JSON.stringify(replay.body)).not.toContain(reviewId);
    }
    expect((await retry(undefined, { compatibilityReportId: "caprep_other" })).status).toBe(409);
    expect((await retry(undefined, body, "expired")).status).toBe(401);
    expect(quotes).toBe(quoteCount);
    if (retryDeliveries) expect(retryDeliveries).toEqual([id, id]);
    expect(fixture.planJobs).toHaveLength(2);
    expect(fixture.applyJobs).toHaveLength(0);
  });

  test(`[${kind}] resending an initial retry after losing its response recovers the saved Plan`, async () => {
    const fixture = await ownedAppFixture(kind, PINNED, { deferInitialApply: true });
    const capsule = (await fixture.deployStore.getCapsule(fixture.capsuleId))!;
    const path = `/api/v1/capsules/${capsule.id}/retry-initial-plan`;
    const body = { compatibilityReportId: capsule.compatibilityReportId };
    expect((await fixture.route("POST", path, body)).status).toBe(400);
    expect((await fixture.route("POST", path, {}, "lost-response")).status).toBe(400);
    expect((await fixture.route("POST", path, body, "a".repeat(257))).status).toBe(400);
    const [first, replay] = await Promise.all([
      fixture.route("POST", path, body, "lost-response"),
      fixture.route("POST", path, body, "lost-response"),
    ]);
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    const original = (await first.json()).run;
    expect((await replay.json()).run.id).toBe(original.id);
    expect((await fixture.deployStore.getPlanRun(original.id))?.compatibilityReportId).toBe(body.compatibilityReportId);
    const changed = await fixture.route("POST", path, { compatibilityReportId: "caprep_other" }, "lost-response");
    expect(changed.status).toBe(409);
    expect((await changed.json()).error?.details?.reason).toBe("initial_retry_preparation_conflict");
    const apply = await fixture.applyPlanRun(original.id);
    expect(apply.run.status).toBe("succeeded");
    const late = await fixture.route("POST", path, body, "lost-response");
    expect(late.status).toBe(201);
    expect((await late.json()).run.id).toBe(original.id);
    const newRetry = await fixture.route("POST", path, body, "another-retry");
    expect(newRetry.status).toBe(409);
    expect((await newRetry.json()).error?.details?.reason).toBe("state_generation_mismatch");
    expect(fixture.planJobs).toHaveLength(2);
    expect(fixture.applyJobs).toHaveLength(1);
  });

  test(`[${kind}] an initial retry refuses a replaced compatibility review`, async () => {
    const fixture = await ownedAppFixture(kind, PINNED, { deferInitialApply: true });
    const capsule = (await fixture.deployStore.getCapsule(fixture.capsuleId))!;
    const report = (await fixture.deployStore.getCapsuleCompatibilityReport(capsule.compatibilityReportId!))!;
    const latestReport = { ...report, id: "caprep_replacement" };
    await fixture.deployStore.putCapsuleCompatibilityReport(latestReport);
    const app = `/api/v1/capsules/${capsule.id}`;
    const path = app + "/retry-initial-plan";
    const oldReview = { compatibilityReportId: report.id };
    const saved = await fixture.route("POST", path, oldReview, "saved-retry");
    expect(saved.status).toBe(201);
    const savedId = (await saved.json()).run.id;
    const prepare = fixture.deployStore.preparePlanRun.bind(fixture.deployStore);
    let racedPlanId: string | undefined;
    fixture.deployStore.preparePlanRun = async (input) => {
      racedPlanId = input.run.id;
      fixture.deployStore.preparePlanRun = prepare;
      const changed = await fixture.route("POST", app + "/plan", { compatibilityReportId: latestReport.id });
      expect(changed.status).toBe(201);
      return await prepare(input);
    };
    try {
      const refused = await fixture.route("POST", path, oldReview, "racing-retry");
      expect(refused.status).toBe(409);
      expect((await refused.json()).error?.details?.reason).toBe("capsule_configuration_identity_conflict");
    } finally {
      fixture.deployStore.preparePlanRun = prepare;
    }
    expect(racedPlanId).toBeString();
    expect(await fixture.deployStore.getPlanRun(racedPlanId!) ?? null).toBeNull();
    expect(await fixture.deployStore.getPlanRunInputs(racedPlanId!) ?? null).toBeNull();
    const stale = await fixture.route("POST", path, oldReview, "new-retry");
    expect(stale.status).toBe(409);
    expect((await stale.json()).error?.details?.reason).toBe("compatibility_report_current_mismatch");
    const replay = await fixture.route("POST", path, oldReview, "saved-retry");
    expect(replay.status).toBe(201);
    expect((await replay.json()).run.id).toBe(savedId);
    expect((await fixture.deployStore.getCapsule(capsule.id))?.compatibilityReportId).toBe(latestReport.id);
    expect(fixture.planJobs).toHaveLength(3);
    expect(fixture.applyJobs).toHaveLength(0);
  });

  test(`[${kind}] retrying a partial initial Apply cannot save a Plan after its state is replaced`, async () => {
    const fixture = await ownedAppFixture(kind, PINNED, { initialApplyFails: true });
    const capsule = (await fixture.deployStore.getCapsule(fixture.capsuleId))!;
    const partialId = capsule.currentStateVersionId!;
    const path = `/api/v1/state-versions/${partialId}/rollback-plan-if-current`;
    const rollbackPath = `/api/v1/state-versions/${partialId}/rollback-plan`;
    expect(capsule).toMatchObject({ status: "error", currentStateGeneration: 1 });

    const accepted = await fixture.route("POST", path, undefined, "repair-partial");
    expect(accepted.status).toBe(201);
    const repairPlanId = (await accepted.json()).run.id;
    expect(await fixture.deployStore.getPlanRun(repairPlanId)).toMatchObject({
      origin: { kind: "rollback", stateVersionId: partialId },
      capsuleCurrentStateVersionId: partialId,
      baseStateGeneration: 1,
    });
    expect(fixture.applyJobs).toHaveLength(1);

    fixture.setApplyFails(false);
    const prepare = fixture.deployStore.preparePlanRun.bind(fixture.deployStore);
    let racedPlanId: string | undefined;
    fixture.deployStore.preparePlanRun = async (input) => {
      racedPlanId = input.run.id;
      expect((await fixture.applyPlanRun(repairPlanId)).run.status).toBe("succeeded");
      return await prepare(input);
    };
    try {
      const refused = await fixture.route("POST", path, undefined, "raced-retry");
      expect(refused.status).toBe(409);
      expect((await refused.json()).error).toMatchObject({
        code: "failed_precondition",
        details: { reason: "capsule_configuration_identity_conflict" },
      });
    } finally {
      fixture.deployStore.preparePlanRun = prepare;
    }
    expect(racedPlanId).toBeString();
    expect(await fixture.deployStore.getPlanRun(racedPlanId!) ?? null).toBeNull();
    expect(await fixture.deployStore.getPlanRunInputs(racedPlanId!) ?? null).toBeNull();
    const current = (await fixture.deployStore.getCapsule(fixture.capsuleId))!;
    expect(current.currentStateGeneration).toBe(2);
    expect(current.currentStateVersionId).not.toBe(partialId);

    const stale = await fixture.route("POST", path, undefined, "stale-retry");
    expect(stale.status).toBe(409);
    expect((await stale.json()).error).toMatchObject({
      code: "failed_precondition",
      details: { reason: "state_generation_mismatch" },
    });
    const replay = await fixture.route("POST", path, undefined, "repair-partial");
    expect(replay.status).toBe(201);
    expect((await replay.json()).run.id).toBe(repairPlanId);
    expect(fixture.planJobs).toHaveLength(2);
    expect(fixture.applyJobs).toHaveLength(2);

    const explicit = await fixture.route("POST", rollbackPath, undefined, "repair-partial");
    expect(explicit.status).toBe(201);
    const explicitRunId = (await explicit.json()).run.id;
    expect(explicitRunId).not.toBe(repairPlanId);
    expect(await fixture.deployStore.getPlanRun(explicitRunId)).toMatchObject({
      origin: { kind: "rollback", stateVersionId: partialId },
      capsuleCurrentStateVersionId: current.currentStateVersionId,
    });
    expect(fixture.planJobs).toHaveLength(3);
    expect(fixture.applyJobs).toHaveLength(2);
  });

  test(`[${kind}] a first-install retry cannot publish a Plan after another Apply commits`, async () => {
    const fixture = await ownedAppFixture(kind, PINNED, { deferInitialApply: true });
    const path = `/api/v1/capsules/${fixture.capsuleId}/plan`;
    const capsule = (await fixture.deployStore.getCapsule(fixture.capsuleId))!;
    expect(capsule.compatibilityReportId).toBeString();
    const body = { compatibilityReportId: capsule.compatibilityReportId, requireInitialState: true };
    expect((await fixture.route("POST", path, { ...body, requireInitialState: "true" })).status).toBe(400);

    const accepted = await fixture.route("POST", path, body);
    expect(accepted.status).toBe(201);
    const validPlan = await fixture.deployStore.getPlanRun((await accepted.json()).run.id);
    expect(validPlan).toMatchObject({ operation: "create", baseStateGeneration: 0 });

    const original = fixture.deployStore.preparePlanRun.bind(fixture.deployStore);
    let racedPlanId: string | undefined;
    fixture.deployStore.preparePlanRun = async (input) => {
      racedPlanId = input.run.id;
      expect(input.expectedCapsulePlanAuthority).toMatchObject({
        currentStateGeneration: 0, currentStateVersionId: undefined,
      });
      const applied = await fixture.applyPlanRun(fixture.initialPlanRunId);
      expect(applied.run.status).toBe("succeeded");
      return await original(input);
    };
    try {
      const rejected = await fixture.route("POST", path, body);
      expect(rejected.status).toBe(409);
      expect((await rejected.json()).error).toMatchObject({
        code: "failed_precondition",
        details: { reason: "capsule_configuration_identity_conflict" },
      });
    } finally {
      fixture.deployStore.preparePlanRun = original;
    }
    expect(racedPlanId).toBeString();
    expect((await fixture.deployStore.getPlanRun(racedPlanId!)) ?? null).toBeNull();
    expect((await fixture.deployStore.getPlanRunInputs(racedPlanId!)) ?? null).toBeNull();
    expect(fixture.planJobs).toHaveLength(2);
    expect(fixture.applyJobs).toHaveLength(1);

    const alreadyApplied = await fixture.route("POST", path, body);
    expect(alreadyApplied.status).toBe(409);
    expect((await alreadyApplied.json()).error).toMatchObject({
      code: "failed_precondition",
      details: { reason: "state_generation_mismatch" },
    });
    expect(fixture.planJobs).toHaveLength(2);
  });

  test(`[${kind}] repeating a rollback start with the same key reviews one Plan`, async () => {
    const fixture = await ownedAppFixture(kind, PINNED);
    const capsule = (await fixture.deployStore.getCapsule(fixture.capsuleId))!;
    const stateVersionId = capsule.currentStateVersionId!;
    const path = `/api/v1/state-versions/${stateVersionId}/rollback-plan`;
    const start = (key = "rollback-response-lost") => fixture.route("POST", path, undefined, key);
    expect((await start("a".repeat(257))).status).toBe(400);

    const [first, retry] = await Promise.all([start(), start()]);
    expect(first.status).toBe(201);
    expect(retry.status).toBe(201);
    const firstRun = (await first.json()).run;
    expect((await retry.json()).run.id).toBe(firstRun.id);
    expect(await fixture.deployStore.getPlanRun(firstRun.id)).toMatchObject({
      capsuleId: fixture.capsuleId,
      createdBy: OWNER,
      origin: { kind: "rollback", stateVersionId },
      capsuleCurrentStateVersionId: stateVersionId,
    });
    expect(fixture.planJobs).toHaveLength(2);
    expect(fixture.applyJobs).toHaveLength(1);
    expect(await fixture.deployStore.getCapsule(fixture.capsuleId)).toEqual(capsule);

    // Even after an explicit Apply has advanced the state, reusing the key
    // returns the old Plan. Only a new intentional start uses the new state.
    await fixture.applyPlanRun(firstRun.id);
    const current = (await fixture.deployStore.getCapsule(fixture.capsuleId))!;
    expect(current.currentStateGeneration).toBe(2);
    const replay = await start();
    expect(replay.status).toBe(201);
    expect((await replay.json()).run.id).toBe(firstRun.id);
    expect(fixture.planJobs).toHaveLength(2);
    const next = await start("new-rollback-intent");
    expect(next.status).toBe(201);
    const nextRun = (await next.json()).run;
    expect(nextRun.id).not.toBe(firstRun.id);
    expect(await fixture.deployStore.getPlanRun(nextRun.id)).toMatchObject({
      origin: { kind: "rollback", stateVersionId },
      capsuleCurrentStateVersionId: current.currentStateVersionId,
      baseStateGeneration: 2,
    });
    expect(fixture.planJobs).toHaveLength(3);
    expect(fixture.applyJobs).toHaveLength(2);
    expect(await fixture.deployStore.getCapsule(fixture.capsuleId)).toEqual(current);
  });

  test(`[${kind}] a version check the previous release left claimed in syncing_source ends in one reconcile`, async () => {
    const fixture = await ownedAppFixture(kind, PINNED);
    const planId = await fixture.createRevision(PINNED, "stuck-check");
    const stored = (await fixture.operations.gitInstallPlans.get(planId))!;
    // The client's two-minute deadline cut the last request off after it had
    // claimed the row: the lease stays recorded until someone takes it over.
    const abandonedAt = Date.now() - 3 * 60_000;
    const abandoned = await fixture.operations.gitInstallPlans.claimReconcile({
      id: planId,
      expectedGeneration: stored.generation,
      leaseToken: "grpl_abandoned_client",
      claimedAt: new Date(abandonedAt).toISOString(),
      leaseExpiresAt: new Date(abandonedAt + 30_000).toISOString(),
      expectedWorkspaceManagementAuthority: stored.workspaceManagementAuthority!,
    });
    expect(abandoned.status).toBe("claimed");
    expect(await fixture.operations.gitInstallPlans.hasWorkspaceManagementBlockers(fixture.workspace.id))
      .toBe(true);

    const settled = await fixture.reconcile(planId);
    expect(settled.status).toBe(200);
    expect(settled.body.revisionPlan).toMatchObject({
      phase: "failed",
      diagnostic: { code: "revision_already_current" },
    });
    expect(fixture.syncedRefs).toEqual([]);
    expect(await fixture.operations.gitInstallPlans.hasWorkspaceManagementBlockers(fixture.workspace.id))
      .toBe(false);
  });

  test(`[${kind}] retrying an update whose Apply failed with persisted state plans again, then is current once repaired`, async () => {
    for (const [installRef, target, moveBranch] of [
      [PINNED, MAIN_HEAD, false],
      ["main", "main", true],
    ] as const) {
      const fixture = await ownedAppFixture(kind, installRef);
      if (moveBranch) fixture.branchHeads.set("main", MOVED_HEAD);
      const update = await fixture.settle(await fixture.createRevision(target, `update-${installRef}`));
      expect(update.body.revisionPlan.phase).toBe("reviewable");
      fixture.setApplyFails(true);
      const failed = await fixture.applyPlanRun(update.body.revisionPlan.planRunId as string);
      expect(failed.run.status).toBe("failed");
      const broken = await fixture.deployStore.getCapsule(fixture.capsuleId);
      expect(broken).toMatchObject({ status: "error", currentStateGeneration: 2 });
      // The failed Apply's state is now the adopted revision, at the target.
      expect((await fixture.operations.getCapsuleAdoptedSourceRevision(fixture.capsuleId))?.ref)
        .toBe(target);

      // The app page's "Review again" asks for the same ref again.
      const retry = await fixture.settle(await fixture.createRevision(target, `retry-${installRef}`));
      expect(retry.body.revisionPlan).toMatchObject({ phase: "reviewable" });
      expect(retry.body.revisionPlan.diagnostic).toBeUndefined();
      fixture.setApplyFails(false);
      const repaired = await fixture.applyPlanRun(retry.body.revisionPlan.planRunId as string);
      expect(repaired.run.status).toBe("succeeded");
      expect(await fixture.deployStore.getCapsule(fixture.capsuleId)).toMatchObject({ status: "active" });

      // Only now, with a successful Apply behind it, is the same ref current.
      const check = await fixture.settle(await fixture.createRevision(target, `check-${installRef}`));
      expect(check.body.revisionPlan).toMatchObject({
        phase: "failed",
        diagnostic: { code: "revision_already_current" },
      });
    }
  });

  test(`[${kind}] a failed update never becomes the current version, and the next one is still offered`, async () => {
    for (const [installRef, target, next] of [
      // A branch that moves, and releases that each pin one commit.
      ["main", "main", "main"],
      [PINNED, MAIN_HEAD, NEXT_HEAD],
    ] as const) {
      const branch = installRef === "main";
      const [commitA, commitB, commitC] = branch
        ? [MAIN_HEAD, MOVED_HEAD, NEXT_HEAD] : [PINNED, MAIN_HEAD, NEXT_HEAD];
      const fixture = await ownedAppFixture(kind, installRef);
      const base = `/api/v1/capsules/${fixture.capsuleId}`;
      const read = async (path: string) => {
        const response = await fixture.route("GET", path);
        expect(response.status).toBe(200);
        return await response.json();
      };
      const facts = async () => ({
        version: (await read(`${base}/app`)).app.version,
        capsule: (await read(base)).capsule,
        listed: (await read(`/api/v1/workspaces/${fixture.workspace.id}/capsules`)).capsules
          .find((row: { id: string }) => row.id === fixture.capsuleId),
        states: (await read(`${base}/state-versions`)).stateVersions as { id: string; createdAt: string; applyFailed?: true }[],
      });
      const update = async (ref: string, key: string, fails: boolean) => {
        const planned = await fixture.settle(await fixture.createRevision(ref, `${key}-${installRef}`));
        expect(planned.body.revisionPlan.phase).toBe("reviewable");
        fixture.setApplyFails(fails);
        expect((await fixture.applyPlanRun(planned.body.revisionPlan.planRunId as string)).run.status)
          .toBe(fails ? "failed" : "succeeded");
      };

      const installed = await facts();
      expect(installed.version.current.commit).toBe(commitA);
      expect(installed.version).not.toHaveProperty("lastChangeFailed");
      expect(installed.version.current).not.toHaveProperty("appliedAt");
      const good = installed.states[0]!;

      // The second failure starts from the state that the first one left.
      for (const attempt of ["first", "second"]) {
        if (branch) fixture.branchHeads.set("main", commitB);
        await update(target, attempt, true);
        const failed = await facts();
        expect(failed.capsule.currentStateVersionId).not.toBe(good.id);
        expect(failed.version).toMatchObject({
          current: { ref: installRef, commit: commitA, appliedAt: good.createdAt },
          latest: { ref: target, commit: commitB },
          lastChangeFailed: true,
          updateAvailable: true,
        });
        for (const capsule of [failed.capsule, failed.listed]) {
          expect(capsule.adoptedSourceRevision.resolvedCommit).toBe(commitA);
          expect(Object.keys(capsule.adoptedSourceRevision).sort())
            .toEqual(["path", "ref", "resolvedCommit", "sourceSnapshotId"]);
        }
        expect(failed.states.filter((state) => !state.applyFailed).map((state) => state.id)).toEqual([good.id]);
        const current = await read(`/api/v1/state-versions/${failed.capsule.currentStateVersionId}`);
        expect(current.stateVersion.applyFailed).toBe(true);
      }

      if (branch) fixture.branchHeads.set("main", commitC);
      await update(next, "repaired", false);
      const repaired = await facts();
      expect(repaired.version).toMatchObject({ current: { commit: commitC }, updateAvailable: false });
      expect(repaired.version).not.toHaveProperty("lastChangeFailed");
      expect(repaired.capsule.adoptedSourceRevision.resolvedCommit).toBe(commitC);
      expect(repaired.states.filter((state) => state.applyFailed)).toHaveLength(2);
      expect(repaired.states.find((state) => state.id === repaired.capsule.currentStateVersionId))
        .not.toHaveProperty("applyFailed");

      // Going back to an older version is a change too, but never an update.
      if (!branch) {
        await update(PINNED, "return", true);
        expect((await facts()).version).toMatchObject({
          current: { commit: commitC }, lastChangeFailed: true, updateAvailable: false,
        });
      }
    }
  });

  test(`[${kind}] an install that never finished has no current version`, async () => {
    const fixture = await ownedAppFixture(kind, "main", { initialApplyFails: true });
    const { app } = await (await fixture.route("GET", `/api/v1/capsules/${fixture.capsuleId}/app`)).json();
    expect(app.version).toMatchObject({ lastChangeFailed: true, updateAvailable: false, latest: { ref: "main" } });
    expect(app.version).not.toHaveProperty("current");
    const { capsule } = await (await fixture.route("GET", `/api/v1/capsules/${fixture.capsuleId}`)).json();
    expect(capsule).not.toHaveProperty("adoptedSourceRevision");
  });

  test(`[${kind}] checking a commit-pinned owned app for a new version ends as already current, without a Source sync`, async () => {
    const fixture = await ownedAppFixture(kind, PINNED);
    const syncsBefore = (await fixture.sourceSyncRuns()).length;
    const planId = await fixture.createRevision(PINNED, "check-pinned");

    const settled = await fixture.reconcile(planId);
    expect(settled.status).toBe(200);
    expect(settled.body).toMatchObject({
      revisionPlan: {
        phase: "failed",
        diagnostic: { code: "revision_already_current" },
      },
      nextAction: "none",
    });
    expect(settled.body.revisionPlan.sourceSyncRunId).toBeUndefined();
    expect(fixture.syncedRefs).toEqual([]);
    expect((await fixture.sourceSyncRuns()).length).toBe(syncsBefore);
    // A settled check never holds the app, so a branch can be chosen next.
    const view = await fixture.appView();
    expect(view.app?.progress?.revisionPreparing ?? view.progress?.revisionPreparing).toBe(false);
    const next = await fixture.route(
      "POST",
      `/api/v1/capsules/${fixture.capsuleId}/revision-plans`,
      { ref: "main" },
      "pin-main-after-check",
    );
    expect(next.status).toBe(201);
  });

  test(`[${kind}] a commit-pinned owned app switches to a branch through a revision plan`, async () => {
    const fixture = await ownedAppFixture(kind, PINNED);
    const planId = await fixture.createRevision("main", "pin-main");

    let response = await fixture.reconcile(planId);
    expect(response.status).toBe(200);
    expect(response.body.revisionPlan).toMatchObject({ phase: "syncing_source" });
    const syncRunId = response.body.revisionPlan.sourceSyncRunId as string;
    expect(syncRunId).toMatch(/^ssr_[0-9a-f]{16}$/u);
    // The deterministic sync carries the account that asked for the change.
    expect(await fixture.deployStore.getSourceSyncRun(syncRunId)).toMatchObject({
      ref: "main",
      path: ".",
      intent: "manual_plan",
      actorAccountId: OWNER,
      ownershipEpoch: 0,
    });
    expect(fixture.syncedRefs).toEqual(["main"]);

    for (let step = 0; step < 6 && response.body.revisionPlan.phase !== "reviewable"; step += 1) {
      response = await fixture.reconcile(planId);
      expect(response.status).toBe(200);
    }
    const planRunId = response.body.revisionPlan.planRunId as string;
    expect(planRunId).toMatch(/^plan_/u);
    expect(response.body).toMatchObject({
      revisionPlan: { phase: "reviewable" },
      nextAction: "review_run",
    });
    await fixture.applyPlanRun(planRunId);
    // The app now follows the branch: its owned lane converged on apply.
    expect(await fixture.deployStore.getSource(fixture.sourceId)).toMatchObject({
      ownerCapsuleId: fixture.capsuleId,
      defaultRef: "main",
    });
  });

  test(`[${kind}] a branch-tracking owned app is already current until its branch moves`, async () => {
    const fixture = await ownedAppFixture(kind, "main");
    const unchanged = await fixture.createRevision("main", "check-main");
    let response = await fixture.reconcile(unchanged);
    expect(response.status).toBe(200);
    for (let step = 0; step < 3 && response.body.revisionPlan.phase === "syncing_source"; step += 1) {
      response = await fixture.reconcile(unchanged);
      expect(response.status).toBe(200);
    }
    expect(response.body.revisionPlan).toMatchObject({
      phase: "failed",
      diagnostic: { code: "revision_already_current" },
    });
    expect(fixture.syncedRefs).toEqual(["main"]);

    fixture.branchHeads.set("main", MOVED_HEAD);
    const moved = await fixture.createRevision("main", "check-main-moved");
    response = await fixture.reconcile(moved);
    for (let step = 0; step < 6 && response.body.revisionPlan.phase !== "reviewable"; step += 1) {
      expect(response.status).toBe(200);
      response = await fixture.reconcile(moved);
    }
    expect(response.body.revisionPlan).toMatchObject({
      phase: "reviewable",
      planRunId: expect.stringMatching(/^plan_/u),
    });
  });
}

// This portable cohort exercises current installed-app authority. Git/Runner
// effects and Accounts identity are synthetic; it is not native state/SSO proof.
test("normal two-app installation keeps configuration recovery scoped to live app access and account sessions", async () => {
  const fixture = await ownedAppFixture("postgres", PINNED, {
    sourceText: 'variable "public_url" {\n  type = string\n  default = "https://before.example.test"\n}\noutput "launch_url" { value = var.public_url }\n',
  });
  const { operations, deployStore, route, capsuleId: appA } = fixture;
  const installedB = await route("POST", `/api/v1/workspaces/${fixture.workspace.id}/install-plans`, {
    source: { name: "other", url: "https://github.com/takos/other-app.git", ref: PINNED, path: "." },
    capsule: { name: "other", environment: "production" },
    options: { modulePath: ".", providerBindings: [] },
  }, "normal-install-other-app");
  expect(installedB.status).toBe(201);
  const installBId = (await installedB.json()).installPlan.id as string;
  let installB: { planRunId?: string; capsuleId?: string } = {};
  for (let step = 0; step < 10 && !installB.planRunId; step += 1) {
    const next = await route("POST", `/api/v1/install-plans/${installBId}/reconcile`);
    expect(next.status).toBe(200);
    installB = (await next.json()).installPlan;
  }
  expect(installB.planRunId).toBeString();
  expect(await deployStore.getPlanRun(installB.planRunId!)).toMatchObject({ createdBy: OWNER, ownershipEpoch: 0 });
  expect(installB.capsuleId).toBeString();
  const appB = installB.capsuleId!;
  expect(appB).not.toBe(appA);
  await fixture.applyPlanRun(installB.planRunId!);
  const beforeA = (await deployStore.getCapsule(appA))!;
  const beforeB = (await deployStore.getCapsule(appB))!;
  expect(beforeB).toMatchObject({ status: "active", currentStateGeneration: 1 });
  expect(beforeB.sourceId).not.toBe(beforeA.sourceId);
  expect(beforeB.installConfigId).not.toBe(beforeA.installConfigId);
  for (const id of [appA, appB]) {
    expect(await fixture.appOwnership.getOwnership(id)).toMatchObject({
      capsuleId: id, ownerAccountId: OWNER, ownershipEpoch: 0,
    });
    expect(await fixture.appAccess.resolveAppAccess(OWNER, id)).toMatchObject({
      capsuleId: id, ownerAccountId: OWNER, role: "owner", ownershipEpoch: 0,
    });
  }

  const currentA = await route("GET", `/api/v1/capsules/${appA}`);
  const currentB = await route("GET", `/api/v1/capsules/${appB}`);
  expect(currentA.status).toBe(200);
  expect(currentB.status).toBe(200);
  const bodyA = await currentA.json();
  const bodyB = await currentB.json();
  const change = (authorityGuard: string) => ({
    variablePatch: { set: { public_url: "https://after.example.test" }, remove: [] },
    providerBindings: [], interfaceBlueprints: [], expected: { authorityGuard },
  });
  const oldRunIds = (await operations.listRuns(fixture.workspace.id)).map((r) => r.id).sort();
  const planCalls = fixture.planJobs.length;
  const applyCalls = fixture.applyJobs.length;
  const wrongTarget = await route("POST", `/api/v1/capsules/${appA}/configuration-plans`,
    change(bodyB.installConfigReAdoption.authorityGuard), "other-app-guard");
  expect(wrongTarget.status).toBe(409);
  expect((await wrongTarget.json()).error).toMatchObject({
    code: "failed_precondition", details: { reason: "capsule_install_config_rebind_conflict" },
  });
  expect(fixture.planJobs).toHaveLength(planCalls);
  expect(fixture.applyJobs).toHaveLength(applyCalls);
  expect((await operations.listRuns(fixture.workspace.id)).map((r) => r.id).sort()).toEqual(oldRunIds);
  expect(await deployStore.getCapsule(appA)).toEqual(beforeA);
  expect(await deployStore.getCapsule(appB)).toEqual(beforeB);

  const configured = await route("POST", `/api/v1/capsules/${appA}/configuration-plans`,
    change(bodyA.installConfigReAdoption.authorityGuard), "normal-owned-config-update");
  expect(configured.status).toBe(201);
  const configurationPlan = (await configured.json()).configurationPlan;
  const planRunId = configurationPlan.planRunId as string;
  const savedPlan = await deployStore.getPlanRun(planRunId);
  expect(savedPlan).toMatchObject({ capsuleId: appA, createdBy: OWNER, ownershipEpoch: 0 });
  expect(savedPlan?.capsuleExecutionAuthorityEpoch).toBeNumber();
  expect(fixture.planJobs).toHaveLength(planCalls + 1);
  expect(fixture.planJobs.at(-1)?.variables.public_url).toBe("https://after.example.test");
  expect(fixture.planJobs.at(-1)?.planRun.capsuleId).toBe(appA);
  const applied = await route("POST", `/api/v1/runs/${planRunId}/apply`);
  expect(applied.status).toBe(201);
  // Discard the successful Apply body. Recovery looks up the Plan's Apply
  // through the same authorized app Run list, then rereads that exact Run.
  const listQuery = new URLSearchParams({ planRunId, type: "apply" });
  const planApplies = `/api/v1/capsules/${appA}/runs?${listQuery}`;
  const listed = await route("GET", planApplies);
  expect(listed.status).toBe(200);
  const history = await listed.json();
  expect(history.runs).toHaveLength(1);
  expect(history.nextCursor).toBeUndefined();
  expect(history.runs[0]).toMatchObject({ type: "apply", capsuleId: appA, planRunId });
  const recoveredId = history.runs[0].id as string;
  expect(oldRunIds).not.toContain(recoveredId);
  const wrongApp = await route("GET", `/api/v1/capsules/${appB}/runs?${listQuery}`);
  expect(wrongApp.status).toBe(200);
  expect((await wrongApp.json()).runs).toEqual([]);
  expect((await route("GET", `${planApplies}&planRunId=other`)).status).toBe(400);
  const recovered = await route("GET", `/api/v1/runs/${recoveredId}`);
  expect(recovered.status).toBe(200);
  expect((await recovered.json()).run).toMatchObject({ id: recoveredId, capsuleId: appA, status: "succeeded" });
  expect(fixture.applyJobs).toHaveLength(applyCalls + 1);
  expect(fixture.applyJobs.at(-1)?.planRun.id).toBe(planRunId);
  expect(await deployStore.getApplyRun(recoveredId)).toMatchObject({
    planRunId, capsuleId: appA, createdBy: OWNER,
    expected: { planRunId, capsuleId: appA, capsuleExecutionAuthorityEpoch: savedPlan!.capsuleExecutionAuthorityEpoch },
  });
  const afterApplyA = (await deployStore.getCapsule(appA))!;
  expect(afterApplyA).toMatchObject({ id: appA, status: "active", currentStateGeneration: 2 });
  const afterApplyConfigId = afterApplyA.installConfigId;
  if (!afterApplyConfigId) throw new Error("successful Apply has no effective InstallConfig");
  const afterApplyConfigA = await operations.capsules.getInstallConfig(afterApplyConfigId);
  expect(afterApplyConfigA).toMatchObject({ id: afterApplyConfigId });
  const afterApplyRunIds = (await operations.listRuns(fixture.workspace.id)).map((r) => r.id).sort();
  expect(afterApplyRunIds).toContain(recoveredId);
  expect(await deployStore.getCapsule(appB)).toEqual(beforeB);

  const member = "tsub_owned_revision_member";
  const memberSession = "sess_owned_revision_member";
  const now = Date.now();
  fixture.accountStore.saveAccount({ subject: member, email: "member@example.test", emailVerified: true, createdAt: now, updatedAt: now });
  fixture.accountStore.saveAccountSession({ sessionId: memberSession, subject: member, createdAt: now, expiresAt: now + 60_000 });
  const admitted = await route("POST", `/api/v1/capsules/${appA}/members`, {
    email: "member@example.test", consent: "connections_and_code",
  });
  expect(admitted.status).toBe(202);
  expect(await fixture.appAccess.resolveAppAccess(member, appA)).toMatchObject({ capsuleId: appA, role: "member" });
  expect(await fixture.appAccess.resolveAppAccess(member, appB)).toBeUndefined();
  expect((await route("GET", `/api/v1/runs/${recoveredId}`, undefined, undefined, memberSession)).status).toBe(200);
  expect((await route("GET", `/api/v1/runs/${installB.planRunId}`, undefined, undefined, memberSession)).status).toBe(403);
  expect((await route("GET", planApplies, undefined, undefined, memberSession)).status).toBe(200);
  const removed = await route("DELETE", `/api/v1/capsules/${appA}/members/${member}`);
  expect(removed.status).toBe(204);
  expect(await fixture.appAccess.resolveAppAccess(member, appA)).toBeUndefined();
  expect((await route("GET", planApplies, undefined, undefined, memberSession)).status).toBe(403);
  expect((await route("GET", `/api/v1/runs/${recoveredId}`, undefined, undefined, memberSession)).status).toBe(403);
  expect((await route("POST", `/api/v1/runs/${planRunId}/apply`, undefined, undefined, memberSession)).status).toBe(403);
  expect((await route("POST", `/api/v1/capsules/${appA}/configuration-plans`,
    change(bodyA.installConfigReAdoption.authorityGuard), "removed-member-config", memberSession)).status).toBe(403);
  expect(fixture.planJobs).toHaveLength(planCalls + 1);
  expect(fixture.applyJobs).toHaveLength(applyCalls + 1);

  expect(await deployStore.getCapsule(appA)).toEqual(afterApplyA);
  expect(await operations.capsules.getInstallConfig(afterApplyConfigId)).toEqual(afterApplyConfigA);
  expect((await operations.listRuns(fixture.workspace.id)).map((r) => r.id).sort()).toEqual(afterApplyRunIds);

  await fixture.accountStore.deleteAccountSession(SESSION);
  expect((await route("GET", `/api/v1/runs/${recoveredId}`)).status).toBe(401);
  expect((await route("POST", `/api/v1/runs/${planRunId}/apply`)).status).toBe(401);
  expect((await route("POST", `/api/v1/capsules/${appB}/configuration-plans`,
    change(bodyB.installConfigReAdoption.authorityGuard), "revoked-session-config")).status).toBe(401);
  expect(fixture.planJobs).toHaveLength(planCalls + 1);
  expect(fixture.applyJobs).toHaveLength(applyCalls + 1);
  expect(await deployStore.getCapsule(appB)).toEqual(beforeB);
  expect(await deployStore.getCapsule(appA)).toEqual(afterApplyA);
  expect(await operations.capsules.getInstallConfig(afterApplyConfigId)).toEqual(afterApplyConfigA);
  expect((await operations.listRuns(fixture.workspace.id)).map((r) => r.id).sort()).toEqual(afterApplyRunIds);
});
