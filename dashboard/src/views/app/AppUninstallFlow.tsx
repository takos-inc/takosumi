/**
 * Dedicated 2-step seamless uninstall runner (`AppUninstallFlow`).
 *
 * Mounted ONLY after the owner explicitly confirms the uninstall dialog.
 * Drives the backend §10.6 destroy pipeline (`destroy_plan` -> `approveRun` ->
 * `createApplyRun` -> `destroy_apply`) behind one calm 2-step progress view
 * with collapsed technical logs, pausing / failing closed only on exceptions
 * (policy denial, unavailable cloud connection, failure, or indeterminate
 * apply readback).
 */
import "./app-page-panes.css";
import {
  batch,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  Match,
  on,
  onCleanup,
  Show,
  Switch,
  type JSX,
} from "solid-js";
import { AlertCircle, ExternalLink, ShieldAlert } from "lucide-solid";
import {
  ControlApiError,
  ControlApiIndeterminateError,
  type Run,
} from "../../lib/control-api-core.ts";
import {
  approveRun,
  createApplyRun,
  getRun,
  getRunLogs,
  openRunStream,
} from "../../lib/control-api-runs.ts";
import { Button, Spinner } from "../../components/ui/index.ts";
import { createLastGoodValue } from "../../lib/resource-read.ts";
import { fetchFailedMessage, friendlyError } from "../../lib/error-copy.ts";
import { runApplyRequiresRecovery, runFailureHint } from "../../lib/run-errors.ts";
import { formatRunLogDisplay } from "../../lib/run-logs.ts";
import { recoverApplyRun } from "../../lib/apply-run-recovery.ts";
import {
  attachInstallRunLogPolling,
  installRunNeedsFallbackRead,
} from "../new/install-run-polling.ts";
import { t } from "../../i18n/index.ts";
import RunPolicyReasons from "./RunPolicyReasons.tsx";
import {
  canCompleteUninstall,
  isUninstallInProgress,
  isUninstallMissingWorkspace,
  isUninstallPolicyBlocked,
} from "./app-uninstall-flow-state.ts";

export interface AppUninstallFlowProps {
  readonly planRunId: string;
  readonly initialRunId?: string;
  readonly capsuleId: string;
  readonly isAppCurrent?: () => boolean;
  readonly uninstallConnectionScope?: string;
  readonly blockedReason?: string;
  readonly uninstallConnectionRecovery?: (
    runId: string,
    mode: "before_approval" | "refused" | "failed",
    disabled?: () => boolean,
  ) => JSX.Element;
  readonly onDone: () => void;
  readonly onClose: () => void;
  readonly onForceRemove?: () => void;
}

function isRunReadUnavailable(error: unknown): boolean {
  return (
    error instanceof ControlApiError &&
    (error.status === 401 || error.status === 403 || error.status === 404)
  );
}

