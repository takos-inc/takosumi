/**
 * Server-side state of one installed app (`GET /api/v1/capsules/:id/app`).
 *
 * The Dashboard used to infer an app's state from Workspace-wide windows (the
 * newest 100 Runs and Activity events). This pure function computes it from
 * per-Capsule facts the control plane reads exactly: the Capsule row, its
 * newest lifecycle Run, whether an install or revision coordinator is still
 * preparing its Plan, the health of the ProviderConnections its bindings use, the
 * current generation's screen materialization ledger, and whether the uninstall
 * commands would admit a cancel right now.
 *
 * It returns one state, one primary action and the ordered problem list. The
 * mapping is documented on the contract types (`CAPSULE_APP_STATES`,
 * `CAPSULE_APP_ACTIONS`, `CAPSULE_APP_PROBLEM_CODES`).
 */

import type {
  Capsule,
  CapsuleAppAction,
  CapsuleAppConnectionStatus,
  CapsuleAppLink,
  CapsuleAppProblem,
  CapsuleAppProblemCode,
  CapsuleAppRunSummary,
  CapsuleAppScreenFailure,
  CapsuleAppState,
  CapsuleUninstall,
} from "takosumi-contract/capsules";
import { CAPSULE_APP_PROBLEM_CODES } from "takosumi-contract/capsules";
import { runFailureMayAffectRuntime, runRequiresStateCheck } from "takosumi-contract/runs";
import type {
  RunChangeSummary,
  RunPlanOrigin,
  RunPolicyStatus,
  RunType,
} from "takosumi-contract/runs";
import type { PlanRun } from "@takosumi/internal/deploy-control-api";

/** A never-applied app with no progress this long needs the person. */
export const CAPSULE_APP_INSTALL_STALL_AFTER_MS = 30 * 60 * 1000;

/** Run types whose newest row decides an app's lifecycle state. */
export const CAPSULE_APP_LIFECYCLE_RUN_TYPES: readonly RunType[] = [
  "plan",
  "apply",
  "destroy_plan",
  "destroy_apply",
  "restore",
];

export interface CapsuleAppLatestRun extends CapsuleAppRunSummary {
  readonly origin?: RunPlanOrigin;
  readonly planRunId?: string;
  readonly baseStateGeneration?: number;
  readonly policyStatus?: RunPolicyStatus;
  readonly summary?: RunChangeSummary;
}

/** Public hint only. The server verifies the private terminal Run and Apply lineage. */
export function endedCurrentStateRetryPlanHint(
  capsule: Pick<Capsule, "status" | "currentStateVersionId" | "currentStateGeneration">,
  run: CapsuleAppLatestRun | undefined,
): boolean {
  return capsule.status === "error" && capsule.currentStateGeneration === 1 &&
    !!capsule.currentStateVersionId && run?.type === "plan" && !!run.finishedAt &&
    run.origin?.kind === "rollback" && run.origin.stateVersionId === capsule.currentStateVersionId &&
    run.baseStateGeneration === 1 &&
    (run.status === "cancelled" ||
      (run.status === "failed" && run.errorCode === "runner_rejected"));
}

/** Only a failed read-only Plan with a terminal runner refusal can start a new review. */
export function isDefinitiveReadOnlyRunnerRejectedPlan(plan: PlanRun): boolean {
  const last = Array.isArray(plan.auditEvents) ? plan.auditEvents.at(-1) : undefined;
  const diagnostic = plan.diagnostics?.[0];
  const message = "runner failure (runner_rejected)";
  return plan.status === "failed" && plan.operation === "update" &&
    plan.origin?.kind === "rollback" && plan.driftCheck !== true &&
    plan.refreshOnly !== true && plan.autoApplyRequested !== true &&
    plan.appliedApplyRunId === undefined && plan.pendingAutoApplyRunId === undefined &&
    plan.planDigest === undefined && plan.planArtifact === undefined &&
    (plan.planResourceChanges === undefined || plan.planResourceChanges.length === 0) &&
    typeof plan.finishedAt === "number" && Number.isSafeInteger(plan.finishedAt) &&
    plan.diagnostics?.length === 1 && diagnostic?.code === "runner_rejected" &&
    diagnostic.severity === "error" && diagnostic.message === message &&
    last?.type === "plan.failed" && last.id === `${plan.id}:plan.failed:${plan.finishedAt}` &&
    last.at === plan.finishedAt && last.data?.message === message;
}

