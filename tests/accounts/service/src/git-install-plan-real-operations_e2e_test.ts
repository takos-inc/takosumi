import { expect, test } from "bun:test";

import { ACCOUNT_SESSION_COOKIE_NAME } from "../../../../accounts/service/src/account-session.ts";
import { handleControlRoute } from "../../../../accounts/service/src/control-routes.ts";
import { InMemoryAccountsStore } from "../../../../accounts/service/src/store.ts";
import { createTakosumiService } from "../../../../core/bootstrap.ts";
import { ObjectKeyArtifactReferenceAllocator } from "../../../../core/adapters/storage/artifact-references.ts";
import { PartitionedSecretBoundaryCrypto } from "../../../../core/adapters/secret-store/memory.ts";
import { defaultCapsuleInstallConfig } from "../../../../core/domains/capsules/default_install_config.ts";
import { InMemoryOpenTofuControlStore } from "../../../../core/domains/deploy-control/store.ts";
import type { EnqueueRun, OpenTofuRunner } from "../../../../core/domains/deploy-control/mod.ts";
import { DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID, DEFAULT_OPENTOFU_RUNNER_PROFILE_ID } from "../../../../core/domains/deploy-control/runner_profiles.ts";
import { approvedInstallRun } from "../../../../worker/src/approved_install_run.ts";
import { REFERENCE_CREDENTIAL_RECIPE_COMPOSITION } from "../../../../providers/registry.ts";

import {
  FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
  fixtureExecutionEvidence,
} from "../../../helpers/deploy-control/model_fixture.ts";

