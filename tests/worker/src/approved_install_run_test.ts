import { expect, test } from "bun:test";
import type { ApplyRun, PlanRun } from "takosumi-contract/internal-deploy-control-api";
import type { Capsule } from "takosumi-contract/capsules";
import type { Workspace } from "takosumi-contract/workspaces";
import type { StoredGitInstallPlan } from "../../../core/domains/install-plans/store.ts";
import { approvedInstallRun } from "../../../worker/src/approved_install_run.ts";

const attemptId = "gip_0123456789abcdef";
const capsuleId = "cap_0123456789abcdef";
const planRunId = "plan_0123456789abcdef";
const applyRunId = "apply_0123456789abcdef";
const workspaceId = "ws-install";
const actor = "account-owner";
const profileId = "opentofu-default";
const planDigest = "sha256:" + "a".repeat(64);
const acceptedPrice = "prep_" + "b".repeat(64);

function fixture(scope: "account" | "workspace" = "account") {
  let phase: "plan" | "apply" = "plan";
  let runStatus: PlanRun["status"] = "running";
  let planPhase: StoredGitInstallPlan["phase"] = "planning";
  let paidProvider: StoredGitInstallPlan["runnerComputeProvider"] = "operator";
  let activeOwner = true;
  let activeWorkspace = true;
  let activeMembership = true;
  let planLinkPersisted = true;
  let currentPreference = { revision: 7, runnerProfileId: profileId };
  let leaseValid = true;
  const planRun = {
    id: planRunId,
    workspaceId,
    createdBy: actor,
    ownershipEpoch: 3,
    appManagementEpoch: 4,
    capsuleId,
    source: { kind: "git", sourceId: "src-install" },
    sourceId: "src-install",
    sourceSnapshotId: "snapshot-install",
    sourceDigest: "sha256:" + "c".repeat(64),
    operation: "create",
    runnerProfileId: profileId,
    runnerAssignment: {
      runnerProfileId: profileId,
      executorId: "opentofu.default",
      selfManaged: false,
    },
    requiredProviders: [],
    status: runStatus,
    policy: { status: "passed" },
    policyDecisionDigest: "sha256:" + "d".repeat(64),
    variablesDigest: "sha256:" + "e".repeat(64),
    capsuleCurrentStateVersionId: null,
    capsuleExecutionAuthorityEpoch: 9,
    baseStateGeneration: 0,
    planDigest,
    planArtifact: { kind: "runner-local", ref: "artifact", digest: planDigest },
    initialInstall: {
      attemptId,
      ownerAccountId: actor,
      ownershipEpoch: 3,
      managementEpoch: 4,
    },
  } as unknown as PlanRun;
  const plan = {
    id: attemptId,
    workspaceId,
    createdBy: actor,
    actorSubject: actor,
    operation: "install",
    mode: "attempt",
    creationAttempted: true,
    phase: planPhase,
    generation: 3,
    capsuleId,
    planRunId,
    sourceId: "src-install",
    sourceSnapshotId: "snapshot-install",
    installConfigId: "cfg-install",
    runnerComputeProvider: paidProvider,
    options: { runnerProfileId: profileId },
    workspaceManagementAuthority: {
      workspaceId,
      managementState: "active",
      managementEpoch: 11,
    },
    operatorExecutionReview: {
      scope,
      runnerProfileId: profileId,
      runnerPreferenceRevision: 7,
      priceReviewId: "prep_" + "0".repeat(64),
    },
    operatorPlanApplyApproval: {
      scope,
      runnerProfileId: profileId,
      runnerPreferenceRevision: 7,
      priceReviewId: acceptedPrice,
      capsuleId,
      planRunId,
      confirmedGeneration: 1,
    },
  } as unknown as StoredGitInstallPlan;
  const applyRun = {
    id: applyRunId,
    planRunId,
    createdBy: actor,
    workspaceId,
    capsuleId,
    operation: "create",
    runnerProfileId: profileId,
    status: "running",
    expected: {
      planRunId,
      capsuleId,
      runnerProfileId: profileId,
      sourceDigest: planRun.sourceDigest,
      variablesDigest: planRun.variablesDigest,
      policyDecisionDigest: planRun.policyDecisionDigest,
      planDigest,
      planArtifactDigest: planDigest,
      currentStateVersionId: null,
      capsuleExecutionAuthorityEpoch: 9,
    },
  } as unknown as ApplyRun;
  const capsule = {
    id: capsuleId,
    workspaceId,
    sourceId: "src-install",
    installConfigId: "cfg-install",
    status: "pending",
    currentStateGeneration: 0,
  } as unknown as Capsule;
  const workspace = {
    id: workspaceId,
    ownerUserId: scope === "account" ? actor : "workspace-owner",
    type: scope === "account" ? "personal" : "organization",
  } as Workspace;
  const membership = {
    id: "member-install",
    workspaceId,
    accountId: actor,
    status: "active" as const,
    roles: ["admin" as const],
    createdAt: "2026-12-26T00:00:00.000Z",
    updatedAt: "2026-12-26T00:00:00.000Z",
  };
  const store = {
    getPlanRun: async (id: string) => id === planRunId ? { ...planRun, status: runStatus } : undefined,
    getApplyRun: async (id: string) => id === applyRunId ? applyRun : undefined,
    getCapsule: async (id: string) => id === capsuleId && activeOwner ? capsule : undefined,
    getCapsuleExecutionAuthorityEpoch: async () => 9,
    getWorkspace: async () => workspace,
    getWorkspaceMember: async () => scope === "workspace"
      ? { ...membership, status: activeMembership ? "active" as const : "suspended" as const }
      : undefined,
    getWorkspaceManagement: async () => activeWorkspace
      ? { workspaceId, managementState: "active" as const, managementEpoch: 11 }
      : { workspaceId, managementState: "frozen" as const, managementEpoch: 12 },
    getRunnerProfile: async () => ({
      id: profileId,
      executorId: "opentofu.default",
      lifecycle: { state: "active" },
      availability: { state: "available" },
    }),
  };
  const plans = {
    get: async (id: string) => id === attemptId ? {
      ...plan,
      phase: planPhase,
      runnerComputeProvider: paidProvider,
      ...(planLinkPersisted ? {} : { capsuleId: undefined, planRunId: undefined, installConfigId: undefined }),
    } : undefined,
    readRunnerPreference: async () => currentPreference,
  };
  const owners = {
    getOwnership: async () => activeOwner ? {
      capsuleId,
      ownerAccountId: actor,
      ownershipEpoch: 3,
      managementState: "active" as const,
      managementEpoch: 4,
      storageRoot: "root",
    } : undefined,
  };
  const admit = (
    runId = phase === "plan" ? planRunId : applyRunId,
    leaseRunId = runId,
    requestedBy = actor,
  ) =>
    approvedInstallRun(
      store as never,
      plans as never,
      async (id, kind, token) => leaseValid && id === runId && kind === phase && token === "lease-token-123456",
      {
        workspaceId,
        capsuleId,
        runId,
        runLease: { runId: leaseRunId, leaseToken: "lease-token-123456" },
        action: phase,
      },
      requestedBy,
      owners as never,
    );
  return {
    admit,
    setPhase(next: "plan" | "apply") {
      phase = next;
      runStatus = next === "plan" ? "running" : "succeeded";
      planPhase = next === "plan" ? "planning" : "reviewable";
      planLinkPersisted = true;
    },
    setCreatingBeforePlanLink() {
      phase = "plan";
      runStatus = "running";
      planPhase = "creating_capsule";
      planLinkPersisted = false;
    },
    setPaidProvider(next: StoredGitInstallPlan["runnerComputeProvider"]) { paidProvider = next; },
    setOwnerActive(next: boolean) { activeOwner = next; },
    setWorkspaceActive(next: boolean) { activeWorkspace = next; },
    setMembershipActive(next: boolean) { activeMembership = next; },
    setPreference(next: typeof currentPreference) { currentPreference = next; },
    setLeaseValid(next: boolean) { leaseValid = next; },
  };
}