export interface CapsuleAppConnectionIssue {
  readonly provider: string;
  readonly connectionId?: string;
  readonly status: CapsuleAppConnectionStatus;
  /**
   * False only when exact applied provenance shows this bound connection is NOT
   * in `requiredConnectionIds`. Unused aliases warn without turning the app red.
   */
  readonly required?: boolean;
}

export interface CapsuleAppDriftDetected {
  readonly runId: string;
  readonly summary: {
    readonly add: number;
    readonly change: number;
    readonly destroy: number;
  };
}

type CapsuleFacts = Pick<
  Capsule,
  | "status"
  | "currentStateVersionId"
  | "currentStateGeneration"
  | "uninstall"
  | "updatedAt"
>;

export interface CapsuleAppFacts {
  /** A mutation prevents discard even if a later Plan is now the newest Run. */
  readonly unappliedRuntime?: import("./mod.ts").CapsuleUninstallAdmission["unappliedRuntime"];
  readonly capsule: CapsuleFacts;
  /** The newest lifecycle Run ({@link CAPSULE_APP_LIFECYCLE_RUN_TYPES}). */
  readonly latestRun?: CapsuleAppLatestRun;
  /** Proven failed first Apply that created the current partial State, retained after a settled retry Plan. */
  readonly currentStateFailedApply?: CapsuleAppLatestRun;
  /** A fresh rollback Plan for this exact current State, verified by the reader. */
  readonly currentStateReviewRunId?: string;
  /**
   * An install or revision coordinator bound to this Capsule is still
   * preparing its Plan (no Plan Run yet; an install attempt only for a
   * never-applied Capsule and only until it stalls), so it owns the next
   * plan: the app reads as in progress while the coordinator is active.
   */
  readonly revisionPreparing: boolean;
  readonly connectionIssues: readonly CapsuleAppConnectionIssue[];
  /** A trusted read proved a managed OIDC client remains on another issuer. */
  readonly oidcIssuerMismatch?: boolean;
  /** Current outgoing requirements; absent when the supporting read failed. */
  readonly interfaceLinks?: readonly CapsuleAppLink[];
  /**
   * Incoming links (`usedBy`) waiting for this provider app's consent that the
   * caller may approve or decline; absent when the supporting read failed.
   */
  readonly interfaceLinkRequests?: readonly CapsuleAppLink[];
  /** A dead-lettered screen materialization of the current generation. */
  readonly screenFailure?: CapsuleAppScreenFailure;
  /** Launchable screens; `undefined` when the screen read failed. */
  readonly screenCount?: number;
  /** Whether the cancel-uninstall command would admit a cancel now. */
  readonly uninstallCancellable: boolean;
  /** Exact failed read-only plan Run ID explicitly dismissed by the app owner. */
  readonly dismissedPlanRunId?: string;
  /**
   * True only for untouched unapplied drafts (`!applied && status === "pending"`
   * with zero apply/destroy_apply/restore runs ever started and no runtimeSafety).
   */
  readonly untouchedDraft?: boolean;
  /** Active drift observed by a drift_check Run newer than the last applied state. */
  readonly driftDetected?: CapsuleAppDriftDetected;
  readonly now: number;
}

export interface CapsuleAppStatus {
  readonly state: CapsuleAppState;
  readonly primaryAction: CapsuleAppAction;
  readonly problems: readonly CapsuleAppProblem[];
}

const PROBLEM_ACTION: Readonly<
  Record<
    Exclude<
      CapsuleAppProblemCode,
      "uninstall_scheduled" | "uninstall_blocked" | "drift_detected" | "oidc_issuer_mismatch"
    >,
    CapsuleAppAction
  >
> = {
  connection_unavailable: "fix_connection",
  interface_link_unavailable: "fix_interface_link",
  interface_link_degraded: "fix_interface_link",
  interface_link_unset: "fix_interface_link",
  interface_link_approval_pending: "review_interface_link",
  uninstall_failed: "retry",
  policy_blocked: "review",
  run_failed: "retry",
  capsule_error: "retry",
  install_incomplete: "continue_install",
  screen_unavailable: "retry_screen",
};

const PROBLEM_PRIORITY = new Map<CapsuleAppProblemCode, number>(
  CAPSULE_APP_PROBLEM_CODES.map((code, index) => [code, index]),
);

