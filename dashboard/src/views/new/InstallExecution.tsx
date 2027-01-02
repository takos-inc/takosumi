import { SharedAuthSessionPreflightError } from "../../lib/shared-auth-session-preflight.ts";
import { billingReadOnly } from "../account/lib/billing-display.ts";
import { currentSessionCheck, readSession } from "../account/lib/session.ts";
import { installBillingReturnFromLocation, officialInstallBillingRefusal, saveInstallBillingReturn } from "../../lib/install-billing-return.ts";
import { currentWorkspaceId } from "../../lib/workspace-state.ts";
import "./install-browse.css";
import { useDeniedPlanAccount, usePlanRunnerReview, runnerReviewMessage } from "./install-runner-review.ts";
import "./install-view.css";
import "./install-sheet.css";
import {
  batch,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  on,
  onCleanup,
  Show,
  type JSX,
} from "solid-js";
import { Portal } from "solid-js/web";
import { AlertCircle, ChevronDown, ExternalLink, ShieldAlert } from "lucide-solid";
import {
  ControlApiError,
  ControlApiIndeterminateError,
  type Run,
} from "../../lib/control-api-core.ts";
import {
  getCapsule,
  getStateVersion,
  listCapsuleActivity,
  listStateVersions,
} from "../../lib/control-api-apps.ts";
import {
  approveRun,
  cancelRun,
  createApplyRun,
  getRun,
  getRunCostInfo,
  getRunLogs,
  openRunStream,
} from "../../lib/control-api-runs.ts";
import { type MessageKey, t } from "../../i18n/index.ts";
import { Badge, Button, Checkbox, Spinner } from "../../components/ui/index.ts";
import { fetchFailedMessage, friendlyError } from "../../lib/error-copy.ts";
import { createLastGoodValue, readyOrUndefined } from "../../lib/resource-read.ts";
import { committedStateVersionIdForApply, readAppliedRunStateVersion } from "../../lib/applied-run-state-version.ts";
import {
  readRunCost,
  runCostDisplayState,
  type RunCostDisplayState,
  type RunCostRead,
} from "../../lib/run-cost.ts";
import CostSummary from "../../components/run/CostSummary.tsx";
import PlanResourceList from "../../components/run/PlanResourceList.tsx";
import PolicyReasonList from "../../components/run/PolicyReasonList.tsx";
import { appVersionCannotWork, billingSetupUrlForRunFailure, isBillingOrPaymentFailure, hostRefusal, isPlanBillingDenial, runFailureHint, runApplyRequiresRecovery } from "../../lib/run-errors.ts";
import { hasPlatformExtensionCapability, runtimeStandaloneAccountOrigin } from "../../lib/runtime-capabilities.ts";
import { formatRunLogDisplay, isTerminalRunStatus } from "../../lib/run-logs.ts";
import { defaultRetryPlanApi, previewRetryChange, retryPlanForRun } from "../../lib/run-retry.ts";
import { needsInstallRetryContext } from "../../lib/initial-plan-retry.ts";
import { initialRetryScope, needsRecoveryQuote, sameRetryScope, type InitialRetryOffer } from "../../lib/initial-retry-offer.ts";
import HostRefusalAction from "../../components/run/HostRefusalAction.tsx";
import InitialRetryButton, { RetryTermsUnavailable } from "../../components/run/InitialRetryButton.tsx";
import { AppExecutionReviewCancelled } from "../../lib/app-execution-review.ts";
import { isAppRemovalRun } from "../../lib/app-access.ts";
import { appPageHref } from "../../lib/app-url.ts";
import { runStatusLabel } from "../../lib/labels.ts";
import { planResourceDisplayLabel, planResourceName } from "../../lib/run-plan-resources.ts";
import {
  stateVersionReadinessAfterApply,
  type StateVersionReadiness,
} from "../../lib/capsules-ui.ts";
import {
  attachInstallRunLogPolling,
  installRunNeedsFallbackRead,
} from "./install-run-polling.ts";
import { useConfirmDialog } from "../../lib/confirm-dialog.ts";
import { recoverApplyRun } from "../../lib/apply-run-recovery.ts";
import { appendAppHandoff, type AppHandoff } from "../../lib/app-handoff.ts";
import InstallProgressCard from "./InstallProgressCard.tsx";

/**
 * Why this Plan is being reviewed. Every purpose shares the same review and
 * apply rules (nothing applies before the explicit final action, no
 * consent survives a reload or a URL); only the words change.
 */
export type ReviewPurpose = "install" | "update" | "apply" | "uninstall";

interface ReviewCopy {
  readonly title: MessageKey;
  readonly hint: MessageKey;
  readonly loading: MessageKey;
  readonly loadingHint: MessageKey;
  readonly allow: MessageKey;
  readonly applying: MessageKey;
  readonly applyingHint: MessageKey;
  readonly blocked: MessageKey;
  readonly failed: MessageKey;
}

const REVIEW_COPY: Readonly<Record<ReviewPurpose, ReviewCopy>> = {
  install: {
    title: "installStore.reviewTitle",
    hint: "installStore.reviewHint",
    loading: "installStore.reviewing",
    loadingHint: "installStore.reviewingHint",
    allow: "installStore.allowInstall",
    applying: "installStore.installing",
    applyingHint: "installStore.installingHint",
    blocked: "installStore.planBlocked",
    failed: "installStore.runFailed",
  },
  update: {
    title: "app.review.updateTitle",
    hint: "app.review.updateHint",
    loading: "app.review.loading",
    loadingHint: "app.review.loadingHint",
    allow: "app.review.allowUpdate",
    applying: "app.review.updating",
    applyingHint: "app.review.applyingHint",
    blocked: "app.review.blocked",
    failed: "app.review.updateFailed",
  },
  apply: {
    title: "app.review.applyTitle",
    hint: "app.review.applyHint",
    loading: "app.review.loading",
    loadingHint: "app.review.loadingHint",
    allow: "app.review.allowApply",
    applying: "app.review.applying",
    applyingHint: "app.review.applyingHint",
    blocked: "app.review.blocked",
    failed: "app.review.applyFailed",
  },
  uninstall: {
    title: "app.review.uninstallTitle",
    hint: "app.review.uninstallHint",
    loading: "app.review.loading",
    loadingHint: "app.review.loadingHint",
    allow: "app.review.allowUninstall",
    applying: "app.review.uninstalling",
    applyingHint: "app.review.applyingHint",
    blocked: "app.review.blocked",
    failed: "app.review.uninstallFailed",
  },
};

interface Props {
  readonly planRunId: string;
  readonly runnerComputeProvider?: "operator" | "customer";
  readonly initialRunId?: string;
  readonly onState?: (state: "installing" | "failed" | "ready") => void;
  readonly capsuleId: string;
  readonly onDone: (completedRunId?: string) => void;
  /** Preserved onto `/runs/<id>` links during an App Handoff flow. */
  readonly handoff?: AppHandoff;
  /** The install page's status position before its retained settings. */
  readonly statusMount?: HTMLElement;
  /** Unified collapsed details disclosure mount on the install screen. */
  readonly detailsMount?: HTMLElement;
  /**
   * In-memory only click-armed fast path: automatically invokes Apply when
   * the Plan passes policy with no approval, destructive changes, or paid estimate.
   */
  readonly autoApplyArmed?: boolean;
  /** Disarms the fast path after a pause or refusal so it never loops. */
  readonly onAutoApplyDisarm?: () => void;
  /** Only a verified active Apply Run may collapse the saved settings. */
  readonly onInstallApplyActive?: (active: boolean) => void;
  /** Tells the install screen when execution owns the top-level progress card. */
  readonly onInstallProgressOwned?: (owned: boolean) => void;
  readonly onRestart?: () => Promise<void>;
  readonly onReviewAfterBilling?: (plan: Run) => Promise<void>;
  readonly restartLabel?: string;
  /** Said while a new Plan is prepared, which can take a minute or two. */
  readonly restartingNote?: string;
  /** Discards a never-applied attempt; omitted where the app is already installed. */
  readonly onDiscard?: () => Promise<void>;
  /** Defaults to the first install. */
  readonly purpose?: ReviewPurpose;
  readonly recoveringSavedState?: boolean;
  /** The app page can attest to a working screen after this review failed. */
  readonly canStillOpen?: (run: Run) => boolean;
  /** Only the owner of this app may retire its pending recovery review here. */
  readonly canCancelRecovery?: (plan: Run) => boolean;
  /** Closes a review that can no longer be applied (failed or blocked). */
  readonly onClose?: () => void;
  /**
   * Show the Plan's structured policy reasons from this Run read. The app
   * page shows them above its review instead.
   */
  readonly showPolicyReasons?: boolean;
  readonly installTarget?: JSX.Element;
  /** Facts tied to the exact reviewed Run. */
  readonly reviewContext?: (run: Run) => JSX.Element;
  /**
   * The reviewed Plan no longer matches what the person chose (they changed
   * something and the install is being prepared again): the apply click is
   * held and this says why.
   */
  readonly blockedReason?: string;
  /** Reuse the parent screen's visible progress instead of repeating it. */
  readonly blockedReasonId?: string;
  /** App management can retire before its route transition unmounts this review. */
  readonly isAppCurrent?: () => boolean;
  /** Same-tab navigation preserves a held removal review on the Run screen. */
  readonly onOpenHeldRemovalDetails?: () => void;
  /** An Apply was started (or may have been): what it applies can no longer change. */
  readonly onApplyStarted?: () => void;
  /** Remember a read-only locator. It does not prove acceptance. */
  readonly onInstallDispatch?: () => void;
  /** Review reached after an explicit, server-owned handoff. */
  readonly backgroundReview?: boolean;
  /** Exact receipt linkage for the first accepted server-owned Apply. */
  readonly backgroundApplyId?: string;
  /** Offers a fresh uninstall Plan with a different Provider Connection. */
  readonly uninstallConnectionRecovery?: (
    runId: string,
    mode: UninstallConnectionReviewStage,
    disabled?: () => boolean,
  ) => JSX.Element;
  readonly uninstallConnectionScope?: string;
  /** Fires once when the initial Run (and Plan cost, when reviewable) settles. */
  readonly onInitialSettled?: () => void;
}

export type UninstallConnectionReviewStage = "before_approval" | "refused" | "failed";

const READINESS_READ_ATTEMPTS = 3;
const READINESS_RETRY_DELAY_MS = 1_000;
const READINESS_POLL_INTERVAL_MS = 3_000;
const READINESS_WAIT_MS = 30_000;

export function installRunStatusTone(
  type: string,
  status: string,
  readiness: StateVersionReadiness | undefined,
): "danger" | "ok" | "info" {
  if (status === "failed" || status === "cancelled" || status === "expired") {
    return "danger";
  }
  if (type === "apply" && readiness === "activation_failed") return "danger";
  if (status === "succeeded" && (type !== "apply" || readiness === "ready")) {
    return "ok";
  }
  return "info";
}

