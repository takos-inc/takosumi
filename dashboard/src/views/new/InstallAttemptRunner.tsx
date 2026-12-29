/**
 * Active install attempt runner, loaded lazily once an install starts or an
 * existing attempt URL is opened. Keeping the coordinator controller, input
 * restoration, completion screen, and failure recovery out of AppInstallPage
 * lets Store browsing stay on a lightweight detail shell.
 */
import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  ErrorBoundary,
  lazy,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Suspense,
  Switch,
  type JSX,
} from "solid-js";
import { useBeforeLeave, useLocation, useNavigate } from "@solidjs/router";
import { Check, ChevronDown, Copy, ExternalLink } from "lucide-solid";
import { normalizeInstallConfigSourceUrl, type GitInstallPlan } from "takosumi-contract";
import { Button, Spinner } from "../../components/ui/index.ts";
import { ensurePageMessages, t } from "../../i18n/index.ts";
import {
  appendAppHandoff,
  appHandoffProductLabel,
  createAppHandoffConnectHref,
  normalizeTakosumiAppHandoffHostUrl,
  type AppHandoff,
} from "../../lib/app-handoff.ts";
import { appPageHref } from "../../lib/app-url.ts";
import { WORKSPACE_BILLING_ROUTE } from "../../lib/billing-return-url.ts";
import { installBillingReturnFromLocation, officialInstallBillingRefusal, saveInstallBillingReturn } from "../../lib/install-billing-return.ts";
import { clearCapsuleListCache } from "../../lib/capsule-list.ts";
import {
  cancelDashboardRecovery,
  checkingDashboardAsset,
  isLikelyStaleAssetError,
  reloadDashboard,
} from "../../lib/chunk-reload.ts";
import { capsuleNameFromUrl } from "../../lib/install-link.ts";
import { installReturnPathFromPrefill } from "../../lib/install-return-context.ts";
import { billingReadOnly } from "../account/lib/billing-display.ts";
import { billingSetupUrlForRunFailure, executionProblem, isBillingOrPaymentFailure } from "../../lib/run-errors.ts";
import { hasPlatformExtensionCapability, runtimeStandaloneAccountOrigin } from "../../lib/runtime-capabilities.ts";
import { createOfflineState, OfflineRouteError } from "../../lib/offline.ts";
import { failedRouteModule, routeModule } from "../../lib/route-module.ts";
import type { useTabBrowse } from "../../lib/tab-browse.ts";
import { listAuthorizedUiSurfaces } from "../../lib/ui-surface-interfaces.ts";
import { currentWorkspaceId } from "../../lib/workspace-state.ts";
import { readInstallRunnerSettings } from "../../lib/control-api-install-profiles.ts";
import { currentCustomerRunnerConsent, executionReviewProblemKey, installExecutionDecision } from "./install-destination.ts";
import {
  attemptProblemKey,
  INSTALL_SCREEN_STAGES,
  installAttemptId,
  withInstallAttempt,
} from "./install-attempt.ts";
import {
  holdInstallInputs,
  rememberInstallInputs,
  returnedInstallInputs,
  type InstallInputReturn,
} from "./install-input-return.ts";
import { installHistoryState } from "./install-draft-history.ts";
import type { InstallRunnerHandle, InstallStartRequest } from "./install-runner.ts";
import { InstallScreen } from "./install-screen.ts";
import InstallProgressCard from "./InstallProgressCard.tsx";
import { useInstallAttempt, type InstallAttempt } from "./use-install-attempt.ts";
import "./install-browse.css";
import "./install-app-chrome.css";
import "./install-view.css";

const AppPhoneSection = lazy(
  routeModule(() => import("../app/AppPhoneSection.tsx"), () => ensurePageMessages("app-phone")),
);

const SCREEN_READ_ATTEMPTS = 10;
const SCREEN_READ_DELAY_MS = 3_000;
const SCREEN_READ_BUDGET_MS = SCREEN_READ_ATTEMPTS * SCREEN_READ_DELAY_MS;

interface InstallCompletionTarget {
  readonly attemptId: string;
  readonly capsuleId: string;
  readonly workspaceId?: string;
  readonly runId?: string;
}

export interface InstallAttemptRunnerProps {
  readonly principalId: string;
  readonly accountId: string;
  readonly attemptId: () => string | undefined;
  readonly fromStore: () => boolean;
  readonly selectedGitUrl: () => string | undefined;
  readonly gitUrl: () => string;
  readonly title: () => string;
  readonly candidateSourcePath: () => string;
  readonly storeModulePath: () => string | undefined;
  readonly hasStoreOrPrefill: () => boolean;
  readonly handoff: () => AppHandoff | undefined;
  readonly browse: ReturnType<typeof useTabBrowse>;
  readonly takeInputs: (() => InstallInputReturn | undefined) | undefined;
  readonly sameSession: () => boolean;
  readonly verifyingInstalled: () => boolean;
  readonly pendingStart: () => InstallStartRequest | undefined;
  readonly clearPendingStart: (request: InstallStartRequest) => void;
  readonly onReady: (handle: InstallRunnerHandle | undefined) => void;
  readonly onEditSourceReady: (openPrivate: boolean) => void;
  readonly renderProvenance: () => JSX.Element | undefined;
}

