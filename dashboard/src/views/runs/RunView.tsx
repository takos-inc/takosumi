/**
 * Run view (`/runs/:id`) — where a review lands after "変更を確認" and where a
 * deploy is executed.
 *
 * Layered for both personas: the SUMMARY layer leads with one plain sentence
 * about what is happening and the single next action (approve / deploy /
 * retry), plus the create/update/delete counts and any cost notice. Expert
 * material (snapshot ids, digests, policy, inputs, connections, audit trail)
 * lives in folded detail sections below — except diagnostics, which unfold
 * automatically when the run failed.
 *
 * Poll while non-terminal, approve a plan awaiting review, and apply a
 * finished policy-passed plan. Destructive plans need an explicit second
 * confirmation. Billing `blocked` gates the deploy button.
 */
import "../../styles/wave-a.css";
import "../../styles/wave-b.css";
import {
  batch,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  ErrorBoundary,
  getOwner,
  lazy,
  Match,
  onCleanup,
  runWithOwner,
  Show,
  Suspense,
  Switch,
} from "solid-js";
import { useIsRouting, useLocation, useNavigate, useParams } from "@solidjs/router";
import { Activity, Check, Copy, ExternalLink } from "lucide-solid";
import Page from "../account/components/auth/Page.tsx";
import { currentSessionCheck, type SessionRecord } from "../account/lib/session.ts";
import {
  ControlApiError,
  type ProviderConnection,
  type Run,
  type RunDiagnostic,
  type RunLogs,
} from "../../lib/control-api-core.ts";
import { getCapsule } from "../../lib/control-api-apps-read.ts";
import {
  getRun,
  getRunCostInfo,
  getRunLogs,
  listPlanApplyRunsWithDeadline,
  matchesReviewedApplyRun,
} from "../../lib/control-api-runs-read.ts";
import type { RunCostDisplayState, RunCostRead } from "../../lib/run-cost.ts";
import {
  providerConnectionIdsFromResolutions,
  providerResolutionNeedsAttention,
  providerResolutionRows,
} from "../../lib/run-provider-connections.ts";
import {
  changeCountsForRun,
  changeCountsKnownForRun,
  changesFromLogs,
  isTerminalRunStatus,
  runHasChangeSummary,
} from "../../lib/run-logs.ts";
import {
  awaitsDeployApproval,
  canApproveRun,
  isDeployApprovalCandidate,
  isReviewRun,
} from "../../lib/run-approval.ts";
import { canCancelRun } from "../../lib/run-cancel.ts";
import { isUninstallReviewHeld } from "../../lib/uninstall-review-hold.ts";
import { initialPlanRetryReport } from "../../lib/initial-plan-retry.ts";
import type { StateVersionReadiness } from "../../lib/state-version-readiness.ts";
import {
  operationLabel,
  runStatusLabel,
  runTone,
} from "../../lib/labels.ts";
import { useConfirmDialog } from "../../lib/confirm-dialog.ts";
import {
  runApplyRequiresRecovery,
  runFailureHint,
  runFailureShowsHealthyStillRunning,
} from "../../lib/run-errors.ts";
import {
  ensurePageMessages,
  locale,
  setDocumentTitle,
  t,
} from "../../i18n/index.ts";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  PageHeader,
  Skeleton,
  StatusBadge,
} from "../../components/ui/index.ts";
import { appPageHref } from "../../lib/app-url.ts";
import { runGroupReturnHref } from "../../lib/run-group-links.ts";
import LazySectionError from "../../components/LazySectionError.tsx";
import { clearLoadedCapsuleListCache } from "../../lib/capsule-list-reset.ts";
import { clearLoadedInstallConfigListCache } from "../../lib/install-config-list-reset.ts";
import { chunkLoadErrorMessage } from "../../lib/chunk-error.ts";
import { createOfflineState } from "../../lib/offline.ts";
import { routeModule } from "../../lib/route-module.ts";
import { fetchFailedMessage } from "../../lib/error-copy-core.ts";
import { createScopedAbortSignal, observeRun } from "./run-observation.ts";
import type { ApplyAttempt } from "./run-apply-recovery.ts";
import type { CompletedLaunchState } from "./RunCompletedLaunchSection.tsx";
import type { RunDecisionActions } from "./run-decision-actions.ts";
import {
  createLastGoodValue,
  readyOrUndefined,
  settledOrUndefined,
} from "../../lib/resource-read.ts";

const REVIEW_STATE_READ_TIMEOUT_MS = 5_000;
const REVIEW_CHUNK_PRELOAD_CAP_MS = 2_000;
const LIVE_LOGS_POLL_MS = 3_000;
const LIVE_LOGS_POLL_MAX_MS = 30_000;
const MAX_LIVE_LOGS_POLL_FAILURES = 4;

// Most runs have no launcher, no policy blocks, no diagnostics, or never open
// folded reference details. Load each conditional surface only when needed.
const RunCompletedLaunchSection = lazy(
  routeModule(() => import("./RunCompletedLaunchSection.tsx")),
);
const loadRunReviewMessages = () => ensurePageMessages("run-review");
const loadErrorCopyMessages = () => ensurePageMessages("error-copy");
const CostSummary = lazy(routeModule(() => import("../../components/run/CostSummary.tsx"), loadRunReviewMessages));
const PlanResourceList = lazy(routeModule(() => import("../../components/run/PlanResourceList.tsx"), loadRunReviewMessages));
const PolicyReasonList = lazy(routeModule(() => import("../../components/run/PolicyReasonList.tsx"), loadRunReviewMessages));
const loadRunExpertDetails = () => import("./RunExpertDetails.tsx");
const loadRunDecisionActions = routeModule(() => import("./run-decision-actions.ts"), loadErrorCopyMessages);
type AppHandoffModule = typeof import("../../lib/app-handoff.ts");
const loadAppHandoffModule = routeModule(() => import("../../lib/app-handoff.ts"));
type AppHistoryReturnModule = typeof import("../app/app-history-return.ts");
const loadAppHistoryReturn = routeModule(() => import("../app/app-history-return.ts"));
const loadControlApiConnections = routeModule(
  () => import("../../lib/control-api-connections.ts"),
);
const loadRunCost = routeModule(() => import("../../lib/run-cost.ts"));
let cachedAppHandoffModule: AppHandoffModule | undefined;
let cachedAppHistoryReturnModule: AppHistoryReturnModule | undefined;
const EMPTY_PROVIDER_CONNECTIONS: readonly ProviderConnection[] = [];

