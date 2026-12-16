/**
 * Lazy Run mutation controller (`/runs/:id`).
 *
 * Keeps the 6 mutation `createAction` paths (`approve`, `cancel`, `recheckApply`,
 * `deploy`, `restartFailedInitialPlan`, `retryPlan`), `apply-run-recovery`,
 * `capsule-list-reset`, and full `error-copy.ts` off read-only cold `/runs/:id`
 * visits while preloading automatically on actionable runs and button intent
 * for 0ms click latency.
 */
import { createEffect, createSignal, onCleanup } from "solid-js";
import { currentSessionCheck, type SessionRecord } from "../account/lib/session.ts";
import { createAction, type Action } from "../account/lib/action.tsx";
import {
  ControlApiError,
  ControlApiIndeterminateError,
  type Run,
} from "../../lib/control-api-core.ts";
import {
  approveRun,
  cancelRun,
  createApplyRun,
} from "../../lib/control-api-runs.ts";
import { friendlyError } from "../../lib/error-copy.ts";
import { clearLoadedCapsuleListCache } from "../../lib/capsule-list-reset.ts";
import { isTerminalRunStatus } from "../../lib/run-logs.ts";
import { isReviewRun } from "../../lib/run-approval.ts";
import { canCancelRun } from "../../lib/run-cancel.ts";
import type { RevisionPlanAttemptStore } from "../../lib/revision-plan-attempt.ts";
import type { ConfirmDialogOptions } from "../../lib/confirm-dialog.ts";
import type { AppHandoff } from "../../lib/app-handoff.ts";
import { chunkLoadErrorMessage } from "../../lib/chunk-error.ts";
import { routeModule } from "../../lib/route-module.ts";
import { t } from "../../i18n/index.ts";
import { createRunApplyRecovery, type ApplyAttempt } from "./run-apply-recovery.ts";
import type { PendingRestartSnapshot, RestartConfirmationHandle } from "./run-retry-actions.ts";

export { clearLoadedCapsuleListCache };

const APPLY_REQUEST_TIMEOUT_MS = 45_000;
const loadRunRetryActions = routeModule(() => import("./run-retry-actions.ts"));

export function preloadRunRetryActions(): void {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  void loadRunRetryActions().catch(() => {});
}

export interface RunDecisionActionsDeps {
  readonly session: () => SessionRecord;
  readonly runId: () => string;
  readonly runEpoch: () => number;
  readonly runLatest: () => Run | undefined;
  readonly runError: () => unknown;
  readonly runLoading: () => boolean;
  readonly mutateRun: (run: Run) => unknown;
  readonly refetchRun: () => unknown;
  readonly refetchLogs: () => unknown;
  readonly readOptions: () => { readonly isCurrent: () => boolean };
  readonly isRouting: () => boolean;
  readonly ownsApply: (attempt: ApplyAttempt) => boolean;
  readonly guardRunDispatch: () => void;
  readonly leavingReview: DOMException;
  readonly canApproveCurrentRun: (r: Run | undefined) => boolean;
  readonly heldUninstallApp: (r: Run | undefined) => string | undefined;
  readonly reviewState: (r: Run) => "ready" | "checking" | "unavailable" | "changed";
  readonly canApplyWithCost: () => boolean;
  readonly stalePlan: () => boolean;
  readonly requiresDestructiveConfirmation: (r: Run) => boolean;
  readonly setNeedsConfirm: (value: boolean) => void;
  readonly setStalePlanId: (id: string | undefined) => void;
  readonly finishApply: (applyRun: Run, attempt: ApplyAttempt) => Promise<void>;
  readonly confirm: (options: ConfirmDialogOptions) => Promise<boolean>;
  readonly clearWorkspaceProjectionCaches: (workspaceId: string | undefined) => void;
  readonly hasHandoffSearch: () => boolean;
  readonly appHandoffModule: () => unknown;
  readonly ensureAppHandoffModule: () => Promise<unknown>;
  readonly appHandoff: () => AppHandoff | undefined;
  readonly withAppHistoryOrigin: (path: string) => string;
  readonly navigate: (path: string) => void;
}

export interface RunDecisionActions {
  readonly approve: Action<[attempt: ApplyAttempt], void>;
  readonly cancel: Action<[attempt: ApplyAttempt], void>;
  readonly recheckApply: Action<[], void>;
  readonly deploy: Action<[confirmedReview?: boolean], void>;
  readonly restartFailedInitialPlan: Action<[], void>;
  readonly retryPlan: Action<[], void>;
  readonly unconfirmedApply: () => ApplyAttempt | undefined;
  readonly checkingApply: () => boolean;
  readonly clearUnconfirmedApply: () => void;
  readonly clearCapsuleListCache: (workspaceId: string) => void;
  readonly preloadRetryActions: () => void;
  readonly reset: () => void;
  readonly abort: () => void;
}