export default function InstallAttemptRunner(props: InstallAttemptRunnerProps) {
  const location = useLocation();
  const navigate = useNavigate();

  const [completed, setCompleted] = createSignal<InstallCompletionTarget & {
    readonly screen: "reading" | "empty" | "unavailable" | "ready";
    readonly url?: string;
  }>();
  const [copyHostUrlState, setCopyHostUrlState] = createSignal<"idle" | "copied" | "failed">("idle");
  const copiedHostUrl = () => copyHostUrlState() === "copied";
  let disposed = false;
  let completionRead: AbortController | undefined;
  let copyFeedbackTimer: ReturnType<typeof setTimeout> | undefined;

  const [reloadingCompletionScreen, setReloadingCompletionScreen] = createSignal(false);
  const clearCompletion = () => {
    completionRead?.abort();
    completionRead = undefined;
    setReloadingCompletionScreen(false);
    if (copyFeedbackTimer !== undefined) {
      clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = undefined;
    }
    setCopyHostUrlState("idle");
    setCompleted(undefined);
  };
  createEffect(on(props.attemptId, clearCompletion, { defer: true }));
  onCleanup(() => {
    disposed = true;
    completionRead?.abort();
    if (copyFeedbackTimer !== undefined) clearTimeout(copyFeedbackTimer);
  });

  const copyHostUrl = (url: string) => {
    const value = normalizeTakosumiAppHandoffHostUrl(url) ?? url;
    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!clipboard?.writeText) {
      setCopyHostUrlState("failed");
      return;
    }
    void clipboard.writeText(value).then(() => {
      if (disposed) return;
      setCopyHostUrlState("copied");
      if (copyFeedbackTimer !== undefined) clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = setTimeout(() => {
        if (!disposed) setCopyHostUrlState("idle");
      }, 2500);
    }).catch(() => {
      if (disposed) return;
      setCopyHostUrlState("failed");
    });
  };

  /** Where to land once the attempt is gone: the same app, never a new start. */
  const leaveSearch = (plan: GitInstallPlan): string => {
    const remaining = withInstallAttempt(location.search, undefined);
    if (props.hasStoreOrPrefill()) return remaining;
    const path = installReturnPathFromPrefill({
      git: plan.source.url,
      ref: plan.source.ref === "HEAD" ? "" : plan.source.ref,
      sourcePath: plan.source.path,
      path: plan.options.modulePath ?? "",
      name: capsuleNameFromUrl(plan.source.url),
    });
    return path ? (appendAppHandoff(path, props.handoff()) ?? path).replace(/^\/new/u, "") : "";
  };

  const attempt = useInstallAttempt({
    repositories: props.browse?.memory.installRepositories,
    restoreInputs: (fresh) => returnedInstallInputs(props.takeInputs?.(), props, fresh),
    principalId: props.principalId,
    accountId: props.accountId,
    attemptId: props.attemptId,
    onStarted: (id) => {
      navigate(`${location.pathname}${withInstallAttempt(location.search, id)}`, { replace: true, state: installHistoryState(location) });
    },
    onLeft: (plan) => navigate(`${location.pathname}${leaveSearch(plan)}`, { replace: true, state: installHistoryState(location) }),
    fromStore: props.fromStore,
    storeRecoveryModule: () => props.sameSession() && props.selectedGitUrl() && !sourceMismatch() &&
      props.candidateSourcePath() === "." ? props.storeModulePath() : undefined,
  });

  const plan = () => attempt.response()?.installPlan;
  const sourceMismatch = createMemo(() => {
    const selected = props.selectedGitUrl();
    const current = plan();
    return Boolean(selected && current &&
      normalizeInstallConfigSourceUrl(selected) !== normalizeInstallConfigSourceUrl(current.source.url));
  });
  createEffect(on(sourceMismatch, (mismatch) => {
    if (mismatch) {
      attempt.leaveView();
      clearCompletion();
    }
  }));

  useBeforeLeave((event) => {
    const browse = props.browse;
    if (!browse || event.defaultPrevented) return;
    browse.memory.takeInstallInputs?.();
    delete browse.memory.takeInstallInputs;
    const current = attempt.response();
    if (!current || current.installPlan.id !== installAttemptId(event.from.search) ||
      attempt.locked() || attempt.mutating() || attempt.confirming() || attempt.driving() ||
      attempt.nameDraft() !== undefined || attempt.versionDraft() !== undefined ||
      attempt.outdated() || sourceMismatch()) return;
    // A failed confirmation can leave the same sheet pending. Only its
    // editable, public fields can return, after a matching fresh owner read.
    const saved = rememberInstallInputs(props, current, attempt.drafts(), props.sameSession);
    if (saved) browse.memory.takeInstallInputs = holdInstallInputs(saved);
  });

  const handle: InstallRunnerHandle = {
    stage: () => attempt.view().stage,
    mutating: attempt.mutating,
    error: attempt.error,
    reviewManagement: attempt.reviewManagement,
    response: attempt.response,
    resolvedVersion: attempt.resolvedVersion,
    completed: () => Boolean(completed()),
    isFreshSession: attempt.isFreshSession,
    start: attempt.start,
  };
  onMount(() => {
    props.onReady(handle);
  });
  onCleanup(() => {
    props.onReady(undefined);
  });
  createEffect(() => {
    const pending = props.pendingStart();
    if (!pending) return;
    batch(() => {
      props.onReady(handle);
      props.clearPendingStart(pending);
      void attempt.start(pending.candidate, pending.options);
    });
  });

  const readCompletionScreen = async (
    target: InstallCompletionTarget,
    tries: number,
    preserveUnavailable = false,
  ) => {
    const ownsTarget = () => {
      const current = attempt.response();
      return !disposed && !sourceMismatch() && props.attemptId() === target.attemptId &&
        current?.installPlan.id === target.attemptId && current.userAction.kind === "review_run" &&
        current.userAction.capsuleId === target.capsuleId;
    };
    if (!ownsTarget()) return;
    completionRead?.abort();
    const controller = new AbortController();
    completionRead = controller;
    if (preserveUnavailable) setReloadingCompletionScreen(true);
    else setCompleted({ ...target, screen: "reading" });
    const isCurrent = () => completionRead === controller && ownsTarget();
    const isReading = () => isCurrent() && !controller.signal.aborted;
    let outcome: "empty" | "unavailable" = "unavailable";
    // Bound the entire lookup, including a single stalled request or response body.
    const deadline = setTimeout(() => {
      if (isCurrent()) setCompleted({ ...target, screen: outcome });
      controller.abort();
    }, SCREEN_READ_BUDGET_MS);
    controller.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });
    try {
      for (let index = 0; index < tries; index += 1) {
        outcome = "unavailable";
        try {
          let incomplete = false;
          const screens = await listAuthorizedUiSurfaces(target.workspaceId, {
            capsuleId: target.capsuleId, signal: controller.signal, isCurrent,
            onIncomplete: () => { incomplete = true; },
          });
          if (!isReading()) return;
          const url = screens[0]?.url;
          if (url) {
            setCompleted({ ...target, url, screen: "ready" });
            return;
          }
          if (!incomplete) {
            // An empty authorized result is already enough to use management.
            // Keep listening quietly for a late screen from this fresh Apply.
            outcome = "empty";
            if (index === 0) setCompleted({ ...target, screen: "empty" });
          }
        } catch {
          if (!isReading()) return;
          // Retried within the bounded read; never shown as a launchable screen.
        }
        if (index + 1 < tries) {
          await new Promise((resolve) => setTimeout(resolve, SCREEN_READ_DELAY_MS));
          if (!isReading()) return;
        }
      }
      setCompleted({ ...target, screen: outcome });
    } finally {
      clearTimeout(deadline);
      if (completionRead === controller) {
        completionRead = undefined;
        setReloadingCompletionScreen(false);
      }
    }
  };

  /** Offer the authorized screen of the completed app and its management page. */
  const finish = (capsuleId: string, managementOnly = false, runId?: string) => {
    const id = props.attemptId();
    const current = attempt.response();
    const done = completed();
    if (!id || current?.installPlan.id !== id || current.userAction.kind !== "review_run" ||
        current.userAction.capsuleId !== capsuleId || sourceMismatch() ||
        (done?.attemptId === id && done.capsuleId === capsuleId)) return;
    const workspaceId = current.installPlan.workspaceId || undefined;
    clearCapsuleListCache(workspaceId);
    attempt.finish();
    const completedRunId = runId ?? (
      current.backgroundInstall?.stage === "complete"
        ? current.backgroundInstall.applyRunId
        : undefined
    );
    const target: InstallCompletionTarget = {
      attemptId: id,
      capsuleId,
      workspaceId,
      ...(completedRunId ? { runId: completedRunId } : {}),
    };
    if (managementOnly && !props.handoff()) {
      setCompleted({ ...target, screen: "empty" });
      return;
    }
    void readCompletionScreen(target, SCREEN_READ_ATTEMPTS);
  };

  const reloadCompletionScreen = () => {
    const done = completed();
    if (done?.screen === "unavailable" && !reloadingCompletionScreen()) {
      void readCompletionScreen(done, 1, true);
    }
  };

  const stage = () => attempt.view().stage;
  const [paidReviewOffer, setPaidReviewOffer] = createSignal<{
    readonly attemptId: string; readonly runnerProfileId: string; readonly revision: number;
    readonly priceReviewId: string;
  }>();
  const [paidReviewProblem, setPaidReviewProblem] = createSignal<string>();
  const [paidReviewBusy, setPaidReviewBusy] = createSignal(false);
  const pendingPaidReviewKey = () => attempt.paidReplacementPending() && plan()
    ? `${plan()!.id}:${plan()!.options.runnerProfileId ?? ""}:${plan()!.generation}` : undefined;
  createEffect(on(pendingPaidReviewKey, () => {
    setPaidReviewOffer(undefined);
    setPaidReviewProblem(undefined);
  }));
  const checkPaidReplacement = async (approve: boolean) => {
    const current = plan();
    const profileId = current?.options.runnerProfileId;
    const key = pendingPaidReviewKey();
    if (!current || !profileId || !key || paidReviewBusy() || !props.sameSession()) return;
    setPaidReviewBusy(true);
    setPaidReviewProblem(undefined);
    try {
      const settings = await readInstallRunnerSettings(current.workspaceId || undefined, {
        isCurrent: () => !disposed && props.sameSession() && pendingPaidReviewKey() === key,
      });
      if (pendingPaidReviewKey() !== key) return;
      const decision = installExecutionDecision(profileId, settings);
      if (decision.kind !== "operator") {
        setPaidReviewOffer(undefined);
        setPaidReviewProblem(decision.kind === "blocked" ? decision.reason : "selection_changed");
        return;
      }
      const offered = paidReviewOffer();
      if (!approve) {
        setPaidReviewOffer({ attemptId: current.id, runnerProfileId: profileId,
          revision: decision.revision, priceReviewId: decision.priceReviewId });
        return;
      }
      if (!offered || offered.attemptId !== current.id || offered.runnerProfileId !== profileId ||
        offered.revision !== decision.revision || offered.priceReviewId !== decision.priceReviewId) {
        setPaidReviewOffer(undefined);
        setPaidReviewProblem("review_changed");
        return;
      }
      setPaidReviewOffer(undefined);
      await attempt.confirmPaidReplacement({ runnerProfileId: profileId,
        runnerPreferenceRevision: decision.revision, payer: "operator",
        priceReviewId: decision.priceReviewId, acknowledged: true });
    } catch {
      if (pendingPaidReviewKey() === key) setPaidReviewProblem("unavailable");
    } finally {
      if (!disposed) setPaidReviewBusy(false);
    }
  };
  // Preparing the form is independent of creating or reopening an attempt.
  // A listing visit alone must never download it or start an installation.
  createEffect(() => {
    if ((stage() === "starting" || props.verifyingInstalled() || Boolean(props.attemptId() && !attempt.isFreshSession())) &&
      (typeof navigator === "undefined" || navigator.onLine !== false)) {
      void InstallScreen.preload().catch(() => {});
      if (props.attemptId() && !attempt.isFreshSession()) {
        void import("./InstallExecution.tsx").catch(() => {});
        void ensurePageMessages("runs").catch(() => {});
      }
    }
  });
  // A Plan that failed after the sheet stays on the screen with the answers.
  const onScreen = () =>
    (INSTALL_SCREEN_STAGES.has(stage()) && stage() !== "starting") ||
    (stage() === "failed" && attempt.sheet() !== undefined);
  // Entering the install screen, a problem or the end moves focus to its
  // heading, so keyboard and screen reader users land where the page
  // changed. Moving within the screen keeps focus where the person types.
  const place = () => (sourceMismatch() ? "source-mismatch" : completed() ? "complete" : onScreen() ? "screen" : stage());
  createEffect(on(place, (current, previous) => {
    // The sheet focuses its own heading once its delayed module has mounted.
    if (previous === undefined || current === previous || current === "screen") return;
    queueMicrotask(() => {
      if (disposed) return;
      document.querySelector<HTMLElement>("main [data-stage-heading]")?.focus({ preventScroll: true });
    });
  }, { defer: true }));

  const preparingStatusText = () =>
    t(props.verifyingInstalled()
      ? "installStore.progress.checkingApps"
      : props.attemptId() && !attempt.isFreshSession() ? "installStore.checkingSavedApp" : "installStore.progress.preparingHuman");

  // Single persistently mounted polite live region announcing install stage transitions.
  const stageAnnouncement = () => {
    if (sourceMismatch()) return t("installStore.invalidInstallLink");
    const done = completed();
    if (done) return t("installStore.completeTitle");
    if (attempt.pendingBackgroundId() && !attempt.response()?.backgroundInstall)
      return t(attempt.response()?.backgroundPreparation === "active"
        ? "installStore.progress.preparingHuman" : "installStore.progress.preparationUnknown");
    const currentStage = stage();
    if (currentStage === "starting" || currentStage === "loading" || (currentStage === "candidate" && props.pendingStart() !== undefined)) {
      return preparingStatusText();
    }
    switch (currentStage) {
      case "candidate":
        return "";
      case "reading":
        return t("installStore.progress.preparingHuman");
      case "choose_module":
        return t("installStore.moduleTitle");
      case "provide_inputs":
        return t("installStore.sheetTitle");
      case "review":
        return t("installStore.reviewTitle");
      case "paused":
        return t("installStore.progress.paused");
      case "retry":
        return t("installStore.problem.retryTitle");
      case "invalidated":
        return t("installStore.problem.expiredTitle");
      case "discarded":
        return t("installStore.problem.discardedTitle");
      case "unavailable":
        return t("installStore.recoveryUnverified");
      case "failed":
        return t("installStore.problem.failedTitle");
    }
  };

  const restoringSavedAttempt = () => Boolean(props.attemptId() && !attempt.isFreshSession());
  const preparing = () => (
    <section
      class="iv-workbench iv-start-progress"
      data-route-pending={restoringSavedAttempt() ? "" : undefined}
    >
      <InstallProgressCard
        stage="preparing"
        statusText={preparingStatusText()}
        accepted={!!attempt.pendingBackgroundId() && !attempt.backgroundReadFailed()}
        testId="install-starting-progress"
        dataProgress="starting"
      />
    </section>
  );

  return (
    <>
      <span class="sr-only" role="status" aria-live="polite" aria-atomic="true" data-testid="install-stage-status">
        {stageAnnouncement()}
      </span>
      <Show when={attempt.response()?.backgroundPreparation === "paused"}>
        <p role="status" data-testid="background-preparation-paused">
          {t("installStore.progress.preparationPausedHint")}
        </p>
      </Show>
      <Show when={sourceMismatch() ? undefined : completed()} fallback={
        <Switch>
          <Match when={sourceMismatch()}>
            <section class="iv-workbench" data-testid="install-source-mismatch" role="alert">
              <h2 data-stage-heading tabindex="-1">{t("installStore.invalidInstallLink")}</h2>
              <Button href={`${location.pathname}${withInstallAttempt(location.search, undefined)}`} variant="primary">
                {t("installStore.continue")}
              </Button>
            </section>
          </Match>
          <Match when={stage() === "starting" || stage() === "loading" || (stage() === "candidate" && props.pendingStart() !== undefined)}>
            {preparing()}
          </Match>
          <Match when={stage() === "candidate"}>{null}</Match>
          <Match when={!!attempt.pendingBackgroundId() && !attempt.response()?.backgroundInstall}>
            <section class="iv-workbench iv-start-progress" data-testid="background-preparation-progress">
              <InstallProgressCard
                stage="preparing"
                statusText={t(attempt.response()?.backgroundPreparation === "unknown"
                  ? "installStore.progress.preparationUnknown" : "installStore.progress.preparingHuman")}
                accepted={attempt.response()?.backgroundPreparation === "active"}
                hint={attempt.response()?.backgroundPreparation === "unknown"
                  ? t("installStore.progress.preparationUnknownHint") : undefined}
                dataProgress={attempt.response()?.backgroundPreparation}
                actions={attempt.backgroundReadFailed() ? <>
                  <p role="alert">{t("installStore.progress.readFailed")}</p>
                  <Button type="button" variant="secondary" busy={attempt.backgroundRetrying()}
                    onClick={attempt.retryBackgroundRead}>{t("common.retry")}</Button>
                </> : undefined}
              />
            </section>
          </Match>
          <Match when={attempt.paidReplacementPending()}>
            <section class="iv-workbench" data-testid="install-paid-replacement-review">
              <h2 data-stage-heading tabindex="-1">{t("installStore.executionConsentTitle")}</h2>
              <p>{t("installStore.runnerOperatorSummary")}</p>
              <details class="iv-disclosure">
                <summary>{t("installStore.executionCostDetails")}</summary>
                <p>{t("installStore.runnerOperatorCost")}</p>
                <p>{t("installStore.executionConsentCap")}</p>
                <p>{t("installStore.executionConsentHint")}</p>
              </details>
              <Show when={paidReviewProblem()}>{(reason) =>
                <p role="alert">{t(executionReviewProblemKey(reason()))}</p>}</Show>
              <Show when={!billingReadOnly()} fallback={<p role="status">{t("installStore.runnerReadOnly")}</p>}>
                <Button type="button" variant="primary" busy={paidReviewBusy()} disabled={paidReviewBusy()}
                  onClick={() => void checkPaidReplacement(Boolean(paidReviewOffer()))}>
                  {t(paidReviewOffer() ? "installStore.executionConsentButton" : "installStore.runnerReview")}
                </Button>
              </Show>
            </section>
          </Match>
          <Match when={attempt.customerReplacementPending()}>
            <section class="iv-workbench" data-testid="install-customer-replacement-review">
              <h2 data-stage-heading tabindex="-1">{t("installStore.runnerCustomerRetryTitle")}</h2>
              <CustomerRetry attempt={attempt} sameSession={props.sameSession} />
            </section>
          </Match>
          <Match when={onScreen()}>
            <Suspense fallback={preparing()}>
              <InstallScreen
                attempt={attempt}
                workspaceId={plan()?.workspaceId || currentWorkspaceId() || undefined}
                fromStore={props.fromStore()}
                storeModulePath={(plan()?.source.path ?? props.candidateSourcePath()) === "." ? props.storeModulePath() : undefined}
                provenance={props.renderProvenance()}
                handoff={props.handoff()}
                onDone={finish}
              />
            </Suspense>
          </Match>
          <Match when={true}>
            <AttemptProblem
              principalId={props.principalId}
              accountId={props.accountId}
              sameSession={props.sameSession}
              attempt={attempt}
              handoff={props.handoff()}
              onEditSource={async (problemCode) => {
                const openPrivate = !props.fromStore() && problemCode === "source_sync_failed";
                if (!(await attempt.discard()) || disposed) return;
                props.onEditSourceReady(openPrivate);
              }}
              onReinstall={() => {
                const current = plan();
                navigate(
                  `${location.pathname}${current ? leaveSearch(current) : withInstallAttempt(location.search, undefined)}`,
                  { replace: true, state: installHistoryState(location) },
                );
              }}
            />
          </Match>
        </Switch>
      }>
        {(done) => (<>
          <section class="iv-workbench iv-complete-section" data-testid="install-complete">
            <InstallProgressCard
              stage="complete"
              statusText={t("installStore.completeTitle")}
              hint={done().screen === "empty" || done().screen === "reading"
                ? undefined
                : done().screen === "unavailable"
                  ? t("app.incomplete.screens")
                  : props.handoff()
                    ? t("installStore.completeHint")
                    : t("installStore.completeOpenHint")}
              headingFocusable
              testId="install-complete-progress"
              actions={
                <div class="iv-action-row">
                  <Show
                    when={props.handoff()}
                    fallback={
                      <Show
                        when={done().url}
                        fallback={
                          <Show when={done().screen === "reading"}>
                            <span class="iv-complete-reading" role="status">
                              <Spinner size={18} decorative />
                              <span class="iv-complete-reading-text">
                                {t("installStore.progress.finalizingHuman")}
                              </span>
                            </span>
                          </Show>
                        }
                      >
                        {(url) => (
                          <Button
                            href={url()}
                            target="_blank"
                            rel="noopener noreferrer"
                            variant="primary"
                            size="lg"
                            icon={<ExternalLink size={16} />}
                          >
                            {t("installStore.open")}
                          </Button>
                        )}
                      </Show>
                    }
                  >
                    <Show when={createAppHandoffConnectHref(props.handoff(), done().url, {
                      ...(done().runId ? { runId: done().runId } : {}),
                      capsuleId: done().capsuleId,
                    })} fallback={
                      <Show when={done().screen === "reading"}>
                        <span class="iv-complete-reading" role="status">
                          <Spinner size={18} decorative />
                          <span class="iv-complete-reading-text">
                            {t("installStore.progress.finalizingHuman")}
                          </span>
                        </span>
                      </Show>
                    }>
                      {(href) => (
                        <Button href={href()} variant="primary" size="lg" data-testid="install-complete-handoff-open">
                          {t("run.appHandoff.open", { app: appHandoffProductLabel(props.handoff()!.product) })}
                        </Button>
                      )}
                    </Show>
                  </Show>
                  <Show when={done().screen === "unavailable"}>
                    <Button
                      type="button"
                      variant="secondary"
                      busy={reloadingCompletionScreen()}
                      onClick={reloadCompletionScreen}
                    >
                      {t("app.open.reload")}
                    </Button>
                  </Show>
                  <Button
                    href={appPageHref(done().capsuleId)}
                    variant={done().screen === "empty" || done().screen === "unavailable" ? "primary" : done().url ? "ghost" : "secondary"}
                  >
                    {t("installStore.manageApp")}
                  </Button>
                </div>
              }
            />
            <Show when={props.handoff() && done().url ? normalizeTakosumiAppHandoffHostUrl(done().url!) : undefined}>
              {(hostUrl) => {
                const product = () => appHandoffProductLabel(props.handoff()!.product);
                return (
                  <div class="iv-handoff-fallback" data-testid="install-complete-host-fallback">
                    <p class="iv-muted">{t("installStore.completeFallbackHint", { product: product() })}</p>
                    <div class="iv-handoff-fallback-row">
                      <code class="iv-handoff-host">{hostUrl()}</code>
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        data-testid="install-copy-host-url"
                        icon={copiedHostUrl() ? <Check size={15} /> : <Copy size={15} />}
                        onClick={() => copyHostUrl(hostUrl())}
                      >
                        {copiedHostUrl() ? t("installStore.copiedHostUrl") : t("installStore.copyHostUrl")}
                      </Button>
                    </div>
                    <p
                      class={copyHostUrlState() === "failed" ? "iv-error" : "sr-only"}
                      role="status"
                      aria-live="polite"
                      aria-atomic="true"
                      data-testid="install-copy-host-url-status"
                    >
                      {copyHostUrlState() === "copied"
                        ? t("app.phone.copied")
                        : copyHostUrlState() === "failed"
                          ? t("app.phone.copyFailed")
                          : ""}
                    </p>
                  </div>
                );
              }}
            </Show>
          </section>
          <Show when={!props.handoff() && done().url}>
            {(url) => {
              const [showPhone, setShowPhone] = createSignal(false);
              return (
                <details class="iv-app-about" data-testid="installed-phone-options"
                  onToggle={(event) => setShowPhone(event.currentTarget.open)}>
                  <summary>
                    <span>{t("app.phone.title")}</span>
                    <ChevronDown size={16} aria-hidden="true" />
                  </summary>
                  <Show when={showPhone()}>
                    <ErrorBoundary fallback={(error, retry) => (
                      <PhoneSectionLoadError error={error} retry={retry} isDisposed={() => disposed} />
                    )}>
                      <Suspense fallback={<Spinner size={18} />}>
                        <AppPhoneSection url={url()} appName={props.title()} />
                      </Suspense>
                    </ErrorBoundary>
                  </Show>
                </details>
              );
            }}
          </Show>
        </>)}
      </Show>

      <Show when={props.gitUrl() && (sourceMismatch() || completed() || (stage() !== "candidate" && stage() !== "starting" && !onScreen()))}>
        <details class="iv-app-about">
          <summary>
            <span>{t("installStore.detailsDisclosure")}</span>
            <ChevronDown size={16} aria-hidden="true" />
          </summary>
          {props.renderProvenance()}
        </details>
      </Show>
    </>
  );
}