export function capsuleIsApplied(
  capsule: Pick<Capsule, "currentStateVersionId" | "currentStateGeneration">,
): boolean {
  return Boolean(capsule.currentStateVersionId) ||
    capsule.currentStateGeneration > 0;
}

function runInFlight(run: CapsuleAppRunSummary | undefined): boolean {
  return run?.status === "queued" || run?.status === "running";
}

function isPlanType(type: RunType): boolean {
  return type === "plan" || type === "destroy_plan";
}

function isRemovalType(type: RunType): boolean {
  return type === "destroy_plan" || type === "destroy_apply";
}

function isZeroChangeSucceededPlan(run: CapsuleAppLatestRun): boolean {
  if (run.type !== "plan" || run.status !== "succeeded") return false;
  if (run.requiresApproval === true) return false;
  if (run.policyStatus === "deny" || run.policyStatus === "warn") return false;
  const summary = run.summary;
  return summary !== undefined &&
    summary.add === 0 &&
    summary.change === 0 &&
    summary.destroy === 0;
}

/** The newest lifecycle Run when it is a plan still waiting for review. */
export function reviewablePlan(
  run: CapsuleAppLatestRun | undefined,
  applied = false,
): CapsuleAppLatestRun | undefined {
  if (!run || !isPlanType(run.type)) return undefined;
  if (run.status !== "succeeded" && run.status !== "waiting_approval") {
    return undefined;
  }
  if (applied && isZeroChangeSucceededPlan(run)) return undefined;
  return run;
}

/**
 * The uninstall record that still describes the app. Records persist as
 * evidence after a cancel or a later recovery, so a record counts only while
 * the Capsule is `uninstalled`, or while it is `error` after a teardown that
 * reached the provider and its newest lifecycle Run is still a removal.
 */
export function liveCapsuleUninstall(
  capsule: Pick<Capsule, "status" | "uninstall">,
  latestRun: Pick<CapsuleAppRunSummary, "type"> | undefined,
): CapsuleUninstall | undefined {
  const record = capsule.uninstall;
  if (!record) return undefined;
  if (capsule.status === "uninstalled") return record;
  return capsule.status === "error" &&
      record.phase === "destroying" &&
      latestRun !== undefined &&
      isRemovalType(latestRun.type)
    ? record
    : undefined;
}

/**
 * Honesty contract for failed read-only plans on a healthy applied app.
 *
 * Returns true ONLY when the app is applied, healthy (`status` is not `error`,
 * `uninstalled`, `destroyed`, or `disabled`), not inside a live teardown, the
 * Run is a failed read-only `plan` or `destroy_plan`, and its error code is not
 * a mutation-indeterminate or post-apply honesty red line.
 */
export function isDismissibleReadOnlyPlanFailure(
  capsule: Pick<
    Capsule,
    "status" | "currentStateVersionId" | "currentStateGeneration" | "uninstall"
  >,
  run: Pick<CapsuleAppLatestRun, "type" | "status" | "errorCode"> | undefined,
): boolean {
  if (!run || run.status !== "failed") return false;
  if (!capsuleIsApplied(capsule)) return false;
  if (
    capsule.status === "error" ||
    capsule.status === "uninstalled" ||
    capsule.status === "destroyed" ||
    capsule.status === "disabled"
  ) {
    return false;
  }
  if (liveCapsuleUninstall(capsule, run)) return false;
  if (!isPlanType(run.type)) return false;
  if (runFailureMayAffectRuntime(run)) {
    return false;
  }
  return true;
}

function runProblem(run: CapsuleAppLatestRun): CapsuleAppProblem {
  const policyBlocked = isPlanType(run.type) &&
    (run.policyStatus === "deny" || run.errorCode === "policy_denied");
  return {
    code: policyBlocked ? "policy_blocked" : "run_failed",
    severity: "error",
    runId: run.id,
    runType: run.type,
    ...(run.errorCode ? { errorCode: run.errorCode } : {}),
  };
}

function connectionProblems(
  issues: readonly CapsuleAppConnectionIssue[],
): CapsuleAppProblem[] {
  return issues.map((issue) => ({
    code: "connection_unavailable",
    severity: issue.required === false ? "warning" : "error",
    provider: issue.provider,
    ...(issue.connectionId ? { connectionId: issue.connectionId } : {}),
    connectionStatus: issue.status,
  }));
}