/** Cheap pre-screen so plain `/runs/:id` visits never download `app-history-return.ts`. */
function readStateKey(state: unknown): string | undefined {
  if (!state || typeof state !== "object" || !("takosumiAppHistory" in state)) return undefined;
  const value = (state as { readonly takosumiAppHistory?: unknown }).takosumiAppHistory;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Cheap pre-screen so plain `/runs/:id` visits never download `app-handoff.ts`. */
function hasAppHandoffSearchParams(search: string): boolean {
  if (!search) return false;
  const params = new URLSearchParams(search);
  return params.has("product") && params.has("return_uri");
}

function hasReviewablePlanResources(run: Run | undefined): boolean {
  return (run?.planResources ?? []).some((resource) =>
    resource.actions.some((action) => action !== "no-op"),
  );
}

/**
 * Preload `PolicyReasonList` and/or `PlanResourceList` before initial route
 * paint when the loaded Run needs them so approval screens render in one
 * settled frame with 0 CLS instead of shifting out of 2-row skeletons.
 * Bounded and failure-isolated so offline/failed chunks never trap
 * `data-route-pending`.
 */
async function preloadInitialReviewChunks(
  value: Run,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  const loaders: Promise<unknown>[] = [];
  if ((value.policyReasons ?? []).length > 0) {
    loaders.push(PolicyReasonList.preload());
  }
  if (hasReviewablePlanResources(value)) {
    loaders.push(PlanResourceList.preload());
  }
  if (loaders.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let releaseEarly!: () => void;
  const early = new Promise<void>((resolve) => {
    releaseEarly = resolve;
  });
  const onAbort = () => releaseEarly();
  signal.addEventListener("abort", onAbort, { once: true });
  timer = setTimeout(releaseEarly, REVIEW_CHUNK_PRELOAD_CAP_MS);
  try {
    await Promise.race([Promise.allSettled(loaders), early]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}
const ProviderResolutionTable = lazy(
  routeModule(() =>
    loadRunExpertDetails().then((mod) => ({ default: mod.ProviderResolutionTable })),
  ),
);
const RunChangesDetails = lazy(
  routeModule(() =>
    loadRunExpertDetails().then((mod) => ({ default: mod.RunChangesDetails })),
  ),
);
const RunDiagnosticsSection = lazy(routeModule(() => import("./RunDiagnosticsSection.tsx")));
const RunExpertDetails = lazy(routeModule(loadRunExpertDetails));

function preloadOnline(load: () => Promise<unknown>): void {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  void load().catch(() => {});
}

export default function RunView() {
  const params = useParams();
  const lifetime = new AbortController();
  onCleanup(() => lifetime.abort());
  return (
    <Page>
      {(session) => (
        <Show when={params.id ?? ""} keyed>
          {(_runId) => <Inner session={session()} signal={lifetime.signal} />}
        </Show>
      )}
    </Page>
  );
}

function isSucceededApplyRun(run: Run | undefined): boolean {
  return run?.status === "succeeded" && (run.type === "apply" || run.type === "destroy_apply");
}

/** True when the Run read explicitly reports a missing Run. */
function isRunNotFound(error: unknown): boolean {
  return error instanceof ControlApiError && error.status === 404;
}

function isRunReadDenied(error: unknown): boolean {
  return error instanceof ControlApiError &&
    (error.status === 401 || error.status === 403);
}

function isRunReadUnavailable(error: unknown): boolean {
  return isRunReadDenied(error) || isRunNotFound(error);
}

type AccessIssueKind =
  | "connection_verification"
  | "connection_setup"
  | "connection_changed"
  | "credential_service";

function accessIssueFromErrorCode(
  errorCode: string | undefined,
): AccessIssueKind | undefined {
  switch (errorCode) {
    case "provider_connection_not_ready":
      return "connection_verification";
    case "provider_connection_setup_required":
      return "connection_setup";
    case "provider_connection_changed":
      return "connection_changed";
    case "credential_service_unavailable":
      return "credential_service";
    default:
      return undefined;
  }
}

function accessIssueForRun(
  run: Run,
  diagnostics: readonly RunDiagnostic[],
): AccessIssueKind | undefined {
  const codeIssue = accessIssueFromErrorCode(run.errorCode);
  if (codeIssue) return codeIssue;
  for (const diagnostic of diagnostics) {
    const issue = accessIssueFromErrorCode(diagnostic.code);
    if (issue) return issue;
  }
  return undefined;
}

function accessIssueSummary(issue: AccessIssueKind): {
  readonly text: string;
  readonly sub: string;
} {
  switch (issue) {
    case "connection_verification":
      return {
        text: t("run.summary.connectionVerificationRequired"),
        sub: t("run.summary.connectionVerificationHint"),
      };
    case "connection_setup":
      return {
        text: t("run.summary.connectionSetupRequired"),
        sub: t("run.summary.connectionSetupHint"),
      };
    case "connection_changed":
      return {
        text: t("run.summary.connectionChanged"),
        sub: t("run.summary.connectionChangedHint"),
      };
    case "credential_service":
      return {
        text: t("run.summary.credentialServiceIssue"),
        sub: t("run.summary.credentialServiceHint"),
      };
  }
}

function DiagnosticPre(props: { readonly text: string }) {
  const [copyState, setCopyState] = createSignal<"idle" | "copied" | "failed">("idle");
  let disposed = false;
  let resetTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => {
    disposed = true;
    if (resetTimer !== undefined) clearTimeout(resetTimer);
  });
  const scheduleReset = (delayMs = 2_000) => {
    if (resetTimer !== undefined) clearTimeout(resetTimer);
    resetTimer = setTimeout(() => {
      if (!disposed) setCopyState("idle");
    }, delayMs);
  };
  const copy = async () => {
    if (typeof navigator === "undefined" || !navigator.clipboard) {
      setCopyState("failed");
      scheduleReset(4_000);
      return;
    }
    try {
      await navigator.clipboard.writeText(props.text);
      if (disposed) return;
      setCopyState("copied");
      scheduleReset();
    } catch {
      // Clipboard may be unavailable in restricted contexts; leave text selectable
      // and announce failure politely instead of silent no-op.
      if (disposed) return;
      setCopyState("failed");
      scheduleReset(4_000);
    }
  };
  return (
    <div class="wa-pre-block">
      <div class="wa-pre-bar">
        <Show when={copyState() === "failed"}>
          <span class="wa-pre-copy-error">{t("app.phone.copyFailed")}</span>
        </Show>
        <button
          type="button"
          class="wa-pre-copy"
          onClick={() => void copy()}
        >
          <Show when={copyState() === "copied"} fallback={<Copy size={14} aria-hidden="true" />}>
            <Check size={14} aria-hidden="true" />
          </Show>
          <span>
            {copyState() === "copied" ? t("account.apiKeys.copied") : t("account.apiKeys.copy")}
          </span>
        </button>
        <span class="sr-only" role="status" aria-live="polite">
          {copyState() === "copied"
            ? t("account.apiKeys.copied")
            : copyState() === "failed"
              ? t("app.phone.copyFailed")
              : ""}
        </span>
      </div>
      <pre class="wa-pre">{props.text}</pre>
    </div>
  );
}

function Inner(props: { readonly session: SessionRecord; readonly signal: AbortSignal }) {
  const params = useParams();
  const routeLocation = useLocation();
  const navigate = useNavigate();
  const isRouting = useIsRouting();
  const runId = createMemo(() => {
    const segment = params.id ?? "";
    try {
      return decodeURIComponent(segment);
    } catch {
      // Preserve malformed segments for the existing not-found read path.
      return segment;
    }
  });
  let disposed = false;
  let runEpoch = 0;
  const owner = getOwner();
  const [logPollFailures, setLogPollFailures] = createSignal(0);
  const [decisionActions, setDecisionActions] = createSignal<RunDecisionActions>();
  const [decisionLoadError, setDecisionLoadError] = createSignal<string | null>(null);
  type DecisionActionKey =
    | "approve"
    | "cancel"
    | "recheckApply"
    | "deploy"
    | "restartFailedInitialPlan"
    | "retryPlan";
  const [loadingDecisionAction, setLoadingDecisionAction] =
    createSignal<DecisionActionKey>();
  let decisionActionsPromise: Promise<RunDecisionActions | undefined> | undefined;
  let surfaceDecisionLoadError = false;
  let summaryHeadingRef: HTMLParagraphElement | undefined;
  let approveButtonRef: HTMLButtonElement | undefined;
  let cancelButtonRef: HTMLButtonElement | undefined;
  let deployButtonRef: HTMLButtonElement | undefined;
  let destructiveConfirmButtonRef: HTMLButtonElement | undefined;
  let retryPlanButtonRef: HTMLButtonElement | undefined;
  let diagnosticsSummaryRef: HTMLElement | undefined;
  const applyRecovery = {
    clearUnconfirmed: () => decisionActions()?.clearUnconfirmedApply(),
  };
  onCleanup(() => {
    disposed = true;
    decisionActions()?.abort();
  });
  const restoreRunActionFocus = (
    trigger: HTMLElement | null | undefined,
    preferred: readonly (() => HTMLElement | undefined)[],
  ): void => {
    if (typeof document === "undefined") return;
    const focusFallback = () => {
      if (disposed) return;
      const active = document.activeElement;
      if (trigger?.isConnected && active === trigger) return;
      if (
        active &&
        active !== document.body &&
        active !== document.documentElement &&
        active.isConnected &&
        active !== trigger
      ) {
        return;
      }
      for (const readTarget of preferred) {
        const target = readTarget();
        if (target?.isConnected && !(target as HTMLButtonElement).disabled) {
          target.focus({ preventScroll: true });
          return;
        }
      }
      if (summaryHeadingRef?.isConnected) {
        summaryHeadingRef.focus({ preventScroll: true });
        return;
      }
      document.getElementById("main")?.focus({ preventScroll: true });
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(focusFallback);
    } else {
      queueMicrotask(focusFallback);
    }
  };
  const offline = createOfflineState();
  const [appHandoffModule, setAppHandoffModule] = createSignal<
    AppHandoffModule | undefined
  >(cachedAppHandoffModule);
  const [appHandoffLoadFailed, setAppHandoffLoadFailed] = createSignal(false);
  let appHandoffLoadPromise: Promise<AppHandoffModule | undefined> | undefined;
  const hasHandoffSearch = createMemo(() =>
    hasAppHandoffSearchParams(routeLocation.search),
  );
  const appHandoffPending = () =>
    hasHandoffSearch() && !appHandoffModule() && !appHandoffLoadFailed();
  const ensureAppHandoffModule = (): Promise<AppHandoffModule | undefined> => {
    const existing = cachedAppHandoffModule;
    if (existing) {
      if (!disposed && currentSessionCheck()()) {
        batch(() => {
          setAppHandoffLoadFailed(false);
          setAppHandoffModule(() => existing);
        });
      }
      return Promise.resolve(existing);
    }
    if (appHandoffLoadPromise) return appHandoffLoadPromise;
    const isCurrentSession = currentSessionCheck();
    setAppHandoffLoadFailed(false);
    const pending = loadAppHandoffModule().then(
      (mod) => {
        if (appHandoffLoadPromise === pending) appHandoffLoadPromise = undefined;
        cachedAppHandoffModule = mod;
        if (!disposed && isCurrentSession()) {
          batch(() => {
            setAppHandoffLoadFailed(false);
            setAppHandoffModule(() => mod);
          });
        }
        return mod;
      },
      () => {
        if (appHandoffLoadPromise === pending) appHandoffLoadPromise = undefined;
        if (!disposed && isCurrentSession()) setAppHandoffLoadFailed(true);
        return undefined;
      },
    );
    appHandoffLoadPromise = pending;
    return pending;
  };
  createEffect(() => {
    if (!hasHandoffSearch()) {
      setAppHandoffLoadFailed(false);
      return;
    }
    if (appHandoffModule() || offline()) return;
    void ensureAppHandoffModule();
  });
  const appHandoff = createMemo(() => {
    if (!hasHandoffSearch()) return undefined;
    return appHandoffModule()?.appHandoffFromSearch(routeLocation.search);
  });
  // App history passes one local, literal origin hint. The return target is
  // always derived from this authorized Run's Capsule ID, never from query data.
  const fromAppHistory = () => {
    const params = new URLSearchParams(routeLocation.search);
    const origins = params.getAll("from");
    return origins.length === 1 && origins[0] === "app-history";
  };
  const withAppHistoryOrigin = (path: string) => {
    if (!fromAppHistory()) return path;
    const separator = path.includes("?") ? "&" : "?";
    return `${path}${separator}from=app-history`;
  };
  const appReturnHref = (id: string) => appPageHref(id, fromAppHistory() ? "history" : undefined);
  const appReturnLabel = () => t(fromAppHistory() ? "run.backToAppHistory" : "run.backToApp");
  const readScope = createMemo(() => ({ id: runId() }));
  const signalFor = createScopedAbortSignal(readScope, props.signal);
  const readOptions = (scope = readScope()) => {
    const isCurrentSession = currentSessionCheck();
    return {
      signal: signalFor(scope),
      isCurrent: () => !disposed && readScope() === scope && isCurrentSession(),
    };
  };
  const [run, { refetch: refetchRun, mutate: mutateRun }] = createResource<Run, ReturnType<typeof readScope>>(
    readScope,
    async (scope, { refetching }) => {
      const options = readOptions(scope);
      const value = await getRun(scope.id, {
        ...options,
        reuseRecentSharedAuthProbe: !refetching,
      });
      if (!refetching) {
        await preloadInitialReviewChunks(value, options.signal);
        if (options.signal.aborted || !options.isCurrent()) {
          throw (
            options.signal.reason ??
            new DOMException("The operation was aborted", "AbortError")
          );
        }
      }
      return value;
    },
  );
  // Keep the last good Run through a transport failure. A definitive refusal
  // or missing record retires the view and its actions.
  const runLatest = createLastGoodValue(
    run,
    (r) => r.id === runId(),
    (error) => !isRunReadUnavailable(error),
  );
  const [appHistoryReturnModule, setAppHistoryReturnModule] = createSignal<
    AppHistoryReturnModule | undefined
  >(cachedAppHistoryReturnModule);
  let appHistoryReturnPromise: Promise<AppHistoryReturnModule | undefined> | undefined;
  const ensureAppHistoryReturnModule = (): Promise<AppHistoryReturnModule | undefined> => {
    const existing = cachedAppHistoryReturnModule;
    if (existing) {
      if (!disposed && currentSessionCheck()()) setAppHistoryReturnModule(() => existing);
      return Promise.resolve(existing);
    }
    if (appHistoryReturnPromise) return appHistoryReturnPromise;
    const isCurrentSession = currentSessionCheck();
    const pending = loadAppHistoryReturn().then(
      (mod) => {
        if (appHistoryReturnPromise === pending) appHistoryReturnPromise = undefined;
        cachedAppHistoryReturnModule = mod;
        if (!disposed && isCurrentSession()) setAppHistoryReturnModule(() => mod);
        return mod;
      },
      () => {
        if (appHistoryReturnPromise === pending) appHistoryReturnPromise = undefined;
        return undefined;
      },
    );
    appHistoryReturnPromise = pending;
    return pending;
  };
  createEffect(() => {
    if (!readStateKey(routeLocation.state)) return;
    if (appHistoryReturnModule() || offline()) return;
    void ensureAppHistoryReturnModule();
  });
  createEffect(() => {
    if (!isRunReadUnavailable(run.error)) return;
    const state = routeLocation.state;
    const id = runId();
    if (!readStateKey(state)) return;
    const loaded = appHistoryReturnModule();
    if (loaded) {
      loaded.forgetAppHistoryReturn(state, id);
      return;
    }
    if (!offline()) {
      void ensureAppHistoryReturnModule().then((mod) => {
        if (!disposed) mod?.forgetAppHistoryReturn(state, id);
      });
    }
  });
  const historyReturnKey = (state: unknown): string | undefined => readStateKey(state);
  const readAppHistoryReturn = (state: unknown) =>
    readStateKey(state) ? appHistoryReturnModule()?.readAppHistoryReturn(state) : undefined;
  const verifiedAppHistoryReturnKey = (appId: string): string | undefined => {
    if (!fromAppHistory()) return undefined;
    const state = routeLocation.state;
    const key = historyReturnKey(state);
    const origin = readAppHistoryReturn(state);
    if (!key || !origin || origin.runId !== runLatest()?.id ||
      origin.appId !== appId || runLatest()?.capsuleId !== appId) return undefined;
    return key;
  };
  const returnToHistory = (event: MouseEvent, appId: string) => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey ||
      event.metaKey || event.altKey || event.shiftKey) return;
    const key = verifiedAppHistoryReturnKey(appId);
    if (!key) return;
    event.preventDefault();
    navigate(appReturnHref(appId), { state: { takosumiAppHistory: key }, scroll: false });
  };
  const groupReturnPath = () => runGroupReturnHref(runLatest(), routeLocation.search);
  const withRunGroupOrigin = (path: string) => {
    const groupId = groupReturnPath() ? runLatest()?.runGroupId : undefined;
    if (!groupId) return path;
    const query = new URLSearchParams({ from: "run-group", group: groupId });
    const separator = path.includes("?") ? "&" : "?";
    return `${path}${separator}${query}`;
  };
  const [logs, { refetch: refetchLogs }] = createResource<
    { scope: ReturnType<typeof readScope>; logs: RunLogs },
    ReturnType<typeof readScope>
  >(
    readScope,
    async (scope, { refetching }) => {
      try {
        const result = {
          scope,
          logs: await getRunLogs(scope.id, {
            ...readOptions(scope), reuseRecentSharedAuthProbe: !refetching,
          }),
        };
        if (readScope() === scope) setLogPollFailures(0);
        return result;
      } catch (cause) {
        if (readScope() === scope && refetching) {
          setLogPollFailures((count) => count + 1);
        }
        throw cause;
      }
    },
  );
  // Logs are supporting detail. Read .latest in an effect so a slow initial
  // log request never suspends the Run screen itself.
  const [logsSnapshot, setLogsSnapshot] = createSignal<{
    scope: ReturnType<typeof readScope>;
    logs: RunLogs;
  }>();
  createEffect(() => {
    if (logs.error) return;
    const value = logs.latest;
    if (value?.scope === readScope()) setLogsSnapshot(value);
  });
  const logData = () => {
    const value = logsSnapshot();
    return value?.scope === readScope() ? value.logs : undefined;
  };
  // Only a succeeded review can offer deploy. Give each eligible interval its
  // own scope so a previous cost cannot be reused after the Run changes state.
  const costScope = createMemo<{ run: ReturnType<typeof readScope>; type: Run["type"] } | undefined>((previous) => {
    const current = runLatest();
    if (!current || !isDeployApprovalCandidate(current)) return undefined;
    const scope = readScope();
    return previous?.run === scope && previous.type === current.type ? previous : { run: scope, type: current.type };
  });
  // A failed cost read is unavailable and is never treated as free.
  const [cost, { refetch: refetchCost }] = createResource<
    {
      readonly scope: NonNullable<ReturnType<typeof costScope>>;
      readonly read: RunCostRead;
      readonly display?: RunCostDisplayState;
    },
    NonNullable<ReturnType<typeof costScope>>
  >(costScope, async (scope) => {
    const options = readOptions(scope.run);
    const isCurrent = () => options.isCurrent() && costScope() === scope;
    let runCost: typeof import("../../lib/run-cost.ts");
    try {
      runCost = await loadRunCost();
    } catch {
      if (options.signal.aborted || !isCurrent()) {
        throw (
          options.signal.reason ??
          new DOMException("The operation was aborted", "AbortError")
        );
      }
      return {
        scope,
        read: { status: "unavailable" },
        display: { kind: "unavailable" },
      };
    }
    if (options.signal.aborted || !isCurrent()) {
      throw (
        options.signal.reason ??
        new DOMException("The operation was aborted", "AbortError")
      );
    }
    const read = await runCost.readRunCost(() => getRunCostInfo(scope.run.id, {
      ...options, isCurrent,
    }), scope.run.id);
    if (options.signal.aborted || !isCurrent()) {
      throw (
        options.signal.reason ??
        new DOMException("The operation was aborted", "AbortError")
      );
    }
    const state = runCost.runCostDisplayState(read);
    return {
      scope,
      read,
      display: runCost.runCostDisplayHasContent(state) ? state : undefined,
    };
  });
  const costRead = () => {
    const value = settledOrUndefined(cost);
    const scope = costScope();
    return scope && value?.scope === scope ? value.read : undefined;
  };
  const costDisplay = () => {
    const value = settledOrUndefined(cost);
    const scope = costScope();
    return scope && value?.scope === scope ? value.display : undefined;
  };
  const costBlocked = () => {
    const read = costRead();
    return read?.status === "loaded" && read.cost.blocked;
  };
  const canApplyWithCost = () => costRead() !== undefined && !costBlocked();
  const providerConnectionRequest = createMemo(() => {
    const current = runLatest();
    const referencedConnectionIds = providerConnectionIdsFromResolutions(
      current?.providerResolutions,
    );
    const workspaceId =
      referencedConnectionIds.length > 0 ? (current?.workspaceId ?? "") : "";
    // Keep the resource key stable across ordinary Run polling when the
    // referenced ids have not changed. The empty JSON request is deliberately
    // truthy: Solid must invoke the fetcher on an ids -> zero transition so it
    // can abort the previous read, while the helper performs no network reads.
    // JSON preserves exact id boundaries — no provider/name/source inference or
    // delimiter ambiguity.
    return JSON.stringify({
      workspaceId,
      referencedConnectionIds,
    });
  });
  let activeProviderConnectionsController: AbortController | undefined;
  onCleanup(() => {
    activeProviderConnectionsController?.abort();
    activeProviderConnectionsController = undefined;
  });
  const [providerConnectionsForRun, { refetch: refetchProviderConnections }] =
    createResource<readonly ProviderConnection[], string>(
      providerConnectionRequest,
      async (request: string) => {
        activeProviderConnectionsController?.abort();
        const parsed = JSON.parse(request) as {
          readonly workspaceId: string;
          readonly referencedConnectionIds: readonly string[];
        };
        const workspaceId = parsed.workspaceId.trim();
        const referencedIds = new Set(
          parsed.referencedConnectionIds.filter(
            (id): id is string => typeof id === "string" && id.length > 0,
          ),
        );
        if (!workspaceId || referencedIds.size === 0) {
          activeProviderConnectionsController = undefined;
          return EMPTY_PROVIDER_CONNECTIONS;
        }
        const controller = new AbortController();
        activeProviderConnectionsController = controller;
        const scope = readScope();
        const { signal: scopeSignal, isCurrent } = readOptions(scope);
        const signal =
          typeof AbortSignal.any === "function"
            ? AbortSignal.any([scopeSignal, controller.signal])
            : controller.signal;
        const throwIfStale = () => {
          if (signal.aborted || !isCurrent()) {
            throw (
              signal.reason ??
              new DOMException("The operation was aborted", "AbortError")
            );
          }
        };
        try {
          const {
            listProviderConnectionsWithSignal,
            listReleaseOwnedProviderConnectionsWithSignal,
          } = await loadControlApiConnections();
          throwIfStale();
          const releaseOwned =
            await listReleaseOwnedProviderConnectionsWithSignal(
              workspaceId,
              signal,
            );
          throwIfStale();
          const releaseById = new Map<string, ProviderConnection>();
          for (const connection of releaseOwned) {
            if (referencedIds.has(connection.id)) {
              releaseById.set(connection.id, connection);
            }
          }
          if ([...referencedIds].every((id) => releaseById.has(id))) {
            return [...releaseById.values()];
          }
          const workspaceConnections = await listProviderConnectionsWithSignal(
            workspaceId,
            signal,
          );
          throwIfStale();
          const merged = new Map<string, ProviderConnection>();
          for (const connection of workspaceConnections) {
            if (referencedIds.has(connection.id)) {
              merged.set(connection.id, connection);
            }
          }
          for (const connection of releaseById.values()) {
            merged.set(connection.id, connection);
          }
          return [...merged.values()];
        } finally {
          if (activeProviderConnectionsController === controller) {
            activeProviderConnectionsController = undefined;
          }
        }
      },
    );
  // The owning app, for the plain-language summary sentence + back link.
  const capsuleId = createMemo(() => runLatest()?.capsuleId ?? null);
  const completedAppActionId = () => isSucceededApplyRun(runLatest()) ? capsuleId() : undefined;
  const [capsule, { refetch: refetchCapsule }] = createResource(
    () => {
      const id = capsuleId();
      return id ? { id, scope: readScope() } : null;
    },
    async ({ id, scope }) => {
      const options = readOptions(scope);
      const timeoutSignal = AbortSignal.timeout(REVIEW_STATE_READ_TIMEOUT_MS);
      const signal = typeof AbortSignal.any === "function"
        ? AbortSignal.any([options.signal, timeoutSignal])
        : timeoutSignal;
      return {
        scope,
        value: await getCapsule(id, {
          ...options,
          // A Plan also uses this read to check the base state before approval.
          reuseRecentSharedAuthProbe: isSucceededApplyRun(runLatest()),
          cache: "no-store",
          signal,
        }),
      };
    },
  );
  const capsuleLatest = () => {
    const current = settledOrUndefined(capsule);
    return current?.scope === readScope() && current.value.id === capsuleId() ? current.value : undefined;
  };
  const reviewState = (r: Run): "ready" | "checking" | "unavailable" | "changed" => {
    const guard = r.applyExpected;
    if (r.type !== "plan" || !r.capsuleId || guard?.planId !== r.id ||
      guard.capsuleId !== r.capsuleId || guard.currentStateVersionId === undefined) return "ready";
    if (capsule.loading) return "checking";
    const current = capsuleLatest();
    if (!current || !r.workspaceId || current.workspaceId !== r.workspaceId) return "unavailable";
    return (current.currentStateVersionId ?? null) === guard.currentStateVersionId ? "ready" : "changed";
  };
  const canApproveCurrentRun = (r: Run | undefined): boolean =>
    r !== undefined && canApproveRun(r) && reviewState(r) === "ready";
  const appName = () => {
    const app = capsuleLatest();
    if (!app || app.workspaceId !== runLatest()?.workspaceId) return undefined;
    const name = app.displayName?.[locale()];
    return typeof name === "string" && name.trim() ? name : app.name;
  };
  const canRestartFailedInitialPlan = createMemo(() => {
    const r = runLatest();
    const currentCapsule = capsuleLatest();
    return Boolean(
      r &&
        currentCapsule &&
        r.type === "plan" &&
        isTerminalRunStatus(r.status) &&
        r.status !== "succeeded" &&
        currentCapsule.id === r.capsuleId &&
        currentCapsule.currentStateGeneration === 0 &&
        !currentCapsule.currentStateVersionId &&
        currentCapsule.sourceId,
    );
  });
  const failedPlanNeedsCapsuleRetry = createMemo(() => {
    const r = runLatest();
    return Boolean(
      r &&
        r.capsuleId &&
        r.type === "plan" &&
        isTerminalRunStatus(r.status) &&
        r.status !== "succeeded" &&
        !runApplyRequiresRecovery(r) &&
        Boolean(capsule.error) &&
        capsuleLatest()?.id !== r.capsuleId,
    );
  });
  const ordinaryRetryAllowed = createMemo(() => {
    const r = runLatest();
    if (runApplyRequiresRecovery(r)) return false;
    if (
      !r ||
      r.type !== "plan" ||
      !isTerminalRunStatus(r.status) ||
      r.status === "succeeded"
    ) {
      return true;
    }
    // Retrying the same reviewed source and explicitly restarting from latest
    // source are separate choices. A runner/credential repair does not require
    // abandoning the retained first install. Wait for its authoritative read.
    if (capsule.error) return false;
    if (capsuleLatest()?.id !== r.capsuleId) return false;
    return Boolean(
      initialPlanRetryReport(r, capsuleLatest()) ||
        ((r.baseStateGeneration ?? 0) > 0 &&
          (capsuleLatest()?.currentStateGeneration ?? 0) > 0),
    );
  });
  const [completedLaunchState, setCompletedLaunchState] = createSignal<
    CompletedLaunchState | undefined
  >(undefined, {
    equals: (prev, next) =>
      prev === next ||
      (prev !== undefined &&
        next !== undefined &&
        prev.readiness === next.readiness &&
        prev.launchUrl === next.launchUrl &&
        prev.launchNotice === next.launchNotice &&
        prev.reloadingLaunchSurfaces === next.reloadingLaunchSurfaces &&
        prev.retryReadiness === next.retryReadiness &&
        prev.reloadLaunchSurfaces === next.reloadLaunchSurfaces),
  });
  const [completedLaunchError, setCompletedLaunchError] = createSignal<unknown>();
  const [completedLaunchRetry, setCompletedLaunchRetry] = createSignal<
    (() => void) | undefined
  >();
  const completedRunReadiness = (): StateVersionReadiness | "historical" => {
    if (completedLaunchError()) return "unavailable";
    return completedLaunchState()?.readiness ?? "settling";
  };
  const retryCompletedRunReadiness = () =>
    completedLaunchError()
      ? completedLaunchRetry()?.()
      : completedLaunchState()?.retryReadiness();
  const completedRunLaunchUrl = () => completedLaunchState()?.launchUrl;
  const completedRunLaunchNotice = () => Boolean(completedLaunchState()?.launchNotice);
  const reloadingLaunchSurfaces = () =>
    Boolean(completedLaunchState()?.reloadingLaunchSurfaces);
  const reloadCompletedRunUiSurfaces = () =>
    completedLaunchState()?.reloadLaunchSurfaces();

  const clearWorkspaceProjectionCaches = (
    workspaceId: string | undefined,
  ): void => {
    if (!workspaceId) return;
    clearLoadedCapsuleListCache(workspaceId);
    clearLoadedInstallConfigListCache(workspaceId);
  };

  createEffect(() => {
    const r = runLatest();
    const titleKey =
      r?.type === "apply" || r?.type === "destroy_apply"
        ? "run.title.apply"
        : r?.type === "destroy_plan"
          ? "run.title.destroy"
          : r?.type === "plan"
            ? "run.title.plan"
            : "run.title.other";
    const baseTitle = t(titleKey as Parameters<typeof t>[0]);
    const name = appName();
    const status = r ? runStatusLabel(r.status) : undefined;
    const parts = [name, baseTitle, status].filter(Boolean);
    setDocumentTitle(parts.length > 0 ? parts.join(" · ") : baseTitle);
  });

  const [lastLauncherCacheClearKey, setLastLauncherCacheClearKey] =
    createSignal<string | undefined>();
  createEffect(() => {
    const r = runLatest();
    if (!r || !isTerminalRunStatus(r.status)) return;
    if (r.type !== "apply" && r.type !== "destroy_apply") {
      return;
    }
    const key = `${r.id}:${r.status}:${r.workspaceId}`;
    if (lastLauncherCacheClearKey() === key) return;
    setLastLauncherCacheClearKey(key);
    clearWorkspaceProjectionCaches(r.workspaceId);
  });

  const [sseActive, setSseActive] = createSignal(false);
  const { pageVisible, online: runOnline, retry: retryObservedRun } = observeRun({
    readScope,
    readOptions,
    run,
    runLatest,
    mutateRun,
    refetchRun,
    refetchLogs,
    onSseActive: setSseActive,
  });

  const retryRefreshRun = async (trigger?: HTMLElement): Promise<void> => {
    setLogPollFailures(0);
    try {
      await retryObservedRun();
    } catch {
      // Rendered via run.error notice.
    } finally {
      if (!disposed) {
        restoreRunActionFocus(trigger, [
          () => summaryHeadingRef,
          () => approveButtonRef,
          () => deployButtonRef,
          () => destructiveConfirmButtonRef,
          () => retryPlanButtonRef,
        ]);
      }
    }
  };

  const restoreLogsRetryFocus = (trigger?: HTMLElement): void => {
    if (disposed) return;
    restoreRunActionFocus(trigger, [
      () => diagnosticsSummaryRef,
      () => summaryHeadingRef,
    ]);
  };

  const retryLogs = async (trigger?: HTMLElement): Promise<void> => {
    setLogPollFailures(0);
    try {
      await refetchLogs();
    } catch {
      // Rendered via logs.error alert.
    } finally {
      restoreLogsRetryFocus(trigger);
    }
  };

  if (typeof window !== "undefined") {
    const onOnline = () => {
      setLogPollFailures(0);
    };
    window.addEventListener("online", onOnline);
    onCleanup(() => window.removeEventListener("online", onOnline));
  }
  if (typeof document !== "undefined") {
    let wasHidden = document.visibilityState === "hidden";
    const onVisibilityReturn = () => {
      const hidden = document.visibilityState === "hidden";
      if (wasHidden && !hidden) setLogPollFailures(0);
      wasHidden = hidden;
    };
    document.addEventListener("visibilitychange", onVisibilityReturn);
    onCleanup(() =>
      document.removeEventListener("visibilitychange", onVisibilityReturn),
    );
  }

  // Stream live OpenTofu progress lines while the Run is actively executing
  // and SSE holds the status channel open without status transitions (when
  // SSE is inactive, observeRun's fallback poll already refreshes logs).
  createEffect(() => {
    void logs.state;
    const current = runLatest();
    if (!current || current.status !== "running" || !pageVisible() || !sseActive()) return;
    if (offline() || (typeof navigator !== "undefined" && navigator.onLine === false)) return;
    if (logs.loading) return;
    const failures = logPollFailures();
    if (failures >= MAX_LIVE_LOGS_POLL_FAILURES) return;
    const delay = Math.min(LIVE_LOGS_POLL_MS * 2 ** failures, LIVE_LOGS_POLL_MAX_MS);
    const timer = setTimeout(() => {
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      if (!logs.loading) void refetchLogs();
    }, delay);
    onCleanup(() => clearTimeout(timer));
  });

  const changes = createMemo(() =>
    changesFromLogs(logData()?.auditEvents ?? []),
  );
  const changesByAction = createMemo(() => {
    const grouped: Record<"create" | "update" | "delete", ReturnType<typeof changes>[number][]> = {
      create: [],
      update: [],
      delete: [],
    };
    for (const item of changes()) grouped[item.action].push(item);
    return grouped;
  });
  const planResources = createMemo(() => runLatest()?.planResources ?? []);
  const changeCounts = createMemo(() =>
    changeCountsForRun(runLatest(), logData()?.auditEvents ?? []),
  );
  // `run.summary` is optional on the wire — when the backend recorded neither
  // a summary nor log-parsable change items, changeCounts() defaults to zero.
  // Keep the last recorded counts on a transient read failure. Approval still
  // requires a current read.
  const changeCountsRecorded = createMemo(() =>
    changeCountsKnownForRun(runLatest(), logData()?.auditEvents ?? []),
  );
  const changeCountsKnown = () => !run.error && changeCountsRecorded();
  // A destroy plan that reports 削除0 is not a recorded fact — a removal
  // deletes resources by definition, so the backend simply did not record the
  // counts. Treat all-zero destroy counts as UNKNOWN so the honest 記録なし
  // shows instead of contradicting the destructive warning with 作成0/変更0/削除0.
  const changeCountsTrustworthy = createMemo(() => {
    if (!changeCountsRecorded()) return false;
    const r = runLatest();
    if (
      (r?.type === "destroy_plan" || r?.type === "destroy_apply") &&
      changeCounts().delete === 0
    ) {
      return false;
    }
    return true;
  });
  const providerConnectionsById = createMemo(
    () =>
      // `.error` first: reading an errored resource throws, which would take the
      // whole run view (and, via the root boundary, the shell) down. A failed
      // connection list degrades to no name resolution, not a crash; the
      // explicit retry notice below keeps the failure visible.
      new Map(
        (providerConnectionsForRun.error
          ? []
          : (readyOrUndefined(providerConnectionsForRun) ?? [])
        ).map((connection) => [connection.id, connection]),
      ),
  );
  const providerRows = createMemo(() =>
    providerResolutionRows(runLatest(), providerConnectionsById()),
  );
  const providerRowsNeedingAttention = createMemo(() =>
    providerRows().filter(providerResolutionNeedsAttention),
  );
  const diagnosticRows = createMemo(() => logData()?.diagnostics ?? []);
  const connectionVerificationRequired = createMemo(() => {
    const r = runLatest();
    return r ? accessIssueForRun(r, diagnosticRows()) !== undefined : false;
  });
  const runAccessIssue = createMemo(() => {
    const r = runLatest();
    return r ? accessIssueForRun(r, diagnosticRows()) : undefined;
  });
  const showDiagnosticsPanel = createMemo(
    () =>
      connectionVerificationRequired() ||
      diagnosticRows().length > 0 ||
      Boolean(logs.error) ||
      (logs.loading && runLatest()?.status === "failed"),
  );

  const [applied, setApplied] = createSignal(false);
  const [needsConfirm, setNeedsConfirm] = createSignal(false);
  const [stalePlanId, setStalePlanId] = createSignal<string>();
  const [changesDetailsOpen, setChangesDetailsOpen] = createSignal(false);
  const [diagnosticsDetailsEl, setDiagnosticsDetailsEl] = createSignal<HTMLDetailsElement>();
  const [diagnosticsOpen, setDiagnosticsOpen] = createSignal(false);
  let diagnosticsAutoOpened = false;
  let appliedDiagnosticsAutoOpenEl: HTMLDetailsElement | undefined;
  const [expertDetailsOpen, setExpertDetailsOpen] = createSignal(false);
  const [providerAttentionOpen, setProviderAttentionOpen] = createSignal(false);
  createEffect(() => {
    const current = runLatest();
    if (!current || diagnosticRows().length === 0) return;
    if (!diagnosticsAutoOpened && (current.status === "failed" || current.status === "running")) {
      diagnosticsAutoOpened = true;
      setDiagnosticsOpen(true);
    }
    const el = diagnosticsDetailsEl();
    if (el && diagnosticsAutoOpened && appliedDiagnosticsAutoOpenEl !== el) {
      appliedDiagnosticsAutoOpenEl = el;
      el.open = true;
    }
  });
  const stalePlan = () => runId() === stalePlanId();
  const unconfirmedApply = () => decisionActions()?.unconfirmedApply();
  const checkingApply = () => Boolean(decisionActions()?.checkingApply());
  function ownsApply({ plan, epoch }: ApplyAttempt): boolean {
    const current = runLatest();
    return !disposed && epoch === runEpoch && runId() === plan.id &&
      current?.id === plan.id && current.capsuleId === plan.capsuleId &&
      current.workspaceId === plan.workspaceId && current.type === plan.type;
  }
  const leavingReview = new DOMException("The Run review is navigating away.", "AbortError");
  const guardRunDispatch = () => {
    // Dispatch runs after authentication. A write that was sent can still
    // settle while the router waits for the destination.
    if (isRouting()) throw leavingReview;
  };
  const heldUninstallApp = (r: Run | undefined): string | undefined =>
    r?.type === "destroy_plan" && isUninstallReviewHeld([
      props.session.subject,
      props.session.primaryAccountId ?? props.session.subject,
      r.workspaceId,
      r.capsuleId,
      r.id,
    ]) ? r.capsuleId : undefined;

  const [retryingSummary, setRetryingSummary] = createSignal<(() => unknown) | undefined>();
  let summaryRetryToken = 0;
  const runSummaryRetry = async (
    retry: () => unknown,
    trigger?: HTMLElement,
  ): Promise<void> => {
    if (retryingSummary()) return;
    const token = ++summaryRetryToken;
    setRetryingSummary(() => retry);
    try {
      await retry();
    } catch {
      // Rendered via summary() / resource error state.
    } finally {
      if (!disposed && summaryRetryToken === token) {
        setRetryingSummary(undefined);
        restoreRunActionFocus(trigger, [
          () => deployButtonRef,
          () => destructiveConfirmButtonRef,
          () => summaryHeadingRef,
        ]);
      }
    }
  };
  const retryCost = async (trigger?: HTMLElement): Promise<void> => {
    try {
      await refetchCost();
    } catch {
      // Rendered via costDisplay() / unavailable state.
    } finally {
      if (!disposed) {
        restoreRunActionFocus(trigger, [
          () => deployButtonRef,
          () => destructiveConfirmButtonRef,
          () => summaryHeadingRef,
        ]);
      }
    }
  };

  // Whether this plan's deploy approval is still OPEN is not a run-local
  // fact: an apply / destroy_apply explicitly linked by planRunId consumes it
  // (the run history's semantics, shared via lib/run-approval.ts). Read the
  // exact Apply history whenever this run could await a
  // deploy — an already-applied plan opened from history must not present
  // 承認待ち + an active デプロイを実行 CTA again.
  const [siblingRuns, { refetch: refetchSiblingRuns }] = createResource(
    () => {
      if (run.error) return null;
      const r = runLatest();
      if (!r?.capsuleId || !isDeployApprovalCandidate(r)) return null;
      // Recheck the approval ledger for every fresh review, including a return to the tab.
      return [r.capsuleId, r.id, r.workspaceId, r.type, readScope()] as const;
    },
    ([capsuleId, id, workspaceId, type, scope]) =>
      listPlanApplyRunsWithDeadline({ capsuleId, id, workspaceId, type }, readOptions(scope)),
  );
  const isDeployableRun = (r: Run): boolean => {
    if (!isDeployApprovalCandidate(r) || applied() || unconfirmedApply() || stalePlan() || heldUninstallApp(r)) return false;
    if (reviewState(r) !== "ready") return false;
    // A failed or unfinished history read cannot prove approval is still open.
    if (siblingRuns.error || siblingRuns.loading) return false;
    const siblings = siblingRuns.latest;
    // Still loading: stay conservative — don't claim an open approval yet.
    if (siblings === undefined) return false;
    return awaitsDeployApproval(r, siblings);
  };
  // True once the sibling ledger POSITIVELY shows this plan's approval was
  // consumed by an explicitly linked apply attempt (never true while the
  // ledger read is still loading or failed) — drives the settled "already
  // deployed" summary line instead of a contradictory "ready to deploy" with
  // no button.
  const deployApprovalConsumed = (r: Run): boolean => {
    if (!isDeployApprovalCandidate(r) || applied()) return false;
    if (siblingRuns.error || siblingRuns.loading) return false;
    const siblings = siblingRuns.latest;
    if (siblings === undefined) return false;
    return !awaitsDeployApproval(r, siblings);
  };
  const applyRunHref = (id: string): string => {
    const path = `/runs/${encodeURIComponent(id)}`;
    const handoff = appHandoff();
    const withHandoff =
      (handoff ? appHandoffModule()?.appendAppHandoff(path, handoff) : undefined) ??
      path;
    return withRunGroupOrigin(withAppHistoryOrigin(withHandoff));
  };
  const linkedApplyHref = (plan: Run): string | undefined => {
    if (!deployApprovalConsumed(plan) || unconfirmedApply()) return;
    const siblings = readyOrUndefined(siblingRuns);
    const linked = siblings?.length === 1 ? siblings[0] : undefined;
    if (!linked || !matchesReviewedApplyRun(plan, linked) || !/^[A-Za-z0-9_-]+$/u.test(linked.id)) return;
    return applyRunHref(linked.id);
  };
  // The sibling ledger or the reviewed base state is still being checked:
  // isDeployableRun stays conservatively false until it resolves, so the deploy
  // button is withheld — don't show a "ready to deploy" line during this
  // window (a settled 確認中 progress line instead of ready-copy-with-no-button).
  const deployApprovalResolving = (r: Run): boolean =>
    Boolean(r.capsuleId) &&
    isDeployApprovalCandidate(r) &&
    !applied() &&
    !siblingRuns.error &&
    (siblingRuns.loading || siblingRuns.latest === undefined || reviewState(r) === "checking");
  // A succeeded review run whose policy did NOT pass: it never becomes
  // deployable, so it must still offer a way forward (re-plan) instead of
  // dead-ending on the "blocked" line.
  const isPolicyBlockedReview = (r: Run): boolean =>
    isReviewRun(r) && r.status === "succeeded" && r.policyStatus !== "pass";
  // Header badge status: a succeeded review run still awaiting its deploy is
  // already approved/passed — the remaining step is EXECUTION, so present
  // 実行待ち (ready to run), not 承認待ち (which reads as "still needs approval"
  // and mislabels the destructive-execute stage). Reuses the deploy-CTA
  // condition so the list and detail can never disagree.
  const displayStatus = (r: Run): Run["status"] | "ready_to_deploy" =>
    isDeployableRun(r) ? "ready_to_deploy" : r.status;
  // Deploy/destructive CTAs read the change counts; before the logs land those
  // counts are an all-zero fallback, so requiresDestructiveConfirmation would
  // briefly flip the plain "デプロイ" button to the destructive gate. Hold both
  // as a skeleton until the counts are trustworthy (backend summary, or the
  // log fetch has settled).
  const deployCtaReady = (r: Run): boolean =>
    runHasChangeSummary(r) || !logs.loading;
  // Fail-closed: when the counts are unknowable (no backend summary, nothing
  // parsed from the logs) a plan with deletes would read as 0 — require the
  // explicit destructive confirmation instead of silently applying.
  const requiresDestructiveConfirmation = (r: Run): boolean =>
    isDeployableRun(r) &&
    (needsConfirm() ||
      r.type === "destroy_plan" ||
      r.requiresApproval === true ||
      changeCounts().delete > 0 ||
      !changeCountsKnown());

  const finishApply = async (applyRun: Run, attempt: ApplyAttempt) => {
    if (!ownsApply(attempt)) return;
    applyRecovery.clearUnconfirmed();
    setNeedsConfirm(false);
    setApplied(true);
    clearWorkspaceProjectionCaches(attempt.plan.workspaceId);
    if (isRouting()) return;
    const applyRunId = applyRun.id;
    if (typeof applyRunId === "string" && applyRunId && applyRunId !== attempt.plan.id) {
      if (hasHandoffSearch() && !appHandoffModule()) {
        await ensureAppHandoffModule();
        if (!ownsApply(attempt) || isRouting()) return;
      }
      navigate(applyRunHref(applyRunId));
      return;
    }
    await Promise.all([refetchRun(), refetchLogs()]);
  };

  const { confirm } = useConfirmDialog();
  const [decisionConfirmation, setDecisionConfirmation] = createSignal<{
    readonly controller: AbortController;
    readonly isCurrent: () => boolean;
  }>();
  createEffect(() => {
    const pending = decisionConfirmation();
    if (pending && !pending.isCurrent()) pending.controller.abort();
  });
  onCleanup(() => {
    decisionConfirmation()?.controller.abort();
  });

  const ensureDecisionActions = (options?: {
    readonly surfaceError?: boolean;
  }): Promise<RunDecisionActions | undefined> => {
    const existing = decisionActions();
    if (existing) {
      surfaceDecisionLoadError = false;
      if (options?.surfaceError) setDecisionLoadError(null);
      return Promise.resolve(existing);
    }
    if (options?.surfaceError) {
      surfaceDecisionLoadError = true;
      setDecisionLoadError(null);
    }
    if (decisionActionsPromise) {
      return decisionActionsPromise;
    }
    const isCurrentSession = currentSessionCheck();
    const pending = loadRunDecisionActions().then(
      (mod) => {
        if (decisionActionsPromise === pending) {
          decisionActionsPromise = undefined;
          surfaceDecisionLoadError = false;
        }
        if (disposed || !isCurrentSession()) return undefined;
        const deps = {
          session: () => props.session,
          runId,
          runEpoch: () => runEpoch,
          runLatest,
          runError: () => run.error,
          runLoading: () => run.loading,
          mutateRun,
          refetchRun,
          refetchLogs,
          readOptions,
          isRouting,
          ownsApply,
          guardRunDispatch,
          leavingReview,
          canApproveCurrentRun,
          heldUninstallApp,
          reviewState,
          canApplyWithCost,
          stalePlan,
          requiresDestructiveConfirmation,
          setNeedsConfirm,
          setStalePlanId,
          finishApply,
          confirm,
          clearWorkspaceProjectionCaches,
          hasHandoffSearch,
          appHandoffModule,
          ensureAppHandoffModule,
          appHandoff,
          withAppHistoryOrigin,
          navigate,
        };
        const created = owner
          ? runWithOwner(owner, () => mod.createRunDecisionActions(deps))
          : mod.createRunDecisionActions(deps);
        if (!created) return undefined;
        setDecisionActions(created);
        setDecisionLoadError(null);
        return created;
      },
      (cause) => {
        const shouldSurface = surfaceDecisionLoadError;
        if (decisionActionsPromise === pending) {
          decisionActionsPromise = undefined;
          surfaceDecisionLoadError = false;
        }
        if (!disposed && isCurrentSession() && shouldSurface) {
          setDecisionLoadError(chunkLoadErrorMessage(cause, t) ?? t("error.generic"));
        }
        return undefined;
      },
    );
    decisionActionsPromise = pending;
    return pending;
  };

  const runDecisionAction = async <Result,>(
    key: DecisionActionKey,
    invoke: (actions: RunDecisionActions) => Promise<Result>,
  ): Promise<Result | undefined> => {
    const existing = decisionActions();
    if (existing) {
      setDecisionLoadError(null);
      return await invoke(existing);
    }
    if (loadingDecisionAction()) return undefined;
    const epoch = runEpoch;
    const isCurrentSession = currentSessionCheck();
    setLoadingDecisionAction(key);
    let loaded: RunDecisionActions | undefined;
    try {
      loaded = await ensureDecisionActions({ surfaceError: true });
    } finally {
      if (!disposed && epoch === runEpoch && loadingDecisionAction() === key) {
        setLoadingDecisionAction(undefined);
      }
    }
    if (
      !loaded ||
      disposed ||
      epoch !== runEpoch ||
      !isCurrentSession() ||
      isRouting()
    ) {
      return undefined;
    }
    return await invoke(loaded);
  };

  const approve = {
    busy: () => loadingDecisionAction() === "approve" || Boolean(decisionActions()?.approve.busy()),
    error: () => decisionActions()?.approve.error() ?? null,
    run: (attempt: ApplyAttempt) => runDecisionAction("approve", (actions) => actions.approve.run(attempt)),
  };
  const cancel = {
    busy: () => loadingDecisionAction() === "cancel" || Boolean(decisionActions()?.cancel.busy()),
    error: () => decisionActions()?.cancel.error() ?? null,
    run: (attempt: ApplyAttempt) => runDecisionAction("cancel", (actions) => actions.cancel.run(attempt)),
  };
  const recheckApply = {
    busy: () => loadingDecisionAction() === "recheckApply" || Boolean(decisionActions()?.recheckApply.busy()),
    run: () => runDecisionAction("recheckApply", (actions) => actions.recheckApply.run()),
  };
  const deploy = {
    busy: () => loadingDecisionAction() === "deploy" || Boolean(decisionActions()?.deploy.busy()),
    error: () => decisionActions()?.deploy.error() ?? null,
    run: (confirmedReview?: boolean) => runDecisionAction("deploy", (actions) => actions.deploy.run(confirmedReview)),
  };
  const restartFailedInitialPlan = {
    busy: () =>
      loadingDecisionAction() === "restartFailedInitialPlan" ||
      Boolean(decisionActions()?.restartFailedInitialPlan.busy()),
    error: () => decisionActions()?.restartFailedInitialPlan.error() ?? null,
    run: () =>
      runDecisionAction("restartFailedInitialPlan", (actions) => actions.restartFailedInitialPlan.run()),
  };
  const retryPlan = {
    busy: () => loadingDecisionAction() === "retryPlan" || Boolean(decisionActions()?.retryPlan.busy()),
    error: () => decisionActions()?.retryPlan.error() ?? null,
    run: () => runDecisionAction("retryPlan", (actions) => actions.retryPlan.run()),
  };

  // Reset per-run UI state when the same component navigates to another Run.
  let lastRunId = runId();
  createEffect(() => {
    const id = runId();
    if (id === lastRunId) return;
    lastRunId = id;
    runEpoch += 1;
    setCompletedLaunchState(undefined);
    setCompletedLaunchError(undefined);
    setCompletedLaunchRetry(undefined);
    decisionConfirmation()?.controller.abort();
    setDecisionConfirmation(undefined);
    surfaceDecisionLoadError = false;
    setDecisionLoadError(null);
    setLoadingDecisionAction(undefined);
    decisionActions()?.reset();
    setApplied(false);
    setNeedsConfirm(false);
    setStalePlanId(undefined);
    setChangesDetailsOpen(false);
    diagnosticsAutoOpened = false;
    appliedDiagnosticsAutoOpenEl = undefined;
    setDiagnosticsOpen(false);
    setExpertDetailsOpen(false);
    setProviderAttentionOpen(false);
    setLogPollFailures(0);
    summaryRetryToken += 1;
    setRetryingSummary(undefined);
  });

  const confirmApprove = async (): Promise<void> => {
    const r = runLatest();
    if (isRouting() || !r || !canApproveCurrentRun(r) || approve.busy() || heldUninstallApp(r)) return;
    if (cancel.busy()) return;
    const trigger = approveButtonRef;
    const attempt = { plan: r, epoch: runEpoch };
    if (!ownsApply(attempt)) return;
    if (r.type !== "destroy_plan") {
      await approve.run(attempt);
      if (!disposed) {
        restoreRunActionFocus(trigger, [
          () => deployButtonRef,
          () => destructiveConfirmButtonRef,
          () => summaryHeadingRef,
        ]);
      }
      return;
    }
    const name = appName();
    const pending = {
      controller: new AbortController(),
      isCurrent: () =>
        !isRouting() &&
        ownsApply(attempt) &&
        canApproveCurrentRun(runLatest()) &&
        !cancel.busy() &&
        !heldUninstallApp(r),
    };
    setDecisionConfirmation(pending);
    const ok = await confirm({
      title: t("run.approveConfirm.destroyTitle"),
      message: name
        ? t("run.approveConfirm.destroyMessage", { name })
        : t("run.approveConfirm.destroyMessageGeneric"),
      confirmText: t("run.approve"),
      cancelText: t("common.cancel"),
      danger: true,
      signal: pending.controller.signal,
    });
    if (decisionConfirmation() === pending) setDecisionConfirmation(undefined);
    if (!ok || !ownsApply(attempt) || !canApproveCurrentRun(runLatest()) || approve.busy() || heldUninstallApp(r)) return;
    if (cancel.busy()) return;
    await approve.run(attempt);
    if (!disposed) {
      restoreRunActionFocus(trigger, [
        () => deployButtonRef,
        () => destructiveConfirmButtonRef,
        () => summaryHeadingRef,
      ]);
    }
  };
  const confirmCancel = async (): Promise<void> => {
    const r = runLatest();
    if (isRouting() || !r || !canCancelRun(r) || cancel.busy() || approve.busy()) return;
    const trigger = cancelButtonRef;
    const attempt = { plan: r, epoch: runEpoch };
    if (!ownsApply(attempt)) return;
    const operation = operationLabel(r?.type);
    const name = appName();
    const pending = {
      controller: new AbortController(),
      isCurrent: () => {
        const current = runLatest();
        return !isRouting() && ownsApply(attempt) && current !== undefined && canCancelRun(current) && !approve.busy();
      },
    };
    setDecisionConfirmation(pending);
    const ok = await confirm({
      title: t("run.cancelConfirm.title"),
      message: name
        ? t("run.cancelConfirm.message", { name, operation })
        : t("run.cancelConfirm.messageGeneric", { operation }),
      confirmText: t("run.cancelConfirm.cta"),
      cancelText: t("run.cancelConfirm.keep"),
      danger: true,
      signal: pending.controller.signal,
    });
    if (decisionConfirmation() === pending) setDecisionConfirmation(undefined);
    const current = runLatest();
    if (!ok || !ownsApply(attempt) || !current || !canCancelRun(current) || cancel.busy() || approve.busy()) return;
    await cancel.run(attempt);
    if (!disposed) {
      restoreRunActionFocus(trigger, [
        () => retryPlanButtonRef,
        () => summaryHeadingRef,
      ]);
    }
  };
  // Only the states the run API's cancel route actually accepts: a `running`
  // apply (or plan) is not stoppable, and offering the control there answered
  // 409 on every click. The rule lives in lib/run-cancel.ts so it stays
  // mirrored with `#cancelRun`.
  const cancellable = () => {
    const r = runLatest();
    return r !== undefined && canCancelRun(r);
  };

  const appConnectHref = () => {
    const handoff = appHandoff();
    return handoff
      ? appHandoffModule()?.createAppHandoffConnectHref(
          handoff,
          completedRunLaunchUrl(),
          {
            runId: runLatest()?.id,
            capsuleId: runLatest()?.capsuleId,
          },
        )
      : undefined;
  };

  // --- summary layer ---------------------------------------------------------

  type SummaryKind = "progress" | "action" | "ok" | "danger" | "error" | "history";
  interface Summary {
    readonly kind: SummaryKind;
    readonly text: string;
    readonly sub?: string;
    readonly retry?: () => unknown;
  }

  const summary = createMemo(
    (): Summary | null => {
    const r = runLatest();
    if (!r) return null;
    if (r.type === "restore" && r.status === "waiting_approval") {
      return { kind: "history", text: t("run.summary.restoreApprovalRetired") };
    }
    // Terminal, non-failure statuses: render a settled line (no spinner). A
    // cancelled/expired run has stopped polling, so a "progress" fallback would
    // spin forever and contradict the terminal badge in the header.
    if (r.status === "cancelled") {
      return { kind: "danger", text: t("run.summary.cancelled") };
    }
    if (r.status === "expired") {
      return {
        kind: "error",
        text: t("run.summary.expired"),
        sub: t("run.summary.expiredHint"),
      };
    }
    if (r.type === "state_recovery" && r.status === "succeeded") {
      return {
        kind: "action",
        text: t("run.summary.stateRecoverySucceeded"),
        sub: t("run.summary.stateRecoverySucceededHint"),
      };
    }
    const name = appName();
    if (r.type === "apply" || r.type === "destroy_apply") {
      const isRemoval = r.type === "destroy_apply";
      if (r.status === "queued" || r.status === "running") {
        return {
          kind: "progress",
          text: t(isRemoval ? "run.summary.removing" : "run.summary.applying"),
        };
      }
      if (r.status === "succeeded") {
        if (r.type === "apply") {
          const readiness = completedRunReadiness();
          if (readiness === "historical") {
            return { kind: "history", text: t("run.summary.applySucceeded"), sub: t("run.summary.historicalApply") };
          }
          if (readiness === "settling") {
            return { kind: "progress", text: t("run.summary.finishing") };
          }
          if (readiness === "activation_pending") {
            return {
              kind: "progress",
              text: t("run.summary.activationPending"),
            };
          }
          if (readiness === "activation_failed") {
            return {
              kind: "error",
              text: t("run.summary.activationFailed"),
              sub: t("app.surfaces.activationFailed"),
            };
          }
          if (readiness === "unavailable") {
            return {
              kind: "error",
              text: t("run.summary.readinessUnavailable"),
              sub: t("run.summary.readinessUnavailableHint"),
              retry: retryCompletedRunReadiness,
            };
          }
        }
        return {
          kind: "ok",
          text: t(
            isRemoval ? "run.summary.removed" : "run.summary.applySucceeded",
          ),
        };
      }
      if (r.status === "failed") {
        const accessIssue = accessIssueForRun(r, diagnosticRows());
        if (accessIssue) {
          const accessSummary = accessIssueSummary(accessIssue);
          return {
            kind: "action",
            text: accessSummary.text,
            sub: accessSummary.sub,
          };
        }
        return {
          kind: "error",
          text: t("run.summary.failed", { operation: operationLabel(r.type) }),
          sub: runFailureHint(r.errorCode, diagnosticRows()),
        };
      }
      return {
        kind: "progress",
        text: t("run.summary.fallback", { status: runStatusLabel(r.status) }),
      };
    }
    if (isReviewRun(r)) {
      // The Apply alert replaces the ready-to-deploy summary for this review.
      if (stalePlan()) return null;
      if (unconfirmedApply()) {
        return { kind: "progress", text: t("run.applyUnconfirmed") };
      }
      if (applied()) {
        return { kind: "ok", text: t("run.summary.applied") };
      }
      switch (r.status) {
        case "queued":
          return { kind: "progress", text: t("run.summary.queued") };
        case "running":
          return { kind: "progress", text: t("run.summary.planning") };
        case "waiting_approval": {
          const state = reviewState(r);
          if (state === "checking") return { kind: "progress", text: t("run.summary.checkingDeploy") };
          if (state === "changed") return { kind: "action", text: t("controlError.stateGenerationMismatch") };
          if (state === "unavailable") {
            return { kind: "error", text: t("run.summary.approvalUnavailable"), retry: refetchCapsule };
          }
          return { kind: "action", text: t("run.summary.waitingApproval") };
        }
        case "succeeded": {
          if (r.policyStatus !== "pass") {
            // Not a dead end: the re-plan action renders alongside (see
            // isPolicyBlockedReview) and this hint points at the next step.
            return {
              kind: "danger",
              text: t("run.summary.blocked"),
              sub: t("run.summary.blockedHint"),
            };
          }
          // The sibling ledger says a later apply already consumed this
          // plan's approval (e.g. opened from history) — settle the summary
          // instead of claiming the deploy is still waiting to be run.
          if (siblingRuns.error) {
            return { kind: "error", text: t("run.summary.approvalUnavailable"), retry: refetchSiblingRuns };
          }
          if (deployApprovalConsumed(r)) {
            return {
              kind: "ok",
              text: t("run.summary.alreadyApplied"),
              sub: linkedApplyHref(r) ? undefined : t("run.summary.checkExecutionHistory"),
            };
          }
          // Ledger still loading: the deploy button is withheld, so show a
          // neutral 確認中 line instead of "ready to deploy" copy with no button.
          if (deployApprovalResolving(r)) {
            return { kind: "progress", text: t("run.summary.checkingDeploy") };
          }
          const state = reviewState(r);
          if (state === "changed") {
            return { kind: "action", text: t("controlError.stateGenerationMismatch") };
          }
          if (state === "unavailable") {
            return { kind: "error", text: t("run.summary.approvalUnavailable"), retry: refetchCapsule };
          }
          // Only show the create/update/delete sub when the counts are a
          // recorded fact — a destroy reporting 削除0 (or a plan with no
          // recorded summary) must not sit under the ready line contradicting
          // it. Honest omission over a fake 作成0/変更0/削除0.
          const counts = changeCounts();
          const sub = changeCountsTrustworthy()
            ? t("run.summary.readyChanges", {
                create: counts.create,
                update: counts.update,
                delete: counts.delete,
              })
            : undefined;
          return r.type === "destroy_plan"
            ? {
                kind: "danger",
                text: name
                  ? t("run.summary.destroyReady", { name })
                  : t("run.summary.destroyReadyGeneric"),
                sub,
              }
            : {
                kind: "action",
                text: name
                  ? t("run.summary.ready", { name })
                  : t("run.summary.readyGeneric"),
                sub,
              };
        }
        case "failed":
          const accessIssue = accessIssueForRun(r, diagnosticRows());
          if (accessIssue) {
            const accessSummary = accessIssueSummary(accessIssue);
            return {
              kind: "action",
              text: accessSummary.text,
              sub: accessSummary.sub,
            };
          }
          const inst = capsuleLatest();
          const healthyRunning = runFailureShowsHealthyStillRunning(r, inst);
          const failureHint = runFailureHint(r.errorCode, diagnosticRows());
          return {
            kind: "error",
            text: t("run.summary.failed", {
              operation: operationLabel(r.type),
            }),
            sub: healthyRunning
              ? `${t("app.problem.healthyStillRunning")} ${failureHint}`
              : failureHint,
          };
        default:
          return {
            kind: "progress",
            text: t("run.summary.fallback", {
              status: runStatusLabel(r.status),
            }),
          };
      }
    }
    if (r.type === "drift_check" && r.status === "succeeded") {
      return { kind: "ok", text: t("run.summary.driftDone") };
    }
    // Read-only preparation runs (追加前の確認 / 内容の取得) get a plain
    // sentence instead of the mechanical status fallback.
    if (r.type === "compatibility_check" || r.type === "source_sync") {
      const doneKey =
        r.type === "compatibility_check"
          ? "run.summary.compatDone"
          : "run.summary.syncDone";
      const runningKey =
        r.type === "compatibility_check"
          ? "run.summary.compatRunning"
          : "run.summary.syncRunning";
      if (r.status === "succeeded") return { kind: "ok", text: t(doneKey) };
      if (r.status === "failed") {
        return {
          kind: "error",
          text: t("run.summary.failed", { operation: operationLabel(r.type) }),
          sub: runFailureHint(r.errorCode, diagnosticRows()),
        };
      }
      return { kind: "progress", text: t(runningKey) };
    }
    // A terminal run must never fall through to the spinning "progress"
    // shape: polling has stopped, so the spinner would turn forever beside a
    // red 失敗 badge. (Reached by backup/restore, and by a failed drift check.)
    return {
      kind: isTerminalRunStatus(r.status) ? "error" : "progress",
      text: t("run.summary.fallback", { status: runStatusLabel(r.status) }),
    };
  }, undefined, {
    equals: (prev, next) =>
      prev === next ||
      (prev !== null &&
        next !== null &&
        prev !== undefined &&
        next !== undefined &&
        prev.kind === next.kind &&
        prev.text === next.text &&
        prev.sub === next.sub &&
        prev.retry === next.retry),
  });

  const pageTitle = () => {
    const r = runLatest();
    if (!r) return t("run.title.other");
    if (r.type === "apply") return t("run.title.apply");
    if (r.type === "destroy_apply" || r.type === "destroy_plan")
      return t("run.title.destroy");
    if (r.type === "plan") return t("run.title.plan");
    return t("run.title.other");
  };

  const lazySectionFallback = (error: unknown, retry: () => void) => (
    <LazySectionError
      error={error}
      retry={retry}
      testId="run-lazy-error"
      class="wa-stack"
      messageClass="wa-error"
      actionsClass="wa-form-actions"
      logLabel="[dashboard] Run section render error"
    />
  );
  const preloadDiagnosticsSection = () => preloadOnline(RunDiagnosticsSection.preload);
  const preloadExpertDetails = () => preloadOnline(RunExpertDetails.preload);
  const preloadProviderResolutionTable = () => preloadOnline(ProviderResolutionTable.preload);
  const preloadDecisionActions = () => {
    if (decisionActions()) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    void ensureDecisionActions({ surfaceError: false });
  };
  const preloadRetryActions = () => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    void ensureDecisionActions({ surfaceError: false }).then((actions) => {
      actions?.preloadRetryActions();
    });
  };

  createEffect(() => {
    const status = runLatest()?.status;
    if (
      status === "failed" ||
      (status === "running" && diagnosticRows().length > 0)
    ) {
      preloadOnline(RunDiagnosticsSection.preload);
    }
  });

  const initialRoutePending = () => run.loading && !run.error && !runLatest();

  function CompletedLaunchErrorFallback(fallbackProps: {
    readonly error: unknown;
    readonly retry: () => void;
  }) {
    const retryLaunch = () => {
      setCompletedLaunchError(undefined);
      setCompletedLaunchRetry(undefined);
      fallbackProps.retry();
    };
    createEffect(() => {
      setCompletedLaunchError(() => fallbackProps.error);
      setCompletedLaunchRetry(() => retryLaunch);
    });
    onCleanup(() => {
      setCompletedLaunchError(undefined);
      setCompletedLaunchRetry(undefined);
    });
    return lazySectionFallback(fallbackProps.error, retryLaunch);
  }

  return installConsole();

  function installConsole() {
    return (
      <div
        class="wa-run-view"
        data-route-pending={initialRoutePending() ? "" : undefined}
      >
        <PageHeader
          title={
            <span class="wa-title-row">
              {pageTitle()}
              <Show when={runLatest()}>
                {(r) => (
                  <StatusBadge
                    status={displayStatus(r())}
                    label={runStatusLabel}
                    tone={runTone}
                  />
                )}
              </Show>
            </span>
          }
          subtitle={
            appName()
              ? `${appName()}`
              : capsuleId() && capsule.loading
                ? <span aria-hidden="true">{"\u00A0"}</span>
                : undefined
          }
          actions={isRunReadUnavailable(run.error) ? undefined : (
            <>
              <Show when={groupReturnPath()}>
                {(path) => <Button class="wa-page-back" variant="ghost" href={path()}>{t("run.backToGroup")}</Button>}
              </Show>
              <Show when={!completedAppActionId()}>
                <Show
                  when={capsuleId()}
                  fallback={
                    <Button class="wa-page-back" variant="ghost" href="/">
                      {t("app.backHome")}
                    </Button>
                  }
                >
                  {(id) => (
                    <Button
                      class="wa-page-back"
                      variant="ghost"
                      href={appReturnHref(id())}
                      onClick={(event) => returnToHistory(event, id())}
                    >
                      {appReturnLabel()}
                    </Button>
                  )}
                </Show>
              </Show>
            </>
          )}
        />

        <Switch>
          {/* Initial load ONLY — every 3s fallback poll / visibility refetch /
              approve refetch also flips run.loading, and unmounting the whole
              console for a skeleton on each of those would flicker and evict
              focus. Keep rendering `.latest` during refetches (mirrors
              RunGroupView). */}
          <Match when={run.loading && !run.error && !runLatest()}>
            <Card>
              <Skeleton variant="block" />
            </Card>
          </Match>
          {/* An initial failure or a definitive denial leaves no Run to show.
              A transient refresh failure keeps the last good Run and shows a
              quiet refresh notice in the content Match below. */}
          <Match when={run.error && !runLatest()}>
            <Show
              when={isRunReadUnavailable(run.error)}
              fallback={
                <EmptyState
                  icon={<Activity size={28} />}
                  title={t("run.loadFailedTitle")}
                  message={fetchFailedMessage(run.error, t)}
                  action={
                    <Button
                      variant="secondary"
                      type="button"
                      busy={run.loading}
                      onClick={() => void refetchRun()}
                    >
                      {t("common.retry")}
                    </Button>
                  }
                />
              }
            >
              <EmptyState
                icon={<Activity size={28} />}
                title={t(isRunReadDenied(run.error) ? "run.accessDeniedTitle" : "run.notFoundTitle")}
                message={t(isRunReadDenied(run.error) ? "run.accessDeniedMessage" : "run.notFoundMessage")}
                action={
                  // Reload Home under the current session. A different account
                  // may be signed in from another tab.
                  <Button variant="secondary" href="/" rel={isRunReadDenied(run.error) ? "external" : undefined}>
                    {t("app.backHome")}
                  </Button>
                }
              />
            </Show>
          </Match>
          {/* `runLatest()`, never `run()` / `run.latest`: both throw on error,
              and a transient error must keep the last-good run rendered here. */}
          <Match when={runLatest()}>
            {(r) => (
              <div class="wa-stack">
                {/* Quiet inline notice when a refetch failed but we still have
                    the last-good run — mirrors RunGroupView's refresh notice. */}
                <Show when={run.error}>
                  <p class="wa-notice" role="alert">
                    <span>{t("run.refreshFailed")}</span>{" "}
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      disabled={!runOnline()}
                      busy={run.loading}
                      onClick={(event) => void retryRefreshRun(event.currentTarget)}
                    >
                      {t("common.retry")}
                    </Button>
                  </p>
                </Show>
                <Show when={completedRunLaunchNotice() || reloadingLaunchSurfaces()}>
                  <p class="wa-notice" role="alert">
                    {t("app.incomplete.screens")}
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      busy={reloadingLaunchSurfaces()}
                      onClick={() => void reloadCompletedRunUiSurfaces()}
                    >
                      {t("app.open.reload")}
                    </Button>
                  </p>
                </Show>
                {/* ===== summary layer ===== */}
                <Card>
                  <Show when={summary()}>
                    {(s) => (
                      <div
                        class={`av-run-summary av-run-summary-${s().kind}`}
                        role="status"
                        aria-live="polite"
                      >
                        <Show when={s().kind === "progress"}>
                          <span class="av-run-spinner" aria-hidden="true" />
                        </Show>
                        <div class="av-run-summary-text">
                          <p
                            ref={summaryHeadingRef}
                            class="av-run-summary-line"
                            tabindex="-1"
                          >
                            {s().text}
                          </p>
                          <Show when={s().sub}>
                            {(sub) => <p class="av-run-summary-sub">{sub()}</p>}
                          </Show>
                          {/* A connection problem gets a direct path to the
                              connections screen — the hint alone strands the
                              user on this page. */}
                          <Show
                            when={
                              runAccessIssue() === "connection_setup" ||
                              runAccessIssue() === "connection_verification"
                            }
                          >
                            <Button
                              variant="secondary"
                              size="sm"
                              href="/connections"
                            >
                              {t("run.connections.setupCta")}
                            </Button>
                          </Show>
                        </div>
                      </div>
                    )}
                  </Show>
                  <Show when={summary()?.retry ?? retryingSummary()}>
                    {(retry) => (
                      <Button
                        variant="secondary"
                        type="button"
                        busy={Boolean(retryingSummary())}
                        onClick={(event) => void runSummaryRetry(retry(), event.currentTarget)}
                      >
                        {t("common.retry")}
                      </Button>
                    )}
                  </Show>
                  {/* Why a policy stopped this plan or made it wait for an
                      approval: structured codes, never the recorded prose. */}
                  <Show when={(r().policyReasons ?? []).length > 0}>
                    <ErrorBoundary fallback={lazySectionFallback}>
                      <Suspense fallback={<Skeleton variant="row" count={2} />}>
                        <PolicyReasonList reasons={r().policyReasons ?? []} />
                      </Suspense>
                    </ErrorBoundary>
                  </Show>

                  {/* cost (backend values only). A failed read is an explicit
                      unknown-cost line, never silence; a rated-zero or
                      billing-disabled cost renders nothing unless blocked. */}
                  <Show when={isDeployableRun(r()) && cost.loading && !costRead()}>
                    <p class="wa-cost-line" role="status">{t("run.cost.loading")}</p>
                  </Show>
                  <Show when={isDeployableRun(r()) ? costDisplay() : undefined}>
                    {(state) => (
                      <>
                        <ErrorBoundary fallback={lazySectionFallback}>
                          <Suspense fallback={<p class="wa-cost-line" role="status">{t("run.cost.loading")}</p>}>
                            <CostSummary state={state()} />
                          </Suspense>
                        </ErrorBoundary>
                        <Show when={state().kind === "unavailable"}>
                          <Button
                            variant="secondary"
                            size="sm"
                            type="button"
                            busy={cost.loading}
                            onClick={(event) => void retryCost(event.currentTarget)}
                          >
                            {t("run.cost.retry")}
                          </Button>
                        </Show>
                      </>
                    )}
                  </Show>

                  {/* primary action */}
                  <div class="wa-form-actions">
                    <Show when={linkedApplyHref(r())}>
                      {(href) => <Button variant="secondary" href={href()}>{t("run.viewExecution")}</Button>}
                    </Show>
                    <Show when={(canApproveRun(r()) || (isDeployApprovalCandidate(r()) && !deployApprovalConsumed(r()))) &&
                      heldUninstallApp(r())}>
                      {(id) => (
                        <>
                          <p role="status">{t("app.uninstall.replacementReviewUnconfirmed")}</p>
                          <Button variant="secondary" href={appPageHref(id())}>{t("run.backToApp")}</Button>
                        </>
                      )}
                    </Show>
                    <Show when={canApproveCurrentRun(r()) && !heldUninstallApp(r())}>
                      <Button
                        ref={(el: HTMLButtonElement) => {
                          approveButtonRef = el;
                        }}
                        variant={
                          r().type === "destroy_plan" ? "danger" : "primary"
                        }
                        type="button"
                        disabled={cancel.busy()}
                        busy={approve.busy()}
                        onPointerEnter={preloadDecisionActions}
                        onFocus={preloadDecisionActions}
                        onTouchStart={preloadDecisionActions}
                        onClick={() => void confirmApprove()}
                      >
                        {approve.busy() ? t("run.approving") : t("run.approve")}
                      </Button>
                    </Show>

                    {/* Deploy CTA counts aren't trustworthy until the logs
                        land — hold the deploy / destructive gate as a skeleton
                        so it doesn't flash the wrong button first. */}
                    <Show when={isDeployableRun(r()) && !deployCtaReady(r())}>
                      <Skeleton variant="row" count={1} />
                    </Show>

                    <Show
                      when={
                        !applied() &&
                        isDeployableRun(r()) &&
                        deployCtaReady(r()) &&
                        !requiresDestructiveConfirmation(r())
                      }
                    >
                      <Button
                        ref={(el: HTMLButtonElement) => {
                          deployButtonRef = el;
                        }}
                        variant={
                          r().type === "destroy_plan" ? "danger" : "primary"
                        }
                        type="button"
                        disabled={!canApplyWithCost()}
                        busy={deploy.busy()}
                        onPointerEnter={preloadDecisionActions}
                        onFocus={preloadDecisionActions}
                        onTouchStart={preloadDecisionActions}
                        onClick={() => void deploy.run(undefined)}
                      >
                        {deploy.busy()
                          ? t("run.deploying")
                          : costBlocked()
                            ? t("run.deployBlocked")
                            : t("run.deploy")}
                      </Button>
                    </Show>

                    {/* A failed first-install Plan must abandon its never-
                        applied Capsule before resolving fresh source. Retrying
                        the same Plan would reuse its immutable stale snapshot. */}
                    <Show when={canRestartFailedInitialPlan()}>
                      <Button
                        variant="secondary"
                        type="button"
                        disabled={retryPlan.busy()}
                        busy={restartFailedInitialPlan.busy()}
                        onPointerEnter={preloadRetryActions}
                        onFocus={preloadRetryActions}
                        onTouchStart={preloadRetryActions}
                        onClick={() => void restartFailedInitialPlan.run()}
                      >
                        {t("run.restartLatestSource")}
                      </Button>
                    </Show>

                    {/* Same-source first-install retries preserve their exact
                        review; an installed app's change repeats the change
                        its plan records (lib/run-retry.ts). */}
                    <Show
                      when={
                        Boolean(r().capsuleId) &&
                        ordinaryRetryAllowed() &&
                        ((isTerminalRunStatus(r().status) &&
                          r().status !== "succeeded") ||
                          isPolicyBlockedReview(r()) ||
                          connectionVerificationRequired())
                      }
                    >
                      <Button
                        ref={(el: HTMLButtonElement) => {
                          retryPlanButtonRef = el;
                        }}
                        variant="secondary"
                        type="button"
                        disabled={restartFailedInitialPlan.busy()}
                        busy={retryPlan.busy()}
                        onPointerEnter={preloadRetryActions}
                        onFocus={preloadRetryActions}
                        onTouchStart={preloadRetryActions}
                        onClick={() => void retryPlan.run()}
                      >
                        {t("run.retryPlan")}
                      </Button>
                    </Show>

                    <Show when={cancellable()}>
                      <Button
                        ref={(el: HTMLButtonElement) => {
                          cancelButtonRef = el;
                        }}
                        variant="ghost"
                        type="button"
                        disabled={approve.busy()}
                        busy={cancel.busy()}
                        onPointerEnter={preloadDecisionActions}
                        onFocus={preloadDecisionActions}
                        onTouchStart={preloadDecisionActions}
                        onClick={() => void confirmCancel()}
                      >
                        {t("run.cancel")}
                      </Button>
                    </Show>

                    <Show when={completedAppActionId()}>
                      {(id) => (
                        <>
                          <Show when={completedRunLaunchUrl()}>
                            {(url) => (
                              <Button
                                variant="primary"
                                href={url()}
                                target="_blank"
                                rel="noreferrer noopener"
                                icon={<ExternalLink size={16} />}
                              >
                                {t("apps.openApp")}
                              </Button>
                            )}
                          </Show>
                          <Show when={appConnectHref()}>
                            {(href) => (
                              <Button variant="secondary" href={href()}>
                                {t("run.appHandoff.open", {
                                  app:
                                    appHandoffModule()?.appHandoffProductLabel(
                                      appHandoff()!.product,
                                    ) ?? appHandoff()!.product,
                                })}
                              </Button>
                            )}
                          </Show>
                          <Button
                            variant={
                              completedRunLaunchUrl() ? "secondary" : "primary"
                            }
                            href={appReturnHref(id())}
                            onClick={(event) => returnToHistory(event, id())}
                          >
                            {appReturnLabel()}
                          </Button>
                        </>
                      )}
                    </Show>
                  </div>

                  {/* destructive double-confirmation */}
                  <Show
                    when={
                      !applied() &&
                      requiresDestructiveConfirmation(r()) &&
                      deployCtaReady(r())
                    }
                  >
                    <p class="wa-deploy-warn">{t("run.destructiveWarning")}</p>
                    <div class="wa-form-actions">
                      {/* This control only navigates back — it does NOT cancel
                          the plan (a succeeded plan can't be cancelled; its
                          deploy approval is simply left unused). Name it for
                          what it does so it doesn't imply an abort. */}
                      <Button
                        variant="secondary"
                        type="button"
                        disabled={deploy.busy()}
                        onClick={() => {
                          setNeedsConfirm(false);
                          const groupPath = groupReturnPath();
                          if (groupPath) {
                            navigate(groupPath);
                            return;
                          }
                          const id = capsuleId();
                          if (!id) {
                            navigate("/apps");
                            return;
                          }
                          const key = verifiedAppHistoryReturnKey(id);
                          navigate(
                            appReturnHref(id),
                            key ? { state: { takosumiAppHistory: key }, scroll: false } : undefined,
                          );
                        }}
                      >
                        {t("run.stopGoBack")}
                      </Button>
                      <Button
                        ref={(el: HTMLButtonElement) => {
                          destructiveConfirmButtonRef = el;
                        }}
                        variant="danger"
                        type="button"
                        disabled={!canApplyWithCost()}
                        busy={deploy.busy()}
                        onPointerEnter={preloadDecisionActions}
                        onFocus={preloadDecisionActions}
                        onTouchStart={preloadDecisionActions}
                        onClick={() => void deploy.run(true)}
                      >
                        {deploy.busy()
                          ? t("run.deploying")
                          : costBlocked()
                            ? t("run.deployBlocked")
                            : t("run.destructiveConfirm")}
                      </Button>
                    </div>
                  </Show>

                  <Show when={failedPlanNeedsCapsuleRetry()}>
                    <div class="wa-stack" data-testid="run-capsule-retry">
                      <p class="wa-error" role="alert">
                        {fetchFailedMessage(capsule.error, t)}
                      </p>
                      <div class="wa-form-actions">
                        <Button
                          variant="secondary"
                          type="button"
                          busy={capsule.loading}
                          onClick={() => void refetchCapsule()}
                        >
                          {t("common.retry")}
                        </Button>
                      </div>
                    </div>
                  </Show>

                  <Show when={decisionLoadError()}>
                    {(m) => (
                      <p class="wa-error" role="alert">
                        {m()}
                      </p>
                    )}
                  </Show>
                  <Show when={approve.error()}>
                    {(m) => (
                      <p class="wa-error" role="alert">
                        {m()}
                      </p>
                    )}
                  </Show>
                  <Show when={unconfirmedApply()}>
                    <p class="wa-error" role="alert">{t("run.applyUnconfirmed")}</p>
                    <Button
                      variant="secondary"
                      type="button"
                      disabled={deploy.busy()}
                      busy={checkingApply() || recheckApply.busy()}
                      onPointerEnter={preloadDecisionActions}
                      onFocus={preloadDecisionActions}
                      onTouchStart={preloadDecisionActions}
                      onClick={() => void recheckApply.run()}
                    >
                      {t("common.retry")}
                    </Button>
                  </Show>
                  <Show when={!unconfirmedApply() && deploy.error()}>
                    {(m) => (
                      <p class="wa-error" role="alert">
                        {m()}
                      </p>
                    )}
                  </Show>
                  <Show when={retryPlan.error()}>
                    {(m) => (
                      <p class="wa-error" role="alert">
                        {m()}
                      </p>
                    )}
                  </Show>
                  <Show when={restartFailedInitialPlan.error()}>
                    {(m) => (
                      <p class="wa-error" role="alert">
                        {m()}
                      </p>
                    )}
                  </Show>
                  <Show when={r().status !== "cancelled" && cancel.error()}>
                    {(m) => (
                      <p class="wa-error" role="alert">
                        {m()}
                      </p>
                    )}
                  </Show>
                </Card>

                {/* ===== changes (recorded counts, lists folded). Read-only
                    preparation runs (確認 / 取得) never change resources —
                    an all-zero strip there is noise, so it renders only for
                    plan/apply-family runs. ===== */}
                <Show
                  when={
                    runLatest()?.type !== "compatibility_check" &&
                    runLatest()?.type !== "source_sync"
                  }
                >
                  <Card>
                    {/* Past tense once an apply-family run has settled — the
                        changes HAPPENED; a review run keeps the future tense
                        (its changes are still a proposal). */}
                    <CardHeader
                      title={t(
                        (r().type === "apply" ||
                          r().type === "destroy_apply") &&
                          isTerminalRunStatus(r().status)
                          ? "run.changes.titleDone"
                          : "run.changes.title",
                      )}
                    />
                    {/* Report recorded counts, including zero. Until the read
                        settles, distinguish a pending count from no record. */}
                    <Show
                      when={changeCountsTrustworthy()}
                      fallback={
                        <p class="muted">
                          {t(!isTerminalRunStatus(r().status) || logs.loading
                            ? "run.changes.pending"
                            : "run.changes.noRecord")}
                        </p>
                      }
                    >
                      <div class="wa-change-strip">
                        <span class="wa-change-stat wa-change-create">
                          {t("run.changes.create")}{" "}
                          <strong>{changeCounts().create}</strong>
                        </span>
                        <span class="wa-change-stat wa-change-update">
                          {t("run.changes.update")}{" "}
                          <strong>{changeCounts().update}</strong>
                        </span>
                        <span class="wa-change-stat wa-change-delete">
                          {t("run.changes.delete")}{" "}
                          <strong>{changeCounts().delete}</strong>
                        </span>
                      </div>
                    </Show>
                    <Show when={changes().length > 0}>
                      <details
                        class="wb-disclosure"
                        onToggle={(event) => {
                          if (event.currentTarget.open) setChangesDetailsOpen(true);
                        }}
                      >
                        <summary
                          onPointerEnter={preloadExpertDetails}
                          onFocus={preloadExpertDetails}
                          onTouchStart={preloadExpertDetails}
                        >
                          {t("common.details")}
                        </summary>
                        <Show when={changesDetailsOpen()}>
                          <ErrorBoundary fallback={lazySectionFallback}>
                            <Suspense fallback={<Skeleton variant="row" count={2} />}>
                              <RunChangesDetails changesByAction={changesByAction()} />
                            </Suspense>
                          </ErrorBoundary>
                        </Show>
                      </details>
                    </Show>
                  </Card>
                </Show>

                {/* ===== change detail — surfaced by default, not buried ===== */}
                <Show
                  when={planResources().some((resource) =>
                    resource.actions.some((action) => action !== "no-op"),
                  )}
                >
                  <Card>
                    <ErrorBoundary fallback={lazySectionFallback}>
                      <Suspense fallback={<Skeleton variant="row" count={2} />}>
                        <PlanResourceList resources={planResources()} />
                      </Suspense>
                    </ErrorBoundary>
                  </Card>
                </Show>

                {/* Provider resolution evidence remains rendered from the Run
                    even when its optional name lookup fails. Keep that read
                    failure explicit and retryable instead of silently turning
                    the connection map into an empty state. */}
                <Show when={providerConnectionsForRun.error}>
                  {(error) => (
                    <Card>
                      <p class="wa-notice" role="alert">
                        <span>
                          {fetchFailedMessage(error(), t)}
                        </span>{" "}
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          busy={providerConnectionsForRun.loading}
                          onClick={() => void refetchProviderConnections()}
                        >
                          {t("common.retry")}
                        </Button>
                      </p>
                    </Card>
                  )}
                </Show>

                <Show when={providerRowsNeedingAttention().length > 0}>
                  <details
                    class="wb-disclosure"
                    onToggle={(event) => {
                      if (event.currentTarget.open) setProviderAttentionOpen(true);
                    }}
                  >
                    <summary
                      onPointerEnter={preloadProviderResolutionTable}
                      onFocus={preloadProviderResolutionTable}
                      onTouchStart={preloadProviderResolutionTable}
                    >
                      {t("run.connections.reviewTitle")}
                    </summary>
                    <Show when={providerAttentionOpen()}>
                      <Card>
                        <p class="wa-notice">{t("run.connections.reviewBody")}</p>
                        <ErrorBoundary fallback={lazySectionFallback}>
                          <Suspense fallback={<Skeleton variant="row" count={2} />}>
                            <ProviderResolutionTable
                              rows={providerRowsNeedingAttention()}
                            />
                          </Suspense>
                        </ErrorBoundary>
                      </Card>
                    </Show>
                  </details>
                </Show>

                {/* ===== diagnostics — shown only when there is signal ===== */}
                <Show when={showDiagnosticsPanel()}>
                  <Card>
                    <CardHeader title={t("run.diagnostics.logs")} />
                    <Show
                      when={
                        logs.error &&
                        Boolean(logData()) &&
                        !connectionVerificationRequired()
                      }
                    >
                      <p class="wa-error" role="alert">
                        {fetchFailedMessage(logs.error, t)}
                      </p>
                      <div class="wa-form-actions">
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          busy={logs.loading}
                          onClick={(event) => void retryLogs(event.currentTarget)}
                        >
                          {t("common.retry")}
                        </Button>
                      </div>
                    </Show>
                    <Switch>
                      {/* Prefer last-good diagnostics: only skeleton / show the
                          fetch-failed line on the INITIAL load (no snapshot) —
                          a transient refetch error must keep the diagnostics on
                          screen, not swap them for an error line. */}
                      <Match when={logs.loading && !logData() && !connectionVerificationRequired()}>
                        <div
                          class={
                            r().status === "failed"
                              ? "wa-diags-loading wa-diags-loading-open"
                              : "wa-diags-loading"
                          }
                        >
                          <Skeleton variant="row" count={2} />
                        </div>
                      </Match>
                      <Match when={connectionVerificationRequired()}>
                        <ErrorBoundary fallback={lazySectionFallback}>
                          <Suspense
                            fallback={
                              <div
                                class={
                                  r().status === "failed"
                                    ? "wa-diags-loading wa-diags-loading-open"
                                    : "wa-diags-loading"
                                }
                              >
                                <Skeleton variant="row" count={2} />
                              </div>
                            }
                          >
                            <RunDiagnosticsSection
                              runStatus={r().status}
                              accessIssue={runAccessIssue()}
                              diagnostics={diagnosticRows()}
                              logsInitialLoading={logs.loading && !logData()}
                              logsLoading={logs.loading}
                              logsError={logs.error}
                              hasLogData={Boolean(logData())}
                              onRetryLogs={(trigger) => void retryLogs(trigger)}
                              classifyCode={accessIssueFromErrorCode}
                              Pre={DiagnosticPre}
                            />
                          </Suspense>
                        </ErrorBoundary>
                      </Match>
                      <Match when={diagnosticRows().length > 0}>
                        <Show
                          when={
                            r().status === "failed" &&
                            runAccessIssue() === undefined
                          }
                        >
                          <p class="wa-error">{t("run.diagnostics.failed")}</p>
                        </Show>
                        <details
                          class="wb-disclosure"
                          data-testid="run-diagnostics-disclosure"
                          ref={setDiagnosticsDetailsEl}
                          onToggle={(event) => {
                            if (event.currentTarget.open) setDiagnosticsOpen(true);
                          }}
                        >
                          <summary
                            ref={diagnosticsSummaryRef}
                            onPointerEnter={preloadDiagnosticsSection}
                            onFocus={preloadDiagnosticsSection}
                            onTouchStart={preloadDiagnosticsSection}
                          >
                            {t("run.diagnostics.logs")}{" "}
                            <Badge tone="muted">
                              {diagnosticRows().length}
                            </Badge>
                          </summary>
                          <Show when={diagnosticsOpen()}>
                            <ErrorBoundary fallback={lazySectionFallback}>
                              <Suspense
                                fallback={
                                  <div
                                    class={
                                      r().status === "failed"
                                        ? "wa-diags-loading wa-diags-loading-open"
                                        : "wa-diags-loading"
                                    }
                                  >
                                    <Skeleton variant="row" count={2} />
                                  </div>
                                }
                              >
                                <RunDiagnosticsSection
                                  embeddedInDisclosure
                                  runStatus={r().status}
                                  accessIssue={runAccessIssue()}
                                  diagnostics={diagnosticRows()}
                                  logsInitialLoading={logs.loading && !logData()}
                                  logsLoading={logs.loading}
                                  logsError={undefined}
                                  hasLogData={Boolean(logData())}
                                  onRetryLogs={(trigger) => void retryLogs(trigger)}
                                  classifyCode={accessIssueFromErrorCode}
                                  Pre={DiagnosticPre}
                                />
                              </Suspense>
                            </ErrorBoundary>
                          </Show>
                        </details>
                      </Match>
                      <Match when={logs.error && !logData()}>
                        <p class="wa-error" role="alert">
                          {fetchFailedMessage(logs.error, t)}
                        </p>
                        <div class="wa-form-actions">
                          <Button
                            variant="secondary"
                            size="sm"
                            type="button"
                            busy={logs.loading}
                            onClick={(event) => {
                              const trigger = event.currentTarget;
                              setLogPollFailures(0);
                              void Promise.resolve(refetchLogs())
                                .catch(() => {})
                                .finally(() => restoreLogsRetryFocus(trigger));
                            }}
                          >
                            {t("common.retry")}
                          </Button>
                        </div>
                      </Match>
                    </Switch>
                  </Card>
                </Show>

                {/* ===== expert details (folded) ===== */}
                <details
                  class="wb-disclosure"
                  onToggle={(event) => {
                    if (event.currentTarget.open) setExpertDetailsOpen(true);
                  }}
                >
                  <summary
                    onPointerEnter={preloadExpertDetails}
                    onFocus={preloadExpertDetails}
                    onTouchStart={preloadExpertDetails}
                  >
                    {t("run.details.title")}
                  </summary>
                  <Show when={expertDetailsOpen()}>
                    <ErrorBoundary fallback={lazySectionFallback}>
                      <Suspense fallback={<Card><Skeleton variant="row" count={3} /></Card>}>
                        <RunExpertDetails
                          run={r()}
                          providerRows={providerRows()}
                          auditEvents={logData()?.auditEvents ?? []}
                        />
                      </Suspense>
                    </ErrorBoundary>
                  </Show>
                </details>

                {/* Post-apply readiness polling & QR card live in a lazy island
                    mounted only when a deploy apply has succeeded so review,
                    running, and failed runs never pull readiness or phone code. */}
                <Show when={r().status === "succeeded" && r().type === "apply"}>
                  <ErrorBoundary
                    fallback={(error, retry) => (
                      <CompletedLaunchErrorFallback error={error} retry={retry} />
                    )}
                  >
                    <Suspense fallback={null}>
                      <RunCompletedLaunchSection
                        runLatest={runLatest}
                        capsuleId={capsuleId}
                        capsule={capsule}
                        capsuleLatest={capsuleLatest}
                        refetchCapsule={refetchCapsule}
                        pageVisible={pageVisible}
                        readOptions={readOptions}
                        appName={appName}
                        appHandoff={appHandoff}
                        appHandoffPending={appHandoffPending}
                        onStateChange={setCompletedLaunchState}
                      />
                    </Suspense>
                  </ErrorBoundary>
                </Show>
              </div>
            )}
          </Match>
        </Switch>
      </div>
    );
  }
}