export interface BoundedReadOptions {
  readonly attempts?: number;
  readonly delayMs?: number;
  readonly sleep?: (delayMs: number) => Promise<void>;
  readonly signal?: AbortSignal;
}

export interface InstallReadinessReaders {
  readonly getStateVersion: typeof getStateVersion;
  readonly listStateVersions: (
    capsuleId: string,
    opts?: { readonly signal?: AbortSignal },
  ) => ReturnType<typeof listStateVersions>;
  readonly listCapsuleActivity: (
    capsuleId: string,
    limit?: number,
    opts?: { readonly signal?: AbortSignal; readonly stateVersionId?: string },
  ) => ReturnType<typeof listCapsuleActivity>;
}

type InstallReadinessResult =
  | { readonly kind: "state"; readonly value: StateVersionReadiness }
  | { readonly kind: "paused" }
  | { readonly kind: "read-failed"; readonly cause: unknown };

function isAbortError(cause: unknown): boolean {
  return (
    (cause instanceof DOMException && cause.name === "AbortError") ||
    (cause instanceof Error && cause.name === "AbortError")
  );
}

function abortReason(signal: AbortSignal): unknown {
  return isAbortError(signal.reason)
    ? signal.reason
    : new DOMException("Request was aborted.", "AbortError");
}

function throwReadAbort(signal: AbortSignal): never {
  throw abortReason(signal);
}

function sleepWithSignal(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      globalThis.clearTimeout(timer);
      reject(abortReason(signal!));
    };
    const timer = globalThis.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function waitForVisible(signal: AbortSignal): Promise<void> {
  if (isDocumentVisible()) return Promise.resolve();
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      document.removeEventListener("visibilitychange", onVisibility);
      signal.removeEventListener("abort", onAbort);
    };
    const onVisibility = () => {
      if (!isDocumentVisible()) return;
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(abortReason(signal));
    };
    document.addEventListener("visibilitychange", onVisibility);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const defaultReadinessReaders: InstallReadinessReaders = {
  getStateVersion,
  listStateVersions,
  listCapsuleActivity,
};

/**
 * Retry a read a finite number of times. Readiness is a derived read model,
 * so a short transient D1/Activity failure is worth retrying, but a failed
 * read must eventually remain observable to the UI instead of spinning.
 */
export async function boundedRead<T>(
  read: () => Promise<T>,
  options: BoundedReadOptions = {},
): Promise<T> {
  const attempts = Math.max(
    1,
    Math.floor(options.attempts ?? READINESS_READ_ATTEMPTS),
  );
  const delayMs = Math.max(
    0,
    Math.floor(options.delayMs ?? READINESS_RETRY_DELAY_MS),
  );
  const sleep =
    options.sleep ??
    ((duration: number) => sleepWithSignal(duration, options.signal));
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (options.signal?.aborted) throwReadAbort(options.signal);
    try {
      return await read();
    } catch (cause) {
      if (isAbortError(cause)) throw cause;
      if (options.signal?.aborted) throwReadAbort(options.signal);
      // The session probe already retries temporary failures and honors Retry-After.
      if (cause instanceof SharedAuthSessionPreflightError) throw cause;
      if (cause instanceof ControlApiError && (cause.status === 401 || cause.status === 403)) throw cause;
      lastError = cause;
      // Give a temporarily unavailable session or state reader time to recover.
      // The surrounding readiness deadline still covers all reads and delays.
      if (attempt + 1 < attempts) {
        const backoff = cause instanceof ControlApiError && cause.status === 503 ? Math.min(4, 2 ** (attempt + 1)) : 1;
        await sleep(delayMs * backoff);
      }
    }
  }
  throw lastError;
}

/** Read post-apply lifecycle evidence for one InstallExecution run. */
export async function readInstallReadiness(
  key: string,
  readers: InstallReadinessReaders = defaultReadinessReaders,
  retry: BoundedReadOptions = {},
  stateVersionId?: string,
  workspaceId?: string,
  environment?: string,
): Promise<StateVersionReadiness> {
  const parsed = JSON.parse(key) as unknown;
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 2 ||
    !parsed.every((value) => typeof value === "string" && value.length > 0)
  ) {
    throw new Error("Install readiness key is invalid");
  }
  const [capsuleId, applyRunId] = parsed as [
    string,
    string,
  ];
  return await boundedRead(async () => {
    const version = await readAppliedRunStateVersion(
      { capsuleId, runId: applyRunId, workspaceId, environment, stateVersionId },
      readers,
      { signal: retry.signal },
    );
    // The commit can lag the terminal Run. Activity cannot establish readiness
    // without its validated StateVersion, and a temporary Activity failure must
    // not turn that normal settling interval into an error.
    if (!version) return "settling";
    if (retry.signal?.aborted) throwReadAbort(retry.signal);
    const activity = await readers.listCapsuleActivity(capsuleId, 100, { signal: retry.signal, stateVersionId: version.id });
    return stateVersionReadinessAfterApply(version, activity, capsuleId);
  }, retry);
}

/**
 * The recorded change counts of a reviewed Plan, when they are a fact. A
 * removal that reports no deletions did not record its counts — removing
 * deletes by definition — so its counts are unknown rather than 0/0/0.
 */
export function reviewSummary(
  run: Pick<Run, "type" | "summary" | "planResources"> | undefined,
): Run["summary"] | undefined {
  const recorded = run?.summary;
  if (!recorded) return undefined;
  // Treat missing or contradictory totals as unknown. Count a replacement
  // as both a create and a delete, just like the Runner's Plan projection.
  if (run.type === "plan" && [recorded.add, recorded.change, recorded.destroy].some(
    (count) => typeof count !== "number" || !Number.isSafeInteger(count) || count < 0,
  )) return undefined;
  if (run.type === "plan" && run.planResources !== undefined) {
    if (!Array.isArray(run.planResources)) return undefined;
    let add = 0, change = 0, destroy = 0;
    for (const resource of run.planResources) {
      const actions = resource?.actions;
      if (!Array.isArray(actions) || !actions.length) return undefined;
      if (actions.includes("create")) add++;
      if (actions.includes("update")) change++;
      if (actions.includes("delete")) destroy++;
    }
    if (add !== recorded.add || change !== recorded.change || destroy !== recorded.destroy) return undefined;
  }
  if (run.type === "destroy_plan" && (recorded.destroy ?? 0) === 0) return undefined;
  return recorded;
}

// A foreground install on the owner's execution destination may still
// reach the browser on older hosts. A change count alone cannot prove that
// the click applies only to new resources. Leave other Plans in review.
export function isInitialCreation(
  run: Pick<Run, "type" | "baseStateGeneration" | "origin" | "summary" | "planResources"> | undefined,
): boolean {
  if (!run || run.type !== "plan" || run.baseStateGeneration !== 0 || run.origin !== undefined) return false;
  const totals = reviewSummary(run);
  if (!totals || totals.change !== 0 || totals.destroy !== 0 || !Array.isArray(run.planResources)) return false;
  const addresses = new Set<string>();
  for (const resource of run.planResources) {
    if (typeof resource.address !== "string" || !resource.address.trim() || addresses.has(resource.address) ||
      typeof resource.type !== "string" || !resource.type.trim() || resource.importing !== undefined ||
      resource.moved !== undefined || resource.unverified !== undefined || resource.actions.length !== 1 ||
      (resource.actions[0] !== "create" && resource.actions[0] !== "no-op")) return false;
    addresses.add(resource.address);
  }
  return true;
}

/**
 * Whether applying needs the explicit "I reviewed these changes" check: any
 * removal (a destroy Plan or a review opened to uninstall), unknown counts,
 * deletions, or a Plan the host marked as needing approval.
 */
export function reviewNeedsConfirmation(
  run: Pick<Run, "type" | "summary" | "planResources" | "requiresApproval"> | undefined,
  purpose: ReviewPurpose | undefined,
): boolean {
  const counts = reviewSummary(run);
  return (
    run?.type === "destroy_plan" ||
    purpose === "uninstall" ||
    !counts ||
    (counts.destroy ?? 0) > 0 ||
    run?.planResources?.some(change => change.importing || change.moved || change.unverified) === true ||
    run?.requiresApproval === true
  );
}

/** Mounted per authorized failed Plan so an earlier Workspace link cannot survive a switch. */
function DeniedPlanBillingLink(props: { readonly run: Run }) {
  if (billingReadOnly()) return null;
  if (props.run.errorCode === "plan_billing_sales_paused" ||
    props.run.errorCode === "plan_billing_billing_permission_required") return null;
  const account = useDeniedPlanAccount(props.run.workspaceId);
  return (
    <Show when={account.href()} keyed>
      {(href) => (
        <Button variant="primary" href={href} target="_blank" rel="noopener noreferrer"
          onClick={(event) => { if (!account.current()) event.preventDefault(); }}>
          {t("installStore.reviewPlanBilling")}
        </Button>
      )}
    </Show>
  );
}

/** A reviewable Plan: an ordinary change or an uninstall's removal Plan. */
function isReviewRun(type: Run["type"] | undefined): boolean {
  return type === "plan" || type === "destroy_plan";
}

/** The Apply that executes a reviewed Plan. */
function isApplyRun(type: Run["type"] | undefined): boolean {
  return type === "apply" || type === "destroy_apply";
}

function isRunReadUnavailable(error: unknown): boolean {
  return error instanceof ControlApiError &&
    (error.status === 401 || error.status === 403 || error.status === 404);
}

function isDocumentVisible(): boolean {
  return (
    typeof document === "undefined" ||
    (!document.hidden && document.visibilityState !== "hidden")
  );
}