function interfaceLinkProblems(
  links: readonly CapsuleAppLink[] | undefined,
): CapsuleAppProblem[] {
  return (links ?? []).flatMap((link): CapsuleAppProblem[] => {
    const code = link.state !== "active"
      ? "interface_link_unset"
      : link.health === "provider_uninstall_scheduled"
        ? "interface_link_degraded"
        : link.health !== "ok"
          ? "interface_link_unavailable"
          : undefined;
    return code
      ? [{
          code,
          severity: code === "interface_link_unavailable" && link.health === "provider_removed"
            ? "error"
            : "warning",
          requirementKey: link.requirementKey,
          ...(link.linkId ? { interfaceLinkId: link.linkId } : {}),
          ...(link.providerCapsuleId ? { providerCapsuleId: link.providerCapsuleId } : {}),
        }]
      : [];
  });
}

/** Info only: a request never outranks run, install or repair problems. */
function interfaceLinkRequestProblems(
  requests: readonly CapsuleAppLink[] | undefined,
): CapsuleAppProblem[] {
  return (requests ?? []).flatMap((link): CapsuleAppProblem[] =>
    link.state === "pending_approval" && link.canApprove === true
      ? [{
          code: "interface_link_approval_pending",
          severity: "info",
          requirementKey: link.requirementKey,
          ...(link.linkId ? { interfaceLinkId: link.linkId } : {}),
          consumerCapsuleId: link.consumerCapsuleId,
        }]
      : []
  );
}

function ordered(problems: readonly CapsuleAppProblem[]): CapsuleAppProblem[] {
  return problems
    .map((problem, index) => ({ problem, index }))
    .sort((a, b) =>
      (PROBLEM_PRIORITY.get(a.problem.code) ?? 0) -
        (PROBLEM_PRIORITY.get(b.problem.code) ?? 0) ||
      a.index - b.index
    )
    .map(({ problem }) => problem);
}

function actionFor(
  problems: readonly CapsuleAppProblem[],
  uninstallCancellable: boolean,
): CapsuleAppAction {
  const first = problems.find((problem) => problem.severity === "error");
  if (!first || first.code === "uninstall_scheduled" ||
    first.code === "drift_detected" ||
    first.code === "oidc_issuer_mismatch" ||
    runRequiresStateCheck(first)) return "none";
  if (first.code === "uninstall_blocked") {
    return uninstallCancellable ? "cancel_uninstall" : "uninstall_now";
  }
  return PROBLEM_ACTION[first.code];
}

function status(
  state: CapsuleAppState,
  primaryAction: CapsuleAppAction,
  problems: readonly CapsuleAppProblem[] = [],
): CapsuleAppStatus {
  return { state, primaryAction, problems: ordered(problems) };
}

function oidcIssuerMismatchProblem(facts: CapsuleAppFacts): CapsuleAppProblem | undefined {
  return facts.oidcIssuerMismatch === true && capsuleIsApplied(facts.capsule) &&
    (facts.capsule.status === "active" || facts.capsule.status === "stale")
    ? { code: "oidc_issuer_mismatch", severity: "error" }
    : undefined;
}

