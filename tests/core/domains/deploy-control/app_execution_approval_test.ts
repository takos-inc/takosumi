import { expect, test } from "bun:test";
import type { AppExecutionApproval, Capsule } from "takosumi-contract/capsules";
import type { PlanRun } from "@takosumi/internal/deploy-control-api";
import {
  appExecutionPlanRunId,
  assertAppExecutionApproval,
  runnerVisibleCapsule,
  runnerVisiblePlanRun,
} from "../../../../core/domains/deploy-control/app_execution_approval.ts";
import { publicPlanRun } from "../../../../core/domains/deploy-control/projection.ts";
import { planRunExecutionInputsDigestMaterial } from "../../../../core/domains/deploy-control/store.ts";

const approval: AppExecutionApproval = {
  reviewId: `aer_1798330000000_${"a".repeat(32)}_${"b".repeat(64)}`,
  action: "plan",
  operation: "update",
  actor: "account_owner",
  workspaceId: "workspace_1",
  workspaceManagementEpoch: 5,
  capsuleId: "capsule_1",
  ownershipEpoch: 3,
  appManagementEpoch: 4,
  runnerProfileId: "runner_1",
  baseStateGeneration: 7,
  currentStateVersionId: "state_7",
  computeProvider: "operator",
  priceReviewId: "price_review_1",
};

const current = {
  actor: "account_owner",
  workspaceId: "workspace_1",
  workspaceManagementEpoch: 5,
  capsuleId: "capsule_1",
  ownerAccountId: "account_owner",
  ownershipEpoch: 3,
  appManagementEpoch: 4,
  managementState: "active",
  operation: "update" as const,
  runnerProfileId: "runner_1",
  computeProvider: "operator" as const,
  baseStateGeneration: 7,
  currentStateVersionId: "state_7",
};

test("one app review derives one Plan id and matches its exact current authority", () => {
  expect(appExecutionPlanRunId(approval)).toBe(`plan_${"b".repeat(64)}`);
  expect(() => assertAppExecutionApproval(approval, current)).not.toThrow();
  for (const mismatch of [
    { actor: "other" }, { capsuleId: "other" }, { ownerAccountId: "other" },
    { workspaceManagementEpoch: 6 }, { ownershipEpoch: 4 }, { appManagementEpoch: 5 },
    { operation: "destroy" as const }, { runnerProfileId: "other" },
    { computeProvider: "customer" as const }, { baseStateGeneration: 8 },
    { currentStateVersionId: "state_8" }, { automatic: true },
  ]) {
    expect(() => assertAppExecutionApproval(approval, { ...current, ...mismatch }))
      .toThrow(/execution review no longer matches/);
  }
  expect(() => appExecutionPlanRunId({ ...approval, reviewId: "aer_bad" }))
    .toThrow(/execution review no longer matches/);
});

test("review action is scoped to its Plan flow", () => {
  const configuration = { targetInstallConfigId: "config_1", sourceSnapshotId: "snapshot_1",
    modulePath: ".", compatibilityRunId: "ccr_1234567890abcdef",
    planRunId: "plan_1234567890abcdef" };
  expect(() => assertAppExecutionApproval({ ...approval, action: "configuration", configuration },
    { ...current, origin: { kind: "configuration" } })).not.toThrow();
  expect(() => assertAppExecutionApproval(approval,
    { ...current, origin: { kind: "configuration" } })).toThrow();
  expect(() => assertAppExecutionApproval({ ...approval, action: "rollback" }, current)).toThrow();
  expect(() => assertAppExecutionApproval({ ...approval, action: "uninstall", operation: "destroy" },
    { ...current, operation: "destroy", origin: { kind: "scheduled_uninstall", uninstallId: "un_1" } })).not.toThrow();
});

test("customer compute approval keeps its exact registration and connection revision", () => {
  const { priceReviewId: _priceReviewId, ...base } = approval;
  const customer: AppExecutionApproval = {
    ...base,
    computeProvider: "customer",
    registrationId: "registration_1",
    registrationRevision: 2,
    connectionId: "connection_1",
    connectionRevision: `sha256:${"c".repeat(64)}`,
  };
  expect(() => assertAppExecutionApproval(customer, { ...current,
    computeProvider: "customer" })).not.toThrow();
  expect(() => assertAppExecutionApproval({ ...customer, registrationRevision: 0 }, {
    ...current, computeProvider: "customer",
  })).toThrow();
});

test("approval is private Plan input evidence and absent from public Plan projection", () => {
  const assignment = { runnerProfileId: "runner_1", executorId: "executor_1",
    selfManaged: false, appExecutionApproval: approval };
  const plan = { id: "plan_1", runnerProfileId: "runner_1", runnerAssignment: assignment } as PlanRun;
  expect(planRunExecutionInputsDigestMaterial({ planRunId: "plan_1", variables: {},
    runnerAssignment: assignment })).toMatchObject({ planRunInputs: { runnerAssignment: assignment } });
  expect(JSON.stringify(publicPlanRun(plan))).not.toContain("appExecutionApproval");
  expect(JSON.stringify(publicPlanRun(plan))).not.toContain(approval.reviewId);
  expect(JSON.stringify(runnerVisiblePlanRun(plan))).not.toContain(approval.reviewId);
  expect(plan.runnerAssignment?.appExecutionApproval).toEqual(approval);
  const capsule = { id: "capsule_1", uninstall: { requester: { subject: "account_owner",
    appExecutionApproval: approval } } } as Capsule;
  expect(JSON.stringify(runnerVisibleCapsule(capsule))).not.toContain(approval.reviewId);
  expect(capsule.uninstall?.requester?.appExecutionApproval).toEqual(approval);
});
