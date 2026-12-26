import { expect, test } from "bun:test";
import type { ApplyRun, PlanRun } from "@takosumi/internal/deploy-control-api";
import type { Capsule } from "takosumi-contract/capsules";
import type { InstallConfig } from "takosumi-contract/install-configs";
import type { SourceSnapshot, SourceSyncRun } from "takosumi-contract/sources";
import type { StoredGitInstallPlan } from "../../../core/domains/install-plans/store.ts";
import { revisionCompatibilityEvidence, revisionSourceEvidence } from "../../../core/domains/install-plans/revision-evidence.ts";
import { installConfigSuccessorDigest, reAdoptionTargetInstallConfigId } from "../../../core/domains/capsules/repository_re_adoption.ts";
import { stableJsonDigest } from "../../../core/shared/runtime/digest.ts";
import { deterministicPlanRunId } from "../../../core/domains/install-plans/source-reservation.ts";
import { approvedRevisionRun } from "../../../worker/src/approved_revision_run.ts";

const planId = "grp_0123456789abcdef";
const capsuleId = "cap-revision";
const workspaceId = "ws-revision";
const sourceId = "src-revision";
const actor = "app-owner";
const runnerProfileId = "operator-runner";
const targetRef = "release-2";
const planRunId = deterministicPlanRunId(planId);
const currentStateVersionId = "state-current";
const baseSnapshotId = "snapshot-base";
const sourceUrl = "https://git.example/team/app.git";

type Plan = StoredGitInstallPlan & {
  readonly operation: "revision";
  readonly revision: NonNullable<StoredGitInstallPlan["revision"]>;
  readonly sourceId: string;
  readonly capsuleId: string;
  readonly installConfigId: string;
  readonly operatorRevisionApproval: {
    readonly runnerProfileId: string;
    readonly priceReviewId: string;
    readonly capsuleId: string;
  };
};