function isEditablePreInputProblem(code: string | undefined): boolean {
  return Boolean(
    code &&
    (code === "source_sync_failed" ||
      code === "source_sync_revision_unavailable" ||
      code === "required_output_not_declared" ||
      code.startsWith("install_module_") ||
      code.startsWith("repository_install_module_")),
  );
}

/** The only commit point is a click on a currently displayed, revalidated
 * destination. Reading settings must never discard an attempt or start a Run. */
function CustomerRetry(props: {
  readonly attempt: InstallAttempt;
  readonly sameSession: () => boolean;
  readonly inline?: boolean;
}) {
  type Consent = NonNullable<Awaited<ReturnType<typeof currentCustomerRunnerConsent>>>;
  type Offer = { readonly label: string; readonly consent: Consent };
  const plan = () => props.attempt.response()?.installPlan;
  const inspectionOnly = () => props.inline && plan()?.canRetryInspection === true;
  const identity = () => {
    const p = plan();
    return p && props.sameSession() && !billingReadOnly()
      ? JSON.stringify([p.id, p.workspaceId, p.generation, p.options.runnerProfileId, p.canRetryInspection]) : undefined;
  };
  const [offer, setOffer] = createSignal<Offer>();
  const [problem, setProblem] = createSignal<string>();
  const [busy, setBusy] = createSignal(false);
  let openedSettings = false;
  let sequence = 0;
  onCleanup(() => { sequence++; });
  const read = async (displayed?: Offer) => {
    const key = identity();
    const current = plan();
    const profileId = current?.options.runnerProfileId;
    if (!key || !current) return;
    if (!profileId) { setProblem("selection_changed"); return; }
    if (displayed && (busy() || props.attempt.mutating() ||
      (props.inline && props.attempt.view().primaryBlocked))) return;
    const token = ++sequence;
    const isCurrent = () => token === sequence && identity() === key;
    setBusy(true);
    setProblem(undefined);
    try {
      const settings = await readInstallRunnerSettings(current.workspaceId || undefined, { isCurrent });
      if (!isCurrent()) return;
      const decision = installExecutionDecision(profileId, settings);
      const consent = await currentCustomerRunnerConsent(profileId, settings, { isCurrent });
      if (!isCurrent()) return;
      if (decision.kind !== "customer" || !decision.approvalRequired || !consent) {
        setOffer(undefined);
        setProblem(decision.kind === "blocked" ? decision.reason : "unavailable");
        return;
      }
      setOffer({ label: decision.label, consent });
      if (!displayed) return;
      if (displayed.label !== decision.label || JSON.stringify(displayed.consent) !== JSON.stringify(consent)) {
        setProblem("review_changed");
        return;
      }
      if (!isCurrent() || props.attempt.mutating()) return;
      if (props.inline) {
        if (props.attempt.view().primaryBlocked) return;
        if (inspectionOnly()) {
          await props.attempt.retryInspection(consent);
        } else if (props.attempt.view().primary === "restart") {
          await props.attempt.restart("original", undefined, consent);
        }
      } else {
        await props.attempt.confirmCustomerReplacement(consent);
      }
    } catch {
      if (isCurrent()) { setOffer(undefined); setProblem("unavailable"); }
    } finally {
      if (token === sequence) setBusy(false);
    }
  };
  createEffect(on(identity, (key) => {
    sequence++;
    setBusy(false);
    setOffer(undefined);
    setProblem(undefined);
    if (key) void read();
  }));
  onMount(() => {
    const returned = () => {
      if (!openedSettings || busy() || props.attempt.mutating() || props.attempt.driving() || !props.sameSession() ||
        billingReadOnly() || document.hidden) return;
      openedSettings = false;
      void read(); // Returning from Settings only refreshes the displayed offer.
    };
    window.addEventListener("focus", returned);
    onCleanup(() => window.removeEventListener("focus", returned));
  });
  return (
    <div class="iv-customer-retry" data-testid={props.inline ? "install-customer-retry" : undefined}>
      <Show when={!billingReadOnly()} fallback={<p role="status">{t("installStore.runnerReadOnly")}</p>}>
        <Show when={offer()} fallback={busy() ? <p role="status">{t("installStore.executionChecking")}</p> : null}>
          {(current) => <p id="iv-customer-retry-note">
            <strong><bdi>{current().label}</bdi></strong>{" "}{t(inspectionOnly()
              ? "installStore.runnerCustomerInspectionApproval" : "installStore.runnerCustomerApproval")}
          </p>}
        </Show>
        <Show when={problem()}>{(reason) =>
          <p role="alert">{t(executionReviewProblemKey(reason()))}</p>}</Show>
        <div class="iv-action-row">
          <Show when={offer()} fallback={<Show when={problem()}>
            <Button type="button" variant="secondary" busy={busy()} onClick={() => void read()}>
              {t("installStore.executionCheckSettings")}
            </Button>
          </Show>}>
            {(displayed) => <Button type="button" variant="primary" busy={busy()}
              aria-describedby="iv-customer-retry-note"
              disabled={busy() || !props.sameSession() || props.attempt.mutating() !== undefined ||
                (props.inline && props.attempt.view().primaryBlocked)}
              onClick={() => void read(displayed())}>
              {t(inspectionOnly() ? "installStore.runnerCustomerRetryInspection" : "installStore.runnerCustomerRetry")}
            </Button>}
          </Show>
          <Show when={props.inline || problem()}>
            <Button variant="ghost" href="/account#runner-settings" target="_blank" rel="noopener noreferrer"
              onClick={() => { openedSettings = true; }}>
              {t("installStore.runnerSettings")}
            </Button>
          </Show>
        </div>
      </Show>
    </div>
  );
}