async function composeInstall(options?: {
  readonly enqueueRun: EnqueueRun;
  readonly plan: OpenTofuRunner["plan"];
  readonly apply: OpenTofuRunner["apply"];
  readonly paidFirstCreate?: boolean;
  readonly commercialBilling?: boolean;
}) {
  const deployStore = new InMemoryOpenTofuControlStore();
  const provider = "registry.opentofu.org/hashicorp/random";
  const sourceCommit = "a".repeat(40);
  let connectionId = "conn_firstcreate01";
  const profile = DEFAULT_OPENTOFU_RUNNER_PROFILE_ID;
  let createScope = { runnerProfileId: profile, sourceCommit, connectionId,
    allowedResources: [{ providerSource: provider, type: "random_pet" }], maxAdditions: 1 };
  const defaultConfig = defaultCapsuleInstallConfig();
  // Git execution is the external boundary. Coordinator, Source, Capsule,
  // and ledger operations all use their production service implementations.
  const runner: OpenTofuRunner = {
    plan: options?.plan ?? (async () => { throw new Error("Plan execution is outside this test"); }),
    apply: options?.apply ?? (async () => { throw new Error("Apply execution is outside this test"); }),
    sourceSync: async () => ({
      resolvedCommit: sourceCommit,
      archiveDigest: `sha256:${"b".repeat(64)}`,
      archiveSizeBytes: 64,
      repositoryInstallMetadata: { status: "absent" },
      repositoryManifest: { status: "absent" },
      repositoryModules: {
        status: "ready",
        scopePath: ".",
        modules: [{
          path: ".",
          providerPackages: options?.paidFirstCreate ? [{ source: provider, version: "3.6.0" }] : [],
          rootProviderRequirements: options?.paidFirstCreate ? [{ source: provider, moduleLocalName: "random" }] : [],
        }],
      },
    }),
    readCapsuleSourceFiles: async () => [{
      path: "main.tf",
      text: options?.paidFirstCreate
        ? 'terraform {\n  required_providers {\n    random = {\n      source = "hashicorp/random"\n      version = "3.6.0"\n    }\n  }\n}\nprovider "random" {}\nresource "random_pet" "app" {\n  length = 2\n}\noutput "ready" { value = "yes" }\n'
        : "output \"ready\" { value = \"yes\" }\n",
    }],
  };
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
    opentofuRunner: runner,
    ...(options?.paidFirstCreate ? {
      operatorInstallConfigs: [{ ...defaultConfig, policy: { ...defaultConfig.policy,
        providerCredentials: { requiredProviders: [provider] } } }],
      secretCrypto: new PartitionedSecretBoundaryCrypto({
        globalPassphrase: "paid-first-create-fixture-passphrase-0123456789",
      }),
      ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
      defaultRunnerPresentation: { profileId: profile, executorId: DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
        connectionName: "Test paid execution", computeProvider: "operator" as const },
      readOperatorInstallExecutionReview: async ({ stage }: { stage?: string }) => ({
        status: "ready" as const, priceReviewId: stage === "plan_apply"
          ? "prep_" + "2".repeat(64) : "prep_" + "1".repeat(64),
      }),
      readOperatorInitialInstallBudgetReview: async () => ({ status: "ready" as const,
        preparationPriceReviewId: "prep_" + "1".repeat(64),
        planApplyPriceReviewId: "prep_" + "2".repeat(64),
        totalInstallMaximumMicros: 200_000 as const, createScope }),
      readOperatorPreparedInstallReview: async () => ({ status: "ready" as const,
        maximumMicros: 100_000 as const, connectionUpdatedAt: "2020-01-01T00:00:00.000Z",
        planApplyPriceReviewId: "prep_" + "2".repeat(64), createScope }),
      ...(options.commercialBilling ? {
        billingEnforcementRequired: true,
        billingExtensionFactory: { create: () => ({
          showbackRater: {
            ratePlan: async () => ({ ratingStatus: "rated" as const, usdMicros: 10_000 }),
            rateUsage: async () => ({ ratingStatus: "rated" as const, usdMicros: 0 }),
          },
          billingEnforcement: {
            reservePlanBilling: async () => ({ reasons: [] }),
            assertReservationSatisfied: async () => {},
            captureRunBilling: async () => {},
            releaseReservation: async () => {},
          },
          quotaPolicy: { evaluatePlanQuota: async () => ({ reasons: [] }) },
        }) },
      } : {}),
    } : {}),
    ...(options ? {
      enqueueRun: options.enqueueRun, executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    } : {}),
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
  });
  const workspace = await operations.workspaces.createWorkspace({
    handle: "install-composition",
    displayName: "Install composition",
    type: "personal",
    ownerUserId: "user_install_composition",
  });
  if (options?.paidFirstCreate) {
    const registered = await operations.createConnection({ workspaceId: workspace.id, provider,
      credentialRecipe: { id: "generic-env", authMode: "env", secretPartition: "provider-credentials" },
      scope: "workspace", displayName: "Test provider connection",
      values: { RANDOM_TEST_TOKEN: "fixture-only" } },
      await operations.workspaces.captureManagementAuthority(workspace.id),
      "user_install_composition");
    connectionId = registered.connection.id;
    createScope = { ...createScope, connectionId };
    // The external provider verifier is a fixture boundary. Keep the real
    // registered sealed value and mark only this test connection verified.
    await deployStore.putConnection({ ...registered.connection, status: "verified" });
  }
  const accountStore = new InMemoryAccountsStore();
  const now = Date.now();
  accountStore.saveAccount({
    subject: "user_install_composition",
    email: "installer@example.test",
    displayName: "Installer",
    createdAt: now,
    updatedAt: now,
  });
  accountStore.saveAccountSession({
    sessionId: "sess_install_composition",
    subject: "user_install_composition",
    createdAt: now,
    expiresAt: now + 60_000,
  });

  async function route(method: string, path: string, body?: unknown, key?: string) {
    const url = new URL(`https://app.takosumi.test${path}`);
    const response = await handleControlRoute({
      request: new Request(url, {
        method,
        headers: {
          cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=sess_install_composition`,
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

  return { operations, deployStore, workspace, route, sourceCommit, createScope, connectionId, provider };
}

test("composed install routes create owned Source, sync, and Capsule authority while claiming a recorded legacy Source", async () => {
  const { operations, deployStore, workspace, route } = await composeInstall();
  const created = await route(
    "POST",
    `/api/v1/workspaces/${workspace.id}/install-plans`,
    {
      source: {
        name: "example",
        url: "https://github.com/takos/example.git",
        ref: "main",
        path: ".",
      },
      capsule: { name: "example", environment: "production" },
      options: { modulePath: ".", providerBindings: [] },
    },
    "composed-install",
  );
  expect(created.status).toBe(201);
  const planId = (await created.json()).installPlan.id as string;

  const registered = await route("POST", `/api/v1/install-plans/${planId}/reconcile`);
  expect(registered.status).toBe(200);
  const sourceId = (await registered.json()).installPlan.sourceId as string;
  const source = await deployStore.getSource(sourceId);
  expect(source).toMatchObject({
    id: sourceId,
    workspaceId: workspace.id,
    ownerCapsuleId: `cap_${planId.replace(/[^A-Za-z0-9]/gu, "").slice(-16)}`,
    createdByInstallPlanId: planId,
    name: "example",
    url: "https://github.com/takos/example",
    defaultRef: "main",
    defaultPath: ".",
  });

  const queued = await route("POST", `/api/v1/install-plans/${planId}/reconcile`);
  expect(queued.status).toBe(200);
  const next = (await queued.json()).installPlan;
  const syncId = next.sourceSyncRunId as string;
  expect(next).toMatchObject({
    phase: "syncing_source",
    sourceId,
  });
  expect(syncId).toMatch(/^ssr_[0-9a-f]{16}$/u);
  const sync = await deployStore.getSourceSyncRun(syncId);
  expect(sync).toMatchObject({
    workspaceId: workspace.id,
    sourceId,
    url: source?.url,
    ref: "main",
    path: ".",
    intent: "manual_plan",
    status: "succeeded",
    snapshotId: expect.stringMatching(/^snap_[0-9a-f]{16}$/u),
  });
  expect((await operations.gitInstallPlans.get(planId))?.sourceSyncRunId).toBe(sync?.id);

  let phase = next.phase as string;
  let installConfigId: string | undefined;
  let capsuleId: string | undefined;
  for (let step = 0; step < 6 && phase !== "planning"; step += 1) {
    const advanced = await route("POST", `/api/v1/install-plans/${planId}/reconcile`);
    expect(advanced.status).toBe(200);
    const plan = (await advanced.json()).installPlan;
    phase = plan.phase;
    installConfigId = plan.installConfigId;
    capsuleId = plan.capsuleId;
  }
  expect(phase).toBe("planning");
  expect(capsuleId).toBeString();
  expect(installConfigId).toBeString();
  const capsule = await deployStore.getCapsule(capsuleId!);
  expect(capsule).toMatchObject({
    id: capsuleId,
    sourceId,
    installConfigId,
    installingPrincipalId: "user_install_composition",
    status: "pending",
  });
  expect(capsule?.ownerAccountId).toBeUndefined();
  expect((await operations.appOwnership.getOwnership(capsuleId!))?.ownerAccountId).toBe("user_install_composition");
  expect((await deployStore.getSource(sourceId))?.ownerCapsuleId).toBe(capsuleId);

  const planned = await route("POST", `/api/v1/install-plans/${planId}/reconcile`);
  expect(planned.status).toBe(200);
  const planRunId = (await planned.json()).installPlan.planRunId as string;
  expect(planRunId).toMatch(/^plan_[A-Za-z0-9]{16}$/u);
  const run = await deployStore.getPlanRun(planRunId);
  expect(run).toMatchObject({
    id: planRunId,
    capsuleId,
    createdBy: "user_install_composition",
    ownershipEpoch: 0,
  });
  const replay = await route("POST", `/api/v1/install-plans/${planId}/reconcile`);
  expect(replay.status).toBe(200);
  expect((await replay.json()).installPlan.planRunId).toBe(planRunId);
  expect((await operations.listRuns(workspace.id)).filter((candidate) =>
    candidate.id === planRunId
  )).toHaveLength(1);

  const installConfig = await operations.capsules.getInstallConfig(installConfigId!);
  const otherCreatedAt = new Date().toISOString();
  await expect(operations.capsules.createCapsuleInitialAuthority({
    capsuleId: "cap_other_install_composition",
    providerBindingSetId: "ipcset_other_install_composition",
    workspaceId: workspace.id,
    name: "other-app",
    environment: "production",
    sourceId,
    installingPrincipalId: "user_install_composition",
    installConfig: {
      ...installConfig,
      id: "icfg_other_install_composition",
      createdAt: otherCreatedAt,
      updatedAt: otherCreatedAt,
    },
    providerBindings: [],
  })).rejects.toMatchObject({
    code: "failed_precondition",
    details: { reason: "source_owned_by_another_app" },
  });
  expect(await deployStore.getCapsule("cap_other_install_composition"))
    .toBeUndefined();

  // A coordinator row from the prior release may have recorded an ownerless
  // Source. Resume that exact row through the same composed route. The real
  // Capsule store must atomically claim the Source for this app.
  const legacySource = await operations.createSource({
    workspaceId: workspace.id,
    name: "legacy",
    url: "https://github.com/takos/example",
    defaultRef: "main",
    defaultPath: ".",
  });
  expect((await deployStore.getSource(legacySource.source.id))?.ownerCapsuleId)
    .toBeUndefined();
  const legacyCreated = await route(
    "POST",
    `/api/v1/workspaces/${workspace.id}/install-plans`,
    {
      source: {
        name: "legacy",
        url: "https://github.com/takos/example.git",
        ref: "main",
        path: ".",
      },
      capsule: { name: "legacy", environment: "production" },
      options: { modulePath: ".", providerBindings: [] },
    },
    "composed-legacy-install",
  );
  expect(legacyCreated.status).toBe(201);
  const legacyPlanId = (await legacyCreated.json()).installPlan.id as string;
  const legacyPlan = (await operations.gitInstallPlans.get(legacyPlanId))!;
  const recorded = await operations.gitInstallPlans.transitionUnleased({
    id: legacyPlanId,
    expectedGeneration: legacyPlan.generation,
    expectedPhase: legacyPlan.phase,
    plan: {
      ...legacyPlan,
      generation: legacyPlan.generation + 1,
      sourceId: legacySource.source.id,
    },
    at: new Date().toISOString(),
  });
  expect(recorded.status).toBe("updated");
  let legacyPhase = "syncing_source";
  let legacyCapsuleId: string | undefined;
  for (let step = 0; step < 7 && legacyPhase !== "planning"; step += 1) {
    const advanced = await route("POST", `/api/v1/install-plans/${legacyPlanId}/reconcile`);
    expect(advanced.status).toBe(200);
    const plan = (await advanced.json()).installPlan;
    legacyPhase = plan.phase;
    legacyCapsuleId = plan.capsuleId;
  }
  expect(legacyPhase).toBe("planning");
  expect(legacyCapsuleId).toBeString();
  expect(await deployStore.getCapsule(legacyCapsuleId!)).toMatchObject({
    sourceId: legacySource.source.id,
    installingPrincipalId: "user_install_composition",
  });
  expect((await deployStore.getSource(legacySource.source.id))?.ownerCapsuleId)
    .toBe(legacyCapsuleId);
});

test.each([
  { name: "a browser confirmation queues the exact first install and finishes without further HTTP commands", creates: false },
  { name: "new resources wait for a reviewed Apply, then finish while the browser is gone", creates: true },
])("$name", async ({ creates }) => {
  const queue: Parameters<EnqueueRun>[0][] = [];
  const digest = "sha256:" + "c".repeat(64);
  let executions = 0;
  const { route, operations, deployStore } = await composeInstall({
    enqueueRun: async (dispatch) => { queue.push(dispatch); },
    plan: async () => ({
      planDigest: digest,
      planArtifact: {
        kind: "runner-local", ref: "runner-local://plan/tfplan", digest,
        contentType: "application/vnd.opentofu.plan",
      },
      providerLockArtifact: null, requiredProviders: [], providerInstallation: [],
      summary: { add: creates ? 1 : 0, change: 0, destroy: 0 },
      planResourceChanges: creates
        ? [{ type: "terraform_data", address: "terraform_data.app", actions: ["create"] }]
        : [],
    }),
    apply: async (job) => {
      executions++;
      return {
        stateDigest: "sha256:" + "d".repeat(64),
        outputs: { ready: { sensitive: false, value: "yes" } },
        rawOutputRef: job.rawOutputRef, providerInstallation: [],
        executionEvidence: fixtureExecutionEvidence(job, "apply"),
      };
    },
  });
  const create = await route("POST", "/api/v1/install-plans", {
    mode: "attempt", source: { url: "https://github.com/takos/example.git", ref: "main" },
  }, "background-install");
  expect(create.status).toBe(201);
  let attempt = await create.json();
  const path = "/api/v1/install-plans/" + attempt.installPlan.id;
  for (let i = 0; i < 9 && attempt.userAction.kind === "wait"; i++) {
    const response = await route("POST", path + "/reconcile");
    expect(response.status).toBe(200);
    attempt = await response.json();
  }
  expect(attempt.userAction.kind).toBe("provide_inputs");
  expect(attempt.canInstallInBackground).toBe(true);
  expect(queue).toHaveLength(0);
  const answer = { expectedGeneration: attempt.installPlan.generation, continue: true, installWhenReady: true };
  const accepted = await route("PATCH", path, answer);
  const receipt = await accepted.json();
  expect(accepted.status).toBe(200);
  expect(receipt).toMatchObject({ backgroundInstall: { stage: "preparing" } });
  const { capsuleId, planRunId, workspaceId } = receipt.installPlan;
  expect(queue).toHaveLength(1);
  expect(queue[0]).toMatchObject({ action: "plan", runId: planRunId, workspaceId });
  // The browser is gone. Only the same queue consumer that runs in the
  // deployed service dispatches jobs; neither dispatch needs a session.
  const dispatch = queue.shift()!;
  await operations.dispatchQueuedRun(dispatch);
  const plan = await deployStore.getPlanRun(planRunId);
  expect(plan?.status).toBe("succeeded");
  expect(plan?.requiresApproval).not.toBe(true);
  if (creates) {
    expect(queue).toHaveLength(0);
    expect(executions).toBe(0);
    const waiting = await route("GET", path);
    expect((await waiting.json()).backgroundInstall).toEqual({ stage: "review" });
    await operations.dispatchQueuedRun(dispatch);
    expect(queue).toHaveLength(0);
    const approved = await route("POST", "/api/v1/runs/" + planRunId + "/apply", {});
    expect(approved.status).toBe(201);
    expect((await approved.json()).run.id).toBe(queue[0]!.runId);
    const afterClick = await route("GET", path + "?summary=0");
    expect((await afterClick.json()).backgroundInstall).toMatchObject({ stage: "installing" });
    expect(executions).toBe(0);
  }
  expect(queue).toHaveLength(1);
  const apply = queue.shift()!;
  expect(apply).toMatchObject({ action: "apply", workspaceId });
  await operations.dispatchQueuedRun(apply);
  await operations.dispatchQueuedRun(dispatch);
  expect(queue).toHaveLength(0);
  expect(executions).toBe(1);
  expect((await deployStore.getPlanRun(planRunId))?.appliedApplyRunId).toBe(apply.runId);
  expect(await deployStore.getCapsule(capsuleId)).toMatchObject({ currentStateGeneration: 1 });
  const completed = await route("GET", path);
  expect(completed.status).toBe(200);
  const full = await completed.json();
  expect(full.backgroundInstall).toEqual({ stage: "complete", applyRunId: apply.runId });
  expect(full.reviewSummary).toBeDefined();
  const status = await route("GET", path + "?summary=0");
  expect(status.status).toBe(200);
  const compact = await status.json();
  expect(compact.reviewSummary).toBeUndefined();
  expect(compact.backgroundInstall).toEqual(full.backgroundInstall);
  expect((await route("PATCH", path, answer)).status).toBe(409);
  expect(executions).toBe(1);
  expect(queue).toHaveLength(0);
});

test.each([
  { name: "one reviewed Host-priced first create plans and applies in the background through live Run admission", unsafe: false, commercialBilling: false },
  { name: "a first create outside the reviewed resource scope stays at manual review", unsafe: true, commercialBilling: false },
  { name: "a first create with commercial billing evidence stays at manual review", unsafe: false, commercialBilling: true },
])("$name", async ({ unsafe, commercialBilling }) => {
  const queue: Parameters<EnqueueRun>[0][] = [];
  const admitted: string[] = [];
  const digest = "sha256:" + "c".repeat(64);
  let operations: Awaited<ReturnType<typeof createTakosumiService>>["operations"];
  let deployStore: InMemoryOpenTofuControlStore;
  let applyExecutions = 0;
  const providerInstallation = [{ provider: "registry.opentofu.org/hashicorp/random",
    mirrored: true, installationMethod: "filesystem_mirror" as const, attested: true,
    attestationMethod: "forced_filesystem_mirror_init" as const,
    mirrorPath: "/opt/opentofu/provider-mirror/registry.opentofu.org/hashicorp/random",
    installedDigest: "sha256:" + "e".repeat(64) }];
  const admit = async (action: "plan" | "apply", runId: string, capsuleId: string,
    control: Parameters<OpenTofuRunner["plan"]>[1]) => {
    const lease = control?.runLease;
    expect(lease?.runId).toBe(runId);
    const live = action === "plan" ? await deployStore.getPlanRun(runId) : await deployStore.getApplyRun(runId);
    const result = await approvedInstallRun(deployStore, operations.gitInstallPlans,
      async (id, kind, token) => id === runId && kind === action &&
        deployStore.getRunLeaseToken(id) === token,
      { workspaceId: live!.workspaceId, capsuleId, runId, runLease: lease, action },
      "user_install_composition", operations.appOwnership!);
    expect(result).toMatchObject({ phase: action, runnerProfileId: DEFAULT_OPENTOFU_RUNNER_PROFILE_ID,
      priceReviewId: "prep_" + "2".repeat(64) });
    admitted.push(action);
  };
  const fixture = await composeInstall({
    paidFirstCreate: true,
    commercialBilling,
    enqueueRun: async (dispatch) => { queue.push(dispatch); },
    plan: async (job, control) => {
      await admit("plan", job.planRun.id, job.planRun.capsuleId, control);
      return { sourceCommit: fixture.sourceCommit, planDigest: digest,
        planArtifact: { kind: "runner-local", ref: "runner-local://plan/tfplan",
        digest, contentType: "application/vnd.opentofu.plan" },
        providerLockDigest: "sha256:" + "e".repeat(64),
        providerLockArtifact: { kind: "object-storage", ref: `r2://fixture/runs/${job.planRun.id}/provider-lockfile.hcl`,
          digest: "sha256:" + "e".repeat(64), sizeBytes: 24,
          contentType: "application/vnd.opentofu.lock.hcl", createdAt: 1 },
        requiredProviders: [fixture.provider], providerInstallation,
        summary: { add: 1, change: 0, destroy: 0 },
        planResourceChanges: [{ type: unsafe ? "random_id" : "random_pet", providerSource: fixture.provider,
          address: unsafe ? "random_id.app" : "random_pet.app", actions: ["create"] }] };
    },
    apply: async (job, control) => {
      await admit("apply", job.applyRun.id, job.applyRun.capsuleId, control);
      applyExecutions++;
      return { stateDigest: "sha256:" + "d".repeat(64),
        outputs: { ready: { sensitive: false, value: "yes" } }, rawOutputRef: job.rawOutputRef,
        providerInstallation, executionEvidence: fixtureExecutionEvidence(job, "apply") };
    },
  });
  ({ operations, deployStore } = fixture);
  const { workspace, route, sourceCommit, provider, connectionId } = fixture;
  const preference = await route("PUT", `/api/v1/workspaces/${workspace.id}/install-plans/runner-preference`,
    { expectedRevision: 0, runnerProfileId: DEFAULT_OPENTOFU_RUNNER_PROFILE_ID });
  expect(preference.status).toBe(200);
  const created = await route("POST", `/api/v1/workspaces/${workspace.id}/install-plans`, {
    mode: "attempt", source: { url: "https://github.com/takos/example.git", ref: sourceCommit },
    options: { runnerProfileId: DEFAULT_OPENTOFU_RUNNER_PROFILE_ID },
    executionReview: { runnerProfileId: DEFAULT_OPENTOFU_RUNNER_PROFILE_ID,
      runnerPreferenceRevision: 1, payer: "operator", priceReviewId: "prep_" + "1".repeat(64),
      acknowledged: true },
  }, "paid-first-create");
  expect(created.status).toBe(201);
  const id = (await created.json()).installPlan.id as string;
  const path = `/api/v1/install-plans/${id}`;
  let paused: any;
  for (let i = 0; i < 10; i++) {
    const response = await route("POST", path + "/reconcile");
    expect(response.status).toBe(200);
    paused = await response.json();
    if (paused.installPlan.phase === "awaiting_input") break;
  }
  expect(paused.installPlan.phase).toBe("awaiting_input");
  const selected = await route("PATCH", path, { expectedGeneration: paused.installPlan.generation,
    providerBindings: [{ provider, moduleLocalName: "random", connectionId }] });
  expect(selected.status).toBe(200);
  const offered = await (await route("GET", path)).json();
  expect(offered.preparedCreateReviewId).toMatch(/^pcr_[0-9a-f]{64}$/u);
  expect(offered.planExecutionReview).toMatchObject({ status: "ready",
    priceReviewId: "prep_" + "2".repeat(64) });
  expect(queue).toHaveLength(0);
  const answer = { expectedGeneration: offered.installPlan.generation,
    continue: true, installWhenReady: true,
    preparedCreateReviewId: offered.preparedCreateReviewId,
    planExecutionReview: { runnerProfileId: DEFAULT_OPENTOFU_RUNNER_PROFILE_ID,
      runnerPreferenceRevision: 1, payer: "operator", priceReviewId: offered.planExecutionReview.priceReviewId,
      acknowledged: true, capsuleId: offered.planExecutionReview.capsuleId,
      planRunId: offered.planExecutionReview.planRunId } };
  const connection = (await deployStore.getConnection(connectionId))!;
  await deployStore.putConnection({ ...connection, status: "pending" });
  const changedConnection = await route("PATCH", path, answer);
  expect(changedConnection.status).toBe(409);
  expect((await changedConnection.json()).error.code).toBe("automatic_create_unavailable");
  expect(queue).toHaveLength(0);
  await deployStore.putConnection(connection);
  const accepted = await route("PATCH", path, answer);
  expect(accepted.status).toBe(200);
  const receipt = await accepted.json();
  expect(receipt.backgroundInstall).toEqual({ stage: "preparing" });
  expect(queue).toHaveLength(1);
  expect(queue[0]?.action).toBe("plan");
  await operations.dispatchQueuedRun(queue.shift()!);
  expect(admitted).toEqual(["plan"]);
  const planRunId = receipt.installPlan.planRunId as string;
  const plan = await deployStore.getPlanRun(planRunId);
  expect(plan?.initialInstall?.authorizedCreate).toMatchObject(fixture.createScope);
  expect(plan?.status).toBe("succeeded");
  expect(plan?.requiresApproval).not.toBe(true);
  const billing = plan?.auditEvents.filter((event) => event.type === "plan.policy_evaluated")
    .at(-1)?.data?.billing;
  expect(billing).toMatchObject({ mode: "disabled", blocked: false,
    estimatedUsdMicros: commercialBilling ? 10_000 : 0 });
  if (commercialBilling) expect(billing).toHaveProperty("ratingStatus", "rated");
  else expect(billing).not.toHaveProperty("ratingStatus");
  if (unsafe || commercialBilling) {
    expect(queue).toHaveLength(0);
    expect(applyExecutions).toBe(0);
    const reviewed = await (await route("GET", path)).json();
    expect(reviewed.backgroundInstall).toEqual({ stage: "review" });
    return;
  }
  expect(queue).toHaveLength(1);
  expect(queue[0]?.action).toBe("apply");
  await operations.dispatchQueuedRun(queue.shift()!);
  expect(admitted).toEqual(["plan", "apply"]);
  expect(applyExecutions).toBe(1);
  expect(queue).toHaveLength(0);
  const completed = await (await route("GET", path)).json();
  expect(completed.backgroundInstall).toMatchObject({ stage: "complete" });
  expect(await deployStore.getCapsule(receipt.installPlan.capsuleId)).toMatchObject({
    status: "active", currentStateGeneration: 1 });
  const app = await route("GET", `/api/v1/capsules/${receipt.installPlan.capsuleId}/app`);
  expect(app.status).toBe(200);
});