async function fixture(savedReAdoption = false) {
  let phase: "source_sync" | "compatibility_check" | "plan" | "apply" = "source_sync";
  let leaseValid = true;
  let ownerAccountId = actor;
  let workspaceState: "active" | "frozen" = "active";
  let profileId = runnerProfileId;
  let origin = { kind: "revision", ref: targetRef, coordinatorPlanId: planId };
  const source = {
    id: sourceId,
    workspaceId,
    ownerCapsuleId: capsuleId,
    name: "app",
    url: sourceUrl,
    status: "active",
    defaultRef: "main",
    defaultPath: "apps/main",
    authConnectionId: "git-connection",
  };
  const capsule = {
    id: capsuleId,
    workspaceId,
    sourceId,
    installConfigId: "config-revision",
    name: "App",
    environment: "prod",
    status: "active",
    currentStateGeneration: 3,
    currentStateVersionId,
  } as unknown as Capsule;
  const baseConfig: InstallConfig = {
    id: capsule.installConfigId,
    workspaceId,
    runnerId: runnerProfileId,
    modulePath: "apps/main",
  } as InstallConfig;
  let config = baseConfig;
  let savedSnapshotId: string | undefined;
  if (savedReAdoption) {
    const idempotencyKeyHash = "sha256:" + "1".repeat(64);
    const targetConfigId = await reAdoptionTargetInstallConfigId({
      scopeRef: workspaceId, capsuleId, actorSubject: actor, idempotencyKeyHash,
    });
    savedSnapshotId = "snapshot-saved-re-adoption";
    config = {
      ...baseConfig,
      id: targetConfigId,
      installExperience: { repositoryInstallUx: { status: "accepted" } },
      internal: {
        sourceSnapshotId: savedSnapshotId,
        reAdoption: {
          capsuleId,
          actorSubject: actor,
          reason: "Use the saved repository version",
          idempotencyKeyHash,
          requestDigest: "sha256:" + "2".repeat(64),
          previousInstallConfigId: "config-old",
          previousInstallConfigDigest: "sha256:" + "3".repeat(64),
          previousCapsuleStatus: "active",
          previousStateGeneration: 3,
          previousStateVersionId: currentStateVersionId,
          previousExecutionAuthorityEpoch: 8,
          authorityGuard: "sha256:" + "4".repeat(64),
          derivedTargetDigest: "sha256:" + "0".repeat(64),
          baseInstallConfigId: "config-old",
          baseInstallConfigDigest: "sha256:" + "3".repeat(64),
          sourceSnapshotId: savedSnapshotId,
        },
      },
    } as InstallConfig;
    const seal = await installConfigSuccessorDigest(config);
    config = {
      ...config,
      internal: {
        ...config.internal,
        reAdoption: { ...config.internal?.reAdoption!, derivedTargetDigest: seal },
      },
    };
    Object.assign(capsule, { installConfigId: targetConfigId });
  }
  const configDigest = await stableJsonDigest(config);
  const revision = {
    targetRef,
    base: {
      capsuleStateGeneration: 3,
      capsuleStateVersionId: currentStateVersionId,
      installConfigId: config.id,
      installConfigDigest: configDigest,
      sourceAuthConnectionId: "git-connection",
    },
  };
  const plan = {
    id: planId,
    operation: "revision",
    workspaceId,
    createdBy: actor,
    actorSubject: actor,
    requestDigest: "sha256:" + "d".repeat(64),
    idempotencyKeyHash: "sha256:" + "e".repeat(64),
    phase: savedReAdoption ? "analyzing_compatibility" : "syncing_source",
    generation: 2,
    source: { name: "app", url: "https://git.example/team/app", ref: targetRef, path: "apps/main", authConnectionId: "git-connection" },
    capsule: { name: "App", environment: "prod" },
    options: {},
    sourceId,
    capsuleId,
    installConfigId: config.id,
    installConfigBaseId: config.id,
    installConfigBaseDigest: configDigest,
    installModulePath: "apps/main",
    capsuleExecutionAuthorityEpoch: 9,
    workspaceManagementAuthority: { workspaceId, managementState: "active", managementEpoch: 10 },
    runnerComputeProvider: "operator",
    operatorRevisionApproval: { runnerProfileId, priceReviewId: "prep_" + "f".repeat(64), capsuleId },
    revision,
    ...(savedSnapshotId ? { sourceSnapshotId: savedSnapshotId } : {}),
    createdAt: "2026-12-26T00:00:00.000Z",
    updatedAt: "2026-12-26T00:00:00.000Z",
  } as unknown as Plan;
  const sourceEvidence = await revisionSourceEvidence(plan);
  const snapshot: SourceSnapshot = {
    id: savedSnapshotId ?? sourceEvidence.snapshotId,
    sourceId,
    workspaceId,
    origin: "git",
    url: sourceUrl,
    ref: targetRef,
    path: "apps/main",
    resolvedCommit: "b".repeat(40),
    archiveDigest: "sha256:" + "a".repeat(64),
    archiveSizeBytes: 100,
    archiveRef: "archive-next",
    fetchedByRunId: sourceEvidence.runId,
    createdAt: "2026-12-26T00:00:00.000Z",
  } as SourceSnapshot;
  const baselineSnapshot = {
    ...snapshot,
    id: baseSnapshotId,
    ref: "main",
    resolvedCommit: "c".repeat(40),
  } as SourceSnapshot;
  const baselinePlanRun = {
    id: "plan-base",
    workspaceId,
    capsuleId,
    operation: "update",
    source: { kind: "git", commit: baselineSnapshot.resolvedCommit },
    sourceSnapshotId: baselineSnapshot.id,
    status: "succeeded",
  } as unknown as PlanRun;
  const baselineApplyRun = {
    id: "apply-base",
    planRunId: baselinePlanRun.id,
    workspaceId,
    capsuleId,
    operation: "update",
    status: "succeeded",
    stateVersionId: currentStateVersionId,
    expected: { planRunId: baselinePlanRun.id, capsuleId },
  } as unknown as ApplyRun;
  const currentState = {
    id: currentStateVersionId,
    workspaceId,
    capsuleId,
    environment: "prod",
    generation: 3,
    createdByRunId: baselineApplyRun.id,
  };
  const sync: SourceSyncRun = {
    id: sourceEvidence.runId,
    kind: "source_sync",
    workspaceId,
    sourceId,
    coordinatorPlanId: planId,
    runnerProfileId,
    actorAccountId: actor,
    ownershipEpoch: 4,
    appManagementEpoch: 5,
    url: sourceUrl,
    ref: targetRef,
    path: "apps/main",
    archiveRef: "archive-next",
    intent: "manual_plan",
    status: "running",
    requestedSnapshotId: sourceEvidence.snapshotId,
    createdAt: "2026-12-26T00:00:00.000Z",
    updatedAt: "2026-12-26T00:00:00.000Z",
  };
  let planRun: PlanRun = {
    id: planRunId,
    workspaceId,
    capsuleId,
    createdBy: actor,
    operation: "update",
    status: "running",
    runnerProfileId,
    runnerAssignment: { runnerProfileId, executorId: "opentofu.default", selfManaged: false },
    source: { kind: "git", commit: snapshot.resolvedCommit },
    sourceSnapshotId: snapshot.id,
    sourceDigest: "sha256:" + "5".repeat(64),
    variablesDigest: "sha256:" + "6".repeat(64),
    policyDecisionDigest: "sha256:" + "7".repeat(64),
    policy: { status: "passed" },
    planDigest: "sha256:" + "8".repeat(64),
    planArtifact: { kind: "runner-local", ref: "plan", digest: "sha256:" + "8".repeat(64) },
    origin,
    ownershipEpoch: 4,
    appManagementEpoch: 5,
    capsuleExecutionAuthorityEpoch: 9,
    baseStateGeneration: 3,
    capsuleCurrentStateVersionId: currentStateVersionId,
  } as unknown as PlanRun;
  const applyRun: ApplyRun = {
    id: "apply-revision-1",
    planRunId,
    createdBy: actor,
    workspaceId,
    capsuleId,
    operation: "update",
    runnerProfileId,
    status: "running",
    expected: {
      planRunId,
      capsuleId,
      runnerProfileId,
      sourceDigest: planRun.sourceDigest,
      variablesDigest: planRun.variablesDigest,
      policyDecisionDigest: planRun.policyDecisionDigest,
      planDigest: planRun.planDigest,
      planArtifactDigest: planRun.planArtifact?.digest,
      currentStateVersionId,
      capsuleExecutionAuthorityEpoch: 9,
    },
  } as ApplyRun;
  const compatibilityEvidence = await revisionCompatibilityEvidence(plan, snapshot);
  Object.assign(plan, {
    sourceSnapshotId: snapshot.id,
    compatibilityRequestDigest: compatibilityEvidence.requestDigest,
    compatibilityCheckRunId: compatibilityEvidence.runId,
    compatibilityReportId: compatibilityEvidence.reportId,
  });
  const compatibilityRun = {
    id: compatibilityEvidence.runId,
    workspaceId,
    sourceId,
    capsuleId,
    type: "compatibility_check",
    status: "running",
    sourceSnapshotId: snapshot.id,
    createdBy: compatibilityEvidence.createdBy,
    modulePath: "apps/main",
    runnerProfileId,
    actorAccountId: actor,
    ownerCapsuleId: capsuleId,
    ownershipEpoch: 4,
    appManagementEpoch: 5,
  };
  let activeSync = savedReAdoption ? undefined : sync;
  let activePlanRun = planRun;
  const store = {
    getPlanRun: async (id: string) => id === planRunId ? activePlanRun : id === baselinePlanRun.id ? baselinePlanRun : undefined,
    getApplyRun: async (id: string) => id === applyRun.id ? applyRun : id === baselineApplyRun.id ? baselineApplyRun : undefined,
    getStateRecoveryRun: async () => undefined,
    getBackupRun: async () => undefined,
    getStateVersion: async (id: string) => id === currentStateVersionId ? currentState : undefined,
    getCapsule: async (id: string) => id === capsuleId ? capsule : undefined,
    getCapsuleExecutionAuthorityEpoch: async () => 9,
    getWorkspace: async () => ({ id: workspaceId, ownerUserId: actor, type: "personal" }),
    getWorkspaceManagement: async () => ({ workspaceId, managementState: workspaceState, managementEpoch: 10 }),
    getRunnerProfile: async (id: string) => id === profileId ? {
      id, executorId: "opentofu.default", lifecycle: { state: "active" }, availability: { state: "available" },
    } : undefined,
    getSource: async (id: string) => id === sourceId ? source : undefined,
    getSourceSnapshot: async (id: string) => id === snapshot.id ? snapshot : id === baseSnapshotId ? baselineSnapshot : undefined,
    getSourceSyncRun: async (id: string) => activeSync?.id === id ? {
      ...activeSync,
      status: phase === "source_sync" ? "running" as const : "succeeded" as const,
      ...(phase === "source_sync" ? {} : {
        snapshotId: snapshot.id,
        resolvedCommit: snapshot.resolvedCommit,
        archiveDigest: snapshot.archiveDigest,
      }),
    } : undefined,
    getCompatibilityCheckRun: async (id: string) => id === compatibilityRun.id ? compatibilityRun : undefined,
    getInstallConfig: async (id: string) => id === config.id ? config : undefined,
  };
  const plans = {
    get: async (id: string) => id === planId ? plan : undefined,
  };
  const owners = {
    getOwnership: async () => ({
      capsuleId,
      ownerAccountId: ownerAccountId,
      ownershipEpoch: 4,
      managementState: "active" as const,
      managementEpoch: 5,
      storageRoot: "apps/owner",
    }),
  };
  const admit = (action: typeof phase, token = "lease-token-123456", actorId = actor) => {
    const id = action === "source_sync" ? sync.id : action === "compatibility_check"
      ? compatibilityEvidence.runId : action === "plan" ? planRunId : applyRun.id;
    return approvedRevisionRun(
      store as never,
      plans as never,
      async (candidate, kindName, candidateToken) => leaseValid && candidate === id &&
        kindName === (action === "compatibility_check" ? "compatibility_check" : action === "source_sync" ? "source_sync" : action) &&
        candidateToken === token,
      { runId: id, workspaceId, ...(action === "source_sync" ? {} : { capsuleId }), action,
        runLease: { runId: id, leaseToken: token } },
      actorId,
      owners as never,
    );
  };
  return {
    plan,
    admit,
    sourceEvidence,
    compatibilityEvidence,
    setPhase(next: typeof phase) {
      phase = next;
      if (next === "compatibility_check") {
        Object.assign(plan, {
          phase: "analyzing_compatibility",
          sourceSnapshotId: snapshot.id,
          ...(savedReAdoption ? {} : { sourceSyncRunId: sync.id }),
        });
      } else if (next === "plan") {
        Object.assign(plan, { phase: "planning", sourceSnapshotId: snapshot.id,
          sourceSyncRunId: savedReAdoption ? undefined : sync.id });
        activePlanRun = { ...activePlanRun, status: "running", origin };
      } else if (next === "apply") {
        Object.assign(plan, { phase: "reviewable", sourceSnapshotId: snapshot.id,
          sourceSyncRunId: savedReAdoption ? undefined : sync.id, planRunId });
        activePlanRun = { ...activePlanRun, status: "succeeded", origin };
      }
    },
    setOwner(next: string) { ownerAccountId = next; },
    setWorkspaceState(next: "active" | "frozen") { workspaceState = next; },
    setProfile(next: string) { profileId = next; },
    setPlanRunOrigin(next: typeof origin) { origin = next; activePlanRun = { ...activePlanRun, origin: next }; },
    setLeaseValid(next: boolean) { leaseValid = next; },
    setPlanPatch(next: Partial<Plan>) { Object.assign(plan, next); },
    setSync(next: SourceSyncRun | undefined) { activeSync = next; },
  };
}