/** A stopped attempt: why, and the one way forward. */
function AttemptProblem(props: {
  readonly principalId: string;
  readonly accountId: string;
  readonly sameSession: () => boolean;
  readonly attempt: InstallAttempt;
  readonly handoff?: AppHandoff;
  readonly onEditSource: (code: string | undefined) => Promise<void>;
  readonly onReinstall: () => void;
}) {
  const view = () => props.attempt.view();
  const [discardSource, setDiscardSource] = createSignal<"edit" | "discard">();
  const discarding = () => props.attempt.mutating() === "discard";
  createEffect(() => {
    if (!discarding()) setDiscardSource(undefined);
  });
  const canShowDiscard = () => view().canDiscard || discarding();
  const diagnostic = () => props.attempt.response()?.installPlan.diagnostic;
  const code = () => view().invalidated ?? view().retryCode ?? diagnostic()?.code;
  const customerRetry = () => {
    const plan = props.attempt.response()?.installPlan;
    return view().stage === "failed" && plan?.phase === "failed" &&
      plan.runnerComputeProvider === "customer" && plan.customerApprovalRequired && !plan.capsuleId &&
      !plan.planRunId && (plan.canRetryInspection === true
        ? ["install_module_inspection_failed", "generic_opentofu_compatibility_analysis_failed"].includes(code() ?? "")
        : view().primary === "restart" && ["source_sync_failed", "source_sync_runner_rejected",
          "source_sync_runner_unavailable", "install_module_inspection_failed"].includes(code() ?? ""));
  };
  const planFailure = () => (view().stage === "failed" || view().stage === "retry") && code() === "plan_run_failed";
  const planRunId = () => props.attempt.response()?.installPlan.planRunId;
  const compute = () => props.attempt.response()?.installPlan.runnerComputeProvider;
  const billingSource = () => installBillingReturnFromLocation(window.location);
  const nativeBilling = () => compute() === "operator" && officialInstallBillingRefusal(code()) && props.sameSession() &&
    hasPlatformExtensionCapability("takosumi.web-billing.v1") && Boolean(billingSource());
  const rememberBilling = () => {
    const source = billingSource();
    if (source && props.sameSession()) saveInstallBillingReturn({
      subject: props.principalId, accountId: props.accountId,
      workspaceId: currentWorkspaceId(), ...source,
    });
  };
  const billingDiagnostics = () => diagnostic() ? [diagnostic()!] : undefined;
  const readOnlyPayment = () => billingReadOnly() && isBillingOrPaymentFailure(code(), billingDiagnostics());
  const title = () => {
    switch (view().stage) {
      case "retry":
        return t("installStore.problem.retryTitle");
      case "invalidated":
        return t("installStore.problem.expiredTitle");
      case "discarded":
        return t("installStore.problem.discardedTitle");
      case "unavailable":
        return t("installStore.recoveryUnverified");
      default:
        return t("installStore.problem.failedTitle");
    }
  };
  const text = () =>
    view().stage === "unavailable"
      ? t("installStore.recoveryUnverifiedHint")
      : view().stage === "discarded" && !code()
        ? t("installStore.problem.discarded")
        : t(attemptProblemKey(code()));
  return (
    <section class="iv-workbench" data-testid="install-attempt-problem" data-install-stage={view().stage}>
      <div class="iv-section-head" role="alert">
        <h2 data-stage-heading tabindex="-1">{title()}</h2>
        <p>{readOnlyPayment() ? t("installStore.runnerReadOnly") : props.attempt.error() || text()}</p>
        <Show when={!readOnlyPayment() && !props.attempt.error() && attemptProblemKey(code()) === "installStore.problem.generic" && diagnostic()?.message}>
          {(message) => (
            <details class="iv-disclosure">
              <summary>
                <span>{t("common.details")}</span>
                <ChevronDown size={16} aria-hidden="true" />
              </summary>
              <p class="iv-muted">{message()}</p>
            </details>
          )}
        </Show>
      </div>
      <Show when={planFailure()}>
        <div class="iv-plan-failure-help" data-testid="install-plan-failure-help">
          <Show when={planRunId()}>
            {(runId) => {
              const path = () => `/runs/${encodeURIComponent(runId())}`;
              return <div class="iv-plan-run-link"><Button variant="secondary" href={appendAppHandoff(path(), props.handoff) ?? path()}
                target="_blank" rel="noopener noreferrer" icon={<ExternalLink size={16} />}>
                {t("installStore.problem.openRun")}
              </Button></div>;
            }}
          </Show>
          <p>{t(planRunId() ? "installStore.problem.planRunHint" : "installStore.problem.planNoRunHint")}</p>
          <Show when={compute() === "operator"}><p>{t("installStore.problem.planSpendingOperator")}</p></Show>
          <Show when={compute() === "customer"}><p>{t("installStore.problem.planSpendingCustomer")}</p></Show>
          <div class="iv-plan-failure-actions">
            <Button variant="ghost" href="/connections" target="_blank" rel="noopener noreferrer">
              {t("installStore.problem.checkConnections")}
            </Button>
            <Button variant="ghost" href="/account#runner-settings" target="_blank" rel="noopener noreferrer">
              {t("installStore.runnerSettings")}
            </Button>
            <Show when={compute() === "operator"}>
              <Button variant="ghost" href={WORKSPACE_BILLING_ROUTE} target="_blank" rel="noopener noreferrer">
                {t("installStore.problem.checkUsage")}
              </Button>
            </Show>
          </div>
        </div>
      </Show>
      <Show when={executionProblem(code())?.action === "connections"}>
        <Button href="/connections" variant="primary" target="_blank" rel="noopener noreferrer">
          {t("nav.connections")}
        </Button>
      </Show>
      <Show when={billingSetupUrlForRunFailure(code(), runtimeStandaloneAccountOrigin(), { readOnly: billingReadOnly(), compute: props.attempt.response()?.installPlan.runnerComputeProvider })}>
        {(setupUrl) => (
          <Button
            href={nativeBilling() ? "/account/usage?intent=management" : setupUrl()}
            target={nativeBilling() ? undefined : "_blank"}
            rel={nativeBilling() ? undefined : "noopener noreferrer"}
            onClick={() => { if (nativeBilling()) rememberBilling(); }}
            variant="primary"
            icon={nativeBilling() ? undefined : <ExternalLink size={16} />}
          >
            {t(setupUrl().endsWith("/payment-method") ? "runError.billingSetupCta" : "runError.billingReviewCta")}
          </Button>
        )}
      </Show>
      <Show when={customerRetry()}>
        <CustomerRetry inline attempt={props.attempt} sameSession={props.sameSession} />
      </Show>
      <Show when={!customerRetry() && (executionProblem(code())?.action === "settings" ||
        attemptProblemKey(code()) === "installStore.runnerProfileUnavailable" || code() === "source_sync_runner_rejected")}>
        <Button variant="secondary" href="/account#runner-settings" target="_blank" rel="noopener noreferrer">
          {t("installStore.runnerSettings")}
        </Button>
      </Show>
      <Show when={props.attempt.recoveryModule()}>
        {(path) => (
          <aside class="iv-setup-note" data-testid="install-recover-module">
            <p>{t("installStore.problem.moduleOnlyHint", { path: path() })}</p>
            <Button
              type="button"
              variant="secondary"
              disabled={view().primaryBlocked}
              onClick={() => void props.attempt.restart("module")}
            >
              {t("installStore.problem.moduleOnly")}
            </Button>
          </aside>
        )}
      </Show>
      <div class="iv-action-row">
        <Switch>
          <Match when={view().primary === "retry" && !customerRetry()}>
            <Button
              type="button"
              variant="primary"
              busy={
                props.attempt.driving() ||
                props.attempt.mutating() === "continue" ||
                props.attempt.mutating() === "replan"
              }
              disabled={
                view().primaryBlocked &&
                !props.attempt.driving() &&
                props.attempt.mutating() !== "continue" &&
                props.attempt.mutating() !== "replan"
              }
              onClick={() => props.attempt.resume()}
            >
              {t("installStore.problem.retry")}
            </Button>
          </Match>
          <Match when={view().primary === "restart" && !customerRetry()}>
            <Button
              type="button"
              variant="primary"
              busy={props.attempt.mutating() === "restart"}
              disabled={view().primaryBlocked && props.attempt.mutating() !== "restart"}
              onClick={() => void props.attempt.restart()}
            >
              {t("installStore.problem.restart")}
            </Button>
          </Match>
          <Match when={view().primary === "reinstall"}>
            <Button type="button" variant="primary" onClick={props.onReinstall}>
              {t("installStore.problem.reinstall")}
            </Button>
          </Match>
          <Match when={view().primary === "reload"}>
            <Button type="button" variant="primary" busy={props.attempt.loading()} onClick={() => void props.attempt.reload()}>
              {t("common.retry")}
            </Button>
          </Match>
        </Switch>
        <Show when={view().stage === "failed" && canShowDiscard() && isEditablePreInputProblem(code())}>
          <Button
            type="button"
            variant="secondary"
            busy={discarding() && discardSource() === "edit"}
            disabled={props.attempt.mutating() !== undefined && !(discarding() && discardSource() === "edit")}
            onClick={() => {
              if (props.attempt.mutating() !== undefined) return;
              setDiscardSource("edit");
              void props.onEditSource(code());
            }}
          >
            {t("installStore.problem.editSource")}
          </Button>
        </Show>
        <Show when={canShowDiscard()}>
          <Button
            type="button"
            variant="ghost"
            busy={discarding() && discardSource() !== "edit"}
            disabled={props.attempt.mutating() !== undefined && !(discarding() && discardSource() !== "edit")}
            onClick={() => {
              if (props.attempt.mutating() !== undefined) return;
              setDiscardSource("discard");
              void props.attempt.discard();
            }}
          >
            {t("installStore.discard")}
          </Button>
        </Show>
        <Show when={view().stage === "unavailable" || view().stage === "discarded"}>
          <Button variant="ghost" href="/new">{t("installStore.chooseAnother")}</Button>
        </Show>
        {/* A failed Plan's reason and logs are on its run's page. */}
        <Show when={view().stage === "failed" && !planFailure() ? planRunId() : undefined}>
          {(runId) => {
            const path = () => `/runs/${encodeURIComponent(runId())}`;
            return (
              <Button variant="ghost" href={appendAppHandoff(path(), props.handoff) ?? path()} icon={<ExternalLink size={16} />}>
                {t("installStore.runDetails")}
              </Button>
            );
          }}
        </Show>
      </div>
    </section>
  );
}

