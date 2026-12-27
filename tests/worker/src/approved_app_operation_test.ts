import { expect, test } from "bun:test";
import type { AppExecutionApproval } from "takosumi-contract/capsules";
import type { ApplyRun, PlanRun } from "@takosumi/internal/deploy-control-api";
import type { OpenTofuControlStore } from "../../../core/domains/deploy-control/store.ts";
import type { AppOwnershipStore } from "../../../core/domains/app-ownership/store.ts";
import { DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID } from "../../../core/domains/deploy-control/runner_profiles.ts";
import { approvedAppOperation } from "../../../worker/src/approved_app_operation.ts";

const actor = "account_owner", workspaceId = "workspace_app", capsuleId = "capsule_app";
const planId = "plan_" + "c".repeat(64), applyId = "apply_app";
const profileId = "profile_operator";
const priceReviewId = `prep_${"a".repeat(64)}`;
const approval: AppExecutionApproval = {
  reviewId: `aer_1735000000000_${"b".repeat(32)}_${"c".repeat(64)}`,
  action: "plan", operation: "update", actor, workspaceId,
  workspaceManagementEpoch: 3, capsuleId,
  ownershipEpoch: 2, appManagementEpoch: 4, runnerProfileId: profileId,
  baseStateGeneration: 1, currentStateVersionId: "state_1",
  computeProvider: "operator", priceReviewId,
};

function fixture() {
  let currentApproval = approval;
  let currentOwner = actor;
  let currentGeneration = 1;
  let leaseAllowed = true;
  let memberStatus: "active" | "suspended" = "active";
  let capsuleStatus: "active" | "uninstalled" = "active";
  let uninstall: Record<string, unknown> | undefined;
  let plan: PlanRun = {
    id: planId, workspaceId, capsuleId, createdBy: actor,
    status: "running", operation: "update", runnerProfileId: profileId,
    baseStateGeneration: 1, capsuleCurrentStateVersionId: "state_1",
    capsuleExecutionAuthorityEpoch: 5,
    ownershipEpoch: 2, appManagementEpoch: 4,
    sourceSnapshotId: "snapshot_1", sourceDigest: "source_digest",
    variablesDigest: "variables_digest", policyDecisionDigest: "policy_digest",
    executionInputsDigest: `sha256:${"d".repeat(64)}`,
    runnerAssignment: { runnerProfileId: profileId,
      executorId: DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID, selfManaged: false,
      appExecutionApproval: currentApproval },
    origin: { kind: "update" },
  } as PlanRun;
  let apply: ApplyRun | undefined;
  const store = {
    getPlanRun: async (id: string) => id === planId ? plan : undefined,
    getApplyRun: async (id: string) => id === applyId ? apply : undefined,
    getCapsule: async (id: string) => id === capsuleId ? {
      id: capsuleId, workspaceId, sourceId: "source_1", installConfigId: "config_1",
      environment: "production", status: capsuleStatus, currentStateGeneration: currentGeneration,
      currentStateVersionId: "state_1", ...(uninstall ? { uninstall } : {}),
    } : undefined,
    getWorkspace: async (id: string) => id === workspaceId ? { id: workspaceId,
      ownerUserId: actor, type: "personal" } : undefined,
    getWorkspaceMember: async () => ({ accountId: actor, workspaceId,
      status: memberStatus, roles: ["member"] }),
    getWorkspaceManagement: async (id: string) => id === workspaceId ? {
      workspaceId, managementState: "active", managementEpoch: 3,
    } : undefined,
    getRunnerProfile: async (id: string) => id === profileId ? { id: profileId,
      executorId: DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
      lifecycle: { state: "active" }, availability: { state: "available" },
    } : undefined,
    getInstallConfig: async (id: string) => id === "config_1" || id === "config_2" ? {
      id, workspaceId, runnerId: profileId, modulePath: "apps/example",
    } : undefined,
    getCompatibilityCheckRun: async (id: string) => id === "ccr_configuration" ? {
      id, status: "succeeded", compatibilityReportId: "report_configuration",
      sourceSnapshotId: "snapshot_1",
    } : undefined,
    getCapsuleExecutionAuthorityEpoch: async () => 5,
    getStateVersion: async (id: string) => id === "state_1" ? {
      id, workspaceId, capsuleId, environment: "production", generation: 1,
    } : undefined,
    getSourceSnapshot: async (id: string) => id === "snapshot_1" ? {
      id, workspaceId, sourceId: "source_1",
    } : undefined,
  } as unknown as OpenTofuControlStore;
  const ownership = { getOwnership: async () => ({ capsuleId, ownerAccountId: currentOwner,
    managementState: "active", ownershipEpoch: 2, managementEpoch: 4,
  }) } as unknown as AppOwnershipStore;
  const leases: string[] = [];
  const hasLease = async (_id: string, kind: string, token?: string) => {
    leases.push(`${kind}:${token}`);
    return leaseAllowed;
  };
  const input = (action: "plan" | "apply" | "destroy") => ({ action, runId: action === "plan" ? planId : applyId,
    workspaceId, capsuleId,
    runLease: { runId: action === "plan" ? planId : applyId,
      leaseToken: "1234567890abcdef" },
  });
  return { store, ownership, hasLease, input, leases,
    setOwner(value: string) { currentOwner = value; },
    setGeneration(value: number) { currentGeneration = value; },
    setLease(value: boolean) { leaseAllowed = value; },
    setMemberStatus(value: "active" | "suspended") { memberStatus = value; },
    setCapsuleStatus(value: "active" | "uninstalled") { capsuleStatus = value; },
    setUninstall(value: Record<string, unknown>) { uninstall = value; },
    setApproval(value: AppExecutionApproval) {
      currentApproval = value;
      plan = { ...plan, runnerAssignment: { ...plan.runnerAssignment!, appExecutionApproval: currentApproval } };
    },
    setApply(value: ApplyRun) { apply = value; },
    setPlan(value: PlanRun) { plan = value; },
    plan: () => plan,
  };
}