export function createRunDecisionActions(
  deps: RunDecisionActionsDeps,
): RunDecisionActions {
  const revisionRetryAttempts: RevisionPlanAttemptStore = new Map();
  const rollbackAttemptKeys = new Map<string, string>();
  const applyRecovery = createRunApplyRecovery(deps.ownsApply);
  const {
    unconfirmed: unconfirmedApply,
    checking: checkingApply,
    recover: recoverApply,
  } = applyRecovery;

  const [restartConfirmation, setRestartConfirmation] =
    createSignal<RestartConfirmationHandle>();
  createEffect(() => {
    const pending = restartConfirmation();
    if (pending && !pending.isCurrent()) pending.controller.abort();
  });
  let pendingRestart: PendingRestartSnapshot | undefined;

  const abort = () => {
    applyRecovery.abort();
    restartConfirmation()?.controller.abort();
  };
  onCleanup(abort);

  const approve = createAction(async (attempt: ApplyAttempt) => {
    const current = deps.runLatest();
    if (
      deps.isRouting() ||
      !deps.ownsApply(attempt) ||
      !deps.canApproveCurrentRun(current) ||
      deps.heldUninstallApp(current)
    ) {
      return;
    }
    if (cancel.busy()) return;
    try {
      const approved = await approveRun(attempt.plan, {
        isCurrent: () => deps.ownsApply(attempt),
        beforeDispatch: deps.guardRunDispatch,
      });
      if (!deps.ownsApply(attempt)) return;
      deps.mutateRun(approved);
      await Promise.all([
        deps.runError() ? deps.refetchRun() : undefined,
        deps.refetchLogs(),
      ]);
    } catch (cause) {
      if (cause !== deps.leavingReview && deps.ownsApply(attempt)) throw cause;
    }
  }, { friendlyError });

  const cancel = createAction(async (attempt: ApplyAttempt) => {
    const current = deps.runLatest();
    if (
      deps.isRouting() ||
      !deps.ownsApply(attempt) ||
      !current ||
      !canCancelRun(current)
    ) {
      return;
    }
    if (approve.busy()) return;
    const { isCurrent: ownsRead } = deps.readOptions();
    const isCurrent = () => ownsRead() && deps.ownsApply(attempt);
    try {
      const cancelled = await cancelRun(current, {
        isCurrent,
        beforeDispatch: deps.guardRunDispatch,
      });
      if (!isCurrent()) return;
      deps.mutateRun(cancelled);
      await Promise.all([
        deps.runLoading() || deps.runError() ? deps.refetchRun() : undefined,
        deps.refetchLogs(),
      ]);
    } catch (cause) {
      if (cause !== deps.leavingReview && isCurrent()) throw cause;
    }
  }, { friendlyError });

  const recheckApply = createAction(async () => {
    const attempt = unconfirmedApply();
    if (!attempt) return;
    const recovered = await recoverApply(attempt);
    if (recovered) await deps.finishApply(recovered, attempt);
  }, { friendlyError });

  const deploy = createAction(async (confirmedReview?: boolean) => {
    let applyRun: Run;
    const currentRun = deps.runLatest();
    if (
      !currentRun ||
      currentRun.id !== deps.runId() ||
      !currentRun.capsuleId ||
      !currentRun.workspaceId ||
      !isReviewRun(currentRun) ||
      unconfirmedApply() ||
      deps.stalePlan() ||
      deps.heldUninstallApp(currentRun)
    ) {
      return;
    }
    if (deps.reviewState(currentRun) !== "ready" || !deps.canApplyWithCost()) {
      return;
    }
    const attempt = { plan: currentRun, epoch: deps.runEpoch() };
    if (deps.isRouting() || !deps.ownsApply(attempt)) return;
    if (
      currentRun &&
      deps.requiresDestructiveConfirmation(currentRun) &&
      confirmedReview !== true
    ) {
      deps.setNeedsConfirm(true);
      return;
    }
    try {
      applyRun = (
        await createApplyRun(currentRun, {
          timeoutMs: APPLY_REQUEST_TIMEOUT_MS,
          isCurrent: () => deps.ownsApply(attempt),
          beforeDispatch: deps.guardRunDispatch,
        })
      ).run;
    } catch (error) {
      if (error === deps.leavingReview || !deps.ownsApply(attempt)) return;
      if (
        currentRun.type === "plan" &&
        error instanceof ControlApiError &&
        error.isApplyStateConflict
      ) {
        deps.setNeedsConfirm(false);
        deps.setStalePlanId(currentRun.id);
      }
      if (
        !(error instanceof ControlApiIndeterminateError) ||
        error.operation !== "apply"
      ) {
        throw error;
      }
      applyRecovery.markUnconfirmed(attempt);
      const recovered = await recoverApply(attempt);
      if (!deps.ownsApply(attempt)) return;
      if (!recovered) throw error;
      applyRun = recovered;
    }
    await deps.finishApply(applyRun, attempt);
  }, { friendlyError });

  const restartFailedInitialPlan = createAction(async () => {
    if (retryPlan.busy()) return;
    const currentRun = deps.runLatest();
    const instId = currentRun?.capsuleId;
    if (
      !currentRun ||
      !instId ||
      currentRun.type !== "plan" ||
      !isTerminalRunStatus(currentRun.status) ||
      currentRun.status === "succeeded"
    ) {
      throw new Error(t("run.restartLatestSourceUnavailable"));
    }

    const attempt = { plan: currentRun, epoch: deps.runEpoch() };
    const { subject, primaryAccountId } = deps.session();
    const sessionIsCurrent = currentSessionCheck();
    const isCurrent = () =>
      deps.ownsApply(attempt) &&
      sessionIsCurrent() &&
      !retryPlan.busy() &&
      deps.session().subject === subject &&
      deps.session().primaryAccountId === primaryAccountId;
    const canContinue = () => !deps.isRouting() && isCurrent();
    if (!canContinue()) return;

    try {
      const [{ runRestartFailedInitialPlan }] = await Promise.all([
        loadRunRetryActions(),
        deps.hasHandoffSearch() && !deps.appHandoffModule()
          ? deps.ensureAppHandoffModule()
          : undefined,
      ]);
      if (!canContinue()) return;
      await runRestartFailedInitialPlan({
        currentRun,
        instId,
        isCurrent,
        canContinue,
        isRouting: deps.isRouting,
        guardRunDispatch: deps.guardRunDispatch,
        leavingReview: deps.leavingReview,
        getPendingRestart: () => pendingRestart,
        setPendingRestart: (next) => {
          pendingRestart = next;
        },
        getRestartConfirmation: restartConfirmation,
        setRestartConfirmation,
        confirm: deps.confirm,
        clearWorkspaceProjectionCaches: deps.clearWorkspaceProjectionCaches,
        appHandoff: deps.appHandoff,
        withAppHistoryOrigin: deps.withAppHistoryOrigin,
        navigate: deps.navigate,
      });
    } catch (cause) {
      if (cause === deps.leavingReview || !canContinue()) return;
      const chunkMessage = chunkLoadErrorMessage(cause, t);
      throw chunkMessage ? new Error(chunkMessage) : cause;
    }
  }, { friendlyError });

  const retryPlan = createAction(async () => {
    if (restartFailedInitialPlan.busy()) return;
    const currentRun = deps.runLatest();
    const instId = currentRun?.capsuleId;
    if (!currentRun || !instId) return;
    const attempt = { plan: currentRun, epoch: deps.runEpoch() };
    const { subject, primaryAccountId } = deps.session();
    // The router keeps the Run mounted while the destination loads.
    const isCurrent = () =>
      !deps.isRouting() &&
      deps.ownsApply(attempt) &&
      !restartFailedInitialPlan.busy() &&
      deps.session().subject === subject &&
      deps.session().primaryAccountId === primaryAccountId;
    if (!isCurrent()) return;
    try {
      const [{ runRetryPlan }] = await Promise.all([
        loadRunRetryActions(),
        deps.hasHandoffSearch() && !deps.appHandoffModule()
          ? deps.ensureAppHandoffModule()
          : undefined,
      ]);
      if (!isCurrent()) return;
      await runRetryPlan({
        currentRun,
        instId,
        isCurrent,
        revisionRetryAttempts,
        rollbackAttemptKeys,
        rollbackScope: () => [
          deps.session().subject,
          deps.session().primaryAccountId ?? deps.session().subject,
          deps.runId(),
        ],
        appHandoff: deps.appHandoff,
        withAppHistoryOrigin: deps.withAppHistoryOrigin,
        navigate: deps.navigate,
      });
    } catch (cause) {
      if (!isCurrent()) return;
      const chunkMessage = chunkLoadErrorMessage(cause, t);
      throw chunkMessage ? new Error(chunkMessage) : cause;
    }
  }, { friendlyError });

  const reset = () => {
    pendingRestart = undefined;
    revisionRetryAttempts.clear();
    rollbackAttemptKeys.clear();
    applyRecovery.reset();
    restartConfirmation()?.controller.abort();
    setRestartConfirmation(undefined);
    deploy.reset();
    recheckApply.reset();
    retryPlan.reset();
    restartFailedInitialPlan.reset();
    approve.reset();
    cancel.reset();
  };

  return {
    approve,
    cancel,
    recheckApply,
    deploy,
    restartFailedInitialPlan,
    retryPlan,
    unconfirmedApply,
    checkingApply,
    clearUnconfirmedApply: applyRecovery.clearUnconfirmed,
    clearCapsuleListCache: clearLoadedCapsuleListCache,
    preloadRetryActions: preloadRunRetryActions,
    reset,
    abort,
  };
}