export default function InstallExecution(props: Props) {
  const sessionIsCurrent = currentSessionCheck();
  const nativeBillingSource = () => props.runnerComputeProvider === "operator" &&
    officialInstallBillingRefusal(runLatest()?.errorCode) &&
    (props.purpose === undefined || props.purpose === "install") && sessionIsCurrent() &&
    hasPlatformExtensionCapability("takosumi.web-billing.v1")
      ? installBillingReturnFromLocation(window.location) : undefined;
  const rememberBilling = () => {
    const session = readSession();
    const source = nativeBillingSource();
    if (session && source) saveInstallBillingReturn({
      subject: session.subject, accountId: session.primaryAccountId ?? session.subject,
      workspaceId: currentWorkspaceId(), ...source,
    });
  };
  let disposed = false;
  let executionEpoch = 0;
  let recoveryController: AbortController | undefined;
  let approvalConfirmation: AbortController | undefined;
  onCleanup(() => {
    disposed = true;
    recoveryController?.abort();
    approvalConfirmation?.abort();
  });
  const copy = () => REVIEW_COPY[props.purpose ?? "install"];
  const [runId, setRunId] = createSignal(props.initialRunId ?? props.planRunId);
  const executionScope = createMemo(() => JSON.stringify([
    props.capsuleId, props.planRunId, props.initialRunId ?? props.planRunId, props.uninstallConnectionScope,
  ]));
  const [readEpoch, setReadEpoch] = createSignal(0);
  const readScope = createMemo(() => ({ id: runId(), review: executionScope(), epoch: readEpoch() }));
  const ownsRead = (scope: ReturnType<typeof readScope>) => !disposed && readScope() === scope;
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
      const value = await getRun(id, { cache: "no-store", isCurrent: () => ownsRead(scope) });
      if (value.id !== id || value.capsuleId !== props.capsuleId ||
        (props.backgroundApplyId === id && (value.type !== "apply" || value.planRunId !== props.planRunId))) {
        throw new Error(t("installStore.recoveryUnverified"));
      }
      if (ownsRead(scope)) {
        authorizedRunScope = scope;
        resetPollBackoff();
        // An overlapping GET can still return the Plan's earlier approval state.
        if (terminalFrame?.scope === scope && terminalFrame !== frameAtStart && installRunNeedsFallbackRead(value)) {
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
  // Never `run()` / `run.latest`: both THROW once a load has failed, and the
  // 3s fallback read below must retain the last good Run through transient
  // failures. Refusal retires it until a fresh read establishes access again.
  const runLatest = createLastGoodValue(
    run,
    (r) => authorizedRunScope === readScope() && r.id === runId() && r.capsuleId === props.capsuleId,
    (error) => !isRunReadUnavailable(error),
  );
  const applyRequiresRecovery = () => runApplyRequiresRecovery(runLatest());
  // Only the currently authorized Run can replace retry with a settings link.
  // Never infer a billing decision from logs or an earlier Plan in this sheet.
  const planBillingDenied = () => {
    const current = runLatest();
    return current?.type === "plan" && current.status === "failed" &&
      isPlanBillingDenial(current.errorCode);
  };
  const [applying, setApplying] = createSignal(false);
  const [dispatched, setDispatched] = createSignal(false);
  const [stalePlanId, setStalePlanId] = createSignal<string>();
  const stalePlan = () => runId() === stalePlanId();
  const [refusedConnectionPlanId, setRefusedConnectionPlanId] = createSignal<string>();
  const refusedConnectionPlan = () => {
    const current = runLatest();
    return current?.type === "destroy_plan" && current.id === refusedConnectionPlanId() && current.id === props.planRunId
      ? current.id
      : undefined;
  };
  const [applyUnconfirmed, setApplyUnconfirmed] = createSignal(false);
  type ApplyAttempt = {
    readonly plan: Run;
    readonly epoch: number;
    readonly propsPlanId: string;
    readonly initialId: string;
    readonly uninstallScope: string | undefined;
  };
  const applyAttempt = (plan: Run): ApplyAttempt => ({
    plan, epoch: executionEpoch, propsPlanId: props.planRunId,
    initialId: props.initialRunId ?? props.planRunId, uninstallScope: props.uninstallConnectionScope,
  });
  const [recoverableApply, setRecoverableApply] = createSignal<ApplyAttempt>();
  const [checkingApply, setCheckingApply] = createSignal(false);
  const sameOwner = (attempt: ApplyAttempt) => !disposed && (props.isAppCurrent?.() ?? true) && attempt.epoch === executionEpoch &&
    props.capsuleId === attempt.plan.capsuleId && props.planRunId === attempt.propsPlanId &&
    (props.initialRunId ?? props.planRunId) === attempt.initialId &&
    props.uninstallConnectionScope === attempt.uninstallScope;
  const ownsApply = (attempt: ApplyAttempt) => {
    const current = runLatest();
    return sameOwner(attempt) && runId() === attempt.plan.id && current?.id === attempt.plan.id &&
      current.capsuleId === attempt.plan.capsuleId && current.workspaceId === attempt.plan.workspaceId &&
      current.type === attempt.plan.type;
  };
  const [logsOpen, setLogsOpen] = createSignal(false);
  // A failed run names its cause only in its diagnostics.
  const logsWanted = () => logsOpen() || runLatest()?.status === "failed";
  const [logs, { refetch: refetchLogs }] = createResource(
    () => logsWanted() ? runId() : false,
    async (id) => {
      const scope = readScope();
      return { scope, logs: await getRunLogs(id, { isCurrent: () => ownsRead(scope) && logsWanted() }) };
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
  const [approving, setApproving] = createSignal(false);
  const [confirmed, setConfirmed] = createSignal(false);
  const [restarting, setRestarting] = createSignal(false);
  const [discarding, setDiscarding] = createSignal(false);
  // The load-failed Retry button must go busy ONLY for a user-initiated click —
  // tying it to `run.loading` made background 3s poll ticks disable the button
  // and evict keyboard focus.
  const [manualRetrying, setManualRetrying] = createSignal(false);
  let manualRetryToken = 0;
  const manualRetryRun = async (): Promise<void> => {
    if (manualRetrying()) return;
    const token = ++manualRetryToken;
    resetPollBackoff();
    setManualRetrying(true);
    try {
      await refetch();
    } catch {
      // Rendered via run.error in the load-failed alert.
    } finally {
      if (!disposed && manualRetryToken === token) setManualRetrying(false);
    }
  };
  const retryApi = defaultRetryPlanApi();
  const [error, setError] = createSignal<string | null>(null);
  const [hasSeenApplyState, setHasSeenApply] = createSignal(Boolean(props.backgroundApplyId));
  const hasSeenApply = () => hasSeenApplyState() || Boolean(props.backgroundApplyId);
  const [loadingRetryPlan, setLoadingRetryPlan] = createSignal(false);
  createEffect(() => {
    if (loadingRetryPlan() && (runLatest() !== undefined || run.error !== undefined)) {
      setLoadingRetryPlan(false);
    }
  });
  createEffect(on(() => run.error, (error) => {
    if (!isRunReadUnavailable(error)) return;
    // Also retire callbacks for the old evidence and any unsubmitted consent.
    authorizedRunScope = undefined;
    terminalFrame = undefined;
    setReadEpoch((epoch) => epoch + 1);
    setLogsOpen(false);
    setConfirmed(false);
    approvalConfirmation?.abort();
    recoveryController?.abort();
  }));
  createEffect(() => { if (props.backgroundApplyId || isApplyRun(runLatest()?.type)) setHasSeenApply(true); });
  createEffect(() => {
    if (hasSeenApply() || applying() || applyUnconfirmed()) props.onApplyStarted?.();
  });

  createEffect(() => {
    const scope = readScope();
    let close: (() => void) | undefined;
    // A late fallback response cannot reopen a stream after a terminal frame.
    let stopped = false;
    const stopStream = () => {
      stopped = true;
      close?.();
    };
    createEffect(() => {
      const latest = runLatest();
      if (stopped || !latest || authorizedRunScope !== scope || !ownsRead(scope)) return;
      if (!installRunNeedsFallbackRead(latest)) {
        stopStream();
        return;
      }
      if (close || run.error) return;
      close = openRunStream(scope.id, {
        onRun: (next) => {
          if (stopped || !ownsRead(scope) || next.id !== scope.id || next.capsuleId !== props.capsuleId) return;
          if (!installRunNeedsFallbackRead(next)) {
            terminalFrame = { scope, run: next };
            stopStream();
          }
          mutate(next);
          // A failed read's error outlives `mutate`; re-read so the pushed
          // status shows now rather than at the next fallback read.
          if (run.error) void refetch();
        },
      });
    });
    const timer = globalThis.setInterval(() => {
      const latest = runLatest();
      // A pending fallback read already has its own deadline. Keep one read
      // in flight so later ticks cannot replace its eventual result/error.
      // Pause while hidden or offline, back off and cap consecutive failures,
      // and stop on definitive 401/403/404 refusals until an explicit Retry.
      if (
        !ownsRead(scope) ||
        run.loading ||
        !isDocumentVisible() ||
        (typeof navigator !== "undefined" && navigator.onLine === false) ||
        isRunReadUnavailable(run.error) ||
        !installRunNeedsFallbackRead(latest)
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
    let wasHidden = !isDocumentVisible();
    const onVisibility = () => {
      const visible = isDocumentVisible();
      const returned = wasHidden && visible;
      wasHidden = !visible;
      if (returned) resetPollBackoff();
      // Recheck both active Runs (whose 3s poll paused while hidden) and
      // completed Runs on tab return; never auto-retry a 401/403/404 refusal.
      if (
        returned &&
        !run.loading &&
        !isRunReadUnavailable(run.error) &&
        (typeof navigator === "undefined" || navigator.onLine !== false)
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
        isDocumentVisible() &&
        !run.loading &&
        !isRunReadUnavailable(run.error) &&
        installRunNeedsFallbackRead(runLatest())
      ) {
        void refetch();
      }
    };
    window.addEventListener("online", onOnline);
    onCleanup(() => window.removeEventListener("online", onOnline));
  }

  const readinessKey = () => {
    const latest = runLatest();
    return latest?.type === "apply" && latest.status === "succeeded" && latest.capsuleId === props.capsuleId
      ? JSON.stringify([props.capsuleId, latest.id])
      : null;
  };
  const [retryingReadiness, setRetryingReadiness] = createSignal<
    | {
        readonly key: string;
        readonly kind: "paused" | "read-failed";
        readonly failure?: ReturnType<typeof friendlyError>;
      }
    | undefined
  >();
  let activeReadinessController: AbortController | undefined;
  const [readiness, { refetch: refetchReadiness }] = createResource(
    readinessKey,
    async (key): Promise<InstallReadinessResult> => {
      activeReadinessController?.abort();
      const controller = new AbortController();
      activeReadinessController = controller;
      const { signal } = controller;
      const latest = runLatest();
      const stateVersionId = committedStateVersionIdForApply(latest);
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const waitLimit = new Promise<InstallReadinessResult>((resolve) => {
        deadline = setTimeout(() => {
          resolve({ kind: "paused" });
          controller.abort();
        }, READINESS_WAIT_MS);
      });
      const poll = async (): Promise<InstallReadinessResult> => {
        while (!signal.aborted) {
          if (!isDocumentVisible()) await waitForVisible(signal);
          const state = await readInstallReadiness(
            key, defaultReadinessReaders, { signal }, stateVersionId,
            latest?.workspaceId, latest?.environment,
          );
          if (signal.aborted) throwReadAbort(signal);
          if (activeReadinessController === controller) {
            setRetryingReadiness(undefined);
          }
          if (state === "ready" || state === "activation_failed") {
            return { kind: "state", value: state };
          }
          // A successful read has replaced the old failure even when the
          // Apply is still settling. Keep the retry control until this point,
          // then show progress without submitting another Apply.
          if (!signal.aborted && activeReadinessController === controller && readinessKey() === key) {
            setRetryingReadiness((held) => held?.key === key ? undefined : held);
          }
          await sleepWithSignal(READINESS_POLL_INTERVAL_MS, signal);
        }
        throwReadAbort(signal);
      };
      try {
        return await Promise.race([poll(), waitLimit]);
      } catch (cause) {
        // controlFetch already redirects expired sessions to sign-in. Keep
        // that authority transition (and resource cancellation) intact; only
        // ordinary readback failures are represented as local retry state.
        if (
          isAbortError(cause) ||
          (cause instanceof SharedAuthSessionPreflightError && cause.status === 401) ||
          (cause instanceof ControlApiError && cause.status === 401)
        ) {
          throw cause;
        }
        if (cause instanceof ControlApiError || cause instanceof TypeError || cause instanceof SharedAuthSessionPreflightError) {
          return { kind: "read-failed", cause };
        }
        throw cause;
      } finally {
        clearTimeout(deadline);
        controller.abort();
        if (activeReadinessController === controller) {
          activeReadinessController = undefined;
        }
      }
    },
  );
  createEffect(() => {
    if (readinessKey() !== null) return;
    activeReadinessController?.abort();
    activeReadinessController = undefined;
  });
  onCleanup(() => activeReadinessController?.abort());

  // Keep the review visible while the read is pending. After it settles,
  // ordinary failures show an inline retry and unexpected errors reach the
  // page error boundary rather than offering Open for an unknown app state.
  const readinessState = () => {
    if (readiness.loading) return undefined;
    const result = readiness.latest;
    return result?.kind === "state" ? result.value : undefined;
  };

  const readinessFailure = createMemo(() => {
    if (readiness.loading) return undefined;
    const result = readiness.latest;
    return result?.kind === "read-failed"
      ? friendlyError(result.cause, t)
      : undefined;
  });
  const readinessPaused = () => !readiness.loading && readiness.latest?.kind === "paused";
  createEffect(() => {
    if (!readiness.loading) setRetryingReadiness(undefined);
  });
  const activeRetryingReadiness = () => {
    const held = retryingReadiness();
    return held && held.key === readinessKey() && readiness.loading ? held : undefined;
  };
  const displayReadinessFailure = () =>
    readinessFailure() ??
    (activeRetryingReadiness()?.kind === "read-failed"
      ? activeRetryingReadiness()!.failure
      : undefined);
  const displayReadinessPaused = () =>
    readinessPaused() || activeRetryingReadiness()?.kind === "paused";

  createEffect(() => {
    if (!readinessKey()) return;
    if (readiness.loading) return;
    if (readinessFailure() || readinessPaused()) return;
    const state = readinessState();
    if (state === "ready") {
      props.onDone(runLatest()?.id);
      return;
    }
    if (state === "activation_failed") {
      setError(t("installStore.activationFailed"));
    }
  });

  // A removal has no new runtime to wait for: its finished Apply is the end.
  let removalDoneFor: string | undefined;
  createEffect(() => {
    const latest = runLatest();
    if (
      latest?.type === "destroy_apply" && latest.status === "succeeded" &&
      removalDoneFor !== latest.id
    ) {
      removalDoneFor = latest.id;
      props.onDone();
    }
  });

  /** A removal Plan, or any review opened to uninstall. */
  const isRemoval = () =>
    runLatest()?.type === "destroy_plan" || props.purpose === "uninstall";
  const summary = createMemo(() => reviewSummary(runLatest()));
  // A removal always needs the explicit confirmation, whatever its counts say.
  const destructive = createMemo(() => reviewNeedsConfirmation(runLatest(), props.purpose));
  const replacements = createMemo(() => (runLatest()?.planResources ?? []).filter((resource) =>
    resource.actions?.includes("replace") ||
    (resource.actions?.includes("delete") && resource.actions?.includes("create")),
  ));
  const hasReplace = () => replacements().length > 0;
  const recoveryReview = () => recoveringInstall() && (planReady() || runLatest()?.status === "waiting_approval");
  // A single, specific warning names the affected items. Keep the underlying
  // action codes in Details. A separate policy restriction stays visible.
  const explainedByReplacements = () => {
    const reasons = runLatest()?.policyReasons;
    return recoveryReview() && props.showPolicyReasons && hasReplace() &&
      !!reasons?.length && reasons.every(reason => reason.layer === "action" &&
        reason.code === "approval_required_change" && reason.resourceType &&
        replacements().some(resource => resource.type === reason.resourceType));
  };
  const replacementLabel = (resource: NonNullable<Run["planResources"]>[number]) => {
    if (/(?:^|_)(?:sqlite|d1)_database$/u.test(resource.type)) return t("installStore.kind.database");
    if (/(?:^|_)kv_namespace$/u.test(resource.type)) return t("installStore.kind.keyValue");
    if (/(?:^|_)object_bucket$/u.test(resource.type)) return t("installStore.kind.bucket");
    if (/(?:^|_)queue$/u.test(resource.type)) return t("installStore.kind.queue");
    return planResourceDisplayLabel(resource);
  };
  const recoveringInstall = () => {
    const current = runLatest();
    return (props.recoveringSavedState || isInstall()) &&
      current?.type === "plan" && current.origin?.kind === "rollback" &&
      current.baseStateGeneration === 1 && current.applyExpected?.currentStateVersionId === current.origin.stateVersionId;
  };
  const failedRecoveryReview = () => {
    const current = runLatest();
    // A failed preview may not have produced any applyExpected fields.
    return failed() && (isInstall() || props.recoveringSavedState) && current?.type === "plan" &&
      current.baseStateGeneration === 1 && current.origin?.kind === "rollback";
  };
  const planReady = () => {
    const latest = runLatest();
    return (
      isReviewRun(latest?.type) &&
      latest?.status === "succeeded" &&
      latest.policyStatus === "pass"
    );
  };

  const showRisk = (current: Run) =>
    (planReady() && !refusedConnectionPlan() && !stalePlan() && destructive()) ||
    (current.status === "waiting_approval" && current.type === "plan" &&
      (hasReplace() || (summary()?.destroy ?? 0) > 0));

  const { confirm } = useConfirmDialog();
  const approve = async () => {
    // An out-of-date Plan is never approved either.
    if (props.blockedReason) return;
    if (approving() || discarding()) return;
    const plan = runLatest();
    if (!plan || plan.status !== "waiting_approval") return;
    const attempt = applyAttempt(plan);
    const scope = readScope();
    const isCurrent = () => ownsRead(scope) && ownsApply(attempt);
    if (!isCurrent()) return;
    // Approving a removal starts removing live resources: never one click.
    if (isRemoval()) {
      approvalConfirmation?.abort();
      const controller = new AbortController();
      approvalConfirmation = controller;
      const ok = await confirm({
        title: t("run.approveConfirm.destroyTitle"),
        message: t("run.approveConfirm.destroyMessageGeneric"),
        confirmText: t("run.approve"),
        cancelText: t("common.cancel"),
        danger: true,
        signal: controller.signal,
      });
      if (approvalConfirmation === controller) approvalConfirmation = undefined;
      if (!ok) return;
    }
    if (props.blockedReason || !isCurrent() || runLatest()?.status !== "waiting_approval" || approving() || discarding()) return;
    setApproving(true);
    setError(null);
    try {
      const approved = await approveRun(plan, { reason: "dashboard install review", isCurrent });
      if (isCurrent()) mutate(approved);
    } catch (cause) {
      if (isCurrent()) setError(friendlyError(cause, t).message);
    } finally {
      if (sameOwner(attempt)) setApproving(false);
    }
  };

  // Cancel just the pending Plan. Never discard the partially installed app
  // or submit another Plan, even if the cancellation response was lost.
  const cancellableRecovery = (plan: Run) =>
    plan.status === "waiting_approval" && recoveringInstall() && props.onClose &&
    !hasSeenApply() && !applyUnconfirmed() && props.canCancelRecovery?.(plan);
  const cancelRecovery = async () => {
    const plan = runLatest();
    if (!plan || !cancellableRecovery(plan) || discarding() || approving() || applying() || restarting()) return;
    const attempt = applyAttempt(plan);
    const scope = readScope();
    const isCurrent = () => ownsRead(scope) && ownsApply(attempt) && !!cancellableRecovery(plan) &&
      runLatest()?.status === "waiting_approval";
    if (!isCurrent()) return;
    setDiscarding(true);
    setError(null);
    try {
      const cancelled = await cancelRun(plan, { isCurrent });
      if (!isCurrent()) return;
      mutate(cancelled);
      props.onClose?.();
    } catch (cause) {
      if (isCurrent()) setError(friendlyError(cause, t).message);
    } finally {
      if (sameOwner(attempt)) setDiscarding(false);
    }
  };

  const identifyApply = (id: string, attempt: ApplyAttempt) => {
    if (!ownsApply(attempt)) return;
    // Observing an exact Apply locks the answers/discard path before its
    // separate Run read starts. Its status is never taken from the listing.
    props.onAutoApplyDisarm?.();
    manualRetryToken += 1;
    resetPollBackoff();
    batch(() => {
      setHasSeenApply(true);
      setLoadingRetryPlan(false);
      setLogsOpen(false);
      setManualRetrying(false);
      mutate(undefined);
      setRunId(id);
      setApplyUnconfirmed(false);
      setRecoverableApply(undefined);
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
  const install = async () => {
    if (props.blockedReason || stalePlan() || refusedConnectionPlan() || applying() || discarding() || applyUnconfirmed() || !planReady() || !canApplyWithCost() || (destructive() && !confirmed())) return;
    const plan = runLatest();
    if (!plan || plan.id !== runId() || plan.capsuleId !== props.capsuleId || !plan.workspaceId) return;
    const attempt = applyAttempt(plan);
    setApplying(true);
    setError(null);
    try {
      const envelope = await createApplyRun(plan, {
        timeoutMs: 30_000,
        isCurrent: () => ownsApply(attempt),
        ...(isInstall() && props.onInstallDispatch && plan.type === "plan" ? {
          keepalive: true as const,
          beforeDispatch: () => {
            props.onInstallDispatch?.();
            setDispatched(true);
          },
        } : {}),
      });
      identifyApply(envelope.run.id, attempt);
    } catch (cause) {
      if (!sameOwner(attempt)) return;
      props.onAutoApplyDisarm?.();
      if (cause instanceof ControlApiIndeterminateError && cause.operation === "apply") {
        // Read denial can retire the projection after the Apply was sent.
        // Its unknown outcome still prevents a second Apply.
        setRecoverableApply(attempt);
        setApplyUnconfirmed(true);
        setError(t("run.applyUnconfirmed"));
        await recoverApply(attempt);
      } else if (ownsApply(attempt)) {
        const refusal = cause instanceof ControlApiError ? cause : undefined;
        // These typed refusals also occur before Apply admission while
        // checking materialized inputs against the selected connection.
        const connectionUnavailable = refusal?.reason === "provider_connection_not_ready" ||
          refusal?.reason === "provider_connection_setup_required";
        const canReplaceConnection = props.uninstallConnectionRecovery && plan.type === "destroy_plan" && refusal?.status === 409 &&
          refusal.code === "failed_precondition" && (connectionUnavailable || refusal.reason === "destroy_connection_recovery_unproven");
        const message = refusal && refusal.status > 0
          ? friendlyError(refusal, t).message
          : t("common.fetchFailedGeneric");
        setError(canReplaceConnection && connectionUnavailable
          ? t("app.uninstall.reviewConnectionUnavailable")
          : message);
        if (canReplaceConnection) {
          setConfirmed(false);
          setRefusedConnectionPlanId(plan.id);
        }
        if (props.onClose && plan.type === "plan" && refusal?.isApplyStateConflict) {
          setConfirmed(false);
          setStalePlanId(plan.id);
        }
      }
    } finally {
      if (sameOwner(attempt)) {
        setApplying(false);
        setDispatched(false);
      }
    }
  };

  // A fresh click-armed install applies automatically only when the Plan passes
  // policy cleanly with zero deletions/replacements, no approval, and no paid
  // estimate. Reloads and URL reopens always have autoApplyArmed=false.
  let autoAppliedPlanId: string | undefined;
  let observedInitialRun = executionScope();
  createEffect(() => {
    const id = props.initialRunId ?? props.planRunId;
    const scope = executionScope();
    if (scope === observedInitialRun) return;
    observedInitialRun = scope;
    autoAppliedPlanId = undefined;
    executionEpoch += 1;
    manualRetryToken += 1;
    resetPollBackoff();
    recoveryController?.abort();
    approvalConfirmation?.abort();
    batch(() => {
      setLoadingRetryPlan(false);
      setRecoverableApply(undefined);
      setCheckingApply(false);
      setApplying(false);
      setDispatched(false);
      setApproving(false);
      setRestarting(false);
      setDiscarding(false);
      setManualRetrying(false);
      setLogsOpen(false);
      setConfirmed(false);
      setApplyUnconfirmed(false);
      setError(null);
      setRefusedConnectionPlanId(undefined);
      setStalePlanId(undefined);
      mutate(undefined);
      setRunId(id);
    });
  });
  const retryFailedInstall = async (offer?: InitialRetryOffer) => {
    const previous = runLatest();
    const capsuleId = previous?.capsuleId;
    if (!previous || !capsuleId || restarting() || discarding() || applyRequiresRecovery() || planBillingDenied()) return;
    const attempt = applyAttempt(previous);
    const isCurrent = () => ownsApply(attempt);
    if (!isCurrent()) return;
    setRestarting(true); setError(null);
    try {
      const capsule = await getCapsule(capsuleId, { cache: "no-store", isCurrent });
      if (!isCurrent()) return;
      const change = offer ? undefined : await previewRetryChange(previous, capsule, retryApi, isCurrent);
      if (!isCurrent()) return;
      if (change?.kind === "revision") {
        if (props.onRestart) await props.onRestart();
        else setError(t("executionReview.revisionFromVersion"));
        return;
      }
      const id = await retryPlanForRun(previous, capsule, retryApi, isCurrent, { confirm }, offer);
      if (!isCurrent()) return;
      if (!id) throw new Error(t("installStore.planMissing"));
      manualRetryToken += 1;
      resetPollBackoff();
      batch(() => {
        setLoadingRetryPlan(true);
        setLogsOpen(false);
        setManualRetrying(false);
        setConfirmed(false);
        setApplyUnconfirmed(false);
        mutate(undefined);
        setRunId(id);
      });
    } catch (cause) {
      if (cause instanceof AppExecutionReviewCancelled) return;
      if (isCurrent()) setError(friendlyError(cause, t).message);
    } finally {
      if (sameOwner(attempt)) setRestarting(false);
    }
  };

  const retryReadiness = () => {
    const key = readinessKey();
    if (!key || readiness.loading) return;
    const paused = readinessPaused();
    const failure = readinessFailure();
    if (paused) setRetryingReadiness({ key, kind: "paused" });
    else if (failure) setRetryingReadiness({ key, kind: "read-failed", failure });
    setError(null);
    void refetchReadiness();
  };

  const canReviewAfterBilling = () => Boolean(props.onReviewAfterBilling) && isInstall() &&
    planBillingDenied() && !billingReadOnly() && !hasSeenApply() && !applyUnconfirmed() &&
    !applyRequiresRecovery() && !applying() && !approving() && runLatest()?.id === props.planRunId;
  const reviewAfterBilling = async () => {
    const plan = runLatest();
    if (!plan || restarting() || discarding() || !canReviewAfterBilling()) return;
    const attempt = applyAttempt(plan);
    if (!ownsApply(attempt)) return;
    setRestarting(true);
    setError(null);
    try {
      await props.onReviewAfterBilling?.(plan);
    } catch (cause) {
      if (ownsApply(attempt)) setError(friendlyError(cause, t).message);
    } finally {
      if (sameOwner(attempt)) setRestarting(false);
    }
  };

  const restartWithLatestSource = async () => {
    const previous = runLatest();
    if (!previous || restarting() || discarding() || applyRequiresRecovery() || planBillingDenied()) return;
    const attempt = applyAttempt(previous);
    if (!ownsApply(attempt)) return;
    setRestarting(true);
    setError(null);
    try {
      await props.onRestart?.();
    } catch (cause) {
      if (ownsApply(attempt)) setError(friendlyError(cause, t).message);
    } finally {
      if (sameOwner(attempt)) setRestarting(false);
    }
  };

  // The review shows what the Plan will do in the user's cloud and what it is
  // estimated to cost. A failed cost read is shown as unknown, never as free.
  const reviewedPlanRunId = () => {
    const latest = runLatest();
    return isReviewRun(latest?.type) && latest?.status === "succeeded" ? latest.id : undefined;
  };
  const [planCost, { refetch: refetchPlanCost }] = createResource<RunCostRead, string>(reviewedPlanRunId, (id, { value }) => {
    const scope = readScope();
    return readRunCost(() => getRunCostInfo(id, {
      isCurrent: () => ownsRead(scope) && reviewedPlanRunId() === id,
    }), id, value);
  });
  const costState = (): RunCostDisplayState | undefined => {
    // Never show the previous Plan's cost while the current one loads.
    if (planCost.loading) return undefined;
    if (planCost.error) return { kind: "unavailable" };
    const read = readyOrUndefined(planCost);
    if (read?.status === "loaded" && read.cost.runId !== reviewedPlanRunId()) return undefined;
    return read ? runCostDisplayState(read) : undefined;
  };
  const isInstall = () => (props.purpose ?? "install") === "install";
  const modifiesExisting = () => isInstall() && planReady() && !destructive() && (summary()?.change ?? 0) > 0;
  const pendingPlan = createMemo(() => {
    const plan = runLatest();
    if (plan?.type !== "plan" || plan.status !== "queued" || !plan.workspaceId ||
      plan.capsuleId !== props.capsuleId || plan.id !== runId() || props.isAppCurrent?.() === false) return;
    // The sheet follows the initial Plan. A retry after a partial Apply
    // has its own Run and must receive a new, independently checked offer.
    if (isInstall() ? plan.id === props.planRunId : plan.id !== props.planRunId) return;
    return new URLSearchParams({ workspaceId: plan.workspaceId, runnerPlanId: plan.id }).toString();
  });
  const runnerReview = usePlanRunnerReview(pendingPlan, () => false);
  const costIsBlocked = () => {
    const state = costState();
    return state?.kind === "unavailable" ? state.blocked === true : state?.cost.blocked === true;
  };
  // A manual confirmation also waits for the current Plan's cost decision.
  // An unavailable estimate requires review. A refusal keeps Apply disabled.
  // Cleanup must remain possible without a paid-work reservation.
  const canApplyWithCost = () =>
    isRemoval() || (costState() !== undefined && !costIsBlocked());
  const costSafeForAutoApply = () => {
    const state = costState();
    if (!state) return false;
    return (
      (state.kind === "rated_zero" || state.kind === "not_applicable") &&
      !state.cost.blocked
    );
  };
  const autoApplyCandidate = () =>
    Boolean(
      props.autoApplyArmed &&
        runId() === props.planRunId &&
        isInstall() &&
        planReady() &&
        isInitialCreation(runLatest()) &&
        !destructive() &&
        !hasReplace() &&
        !props.blockedReason &&
        !stalePlan() &&
        !refusedConnectionPlan() &&
        !applyUnconfirmed() &&
        !hasSeenApply() &&
        !discarding(),
    );
  const awaitingAutoApplyCost = () =>
    autoApplyCandidate() && planCost.loading;

  createEffect(() => {
    if (!props.autoApplyArmed || !isInstall()) return;
    const current = runLatest();
    if (!current || isApplyRun(current.type)) return;
    if (current.status === "queued" || current.status === "running") return;
    if (!autoApplyCandidate()) {
      props.onAutoApplyDisarm?.();
      return;
    }
    if (planCost.loading) return;
    if (!costSafeForAutoApply()) {
      props.onAutoApplyDisarm?.();
      return;
    }
    if (applying() || autoAppliedPlanId === current.id) return;
    autoAppliedPlanId = current.id;
    void install();
  });

  const discard = async () => {
    if (discarding() || applying() || restarting() || approving()) return;
    setDiscarding(true);
    try {
      await props.onDiscard?.();
    } finally {
      setDiscarding(false);
    }
  };
  // Discarding is offered only before anything was applied.
  const discardButton = () => (
    <Show when={props.onDiscard && !hasSeenApply() && !applyUnconfirmed()}>
      <Button
        type="button"
        variant="ghost"
        busy={discarding()}
        disabled={applying() || restarting() || approving()}
        onClick={() => void discard()}
      >
        {props.purpose && props.purpose !== "install" ? t("app.review.cancel") : t("installStore.discard")}
      </Button>
    </Show>
  );

  const failed = () => {
    const status = runLatest()?.status;
    return status === "failed" || status === "cancelled" || status === "expired";
  };
  const applyProgressVisible = (current: Run) =>
    isApplyRun(current.type) &&
    (current.status === "queued" || current.status === "running" ||
      (current.type === "apply" && current.status === "succeeded" &&
        !displayReadinessFailure() && !displayReadinessPaused() && !readinessState()));
  const autoApplyingTransition = () =>
    isInstall() &&
    (awaitingAutoApplyCost() ||
      (applying() && !isApplyRun(runLatest()?.type)) ||
      (autoApplyCandidate() && costSafeForAutoApply()));
  let lastInstallApplyActive: ((active: boolean) => void) | undefined;
  let lastInstallProgressOwned: ((owned: boolean) => void) | undefined;
  createEffect(() => {
    const current = runLatest();
    const applyingNow = Boolean(
      (current?.type === "apply" && applyProgressVisible(current)) ||
        autoApplyingTransition(),
    );
    const progressOwned = Boolean(
      isInstall() &&
        ((run.loading && !run.error && !current) || applyingNow),
    );
    lastInstallApplyActive = props.onInstallApplyActive;
    lastInstallProgressOwned = props.onInstallProgressOwned;
    lastInstallApplyActive?.(applyingNow);
    lastInstallProgressOwned?.(progressOwned);
  });
  onCleanup(() => {
    // Never read the reactive `props` proxy during disposal: callers inside a
    // non-keyed `<Show>` with spread props throw "Stale read from <Show>." when
    // an unpassed prop traverses the spread getters on unmount.
    lastInstallApplyActive?.(false);
    lastInstallProgressOwned?.(false);
  });
  const executionTitle = (current: Run) => {
    if (!isApplyRun(current.type)) {
      if (recoveryReview()) return t("installStore.recoveryTitle");
      if (current.status === "running" || current.status === "queued") return t(copy().loading);
      return t(copy().title);
    }
    if (failed()) return t(copy().failed);
    if (readinessFailure()) return t("installStore.readinessFailedTitle");
    if (readinessPaused()) return t("installStore.readinessPausedTitle");
    if (readinessState() === "activation_failed") return t("installStore.activationFailedTitle");
    if (current.status === "waiting_approval") return t("installStore.approvalNeeded");
    return current.status === "succeeded" ? t("installStore.finalizing") : t(copy().applying);
  };

  createEffect(() => {
    props.onState?.(failed() || error() ? "failed" : planReady() ? "ready" : "installing");
  });

  // The first install retries against its reviewed source or retained partial
  // state. Other reviews retry via the request that created them.
  // Reopening a failed sheet may quote work. Only a click can start it.
  const [retryContext, { refetch: reloadRetryContext }] = createResource(() => {
    const current = runLatest();
    return isInstall() && current?.status === "failed" && !applyRequiresRecovery() && !planBillingDenied() &&
      (current.type === "plan" && current.baseStateGeneration === 0 &&
        !!current.sourceSnapshotId && !!current.compatibilityReportId ||
        needsInstallRetryContext(current))
      ? readScope() : false;
  }, async (scope) => {
    const app = await getCapsule(props.capsuleId, { cache: "no-store", isCurrent: () => ownsRead(scope) });
    return { scope, app };
  });
  const pricedRetry = createMemo(() => {
    const context = readyOrUndefined(retryContext);
    const current = runLatest();
    return current && context && ownsRead(context.scope) ? initialRetryScope(current, context.app) : undefined;
  }, undefined, { equals: sameRetryScope });
  const offerRetry = (fallback: () => JSX.Element) => (
    <Show when={!retryContext.loading} fallback={<p role="status">{t("run.retryPricing")}</p>}>
      <Show when={!retryContext.error} fallback={
        <Button type="button" variant="secondary" onClick={() => void reloadRetryContext()}>{t("common.retry")}</Button>
      }>
        <Show when={pricedRetry()} keyed fallback={
          <Show when={needsRecoveryQuote(runLatest(), readyOrUndefined(retryContext)?.app)} fallback={fallback()}>
            <RetryTermsUnavailable refresh={() => reloadRetryContext()} />
          </Show>
        }>
          {(scope) => <InitialRetryButton scope={scope} busy={restarting()} blocked={discarding() || !ownsRead(readScope())}
            secondary={retryVariant() === "secondary"} failed={() => Boolean(error())} submit={retryFailedInstall} />}
        </Show>
      </Show>
    </Show>
  );
  const refusal = () => hostRefusal(runLatest()?.errorCode, logLatest()?.logs.diagnostics);
  const versionCannotWork = () => {
    const run = runLatest();
    return run?.type === "apply" && appVersionCannotWork(run.errorCode, logLatest()?.logs.diagnostics);
  };
  // A first install that saved nothing has no versions to choose from yet.
  const hasVersions = () => !isInstall() ||
    runLatest()?.executionEvidence?.outcome === "provider_failed_state_persisted";
  const retryVariant = () => (refusal() && !refusal()!.retryable) || versionCannotWork() ? "secondary" : "primary";
  const canRetryApply = () => isInstall();
  const canRestart = () => Boolean(props.onRestart) && (!isInstall() || !hasSeenApply());
  const closeButton = () => (
    <Show when={props.onClose}>
      {(close) => (
        <Button type="button" variant="ghost" onClick={() => close()()}>
          {t("app.review.close")}
        </Button>
      )}
    </Show>
  );
  const runDetailsHref = (id: string) => {
    const path = `/runs/${encodeURIComponent(id)}`;
    return appendAppHandoff(path, props.handoff) ?? path;
  };
  const runDetailsButton = (runId: string) => (
    <Button
      type={props.onOpenHeldRemovalDetails ? "button" : undefined}
      href={props.onOpenHeldRemovalDetails ? undefined : runDetailsHref(runId)}
      disabled={isRemoval() && Boolean(props.blockedReason) && !props.onOpenHeldRemovalDetails}
      onClick={props.onOpenHeldRemovalDetails}
      variant="ghost"
      icon={<ExternalLink size={16} />}
    >
      {t("installStore.runDetails")}
    </Button>
  );
  const placeStatus = (content: JSX.Element) => props.statusMount
    ? <Portal mount={props.statusMount}>{content}</Portal>
    : content;
  const placeDetails = (content: JSX.Element) => isInstall() && props.detailsMount
    ? <Portal mount={props.detailsMount}>{content}</Portal>
    : content;

  const changeCounts = () => (
    <Show when={summary()}>
      {(counts) => <dl class="iv-change-counts" aria-label={t("installStore.changes")}>
        <div><dt>{t("installStore.createCount")}</dt><dd>{counts().add}</dd></div>
        <div><dt>{t("installStore.updateCount")}</dt><dd>{counts().change}</dd></div>
        <div><dt>{t("installStore.deleteCount")}</dt><dd>{counts().destroy}</dd></div>
      </dl>}
    </Show>
  );

  const resourceDetails = (current: () => NonNullable<ReturnType<typeof runLatest>>) => (
    <details class="iv-disclosure iv-resource-disclosure" data-testid="install-resource-details"
      open={!recoveringInstall() && (!isInstall() || destructive() || (summary()?.change ?? 0) > 0)}>
      <summary>{t("installStore.resourceDetails")}<ChevronDown size={16} aria-hidden="true" /></summary>
      <Show when={!recoveringInstall() && isReviewRun(current().type)}>{changeCounts()}</Show>
      <Show when={explainedByReplacements()}>
        <PolicyReasonList reasons={current().policyReasons ?? []} />
      </Show>
      <Show when={reviewedPlanRunId() || current().status === "waiting_approval"}>
        <section data-testid="install-plan-resources">
          <PlanResourceList resources={current().planResources ?? []} sortByAction />
        </section>
      </Show>
    </details>
  );

  // Only a refusal is shown. The contract and usage screens own the prices.
  const showInstallCostBlock = () => Boolean(reviewedPlanRunId()) &&
    (costIsBlocked() || retryingPlanCostFor() === reviewedPlanRunId() ||
      (!costState() && !autoApplyingTransition()));

  let reviewTitleRef: HTMLHeadingElement | undefined;
  let costRetryBtnRef: HTMLButtonElement | undefined;
  const [retryingPlanCostFor, setRetryingPlanCostFor] = createSignal<string>();
  const reloadPlanCost = async (button?: HTMLButtonElement) => {
    const planId = reviewedPlanRunId();
    if (!planId || planCost.loading || retryingPlanCostFor() === planId) return;
    const hadFocus = Boolean(button && document.activeElement === button);
    props.onAutoApplyDisarm?.();
    setRetryingPlanCostFor(planId);
    try {
      await refetchPlanCost();
    } catch {
      // Rendered as unavailable cost state.
    } finally {
      if (!disposed && retryingPlanCostFor() === planId) setRetryingPlanCostFor(undefined);
    }
    if (!hadFocus || disposed) return;
    queueMicrotask(() => {
      if (disposed) return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement) return;
      const target = costRetryBtnRef?.isConnected ? costRetryBtnRef : reviewTitleRef;
      target?.focus({ preventScroll: true });
    });
  };
  let initialSettledSent = false;
  createEffect(() => {
    if (initialSettledSent || !props.onInitialSettled) return;
    const runSettled = !run.loading && (runLatest() !== undefined || run.error !== undefined);
    if (!runSettled) return;
    const costPending = Boolean(reviewedPlanRunId()) && (planCost.loading || planCost.state === "unresolved");
    if (costPending) return;
    initialSettledSent = true;
    props.onInitialSettled();
  });

  const showVisibleReviewHead = () => {
    const current = runLatest();
    // The active Apply status card already names the work and explains that it
    // continues after navigation. Keep the heading for aria-labelledby, but
    // show that copy only once, beside its progress indicator.
    return Boolean(current && !applyProgressVisible(current) &&
      !(isInstall() && (planReady() || isApplyRun(current.type))));
  };
  const reviewHeadingText = () => {
    const current = runLatest();
    if (current) return executionTitle(current);
    return run.error ? t("run.loadFailedTitle") : t(copy().loading);
  };
  const reviewFocusState = createMemo(() => {
    if (run.error && !runLatest()) return "load-error";
    const current = runLatest();
    if (!current || autoApplyingTransition()) return "loading";
    if (failed()) return `failed:${current.id}`;
    if (current.type === "apply" && (readinessFailure() || readinessPaused() || readinessState() === "activation_failed")) {
      return `readiness:${current.id}:${readinessPaused() ? "paused" : readinessFailure() ? "error" : "activation_failed"}`;
    }
    if (isReviewRun(current.type) && current.status === "succeeded" && !planReady()) {
      return `blocked:${current.id}`;
    }
    if (current.status === "waiting_approval") return `approval:${current.id}`;
    if (planReady()) return `review:${current.id}`;
    return "running";
  });
  createEffect(on(reviewFocusState, (next, prev) => {
    if (next === prev || next === "loading" || next === "running") return;
    queueMicrotask(() => {
      if (disposed || !reviewTitleRef?.isConnected) return;
      const active = document.activeElement;
      if (!active || active === document.body || active === document.documentElement) {
        reviewTitleRef.focus({ preventScroll: true });
      }
    });
  }));

  return (
    <section class="iv-execution" aria-labelledby="iv-review-title">
      <div classList={{ "iv-review-head": true, "iv-visually-hidden": !showVisibleReviewHead() }}>
        <div>
          <h2 ref={reviewTitleRef} id="iv-review-title" tabindex="-1">
            {reviewHeadingText()}
          </h2>
          <Show when={showVisibleReviewHead() ? runLatest() : undefined}>
            {(current) => (
              <p>
                {isApplyRun(current().type)
                  ? t(copy().applyingHint)
                  : current().status === "running" || current().status === "queued"
                    ? t(copy().loadingHint)
                    : recoveryReview() ? t("installStore.resumeHint") : t(copy().hint)}
              </p>
            )}
          </Show>
        </div>
        <Show when={showVisibleReviewHead() && !recoveringInstall() ? runLatest() : undefined}>
          {(current) => (
            <Badge
              tone={installRunStatusTone(
                current().type,
                current().status,
                readinessState(),
              )}
            >
              {isReviewRun(current().type) && current().status === "succeeded"
                ? t("installStore.reviewReady")
                : runStatusLabel(current().status)}
            </Badge>
          )}
        </Show>
      </div>
      <Show when={autoApplyingTransition()}>
        {placeStatus(
          <InstallProgressCard
            stage="preparing"
            statusText={t(applying() ? "installStore.progress.submitting" : "installStore.progress.preparingHuman")}
            dispatched={dispatched()}
            testId="install-apply-starting"
          />,
        )}
      </Show>
      <Show when={run.loading && !run.error && !runLatest()}>
        {placeStatus(
          <Show
            when={isInstall()}
            fallback={
              <div class="iv-status" role="status">
                <Spinner size={18} />
                <div>
                  <strong>{t(copy().loading)}</strong>
                  <span>{t(copy().loadingHint)}</span>
                </div>
              </div>
            }
          >
            <InstallProgressCard
              stage={!loadingRetryPlan() && (hasSeenApply() || props.initialRunId) ? "installing" : "preparing"}
              accepted={!loadingRetryPlan() && (hasSeenApply() || !!props.initialRunId)}
              statusText={t(!loadingRetryPlan() && (hasSeenApply() || props.initialRunId)
                ? "installStore.progress.installingHuman" : "installStore.progress.preparingHuman")}
              testId="install-plan-loading"
            />
          </Show>,
        )}
      </Show>

      {/* First read failed: say so and offer a retry. Transient errors keep
          retrying every 3s, while definitive 401/403/404 refusals stop polling
          and wait for an explicit Retry click. */}
      <Show when={run.error && !runLatest()}>
        {placeStatus(<div class="iv-status" role="alert">
          <AlertCircle size={18} />
          <div>
            <strong>{t("run.loadFailedTitle")}</strong>
            <span>{fetchFailedMessage(run.error, t)}</span>
          </div>
          <Button
            type="button"
            variant="secondary"
            busy={manualRetrying()}
            onClick={() => void manualRetryRun()}
          >
            {t("common.retry")}
          </Button>
          {closeButton()}
        </div>)}
      </Show>

      <Show when={runLatest()}>
        {(current) => (
          <>
            <Show when={props.showPolicyReasons && !explainedByReplacements() && isReviewRun(current().type) ? current().policyReasons : undefined}>
              {(reasons) => <>
                <PolicyReasonList reasons={reasons()} />
                <Show when={!planBillingDenied() && reasons().some(reason => reason.layer === "runner_profile" &&
                  ["runner_profile_inactive", "runner_profile_unavailable", "runner_profile_no_executor"].includes(reason.code))}>
                  <Button variant="secondary" href="/account#runner-settings" target="_blank" rel="noopener noreferrer">
                    {t("installStore.runnerSettings")}
                  </Button>
                </Show>
              </>}
            </Show>

            <Show when={applyProgressVisible(current())}>
              {placeStatus(
                <Show
                  when={isInstall()}
                  fallback={
                    <div class="iv-status" role="status" aria-live="polite" data-testid="install-apply-progress">
                      <Spinner size={18} decorative />
                      <div>
                        <strong>{current().status === "succeeded" ? t("installStore.finalizing") : t(copy().applying)}</strong>
                        <span>{current().status === "succeeded" ? t("installStore.finalizingHint") : t(copy().applyingHint)}</span>
                      </div>
                    </div>
                  }
                >
                  <InstallProgressCard
                    stage="installing"
                    statusText={t(current().status === "succeeded" ? "installStore.progress.finalizingHuman" : "installStore.progress.installingHuman")}
                    accepted
                    testId="install-apply-progress"
                  />
                </Show>,
              )}
            </Show>

            <Show when={!autoApplyingTransition()}>
              <div classList={{
                "iv-decision": isInstall() && (Boolean(reviewedPlanRunId()) || current().status === "waiting_approval"),
                "iv-decision-ordinary": isInstall() && planReady() && !destructive() && !costIsBlocked(),
                "iv-execution-contents": true,
              }}>
                <Show when={isInstall() && isReviewRun(current().type) && props.installTarget}>
                  {placeDetails(<details class="iv-disclosure" data-testid="install-destination-settings">
                    <summary>{t("run.retrySettings")}<ChevronDown size={16} aria-hidden="true" /></summary>
                    {props.installTarget}
                  </details>)}
                </Show>
                <Show when={runnerReview()}>
                  {(review) => <aside class="iv-setup-note" data-testid="update-runner-review">
                    <strong role="status">{t(runnerReviewMessage(review().state, billingReadOnly()))}</strong>
                    <Show when={!billingReadOnly()}>
                      <p>{t("installStore.runnerReturn")}</p>
                      <Button href={review().href} target="_blank" rel="noopener noreferrer" variant="primary"
                        icon={<ExternalLink size={16} />}>{t("installStore.runnerReview")}</Button>
                    </Show>
                  </aside>}
                </Show>
                <Show when={!recoveringInstall() && props.reviewContext && isReviewRun(current().type) &&
                  (reviewedPlanRunId() || current().status === "waiting_approval")}>
                  {props.reviewContext?.(current())}
                </Show>
                <Show when={modifiesExisting()}>
                  <p class="iv-setup-note" role="status" data-testid="install-existing-changes">
                    {t("installStore.progress.existingChanges", { count: String(summary()!.change) })}
                  </p>
                </Show>
                <Show when={props.backgroundReview && isInstall() && planReady() && (summary()?.add ?? 0) > 0}>
                  <p class="iv-muted" data-testid="install-provider-review">
                    {t("installStore.progress.externalChanges", { count: String(summary()!.add) })}
                  </p>
                </Show>
                <Show when={showInstallCostBlock()}>
                  <section classList={{ "iv-cost-fact": isInstall(), "iv-sheet-block": !isInstall() }} data-testid="install-plan-cost" aria-labelledby="iv-cost-title">
                    <h3 classList={{ "iv-visually-hidden": isInstall() }} id="iv-cost-title">{t("installStore.costTitle")}</h3>
                    <Show when={costState() || retryingPlanCostFor() === reviewedPlanRunId()}
                      fallback={<p class="iv-muted">{t("installStore.costChecking")}</p>}>
                      <Show when={costState()}>
                        {(state) => <CostSummary state={state()} hideEstimate
                          preserveReview={isInstall() || Boolean(props.handoff)} />}
                      </Show>
                      <Button
                        ref={costRetryBtnRef}
                        variant="secondary"
                        size="sm"
                        type="button"
                        busy={planCost.loading || retryingPlanCostFor() === reviewedPlanRunId()}
                        onClick={(event) => void reloadPlanCost(event.currentTarget)}
                      >
                        {t("common.retry")}
                      </Button>
                    </Show>
                  </section>
                </Show>

                <Show when={recoveringInstall() && isReviewRun(current().type) && summary()}>
                  {changeCounts()}
                </Show>
                <Show when={showRisk(current())}>
                  <div class="iv-review-warning">
                    <ShieldAlert size={20} aria-hidden="true" />
                    <div>
                      <strong>{hasReplace()
                        ? t("installStore.replaceTitle", { count: String(replacements().length) })
                        : t("installStore.confirmTitle")}</strong>
                      <p>{t(hasReplace() ? "installStore.replaceRisk" : (summary()?.destroy ?? 0) > 0
                        ? "installStore.deleteRisk" : isInstall() && !summary()
                        ? "installStore.confirmUnknown" : "installStore.confirmHint")}</p>
                      <Show when={hasReplace()}>
                        <ul class="iv-replacement-list" data-testid="replacement-targets">
                          <For each={replacements()}>
                            {(resource) => <li><bdi>{replacementLabel(resource)}</bdi>
                              <Show when={planResourceName(resource)}>{(name) => <> · <bdi>{name()}</bdi></>}</Show>
                            </li>}
                          </For>
                        </ul>
                      </Show>
                      <Show when={planReady()}>
                        <Checkbox
                          checked={confirmed()}
                          onChange={(event) => setConfirmed(event.currentTarget.checked)}
                          label={t("installStore.confirm")}
                        />
                      </Show>
                    </div>
                  </div>
                </Show>
                <Show when={isReviewRun(current().type) && (summary() || reviewedPlanRunId() || current().status === "waiting_approval") &&
                  (recoveringInstall() || !isInstall() || destructive() || (summary()?.change ?? 0) > 0)}>{resourceDetails(current)}</Show>
                <Show when={current().status === "waiting_approval" && !props.blockedReasonId ? props.blockedReason : undefined}>
                  {(reason) => (
                    <p class="iv-apply-reason" id="iv-approve-outdated" role="status">{reason()}</p>
                  )}
                </Show>
                <Show when={current().status === "waiting_approval"}>
                  <div class="iv-action-row">
                    <Button
                      type="button"
                      variant="primary"
                      busy={approving()}
                      disabled={discarding()}
                      aria-disabled={props.blockedReason ? "true" : undefined}
                      aria-describedby={props.blockedReason ? props.blockedReasonId ?? "iv-approve-outdated" : undefined}
                      onClick={() => void approve()}
                    >
                      {t("installStore.approve")}
                    </Button>
                    <Show when={cancellableRecovery(current())}>
                      <Button type="button" variant="secondary" busy={discarding()}
                        disabled={approving() || applying() || restarting()} onClick={() => void cancelRecovery()}>
                        {t("installStore.cancelRecovery")}
                      </Button>
                    </Show>
                    {runDetailsButton(current().id)}
                    <Show when={isRemoval() && props.blockedReason}>{closeButton()}</Show>
                  </div>
                </Show>

                <Show when={current().type === "destroy_plan" && current().status === "waiting_approval" &&
                  current().policyStatus === "pass" && current().origin?.kind !== "scheduled_uninstall"
                  ? current().id : undefined} keyed>
                  {(runId) => props.uninstallConnectionRecovery?.(runId, "before_approval", approving)}
                </Show>

                <Show when={planReady() && !refusedConnectionPlan() && !stalePlan()}>
                  <Show when={!props.blockedReasonId ? props.blockedReason : undefined}>
                    {(reason) => (
                      <p class="iv-apply-reason" id="iv-plan-outdated" data-testid="install-plan-outdated" role="status">{reason()}</p>
                    )}
                  </Show>
                  <div class="iv-action-row">
                    <Button
                      type="button"
                      variant={destructive() ? "danger" : "primary"}
                      size="lg"
                      busy={applying()}
                      disabled={applyUnconfirmed() || discarding() || !canApplyWithCost() || (destructive() && !confirmed())}
                      // Held, not disabled, while the screen changed under it:
                      // still focusable so the reason is read out; the click
                      // does nothing (install() refuses).
                      aria-disabled={props.blockedReason ? "true" : undefined}
                      aria-describedby={props.blockedReason ? props.blockedReasonId ?? "iv-plan-outdated" : undefined}
                      onClick={() => void install()}
                    >
                      {!isRemoval() && costIsBlocked()
                        ? t("run.deployBlocked")
                        : modifiesExisting() ? t("installStore.progress.installWithChanges")
                        : t(props.backgroundReview && isInstall() ? "installStore.progress.installReviewed" : copy().allow)}
                    </Button>
                    {discardButton()}
                    <Show when={(props.purpose ?? "install") !== "install"}>
                      {runDetailsButton(current().id)}
                    </Show>
                  </div>
                </Show>

              </div>
            </Show>
            <Show when={!recoveringInstall() && isReviewRun(current().type) && (summary() || reviewedPlanRunId()) && isInstall() && !destructive() && (summary()?.change ?? 0) === 0}>
              {placeDetails(resourceDetails(current))}
            </Show>

            <Show
              when={
                isReviewRun(current().type) &&
                current().status === "succeeded" &&
                !planReady()
              }
            >
              <div class="iv-error" role="alert">
                <AlertCircle size={18} aria-hidden="true" />
                <div>
                  <strong>{t(copy().blocked)}</strong>
                  <p>{t("installStore.planBlockedHint")}</p>
                  <div class="iv-action-row">
                    <Button
                      href={runDetailsHref(current().id)}
                      variant="secondary"
                      icon={<ExternalLink size={16} />}
                    >
                      {t("installStore.runDetails")}
                    </Button>
                    {discardButton()}
                    {closeButton()}
                  </div>
                </div>
              </div>
            </Show>

            <Show
              when={
                current().type === "apply" &&
                ((readinessFailure() || readinessPaused()) || Boolean(activeRetryingReadiness()))
              }
            >
              {placeStatus(<div class="iv-error" role="alert">
                <AlertCircle size={18} aria-hidden="true" />
                <div>
                  <strong>{t(displayReadinessPaused() ? "installStore.readinessPaused" : "installStore.readinessFailed")}</strong>
                  <Show when={displayReadinessFailure()}>
                    {(failure) => (
                      <>
                        <p>{failure().message}</p>
                        <Show when={failure().detail}>
                          {(detail) => (
                            <details class="wb-inline-details">
                              <summary>{t("common.details")}</summary>
                              <pre class="wa-pre">{detail()}</pre>
                            </details>
                          )}
                        </Show>
                      </>
                    )}
                  </Show>
                  <div class="iv-action-row">
                    <Button
                      type="button"
                      variant="secondary"
                      busy={readiness.loading}
                      onClick={retryReadiness}
                    >
                      {t("installStore.checkReadinessAgain")}
                    </Button>
                    <Show when={isInstall() && isApplyRun(current().type)}>
                      <Button href={appPageHref(props.capsuleId)} variant="secondary">
                        {t("installStore.manageApp")}
                      </Button>
                    </Show>
                    <Button
                      href={runDetailsHref(current().id)}
                      variant="ghost"
                      icon={<ExternalLink size={16} />}
                    >
                      {t("installStore.runDetails")}
                    </Button>
                  </div>
                </div>
              </div>)}
            </Show>

            <Show when={failed()}>
              {placeStatus(<div class="iv-error" role="alert">
                <strong>{t(failedRecoveryReview() ? "installStore.remainingReviewFailed" : copy().failed)}</strong>
                <Show when={!isInstall() && isReviewRun(current().type) && !failedRecoveryReview() &&
                  !applyRequiresRecovery() && props.canStillOpen?.(current())}>
                  <p>{t("app.problem.healthyStillRunning")}</p>
                </Show>
                <p>{billingReadOnly() && isBillingOrPaymentFailure(current().errorCode, logLatest()?.logs.diagnostics)
                  ? t("installStore.runnerReadOnly") : runFailureHint(current().errorCode, logLatest()?.logs.diagnostics)}</p>
                <div class="iv-action-row">
                  <HostRefusalAction refusal={refusal()} billingReadOnly={billingReadOnly()} />
                  <Show when={versionCannotWork() && hasVersions()}>
                    <Button href={appPageHref(props.capsuleId, "version")} variant="primary" onClick={() => props.onClose?.()}>
                      {t("runError.chooseVersionCta")}
                    </Button>
                  </Show>
                  <Show when={billingSetupUrlForRunFailure(current().errorCode, runtimeStandaloneAccountOrigin(), { readOnly: billingReadOnly(), compute: props.runnerComputeProvider })}>
                    {(setupUrl) => (
                      <Button
                        href={nativeBillingSource() ? "/account/usage?intent=management" : setupUrl()}
                        target={nativeBillingSource() ? undefined : "_blank"}
                        rel={nativeBillingSource() ? undefined : "noopener noreferrer"}
                        onClick={() => { if (nativeBillingSource()) rememberBilling(); }}
                        variant="primary"
                        icon={nativeBillingSource() ? undefined : <ExternalLink size={16} />}
                      >
                        {t(setupUrl().endsWith("/payment-method") ? "runError.billingSetupCta" : "runError.billingReviewCta")}
                      </Button>
                    )}
                  </Show>
                  <Show when={!applyRequiresRecovery() && isInstall() && isApplyRun(current().type) && canRetryApply()}>
                    {offerRetry(() => (
                      <Button type="button" variant={retryVariant()} busy={restarting()} disabled={discarding()} onClick={() => void retryFailedInstall()}>{t("installStore.retryInstall")}</Button>
                    ))}
                  </Show>
                  <Show when={planBillingDenied()}>
                    <Show when={canReviewAfterBilling()}>
                      <Button type="button" variant="secondary" busy={restarting()} disabled={discarding()}
                        onClick={() => void reviewAfterBilling()}>{t("installStore.reviewAfterBilling")}</Button>
                    </Show>
                    <Show when={current()} keyed>
                      {(plan) => <DeniedPlanBillingLink run={plan} />}
                    </Show>
                    <Button variant="secondary" href="/account#runner-settings" target="_blank" rel="noopener noreferrer">
                      {t("installStore.runnerSettings")}
                    </Button>
                  </Show>
                  <Show when={!planBillingDenied() && !applyRequiresRecovery() && isInstall() && isReviewRun(current().type)}>
                    {offerRetry(() => (
                      <Button type="button" variant={retryVariant()} busy={restarting()} disabled={discarding()}
                        onClick={() => void (canRestart() ? restartWithLatestSource() : retryFailedInstall())}>
                        {canRestart() ? (props.restartLabel ?? t("installStore.restartWithLatestSource")) : t("installStore.retryInstall")}
                      </Button>
                    ))}
                    <Show when={pricedRetry() && canRestart()}>
                      <Button type="button" variant="ghost" busy={restarting()} disabled={discarding()}
                        onClick={() => void restartWithLatestSource()}>
                        {props.restartLabel ?? t("installStore.restartWithLatestSource")}
                      </Button>
                    </Show>
                  </Show>
                  <Show when={!planBillingDenied() && !applyRequiresRecovery() && !isInstall() && canRestart()}>
                    <Button
                      type="button"
                      variant={retryVariant()}
                      busy={restarting()}
                      disabled={discarding()}
                      onClick={() => void restartWithLatestSource()}
                    >
                      {props.restartLabel ?? t("app.review.retry")}
                    </Button>
                  </Show>
                  <Show when={isInstall() && isApplyRun(current().type)}>
                    <Button href={appPageHref(props.capsuleId)}
                      variant={versionCannotWork() && !hasVersions() ? "primary" : "secondary"}>
                      {t("installStore.manageApp")}
                    </Button>
                  </Show>
                  <Button
                    href={runDetailsHref(current().id)}
                    variant="secondary"
                    icon={<ExternalLink size={16} />}
                  >
                    {t("installStore.runDetails")}
                  </Button>
                  <Show when={isInstall() && isReviewRun(current().type)}>
                    {discardButton()}
                  </Show>
                  {closeButton()}
                </div>
                <Show when={restarting() && props.restartingNote}>
                  {(note) => <p role="status" data-testid="app-update-preparing">{note()}</p>}
                </Show>
              </div>)}
              <Show when={!applyRequiresRecovery() && current().status === "failed" && isAppRemovalRun(current().type) && current().id} keyed>
                {(runId) => props.uninstallConnectionRecovery?.(runId, "failed")}
              </Show>
            </Show>
          </>
        )}
      </Show>

      <Show when={runLatest()}>
        {placeDetails(
          <details
            class="iv-advanced"
            classList={{ "iv-disclosure iv-resource-disclosure": isInstall() }}
            open={logsOpen()}
            onToggle={(event) => {
              if (event.currentTarget.isConnected) setLogsOpen(event.currentTarget.open);
            }}
          >
            <summary>{t("installStore.logs")}<Show when={isInstall()}><ChevronDown size={16} aria-hidden="true" /></Show></summary>
            <Show when={isInstall() && planReady() ? runLatest() : undefined}>
              {(current) => <Button href={runDetailsHref(current().id)} variant="ghost" icon={<ExternalLink size={16} />}>{t("installStore.runDetails")}</Button>}
            </Show>
            <Show when={logsOpen()}>
              <Show when={logs.loading && !logLatest()}><Spinner size={16} /></Show>
              <Show when={logs.error && !logLatest()}>
                <div class="iv-action-row" role="alert">
                  <p>{fetchFailedMessage(logs.error, t)}</p>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    busy={logs.loading}
                    onClick={() => void refetchLogs()}
                  >
                    {t("common.retry")}
                  </Button>
                </div>
              </Show>
              <Show when={logs.error && logLatest()}>
                <div class="iv-action-row" role="status">
                  <p class="iv-muted">{fetchFailedMessage(logs.error, t)}</p>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    busy={logs.loading}
                    onClick={() => void refetchLogs()}
                  >
                    {t("common.retry")}
                  </Button>
                </div>
              </Show>
              <Show when={logLatest()}>{(value) => <pre class="iv-log-lines" data-testid="install-run-logs">{
                formatRunLogDisplay(value().logs) || t("installStore.noLogs")
              }</pre>}</Show>
            </Show>
          </details>,
        )}
      </Show>

      {/* The keyed value must be the message itself; `error() && …` passed
          `true` and rendered an empty alert. */}
      <Show when={runLatest() && !readinessFailure() && error()}>
        {(message) => (
          placeStatus(<div class="iv-error" role="alert">
            <AlertCircle size={18} aria-hidden="true" />
            <div>
              <p>{message()}</p>
              <Show when={applyUnconfirmed() || stalePlan() || readinessState() === "activation_failed"}>
                <div class="iv-action-row">
                  <Show when={readinessState() === "activation_failed" && isInstall() && isApplyRun(runLatest()?.type)}>
                    <Button href={appPageHref(props.capsuleId)} variant="secondary">
                      {t("installStore.manageApp")}
                    </Button>
                  </Show>
                  <Show when={readinessState() === "activation_failed" ? runLatest()?.id : undefined}>
                    {(id) => runDetailsButton(id())}
                  </Show>
                  {/* An Apply whose outcome is unknown is held — never retried from
                      here — but the review can close; the run detail and the app's
                      history show what happened. */}
                  <Show when={applyUnconfirmed() || stalePlan()}>{closeButton()}</Show>
                  <Show when={applyUnconfirmed() && recoverableApply()}>
                    <Button type="button" variant="secondary" busy={checkingApply()} disabled={applying()} onClick={() => void recheckApply()}>
                      {t("common.retry")}
                    </Button>
                  </Show>
                </div>
              </Show>
            </div>
          </div>)
        )}
      </Show>
      <Show when={refusedConnectionPlan()} keyed>
        {(planRunId) => (
          <>
            {props.uninstallConnectionRecovery?.(planRunId, "refused")}
            {closeButton()}
          </>
        )}
      </Show>
    </section>
  );
}