test("operator app Plan authorizes only its current owner, state, profile and lease", async () => {
  const f = fixture();
  expect(await approvedAppOperation(f.store, f.hasLease, f.input("plan"), actor, f.ownership))
    .toMatchObject({ stage: "app_operation", phase: "plan", appOperation: "update",
      appId: capsuleId, workId: planId, planRunId: planId, priceReviewId });
  expect(f.leases).toEqual(["plan:1234567890abcdef"]);
  f.setOwner("revoked_owner");
  expect(await approvedAppOperation(f.store, f.hasLease, f.input("plan"), actor, f.ownership)).toBeUndefined();
  f.setOwner(actor);
  f.setGeneration(2);
  expect(await approvedAppOperation(f.store, f.hasLease, f.input("plan"), actor, f.ownership)).toBeUndefined();
  f.setGeneration(1);
  f.setLease(false);
  expect(await approvedAppOperation(f.store, f.hasLease, f.input("plan"), actor, f.ownership)).toBeUndefined();
  f.setLease(true);
  f.setMemberStatus("suspended");
  expect(await approvedAppOperation(f.store, f.hasLease, f.input("plan"), actor, f.ownership)).toBeUndefined();
});

test("operator dispatch cannot move a keyed or ordinary approval to another Plan", async () => {
  const f = fixture();
  const read = () => approvedAppOperation(f.store, f.hasLease, f.input("plan"), actor, f.ownership);
  const otherReview = { ...approval, reviewId: approval.reviewId.slice(0, -64) + "e".repeat(64) };
  f.setApproval(otherReview);
  expect(await read()).toBeUndefined();
  const rollback = { ...otherReview, action: "rollback" as const, idempotentPlanRunId: planId };
  f.setPlan({ ...f.plan(), origin: { kind: "rollback", stateVersionId: "state_1" } });
  f.setApproval(rollback);
  expect(await read()).toMatchObject({ workId: planId });
  f.setApproval({ ...rollback, idempotentPlanRunId: "plan_" + "f".repeat(64) });
  expect(await read()).toBeUndefined();
  expect(f.leases).toHaveLength(1);
});

test("Apply requires the same immutable Plan artifact and expected state", async () => {
  const f = fixture();
  f.setPlan({ ...f.plan(), status: "succeeded", policy: { status: "passed", reasons: [], checkedAt: 0 },
    planDigest: "plan_digest", planArtifact: { kind: "runner-local", ref: "ref", digest: "artifact_digest" },
  });
  const expected = { planRunId: planId, capsuleId, runnerProfileId: profileId,
    sourceDigest: "source_digest", variablesDigest: "variables_digest",
    policyDecisionDigest: "policy_digest", planDigest: "plan_digest",
    planArtifactDigest: "artifact_digest", currentStateVersionId: "state_1",
    capsuleExecutionAuthorityEpoch: 5 };
  f.setApply({ id: applyId, status: "running", createdBy: actor, workspaceId, capsuleId,
    planRunId: planId, operation: "update", runnerProfileId: profileId, expected } as ApplyRun);
  expect(await approvedAppOperation(f.store, f.hasLease, f.input("apply"), actor, f.ownership))
    .toMatchObject({ stage: "app_operation", phase: "apply", workId: planId });
  expect(f.leases).toEqual(["apply:1234567890abcdef"]);
  f.setApply({ id: applyId, status: "running", createdBy: actor, workspaceId, capsuleId,
    planRunId: planId, operation: "update", runnerProfileId: profileId,
    expected: { ...expected, planArtifactDigest: "changed" } } as ApplyRun);
  expect(await approvedAppOperation(f.store, f.hasLease, f.input("apply"), actor, f.ownership)).toBeUndefined();
});