/** A failed lazy phone-guidance chunk must never unmount the completion card. */
function PhoneSectionLoadError(props: {
  readonly error: unknown;
  readonly retry: () => void;
  readonly isDisposed?: () => boolean;
}) {
  const unrequested = props.error instanceof OfflineRouteError;
  const staleAsset = !unrequested &&
    (Boolean(failedRouteModule(props.error)) || isLikelyStaleAssetError(props.error));
  if (!unrequested) console.error("[dashboard] Phone section render error", props.error);
  const offline = createOfflineState();
  onCleanup(() => {
    if (!unrequested) cancelDashboardRecovery(props.error);
  });
  return (
    <div class="iv-phone-load-error" role="alert" data-testid="installed-phone-load-error">
      <p class="iv-muted">
        {unrequested
          ? t(offline() ? "errorBoundary.routeOffline" : "errorBoundary.routeReconnected")
          : t(offline() ? "errorBoundary.routeOffline"
            : staleAsset ? "errorBoundary.routeInterrupted" : "errorBoundary.routeBody")}
      </p>
      <div class="iv-action-row">
        <Show when={!staleAsset}>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={unrequested && offline()}
            onClick={(event) => {
              if (unrequested && offline()) return;
              const button = event.currentTarget;
              props.retry();
              queueMicrotask(() => {
                if (props.isDisposed?.() || button.isConnected) return;
                const active = document.activeElement;
                if (!active || active === document.body || active === document.documentElement) {
                  const target =
                    document.getElementById("phone-title") ??
                    document.querySelector<HTMLElement>("[data-stage-heading]") ??
                    document.getElementById("iv-app-title");
                  target?.focus({ preventScroll: true });
                }
              });
            }}
          >
            {t("errorBoundary.tryAgain")}
          </Button>
        </Show>
        <Show when={!unrequested}>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            busy={checkingDashboardAsset(props.error)}
            disabled={offline()}
            onClick={() => {
              if (!offline()) reloadDashboard(props.error);
            }}
          >
            {t("errorBoundary.reload")}
          </Button>
        </Show>
      </div>
    </div>
  );
}