test("approved install run returns exact Plan and Apply identities only with live approval and leases", async () => {
  const f = fixture();
  expect(await f.admit()).toMatchObject({
    accountId: actor,
    runnerProfileId: profileId,
    priceReviewId: acceptedPrice,
    appId: capsuleId,
    workId: planRunId,
    stage: "plan_apply",
    phase: "plan",
    installPlanId: attemptId,
    capsuleId,
    planRunId,
    runnerPreferenceRevision: 7,
  });

  f.setCreatingBeforePlanLink();
  expect(await f.admit()).toMatchObject({ stage: "plan_apply", phase: "plan", workId: planRunId });

  f.setPhase("apply");
  expect(await f.admit()).toMatchObject({
    accountId: actor,
    runnerProfileId: profileId,
    priceReviewId: acceptedPrice,
    appId: capsuleId,
    workId: planRunId,
    stage: "plan_apply",
    phase: "apply",
    installPlanId: attemptId,
    capsuleId,
    planRunId,
    runnerPreferenceRevision: 7,
  });
});

test("approved install run fails closed for changed payer, owner, workspace, profile or lease", async () => {
  const f = fixture();
  f.setPaidProvider("customer");
  expect(await f.admit()).toBeUndefined();

  f.setPaidProvider("operator");
  f.setOwnerActive(false);
  expect(await f.admit()).toBeUndefined();

  f.setOwnerActive(true);
  f.setWorkspaceActive(false);
  expect(await f.admit()).toBeUndefined();

  f.setWorkspaceActive(true);
  f.setPreference({ revision: 8, runnerProfileId: profileId });
  expect(await f.admit()).toBeUndefined();

  f.setPreference({ revision: 7, runnerProfileId: profileId });
  f.setLeaseValid(false);
  expect(await f.admit()).toBeUndefined();
});

test("workspace-scoped approval requires current administrator membership and retains its Workspace scope", async () => {
  const f = fixture("workspace");
  expect(await f.admit()).toMatchObject({
    accountId: actor,
    workspaceId,
    stage: "plan_apply",
    phase: "plan",
  });
  f.setMembershipActive(false);
  expect(await f.admit()).toBeUndefined();
});

test("approved install run refuses wrong phase, wrong actor, mismatched lease, and unrelated apply Run", async () => {
  const f = fixture();
  expect(await f.admit(planRunId, planRunId, "other-account")).toBeUndefined();
  expect(await f.admit(planRunId, "different-run")).toBeUndefined();
  expect(await approvedInstallRun(
    {} as never,
    {} as never,
    async () => true,
    { runId: planRunId, workspaceId, capsuleId, action: "destroy", runLease: { runId: planRunId, leaseToken: "lease-token-123456" } },
    actor,
    {} as never,
  )).toBeUndefined();

  f.setPhase("apply");
  expect(await approvedInstallRun(
    {
      getApplyRun: async () => ({ id: applyRunId, planRunId: "other-plan", workspaceId, capsuleId, status: "running" }),
      getPlanRun: async () => undefined,
    } as never,
    {} as never,
    async () => true,
    { runId: applyRunId, workspaceId, capsuleId, action: "apply", runLease: { runId: applyRunId, leaseToken: "lease-token-123456" } },
    actor,
    {} as never,
  )).toBeUndefined();
});