test("scheduled uninstall needs its saved requester proof and destroy phase lease", async () => {
  const f = fixture();
  const destroyApproval: AppExecutionApproval = {
    ...approval, action: "uninstall", operation: "destroy",
  };
  f.setApproval(destroyApproval);
  f.setPlan({ ...f.plan(), operation: "destroy",
    origin: { kind: "scheduled_uninstall", uninstallId: "uninstall_1" } });
  f.setCapsuleStatus("uninstalled");
  const savedUninstall = { id: "uninstall_1", phase: "scheduled", destroyAttempts: 1,
    destroyPlanRunId: planId,
    requester: { subject: actor, appExecutionApproval: destroyApproval } };
  f.setUninstall(savedUninstall);
  expect(await approvedAppOperation(f.store, f.hasLease, f.input("plan"), actor, f.ownership))
    .toMatchObject({ stage: "app_operation", phase: "plan", appOperation: "destroy" });
  expect(f.leases).toEqual(["destroy_plan:1234567890abcdef"]);
  f.setUninstall({ ...savedUninstall,
    requester: { subject: actor, appExecutionApproval: { ...destroyApproval, reviewId: "forged" } } });
  expect(await approvedAppOperation(f.store, f.hasLease, f.input("plan"), actor, f.ownership)).toBeUndefined();
  f.setUninstall({ ...savedUninstall, phase: "destroying" });
  f.setPlan({ ...f.plan(), status: "succeeded", policy: { status: "passed", reasons: [], checkedAt: 0 },
    planDigest: "plan_digest", planArtifact: { kind: "runner-local", ref: "ref", digest: "artifact_digest" },
  });
  f.setApply({ id: applyId, status: "running", createdBy: actor, workspaceId, capsuleId,
    planRunId: planId, operation: "destroy", runnerProfileId: profileId,
    expected: { planRunId: planId, capsuleId, runnerProfileId: profileId,
      sourceDigest: "source_digest", variablesDigest: "variables_digest",
      policyDecisionDigest: "policy_digest", planDigest: "plan_digest",
      planArtifactDigest: "artifact_digest", currentStateVersionId: "state_1",
      capsuleExecutionAuthorityEpoch: 5 },
  } as ApplyRun);
  expect(await approvedAppOperation(f.store, f.hasLease, f.input("destroy"), actor, f.ownership))
    .toMatchObject({ stage: "app_operation", phase: "destroy", workId: planId });
  expect(f.leases.at(-1)).toBe("destroy_apply:1234567890abcdef");
  f.setUninstall({ ...savedUninstall, phase: "destroying", destroyAttempts: 2 });
  expect(await approvedAppOperation(f.store, f.hasLease, f.input("destroy"), actor, f.ownership))
    .toBeUndefined();
});

test("configuration Plan is bound to its reviewed target config and compatibility receipt", async () => {
  const f = fixture();
  const configured: AppExecutionApproval = { ...approval, action: "configuration",
    configuration: { targetInstallConfigId: "config_1", sourceSnapshotId: "snapshot_1",
      modulePath: "apps/example", compatibilityRunId: "ccr_configuration", planRunId: planId },
  };
  f.setApproval(configured);
  f.setPlan({ ...f.plan(), origin: { kind: "configuration" },
    compatibilityReportId: "report_configuration",
    source: { kind: "git", modulePath: "apps/example" } } as PlanRun);
  expect(await approvedAppOperation(f.store, f.hasLease, f.input("plan"), actor, f.ownership))
    .toMatchObject({ stage: "app_operation", phase: "plan", workId: planId });
  f.setApproval({ ...configured, configuration: { ...configured.configuration!,
    targetInstallConfigId: "config_2" } });
  expect(await approvedAppOperation(f.store, f.hasLease, f.input("plan"), actor, f.ownership)).toBeUndefined();
});
