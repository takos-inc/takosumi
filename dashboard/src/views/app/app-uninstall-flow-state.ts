import type { Capsule, Run } from "../../lib/control-api-core.ts";

type UninstallFlowRunSnapshot = Pick<
  Run,
  "id" | "type" | "status" | "errorCode" | "policyStatus" | "workspaceId"
>;

/**
 * Fails closed whenever a destroy plan reached review/approval without an
 * explicit `"pass"` policy decision (`"deny"`, `"warn"`, or `undefined`).
 */
export function isUninstallPolicyBlocked(
  latest: UninstallFlowRunSnapshot | undefined,
): boolean {
  if (!latest || latest.type !== "destroy_plan") return false;
  if (latest.errorCode === "policy_denied" || latest.policyStatus === "deny") {
    return true;
  }
  return (
    (latest.status === "waiting_approval" || latest.status === "succeeded") &&
    latest.policyStatus !== "pass"
  );
}

/**
 * A succeeded `destroy_plan` without `workspaceId` cannot invoke `createApplyRun`
 * and must surface an explicit error instead of spinning indefinitely.
 */
export function isUninstallMissingWorkspace(
  latest: UninstallFlowRunSnapshot | undefined,
): boolean {
  return (
    latest?.type === "destroy_plan" &&
    latest.status === "succeeded" &&
    latest.policyStatus === "pass" &&
    !latest.workspaceId
  );
}

/** True only when the 2-step spinner should be shown. */
export function isUninstallInProgress(state: {
  readonly blockedReason?: string | undefined;
  readonly policyBlocked: boolean;
  readonly runFailed: boolean;
  readonly error: string | null;
  readonly refusedConnectionPlan: string | undefined;
  readonly applyUnconfirmed: boolean;
  readonly initialLoadFailed: boolean;
}): boolean {
  return (
    !state.blockedReason &&
    !state.policyBlocked &&
    !state.runFailed &&
    !state.error &&
    !state.refusedConnectionPlan &&
    !state.applyUnconfirmed &&
    !state.initialLoadFailed
  );
}

/** Guards `onDone()` so stale completions across route/session swaps never fire. */
export function canCompleteUninstall(state: {
  readonly latest: Pick<Run, "id" | "type" | "status"> | undefined;
  readonly removalDoneFor: string | undefined;
  readonly disposed: boolean;
  readonly isAppCurrent: boolean;
}): boolean {
  return (
    state.latest?.type === "destroy_apply" &&
    state.latest.status === "succeeded" &&
    state.removalDoneFor !== state.latest.id &&
    !state.disposed &&
    state.isAppCurrent
  );
}

/** A removal response only completes this page when it identifies the exact
 * capsule and workspace that the user confirmed, and the capsule is destroyed.
 * A reservation or an unscoped `abandoned` flag is not proof of completion. */
export function confirmsCapsuleRemoval(
  result: {
    readonly capsule?: Pick<Capsule, "id" | "workspaceId" | "status">;
    readonly abandoned?: boolean;
  },
  expected: Pick<Capsule, "id" | "workspaceId">,
): boolean {
  return result.capsule?.id === expected.id &&
    result.capsule.workspaceId === expected.workspaceId &&
    result.capsule.status === "destroyed";
}