/** A Capsule inside the two-stage uninstall (`status: uninstalled`). */
function scheduledUninstallStatus(facts: CapsuleAppFacts): CapsuleAppStatus {
  const { latestRun } = facts;
  const record = facts.capsule.uninstall;
  if (runInFlight(latestRun) && latestRun && isRemovalType(latestRun.type)) {
    return status("uninstalling", "none");
  }
  const review = reviewablePlan(latestRun, true);
  const finalizerPlan = review !== undefined &&
    record?.destroyPlanRunId === review.id;
  // A teardown plan the person started ("uninstall now") waits for them.
  if (review && isRemovalType(review.type) && !finalizerPlan) {
    return status("uninstalling", "review");
  }
  const connections = connectionProblems(facts.connectionIssues);
  const requiredConnections = connections.filter((problem) => problem.severity === "error");
  // The finalizer records why it stopped in either phase; until someone acts
  // the resources keep running and billing.
  if (record?.blockedReason !== undefined) {
    const problems: CapsuleAppProblem[] = [...connections, {
      code: "uninstall_blocked",
      severity: "error",
      reason: record.blockedReason,
      ...(record.destroyPlanRunId
        ? { runId: record.destroyPlanRunId, runType: "destroy_plan" as const }
        : {}),
    }];
    return status(
      "needs_attention",
      facts.uninstallCancellable ? "cancel_uninstall" : requiredConnections.length ? "fix_connection" : "uninstall_now",
      problems,
    );
  }
  if (record?.phase === "destroying" || finalizerPlan) {
    return status("uninstalling", "none");
  }
  // A failed manual Plan or Apply can leave the grace-period reservation in
  // place. Use the Apply's exact Plan id to keep the finalizer's run separate.
  const failedManualRemoval = latestRun?.status === "failed" && (
    latestRun.type === "destroy_plan"
      ? latestRun.id !== record?.destroyPlanRunId && latestRun.origin?.kind !== "scheduled_uninstall"
      : latestRun.type === "destroy_apply" && latestRun.planRunId !== undefined &&
        latestRun.planRunId !== record?.destroyPlanRunId
  );
  if (
    record?.phase === "scheduled" &&
    failedManualRemoval &&
    Date.parse(latestRun.createdAt) >= Date.parse(record.requestedAt) &&
    (record.destroyPlanRequestedAt === undefined ||
      Date.parse(latestRun.createdAt) > Date.parse(record.destroyPlanRequestedAt))
  ) {
    const failure = runProblem(latestRun);
    const problems = ordered([
      ...connections,
      failure.code === "policy_blocked" ? failure : { ...failure, code: "uninstall_failed" },
    ]);
    return status(
      "needs_attention",
      facts.uninstallCancellable ? "cancel_uninstall" : actionFor(problems, false),
      problems,
    );
  }
  if (requiredConnections.length > 0) {
    return status(
      "needs_attention",
      "fix_connection",
      [...connections, { code: "uninstall_scheduled", severity: "warning" }],
    );
  }
  return status(
    "uninstall_scheduled",
    facts.uninstallCancellable ? "cancel_uninstall" : "none",
    [...connections, { code: "uninstall_scheduled", severity: "warning" }],
  );
}