test("operator revision approval binds SourceSync, compatibility, Plan, and Apply identities", async () => {
  const f = await fixture();
  expect(await f.admit("source_sync")).toMatchObject({
    stage: "revision", phase: "source_sync", installPlanId: planId, workId: planId,
    capsuleId, appId: capsuleId, runnerProfileId,
  });
  f.setPhase("compatibility_check");
  expect(await f.admit("compatibility_check")).toMatchObject({
    stage: "revision", phase: "compatibility_check", installPlanId: planId, workId: planId,
  });
  f.setPhase("plan");
  expect(await f.admit("plan")).toMatchObject({
    stage: "revision", phase: "plan", installPlanId: planId, planRunId, workId: planRunId,
  });
  f.setPhase("apply");
  expect(await f.admit("apply")).toMatchObject({
    stage: "revision", phase: "apply", installPlanId: planId, planRunId, workId: planRunId,
  });
});

test("saved re-adoption authorizes only the original locked snapshot as compatibility-only work", async () => {
  const f = await fixture(true);
  f.setPhase("compatibility_check");
  expect(await f.admit("compatibility_check")).toMatchObject({
    stage: "revision", phase: "compatibility_check", savedSnapshotOnly: true,
    installPlanId: planId, workId: planId,
  });
});

test("revision admission fails closed when payer, owner, workspace, profile, origin, or D1 lease changes", async () => {
  const f = await fixture();
  f.setOwner("different-owner");
  expect(await f.admit("source_sync")).toBeUndefined();
  f.setOwner(actor);
  f.setWorkspaceState("frozen");
  expect(await f.admit("source_sync")).toBeUndefined();
  f.setWorkspaceState("active");
  f.setProfile("different-profile");
  expect(await f.admit("source_sync")).toBeUndefined();
  f.setProfile(runnerProfileId);
  f.setPlanRunOrigin({ kind: "revision", ref: "wrong-ref", coordinatorPlanId: planId });
  f.setPhase("plan");
  expect(await f.admit("plan")).toBeUndefined();
  f.setPlanRunOrigin({ kind: "revision", ref: targetRef, coordinatorPlanId: planId });
  f.setLeaseValid(false);
  f.setPhase("source_sync");
  expect(await f.admit("source_sync")).toBeUndefined();
});

test("a compatibility run without SourceSync cannot infer saved re-adoption from an unrelated snapshot", async () => {
  const f = await fixture();
  f.setPhase("compatibility_check");
  f.setSync(undefined);
  expect(await f.admit("compatibility_check")).toBeUndefined();
});