export default function AppUninstallFlow(props: AppUninstallFlowProps): JSX.Element {
  let disposed = false;
  let executionEpoch = 0;
  let recoveryController: AbortController | undefined;
  let flowRef: HTMLDivElement | undefined;
  let retryTriggerRef: HTMLElement | undefined;
  let focusRecoveryFrame: number | undefined;
  const cancelFocusRecovery = () => {
    if (focusRecoveryFrame !== undefined) {
      cancelAnimationFrame(focusRecoveryFrame);
      focusRecoveryFrame = undefined;
    }
  };
  const scheduleRetryFocusRecovery = (trigger?: HTMLElement | null) => {
    if (!trigger || typeof document === "undefined" || typeof requestAnimationFrame !== "function") {
      return;
    }
    cancelFocusRecovery();
    focusRecoveryFrame = requestAnimationFrame(() => {
      focusRecoveryFrame = undefined;
      if (disposed || trigger.isConnected) return;
      if (document.activeElement !== document.body) return;
      const target =
        flowRef?.querySelector<HTMLElement>("[data-uninstall-heading]") ??
        flowRef?.querySelector<HTMLElement>("button:not([disabled]), summary, a[href]");
      if (target?.isConnected) target.focus({ preventScroll: true });
    });
  };
  onCleanup(() => {
    disposed = true;
    recoveryController?.abort();
    cancelFocusRecovery();
  });

  const [runId, setRunId] = createSignal(props.initialRunId ?? props.planRunId);
  const executionScope = createMemo(() =>
    JSON.stringify([
      props.capsuleId,
      props.planRunId,
      props.initialRunId ?? props.planRunId,
      props.uninstallConnectionScope,
    ]),
  );
  const [readEpoch, setReadEpoch] = createSignal(0);
  const readScope = createMemo(() => ({
    id: runId(),
    review: executionScope(),
    epoch: readEpoch(),
  }));
  const ownsRead = (scope: ReturnType<typeof readScope>) =>
    !disposed && (props.isAppCurrent?.() ?? true) && readScope() === scope;

  let authorizedRunScope: ReturnType<typeof readScope> | undefined;
  let terminalFrame: { scope: ReturnType<typeof readScope>; run: Run } | undefined;
  const MAX_POLL_BACKOFF_TICKS = 8;
  const MAX_CONSECUTIVE_POLL_FAILURES = 6;
  let consecutivePollFailures = 0;
  let pollTicksUntilRetry = 0;
  const resetPollBackoff = () => {
    consecutivePollFailures = 0;
    pollTicksUntilRetry = 0;
  };

  const [run, { mutate, refetch }] = createResource(runId, async (id) => {
    const scope = readScope();
    const frameAtStart = terminalFrame;
    try {
      const value = await getRun(id, {
        cache: "no-store",
        isCurrent: () => ownsRead(scope),
      });
      if (value.id !== id || value.capsuleId !== props.capsuleId) {
        throw new Error(t("installStore.recoveryUnverified"));
      }
      if (ownsRead(scope)) {
        authorizedRunScope = scope;
        resetPollBackoff();
        if (
          terminalFrame?.scope === scope &&
          terminalFrame !== frameAtStart &&
          installRunNeedsFallbackRead(value)
        ) {
          return terminalFrame.run;
        }
      }
      return value;
    } catch (cause) {
      if (ownsRead(scope) && !isRunReadUnavailable(cause)) {
        consecutivePollFailures += 1;
        pollTicksUntilRetry = Math.min(
          2 ** Math.max(0, consecutivePollFailures - 1),
          MAX_POLL_BACKOFF_TICKS,
        );
      }
      throw cause;
    }
  });

  const runLatest = createLastGoodValue(
    run,
    (r) =>
      authorizedRunScope === readScope() &&
      r.id === runId() &&
      r.capsuleId === props.capsuleId,
    (error) => !isRunReadUnavailable(error),
  );

  const [approving, setApproving] = createSignal(false);
  const [approvalUnconfirmed, setApprovalUnconfirmed] = createSignal(false);
  const [checkingApproval, setCheckingApproval] = createSignal(false);
  const [applying, setApplying] = createSignal(false);
  const [applyUnconfirmed, setApplyUnconfirmed] = createSignal(false);
  const [refusedConnectionPlanId, setRefusedConnectionPlanId] = createSignal<string>();
  const [checkingApply, setCheckingApply] = createSignal(false);
  const [manualRetrying, setManualRetrying] = createSignal(false);
  const [retryableTransition, setRetryableTransition] = createSignal<{
    readonly kind: "approve" | "apply";
    readonly runId: string;
  }>();
  const [error, setError] = createSignal<string | null>(null);
  const [logsOpen, setLogsOpen] = createSignal(false);

  const attemptedApprove = new Set<string>();
  const attemptedApply = new Set<string>();

  type ApplyAttempt = {
    readonly plan: Run;
    readonly epoch: number;
    readonly propsPlanId: string;
    readonly initialId: string;
    readonly uninstallScope: string | undefined;
  };
  const applyAttempt = (plan: Run): ApplyAttempt => ({
    plan,
    epoch: executionEpoch,
    propsPlanId: props.planRunId,
    initialId: props.initialRunId ?? props.planRunId,
    uninstallScope: props.uninstallConnectionScope,
  });
  const [recoverableApply, setRecoverableApply] = createSignal<ApplyAttempt>();

  const sameOwner = (attempt: ApplyAttempt) =>
    !disposed &&
    (props.isAppCurrent?.() ?? true) &&
    attempt.epoch === executionEpoch &&
    props.capsuleId === attempt.plan.capsuleId &&
    props.planRunId === attempt.propsPlanId &&
    (props.initialRunId ?? props.planRunId) === attempt.initialId &&
    props.uninstallConnectionScope === attempt.uninstallScope;

  const ownsApply = (attempt: ApplyAttempt) => {
    const current = runLatest();
    return (
      sameOwner(attempt) &&
      runId() === attempt.plan.id &&
      current?.id === attempt.plan.id &&
      current.capsuleId === attempt.plan.capsuleId &&
      current.workspaceId === attempt.plan.workspaceId &&
      current.type === attempt.plan.type
    );
  };

  const refusedConnectionPlan = () => {
    const current = runLatest();
    return current?.type === "destroy_plan" &&
      current.id === refusedConnectionPlanId() &&
      current.id === props.planRunId
      ? current.id
      : undefined;
  };

  // Logs are fetched only when the collapsed Technical Details disclosure is opened.
  const [logs, { refetch: refetchLogs }] = createResource(
    () => (logsOpen() ? runId() : false),
    async (id) => {
      const scope = readScope();
      return {
        scope,
        logs: await getRunLogs(id, {
          isCurrent: () => ownsRead(scope) && logsOpen(),
        }),
      };
    },
  );
  const logLatest = createLastGoodValue(logs, (value) => ownsRead(value.scope));
  attachInstallRunLogPolling({
    runId,
    status: () => runLatest()?.status,
    logsOpen,
    isLoading: () => logs.loading,
    refetchLogs,
  });

  // Reset on scope change (different app or different plan run).
  let observedScope = executionScope();
  createEffect(() => {
    const id = props.initialRunId ?? props.planRunId;
    const scope = executionScope();
    if (scope === observedScope) return;
    observedScope = scope;
    executionEpoch += 1;
    manualRetryToken += 1;
    approvalRecheckToken += 1;
    resetPollBackoff();
    recoveryController?.abort();
    attemptedApprove.clear();
    attemptedApply.clear();
    batch(() => {
      setRecoverableApply(undefined);
      setCheckingApply(false);
      setCheckingApproval(false);
      setManualRetrying(false);
      setRetryableTransition(undefined);
      setApproving(false);
      setApprovalUnconfirmed(false);
      setApplying(false);
      setApplyUnconfirmed(false);
      setRefusedConnectionPlanId(undefined);
      setError(null);
      setLogsOpen(false);
      mutate(undefined);
      setRunId(id);
    });
  });

  // Retire callbacks on access refusal.
  createEffect(
    on(
      () => run.error,
      (cause) => {
        if (!isRunReadUnavailable(cause)) return;
        authorizedRunScope = undefined;
        terminalFrame = undefined;
        setReadEpoch((epoch) => epoch + 1);
        setLogsOpen(false);
        recoveryController?.abort();
      },
    ),
  );

  // Stream + bounded 3s fallback polling for active runs.
  // A destroy_plan already in waiting_approval is either auto-approved right
  // away by this component or held closed; opening an SSE stream for it only
  // produces an immediate abort when runId advances to destroy_apply.
  const needsRunStream = (latest: Run | undefined) =>
    installRunNeedsFallbackRead(latest) &&
    !(latest?.type === "destroy_plan" && latest.status === "waiting_approval");
  createEffect(() => {
    const scope = readScope();
    let close: (() => void) | undefined;
    let stopped = false;
    const stopStream = () => {
      stopped = true;
      close?.();
    };
    createEffect(() => {
      const latest = runLatest();
      if (stopped || !latest || authorizedRunScope !== scope || !ownsRead(scope)) return;
      if (!needsRunStream(latest)) {
        stopStream();
        return;
      }
      if (close || run.error) return;
      close = openRunStream(scope.id, {
        onRun: (next) => {
          if (
            stopped ||
            !ownsRead(scope) ||
            next.id !== scope.id ||
            next.capsuleId !== props.capsuleId
          ) {
            return;
          }
          if (!needsRunStream(next)) {
            terminalFrame = { scope, run: next };
            stopStream();
          }
          mutate(next);
          if (run.error) void refetch();
        },
      });
    });
    const timer = globalThis.setInterval(() => {
      const latest = runLatest();
      if (
        !ownsRead(scope) ||
        run.loading ||
        (typeof document !== "undefined" && document.hidden) ||
        (typeof navigator !== "undefined" && navigator.onLine === false) ||
        isRunReadUnavailable(run.error) ||
        !needsRunStream(latest)
      ) {
        return;
      }
      if (consecutivePollFailures >= MAX_CONSECUTIVE_POLL_FAILURES) return;
      if (pollTicksUntilRetry > 1) {
        pollTicksUntilRetry -= 1;
        return;
      }
      pollTicksUntilRetry = 0;
      void refetch();
    }, 3_000);
    onCleanup(() => {
      stopStream();
      globalThis.clearInterval(timer);
    });
  });

  if (typeof document !== "undefined") {
    let wasHidden = document.hidden || document.visibilityState === "hidden";
    const onVisibility = () => {
      const hidden = document.hidden || document.visibilityState === "hidden";
      const returned = wasHidden && !hidden;
      wasHidden = hidden;
      if (returned) resetPollBackoff();
      // Recheck active/transiently-failed uninstall runs or unconfirmed approvals
      // when returning to the tab, never auto-retrying a 401/403/404 refusal.
      if (
        returned &&
        ownsRead(readScope()) &&
        !run.loading &&
        !isRunReadUnavailable(run.error) &&
        (typeof navigator === "undefined" || navigator.onLine !== false) &&
        (approvalUnconfirmed() || needsRunStream(runLatest()))
      ) {
        void refetch();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    onCleanup(() => document.removeEventListener("visibilitychange", onVisibility));
  }

  if (typeof window !== "undefined") {
    const onOnline = () => {
      resetPollBackoff();
      if (
        (typeof document === "undefined" || !document.hidden) &&
        ownsRead(readScope()) &&
        !run.loading &&
        !isRunReadUnavailable(run.error) &&
        (approvalUnconfirmed() || needsRunStream(runLatest()))
      ) {
        void refetch();
      }
    };
    window.addEventListener("online", onOnline);
    onCleanup(() => window.removeEventListener("online", onOnline));
  }

  let manualRetryToken = 0;
  let approvalRecheckToken = 0;
  const retryRead = async (trigger?: HTMLButtonElement) => {
    if (manualRetrying()) return;
    const scope = readScope();
    if (!ownsRead(scope)) return;
    const token = ++manualRetryToken;
    resetPollBackoff();
    setManualRetrying(true);
    try {
      await Promise.resolve(refetch());
    } finally {
      if (!disposed && manualRetryToken === token) setManualRetrying(false);
      if (!disposed) scheduleRetryFocusRecovery(trigger ?? retryTriggerRef);
    }
  };

  const recheckApproval = async () => {
    if (!approvalUnconfirmed() || approving() || checkingApproval()) return;
    const scope = readScope();
    if (!ownsRead(scope)) return;
    const token = ++approvalRecheckToken;
    resetPollBackoff();
    setCheckingApproval(true);
    try {
      await Promise.resolve(refetch());
    } finally {
      if (!disposed && approvalRecheckToken === token) setCheckingApproval(false);
    }
  };

  createEffect(() => {
    if (!approvalUnconfirmed()) return;
    const latest = runLatest();
    if (!latest) return;
    if (latest.type !== "destroy_plan" || latest.status !== "waiting_approval") {
      batch(() => {
        setApprovalUnconfirmed(false);
        setError(null);
      });
    }
  });

  const identifyApply = (id: string, attempt: ApplyAttempt) => {
    if (!ownsApply(attempt)) return;
    manualRetryToken += 1;
    approvalRecheckToken += 1;
    resetPollBackoff();
    batch(() => {
      mutate(undefined);
      setRunId(id);
      setApprovalUnconfirmed(false);
      setCheckingApproval(false);
      setManualRetrying(false);
      setApplyUnconfirmed(false);
      setRecoverableApply(undefined);
      setRetryableTransition(undefined);
      setError(null);
    });
  };

  const recoverApply = async (attempt: ApplyAttempt) => {
    if (!ownsApply(attempt) || recoverableApply() !== attempt) return;
    recoveryController?.abort();
    const controller = new AbortController();
    recoveryController = controller;
    setCheckingApply(true);
    try {
      const recovered = await recoverApplyRun(attempt.plan, {
        signal: controller.signal,
        isCurrent: () => ownsApply(attempt) && recoverableApply() === attempt,
      });
      if (recovered && ownsApply(attempt)) identifyApply(recovered.id, attempt);
    } finally {
      if (recoveryController === controller) {
        recoveryController = undefined;
        if (sameOwner(attempt)) setCheckingApply(false);
      }
    }
  };

  const recheckApply = async () => {
    const attempt = recoverableApply();
    if (attempt && !applying() && !checkingApply()) await recoverApply(attempt);
  };

  // Automatic §10.6 transition: waiting_approval + pass -> approveRun -> createApplyRun.
  // Each plan run id is attempted at most once; any failure or non-pass policy fails closed.
  createEffect(() => {
    const latest = runLatest();
    if (
      !latest ||
      latest.type !== "destroy_plan" ||
      latest.id !== runId() ||
      props.blockedReason ||
      approving() ||
      approvalUnconfirmed() ||
      applying() ||
      applyUnconfirmed() ||
      refusedConnectionPlan() ||
      error()
    ) {
      return;
    }
    if (latest.status === "waiting_approval" && latest.policyStatus === "pass") {
      if (attemptedApprove.has(latest.id)) return;
      attemptedApprove.add(latest.id);
      const attempt = applyAttempt(latest);
      const scope = readScope();
      const isCurrent = () => ownsRead(scope) && ownsApply(attempt);
      if (!isCurrent()) return;
      setApproving(true);
      setRetryableTransition(undefined);
      void approveRun(latest, {
        reason: "dashboard uninstall confirmation",
        isCurrent,
      })
        .then((approved) => {
          if (isCurrent()) mutate(approved);
        })
        .catch((cause) => {
          if (isCurrent()) {
            setError(friendlyError(cause, t).message);
            if (!(cause instanceof ControlApiIndeterminateError)) {
              setRetryableTransition({ kind: "approve", runId: latest.id });
            } else {
              setRetryableTransition(undefined);
              setApprovalUnconfirmed(true);
            }
          }
        })
        .finally(() => {
          if (sameOwner(attempt)) setApproving(false);
        });
      return;
    }
    if (latest.status === "succeeded" && latest.policyStatus === "pass") {
      if (isUninstallMissingWorkspace(latest)) {
        setError(t("common.fetchFailedGeneric"));
        return;
      }
      if (attemptedApply.has(latest.id)) return;
      attemptedApply.add(latest.id);
      const attempt = applyAttempt(latest);
      setApplying(true);
      setRetryableTransition(undefined);
      void createApplyRun(latest, {
        timeoutMs: 30_000,
        isCurrent: () => ownsApply(attempt),
      })
        .then((envelope) => {
          identifyApply(envelope.run.id, attempt);
        })
        .catch(async (cause) => {
          if (!sameOwner(attempt)) return;
          if (cause instanceof ControlApiIndeterminateError && cause.operation === "apply") {
            setRetryableTransition(undefined);
            setRecoverableApply(attempt);
            setApplyUnconfirmed(true);
            setError(t("run.applyUnconfirmed"));
            await recoverApply(attempt);
            return;
          }
          if (!ownsApply(attempt)) return;
          const refusal = cause instanceof ControlApiError ? cause : undefined;
          const connectionUnavailable =
            refusal?.reason === "provider_connection_not_ready" ||
            refusal?.reason === "provider_connection_setup_required";
          const canReplaceConnection =
            Boolean(props.uninstallConnectionRecovery) &&
            refusal?.status === 409 &&
            refusal.code === "failed_precondition" &&
            (connectionUnavailable ||
              refusal.reason === "destroy_connection_recovery_unproven");
          if (canReplaceConnection) {
            setRetryableTransition(undefined);
            setRefusedConnectionPlanId(latest.id);
            setError(
              connectionUnavailable
                ? t("app.uninstall.connectionPaused")
                : friendlyError(refusal, t).message,
            );
          } else {
            setRetryableTransition({ kind: "apply", runId: latest.id });
            setError(
              refusal && refusal.status > 0
                ? friendlyError(refusal, t).message
                : t("common.fetchFailedGeneric"),
            );
          }
        })
        .finally(() => {
          if (sameOwner(attempt)) setApplying(false);
        });
    }
  });

  // Notify parent once when destroy_apply finishes cleanly while this app is still current.
  let removalDoneFor: string | undefined;
  createEffect(() => {
    const latest = runLatest();
    if (
      canCompleteUninstall({
        latest,
        removalDoneFor,
        disposed,
        isAppCurrent: props.isAppCurrent?.() ?? true,
      })
    ) {
      removalDoneFor = latest!.id;
      props.onDone();
    }
  });

  const connectionRecoveryBlocked = () =>
    Boolean(props.blockedReason) && props.blockedReason !== t("app.review.loading");

  const policyBlocked = () => isUninstallPolicyBlocked(runLatest());

  const runFailed = () => {
    const latest = runLatest();
    if (!latest || policyBlocked()) return false;
    return (
      latest.status === "failed" ||
      latest.status === "cancelled" ||
      latest.status === "expired"
    );
  };

  const canRetryTransition = () => {
    const retryable = retryableTransition();
    const latest = runLatest();
    if (
      !retryable ||
      !latest ||
      latest.id !== runId() ||
      latest.id !== retryable.runId ||
      latest.type !== "destroy_plan" ||
      latest.policyStatus !== "pass" ||
      policyBlocked() ||
      props.blockedReason ||
      approving() ||
      approvalUnconfirmed() ||
      applying() ||
      applyUnconfirmed() ||
      Boolean(refusedConnectionPlan()) ||
      runFailed() ||
      isUninstallMissingWorkspace(latest)
    ) {
      return undefined;
    }
    if (retryable.kind === "approve" && latest.status === "waiting_approval") {
      return retryable;
    }
    if (retryable.kind === "apply" && latest.status === "succeeded") {
      return retryable;
    }
    return undefined;
  };

  const retryTransition = (trigger?: HTMLButtonElement) => {
    const retryable = canRetryTransition();
    if (!retryable) return;
    if (retryable.kind === "approve") {
      attemptedApprove.delete(retryable.runId);
    } else {
      attemptedApply.delete(retryable.runId);
    }
    batch(() => {
      setRetryableTransition(undefined);
      setError(null);
    });
    scheduleRetryFocusRecovery(trigger ?? retryTriggerRef);
  };

  createEffect(
    on(
      () => [Boolean(run.error && !runLatest()), Boolean(canRetryTransition())] as const,
      ([loadErrored, transitionRetryable], prev) => {
        if (!prev) return;
        const loadRecovered = prev[0] && !loadErrored;
        const transitionRecovered = prev[1] && !transitionRetryable;
        if ((loadRecovered || transitionRecovered) && retryTriggerRef) {
          scheduleRetryFocusRecovery(retryTriggerRef);
        }
      },
      { defer: true },
    ),
  );

  const isStep2 = () => {
    const latest = runLatest();
    return (
      latest?.type === "destroy_apply" ||
      applying() ||
      (latest?.type === "destroy_plan" &&
        latest.status === "succeeded" &&
        latest.policyStatus === "pass" &&
        !error() &&
        !refusedConnectionPlan())
    );
  };

  const currentStep = () => (isStep2() ? 2 : 1);
  const inProgress = () =>
    isUninstallInProgress({
      blockedReason: props.blockedReason,
      policyBlocked: policyBlocked(),
      runFailed: runFailed(),
      error: error(),
      refusedConnectionPlan: refusedConnectionPlan(),
      applyUnconfirmed: applyUnconfirmed() || approvalUnconfirmed(),
      initialLoadFailed: Boolean(run.error && !runLatest()),
    });

  const formattedLogs = createMemo(() => {
    const data = logLatest()?.logs;
    return data ? formatRunLogDisplay(data) : undefined;
  });

  const technicalDetails = () => (
    <details
      class="ap-uninstall-details"
      open={logsOpen()}
      onToggle={(event) => setLogsOpen(event.currentTarget.open)}
    >
      <summary>{t("installStore.runDetails")}</summary>
      <div class="ap-uninstall-details-body">
        <Show when={logs.loading && !formattedLogs() && !logs.error}>
          <p class="ap-muted" role="status">
            {t("common.loading")}
          </p>
        </Show>
        <Show when={logs.error}>
          <div class="ap-row-actions">
            <p class="ap-muted" role="alert">{fetchFailedMessage(logs.error, t)}</p>
            <Button type="button" variant="secondary" size="sm" busy={logs.loading} onClick={() => void refetchLogs()}>
              {t("common.retry")}
            </Button>
          </div>
        </Show>
        <Show when={formattedLogs() !== undefined}>
          <Show
            when={(formattedLogs() ?? "").length > 0}
            fallback={<p class="ap-muted">{t("installStore.noLogs")}</p>}
          >
            <pre class="ap-uninstall-log-pre">{formattedLogs()}</pre>
          </Show>
        </Show>
        <a
          class="ap-uninstall-run-link"
          href={`/runs/${encodeURIComponent(runId())}`}
        >
          <ExternalLink size={14} aria-hidden="true" />
          {t("run.viewExecution")}
        </a>
      </div>
    </details>
  );

  return (
    <div
      ref={flowRef}
      class="ap-uninstall-flow"
      data-testid="app-uninstall-flow"
      data-uninstall-step={String(currentStep())}
    >
      <Switch>
        <Match when={run.error && !runLatest()}>
          <div class="ap-uninstall-state ap-uninstall-state-error" role="alert">
            <div class="ap-uninstall-head">
              <AlertCircle size={18} aria-hidden="true" />
              <strong data-uninstall-heading tabindex="-1">{t("app.uninstall.failedTitle")}</strong>
            </div>
            <p class="ap-muted">{fetchFailedMessage(run.error, t)}</p>
            <div class="ap-row-actions">
              <Button
                variant="secondary"
                type="button"
                busy={manualRetrying()}
                onFocus={(event) => {
                  retryTriggerRef = event.currentTarget;
                }}
                onClick={(event) => void retryRead(event.currentTarget)}
              >
                {t("common.retry")}
              </Button>
              <Button variant="ghost" type="button" onClick={props.onClose}>
                {t("app.review.close")}
              </Button>
            </div>
          </div>
        </Match>

        <Match when={policyBlocked()}>
          <div class="ap-uninstall-state ap-uninstall-state-error" role="alert">
            <div class="ap-uninstall-head">
              <ShieldAlert size={18} aria-hidden="true" />
              <strong data-uninstall-heading tabindex="-1">{t("app.uninstall.blockedTitle")}</strong>
            </div>
            <RunPolicyReasons
              runId={runLatest()!.id}
              capsuleId={props.capsuleId}
              reportLoadFailure
            />
            {technicalDetails()}
            <div class="ap-row-actions">
              <Show when={props.onForceRemove}>
                <Button variant="danger" type="button" onClick={() => props.onForceRemove?.()}>
                  {t("app.uninstall.forceRemoveCta")}
                </Button>
              </Show>
              <Button variant="secondary" type="button" onClick={props.onClose}>
                {t("app.review.close")}
              </Button>
            </div>
          </div>
        </Match>

        <Match when={refusedConnectionPlan()}>
          {(planId) => (
            <div class="ap-uninstall-state ap-uninstall-state-warn" role="alert">
              <div class="ap-uninstall-head">
                <AlertCircle size={18} aria-hidden="true" />
                <strong data-uninstall-heading tabindex="-1">{t("app.problem.connection")}</strong>
              </div>
              <p class="ap-muted">{error() ?? t("app.uninstall.connectionPaused")}</p>
              <Show when={props.blockedReason}>
                {(reason) => (
                  <p class="ap-muted" data-testid="app-uninstall-blocked">
                    {reason()}
                  </p>
                )}
              </Show>
              <Show when={!connectionRecoveryBlocked()}>
                {props.uninstallConnectionRecovery?.(
                  planId(),
                  "refused",
                  connectionRecoveryBlocked,
                )}
              </Show>
              {technicalDetails()}
              <div class="ap-row-actions">
                <Show when={props.onForceRemove}>
                  <Button variant="danger" type="button" onClick={() => props.onForceRemove?.()}>
                    {t("app.uninstall.forceRemoveCta")}
                  </Button>
                </Show>
                <Button variant="ghost" type="button" onClick={props.onClose}>
                  {t("app.review.close")}
                </Button>
              </div>
            </div>
          )}
        </Match>

        <Match when={applyUnconfirmed()}>
          <div class="ap-uninstall-state ap-uninstall-state-warn" role="status">
            <div class="ap-uninstall-head">
              <AlertCircle size={18} aria-hidden="true" />
              <strong data-uninstall-heading tabindex="-1">{t("app.uninstall.failedTitle")}</strong>
            </div>
            <p class="ap-muted">{error() ?? t("run.applyUnconfirmed")}</p>
            <div class="ap-row-actions">
              <Button
                variant="secondary"
                type="button"
                busy={checkingApply()}
                onClick={() => void recheckApply()}
              >
                {t("app.uninstall.recheckProgress")}
              </Button>
              <Button variant="ghost" type="button" onClick={props.onClose}>
                {t("app.review.close")}
              </Button>
            </div>
            {technicalDetails()}
          </div>
        </Match>

        <Match when={approvalUnconfirmed()}>
          <div class="ap-uninstall-state ap-uninstall-state-warn" role="status">
            <div class="ap-uninstall-head">
              <AlertCircle size={18} aria-hidden="true" />
              <strong data-uninstall-heading tabindex="-1">{t("app.uninstall.failedTitle")}</strong>
            </div>
            <p class="ap-muted">{error() ?? t("common.fetchFailedGeneric")}</p>
            <div class="ap-row-actions">
              <Button
                variant="secondary"
                type="button"
                busy={checkingApproval()}
                onClick={() => void recheckApproval()}
              >
                {t("app.uninstall.recheckProgress")}
              </Button>
              <Button variant="ghost" type="button" onClick={props.onClose}>
                {t("app.review.close")}
              </Button>
            </div>
            {technicalDetails()}
          </div>
        </Match>

        <Match when={runFailed() || Boolean(error())}>
          <div class="ap-uninstall-state ap-uninstall-state-error" role="alert">
            <div class="ap-uninstall-head">
              <AlertCircle size={18} aria-hidden="true" />
              <strong data-uninstall-heading tabindex="-1">{t("app.uninstall.failedTitle")}</strong>
            </div>
            <p class="ap-muted">
              {error() ?? runFailureHint(runLatest()?.errorCode)}
            </p>
            <Show when={props.blockedReason}>
              {(reason) => (
                <p class="ap-muted" data-testid="app-uninstall-blocked">
                  {reason()}
                </p>
              )}
            </Show>
            <Show
              when={
                runFailed() &&
                !runApplyRequiresRecovery(runLatest()) &&
                !connectionRecoveryBlocked() &&
                props.uninstallConnectionRecovery &&
                runLatest()?.id
              }
            >
              {(failedRunId) =>
                props.uninstallConnectionRecovery!(
                  failedRunId(),
                  "failed",
                  connectionRecoveryBlocked,
                )
              }
            </Show>
            {technicalDetails()}
            <div class="ap-row-actions">
              <Show when={canRetryTransition()}>
                <Button
                  variant="secondary"
                  type="button"
                  onFocus={(event) => {
                    retryTriggerRef = event.currentTarget;
                  }}
                  onClick={(event) => retryTransition(event.currentTarget)}
                >
                  {t("common.retry")}
                </Button>
              </Show>
              <Show when={props.onForceRemove}>
                <Button variant="danger" type="button" onClick={() => props.onForceRemove?.()}>
                  {t("app.uninstall.forceRemoveCta")}
                </Button>
              </Show>
              <Button
                variant={canRetryTransition() ? "ghost" : "secondary"}
                type="button"
                onClick={props.onClose}
              >
                {t("app.review.close")}
              </Button>
            </div>
          </div>
        </Match>

        <Match when={props.blockedReason}>
          {(reason) => (
            <div class="ap-uninstall-state ap-uninstall-state-warn" role="status" data-testid="app-uninstall-blocked">
              <div class="ap-uninstall-head">
                <AlertCircle size={18} aria-hidden="true" />
                <strong data-uninstall-heading tabindex="-1">{t("app.uninstall.blockedTitle")}</strong>
              </div>
              <p class="ap-muted">{reason()}</p>
              {technicalDetails()}
              <div class="ap-row-actions">
                <Button variant="secondary" type="button" onClick={props.onClose}>
                  {t("app.review.close")}
                </Button>
              </div>
            </div>
          )}
        </Match>

        <Match when={inProgress()}>
          <div class="ap-uninstall-state" role="status" aria-live="polite">
            <div class="ap-uninstall-head">
              <Spinner size={18} decorative />
              <div class="ap-uninstall-progress-copy">
                <strong data-uninstall-heading tabindex="-1">
                  {currentStep() === 1
                    ? t("app.uninstall.stepPreparing")
                    : t("app.uninstall.stepRemoving")}
                </strong>
                <span class="ap-uninstall-step-label">
                  {t("app.uninstall.stepProgress", {
                    step: currentStep(),
                    total: 2,
                  })}
                </span>
              </div>
            </div>
            <div
              class="ap-uninstall-steps"
              role="progressbar"
              aria-label={t("app.uninstall.stepProgress", {
                step: currentStep(),
                total: 2,
              })}
              aria-valuemin={1}
              aria-valuemax={2}
              aria-valuenow={currentStep()}
            >
              <span class="ap-uninstall-step ap-uninstall-step-active" />
              <span
                class="ap-uninstall-step"
                classList={{ "ap-uninstall-step-active": currentStep() >= 2 }}
              />
            </div>
            <p class="ap-muted">{t("app.review.applyingHint")}</p>
            {technicalDetails()}
          </div>
        </Match>
      </Switch>
    </div>
  );
}