export function deriveCapsuleAppStatus(facts: CapsuleAppFacts): CapsuleAppStatus {
  const { capsule, latestRun } = facts;
  if (capsule.status === "destroyed") return status("uninstalled", "reinstall");
  if (capsule.status === "uninstalled") return scheduledUninstallStatus(facts);
  // A completed teardown normally commits status=destroyed atomically. A
  // contradictory legacy row is not evidence for a second removal or for
  // recreating the app. Preserve the original successful Run and its history.
  if (capsule.status === "error" && latestRun?.type === "destroy_apply" && latestRun.status === "succeeded") {
    return status("needs_attention", "none", [{
      code: "capsule_error", severity: "error", errorCode: "uninstall_state_mismatch",
      runId: latestRun.id, runType: latestRun.type,
    }]);
  }

  const applied = capsuleIsApplied(capsule);
  const inFlight = runInFlight(latestRun);
  if (!applied && facts.unappliedRuntime &&
    !(inFlight && latestRun?.id === facts.unappliedRuntime.runId)) {
    const { runId, runType } = facts.unappliedRuntime;
    const errorCode = latestRun?.id === runId && runRequiresStateCheck(latestRun)
      ? latestRun.errorCode : "runtime_safety_mismatch";
    return status("needs_attention", "none", [{
      code: "capsule_error", severity: "error", errorCode, runId, runType,
    }]);
  }
  const review = reviewablePlan(latestRun, applied);
  const latestFailed = latestRun?.status === "failed" ? latestRun : undefined;
  const settledInitialFailure = applied && endedCurrentStateRetryPlanHint(capsule, latestRun) &&
    facts.currentStateFailedApply?.type === "apply" &&
    facts.currentStateFailedApply.status === "failed"
    ? facts.currentStateFailedApply : undefined;
  const retryFailure = settledInitialFailure ?? latestFailed;

  // A teardown that reached the provider failed (`error` + `destroying`) and
  // its newest lifecycle Run is still a removal: a retry is running, waits
  // for review, or the removal failed. A cancelled or expired retry falls
  // through to the ordinary error recovery below.
  if (liveCapsuleUninstall(capsule, latestRun)) {
    const connections = connectionProblems(facts.connectionIssues);
    if (inFlight) return status("uninstalling", "none", connections);
    if (review) return status("uninstalling", "review", connections);
    if (latestFailed) {
      const problems = ordered([
        ...connections,
        {
          code: "uninstall_failed",
          severity: "error",
          runId: latestFailed.id,
          runType: latestFailed.type,
          ...(latestFailed.errorCode ? { errorCode: latestFailed.errorCode } : {}),
        },
      ]);
      return status(
        "needs_attention",
        actionFor(problems, facts.uninstallCancellable),
        problems,
      );
    }
  }

  // A refused removal sent nothing, so the Capsule is in error without being
  // "destroying". Its new removal plan still waits for review, not for repair.
  if (applied && capsule.status === "error" && review && isRemovalType(review.type)) {
    return status("uninstalling", "review", connectionProblems(facts.connectionIssues));
  }

  if (capsule.status === "disabled") return status("stopped", "none");

  const preparing = facts.revisionPreparing;
  const oidcMismatch = oidcIssuerMismatchProblem(facts);
  const problems: CapsuleAppProblem[] = [
    ...connectionProblems(facts.connectionIssues),
    ...(oidcMismatch ? [oidcMismatch] : []),
    ...interfaceLinkProblems(facts.interfaceLinks),
    ...interfaceLinkRequestProblems(facts.interfaceLinkRequests),
  ];
  if (retryFailure) {
    if (isDismissibleReadOnlyPlanFailure(capsule, retryFailure)) {
      if (facts.dismissedPlanRunId !== retryFailure.id) {
        problems.push({
          ...runProblem(retryFailure),
          severity: "warning",
          dismissible: true,
        });
      }
    } else {
      problems.push(runProblem(retryFailure));
    }
  }
  // A retained partial State keeps the Capsule in error until a new Apply
  // succeeds. If a recovery Plan is already available, show that review
  // instead of inviting another billed attempt. No approval is inferred.
  const recoveryReview = applied && capsule.status === "error" &&
    review?.type === "plan" && review.id === facts.currentStateReviewRunId &&
    review.policyStatus !== "deny" && review.origin?.kind === "rollback" &&
    review.origin.stateVersionId === capsule.currentStateVersionId;
  if (capsule.status === "error" && !retryFailure && !recoveryReview && !inFlight && !preparing) {
    problems.push({ code: "capsule_error", severity: "error" });
  }
  if (applied && facts.screenFailure) {
    problems.push({
      code: "screen_unavailable",
      severity: "error",
      screenFailure: facts.screenFailure,
    });
  }
  if (applied && capsule.status !== "error" && facts.driftDetected) {
    problems.push({
      code: "drift_detected",
      severity: "warning",
      runId: facts.driftDetected.runId,
      runType: "drift_check",
      driftSummary: facts.driftDetected.summary,
    });
  }
  if (!applied && !inFlight && !preparing && !review && !latestFailed) {
    const updatedAt = Date.parse(capsule.updatedAt);
    if (
      Number.isFinite(updatedAt) &&
      facts.now - updatedAt >= CAPSULE_APP_INSTALL_STALL_AFTER_MS
    ) {
      problems.push({
        code: "install_incomplete",
        severity: facts.untouchedDraft && capsule.status === "pending"
          ? "warning"
          : "error",
      });
    }
  }
  const sorted = ordered(problems);

  if (inFlight && latestRun && isRemovalType(latestRun.type)) {
    return status("uninstalling", "none", sorted);
  }
  // Work in progress may resolve the problems; starting another change now
  // would race it (a duplicate plan or a 409).
  if (inFlight || preparing) {
    return status(applied ? "updating" : "installing", "none", sorted);
  }
  if (!applied && review && !sorted.some((problem) =>
    problem.severity === "error" && !problem.code.startsWith("interface_link_")
  )) return status("installing", "review", sorted);
  if (sorted.some((problem) => problem.severity === "error")) {
    return status(
      "needs_attention",
      actionFor(sorted, facts.uninstallCancellable),
      sorted,
    );
  }
  if (recoveryReview) return status("needs_attention", "review", sorted);
  if (!applied) {
    const incomplete = sorted.some((problem) => problem.code === "install_incomplete");
    return status("installing", review ? "review" : incomplete ? "continue_install" : "none", sorted);
  }
  // An unread screen list must not downgrade Open; `incomplete` says why.
  return status(
    "installed",
    facts.screenCount === 0 ? "view_resources" : "open",
    sorted,
  );
}
