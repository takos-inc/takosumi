/**
 * The one install screen (TASK-0115): everything between 「設定を確認」 and
 * 「インストール」, with optional detail disclosed on demand.
 *
 * - The version and selected configuration, with a progress line while reading.
 *   Required inputs stay on the page; optional customization is disclosed.
 * - A module choice inline when the repository has several apps.
 * - One row per provider (chosen on its own when there is one candidate,
 *   connectable right here), and the settings (required, then optional;
 *   write-only ones never shown back).
 * - Cost and change counts appear in the review. The resource inventory is available in details;
 *   policy failures and destructive changes are revealed without an extra click.
 * - The next required input or progress until the Plan is ready, and
 *   「インストールをやめる」 until an Apply may have been sent.
 *
 * A fresh Install can continue with untouched defaults. When the person
 * has supplied settings, the confirmation belongs to their Install action.
 */
import { createEffect, createMemo, createResource, createSignal, For, lazy, Match, on, onCleanup, onMount, Show, Suspense, Switch, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import { ChevronDown, ExternalLink, PlugZap, X } from "lucide-solid";
import type {
  GitInstallPlanConnectionRequirement,
  GitInstallPlanInterfaceRequirement,
  GitInstallPlanUserAction,
  GitInstallPlanVariablePresentation,
} from "takosumi-contract";
import {
  Badge,
  Button,
  FormField,
  Input,
  Select,
  Spinner,
  Textarea,
} from "../../components/ui/index.ts";
import { ensurePageMessages, locale, t, type MessageKey } from "../../i18n/index.ts";
import { appendAppHandoff, type AppHandoff } from "../../lib/app-handoff.ts";
import { WORKSPACE_BILLING_ROUTE } from "../../lib/billing-return-url.ts";
import { appPageHref } from "../../lib/app-url.ts";
import { appStateSentence } from "../../lib/app-page.ts";
import { getCapsuleApp } from "../../lib/control-api-app-view.ts";
import { testConnection } from "../../lib/control-api-connections.ts";
import { getRun } from "../../lib/control-api-runs.ts";
import { friendlyError } from "../../lib/error-copy.ts";
import { isImeComposing } from "../../lib/ime.ts";
import { interfaceLabel } from "../../lib/interface-labels.ts";
import { providerConnectionStatusLabel } from "../../lib/labels.ts";
import { useInstallRunnerReview, runnerReviewMessage } from "./install-runner-review.ts";
import { sameProviderSource } from "takosumi-contract/provider-env-rules";
import { listConnections } from "../../lib/control-api-connections-read.ts";
import { verifiedInstallHostOrigin } from "../workspace/connections/takoform-direct-login.ts";
import { ExecutionRecovery } from "./ExecutionRecovery.tsx";
import { currentCustomerRunnerConsent, installDestination, installExecutionDecision } from "./install-destination.ts";
import { readInstallRunnerSettings } from "../../lib/control-api-install-profiles.ts";
import { installConnectionLabel, installDestinations, readableProviderSourceLabel } from "../../lib/provider-labels.ts";
import { isTerminalRunStatus } from "../../lib/run-logs.ts";
import { readableAppTitle } from "../../lib/workspace-labels.ts";
import { billingReadOnly } from "../account/lib/billing-display.ts";
import { currentSessionCheck } from "../account/lib/session.ts";
import DeferredSettings from "../../components/DeferredSettings.tsx";
import { routeModule } from "../../lib/route-module.ts";
import { settledOrUndefined } from "../../lib/resource-read.ts";
import { PlannedResources } from "../app/PlannedResources.tsx";
import InstallProgressCard from "./InstallProgressCard.tsx";
import {
  appNameValue,
  attemptPastInputs,
  planIncludedInInstall,
  canHandOffInstall,
  attemptProblemKey,
  awaitingResubmission,
  connectionKey,
  connectionRecoveryKey,
  expiredInstallProviders,
  continueVariables,
  isCloudflarePublicUrl,
  selectedCandidate,
  selectedInterfaceCandidate,
  sheetVariables,
  variableInitialText,
  versionSummaryLabel,
  preparationStatusKey,
  type ApplyBlock,
  type InstallProgress,
} from "./install-attempt.ts";
import type { InstallAttempt } from "./use-install-attempt.ts";
import "./install-browse.css";
import "./install-connections.css";
import "./install-view.css";
import "./install-sheet.css";

// Naming an app and providing its settings do not need the OAuth form,
// the run log viewer, or any Apply controls.
const ConnectionCreateForm = lazy(routeModule(() => import("../workspace/connections/ConnectionCreateForm.tsx")));
const loadInstallExecutionMessages = async (): Promise<void> => {
  await Promise.all([
    ensurePageMessages("install-execution"),
    ensurePageMessages("run-review"),
    ensurePageMessages("runs"),
  ]);
};
const InstallExecution = lazy(
  routeModule(() => import("./InstallExecution.tsx"), loadInstallExecutionMessages),
);

// Coalesce initial cold-URL review restoration (`getCapsuleApp` + lazy
// `InstallExecution` + `getRun` + `planCost`) so restored `/new?installPlan=`
// paints its settled review in a single frame (0 CLS) without stalling if a
// read genuinely hangs.
const INITIAL_REVIEW_COALESCE_MS = 800;

type ChooseModule = Extract<GitInstallPlanUserAction, { kind: "choose_module" }>;
type ReviewRun = Extract<GitInstallPlanUserAction, { kind: "review_run" }>;

/** The working progress lines (a spinner and words). */
type WorkingProgress = Exclude<InstallProgress, "paused" | "replanPaused" | "failed">;

/** The id that ties 「インストール」 to why it waits. */
const APPLY_REASON_ID = "iv-apply-reason";

const APPLY_WAIT_TEXT: Readonly<Record<ApplyBlock, MessageKey>> = {
  reading: "installStore.applyWait.reading",
  paused: "installStore.applyWait.paused",
  module: "installStore.applyWait.module",
  connections: "installStore.applyWait.connections",
  interfaces: "installStore.applyWait.interfaces",
  settings: "installStore.applyWait.settings",
  invalid: "installStore.applyWait.invalid",
  approval: "installStore.applyWait.operatorConsent",
  checking: "installStore.applyWait.checking",
  editing: "installStore.applyWait.editing",
  replanning: "installStore.applyWait.replanning",
  failed: "installStore.applyWait.failed",
};

function localizedText(
  value: { readonly ja?: string; readonly en?: string } | undefined,
  fallback: string,
): string {
  const text = value?.[locale()]?.trim() || value?.ja?.trim() || value?.en?.trim();
  return text || fallback;
}

/** The screen's own error: the request that failed, or the attempt's reason. */
function ScreenError(props: { readonly attempt: InstallAttempt }) {
  const message = () => {
    // A paused or failed operation owns its message and retry in ProgressLine.
    const progress = props.attempt.view().progress;
    if (progress === "paused" || progress === "replanPaused" || progress === "failed") return undefined;
    const local = props.attempt.error();
    if (local) return local;
    const diagnostic = props.attempt.response()?.installPlan.diagnostic;
    return diagnostic ? t(attemptProblemKey(diagnostic.code)) : undefined;
  };
  return (
    <Show when={message()}>
      {(text) => <div class="iv-error" role="alert">{text()}</div>}
    </Show>
  );
}

function StopButton(props: { readonly attempt: InstallAttempt }) {
  return (
    <Button
      type="button"
      variant="ghost"
      busy={props.attempt.mutating() === "discard"}
      disabled={!props.attempt.view().canDiscard && props.attempt.mutating() !== "discard"}
      onClick={() => void props.attempt.discard()}
    >
      {t("installStore.discard")}
    </Button>
  );
}

/**
 * True when the coordinator is actively advancing (reading, confirming,
 * planning, replanning) or gliding along an untouched 1-tap auto-apply path.
 * Stays false while the person is still interacting with `provide_inputs`
 * (including the brief post-edit settle window) so fields never vanish mid-edit.
 */
function isActivelyWorking(attempt: InstallAttempt): boolean {
  const current = attempt.view();
  const progress = current.progress;
  if (current.stage === "provide_inputs") {
    return Boolean(
      attempt.confirming() ||
        attempt.mutating() === "continue" ||
        attempt.mutating() === "replan" ||
        (attempt.replanning() && progress === "replanning") ||
        (attempt.autoApplyArmed() && current.readyToConfirm),
    );
  }
  return (
    progress === "reading" ||
    progress === "analyzing" ||
    progress === "planning" ||
    progress === "replanning"
  );
}

function runDetailsHref(runId: string, handoff?: AppHandoff): string {
  const path = `/runs/${encodeURIComponent(runId)}`;
  return appendAppHandoff(path, handoff) ?? path;
}

/**
 * One status while preparing, or a concise action bar when
 * paused or failed. Suppressed while InstallExecution owns live progress.
 */
function ProgressLine(props: {
  readonly attempt: InstallAttempt;
  readonly hidden?: boolean;
  readonly handoff?: AppHandoff;
}) {
  const view = () => props.attempt.view();
  const stoppedText = (kind: InstallProgress) => {
    const error = props.attempt.error();
    if (error) return error;
    switch (kind) {
      case "replanPaused":
        return t("installStore.progress.replanPaused");
      case "failed":
        return t(attemptProblemKey(view().retryCode));
      default:
        return view().stage === "provide_inputs"
          ? t("installStore.progress.pausedReady")
          : t("installStore.progress.paused");
    }
  };
  const working = (kind: InstallProgress): kind is WorkingProgress =>
    kind !== "paused" && kind !== "replanPaused" && kind !== "failed";
  const showProgressCard = (kind: InstallProgress) =>
    !working(kind) || isActivelyWorking(props.attempt);
  const planFailure = () => view().retryCode === "plan_run_failed";
  const planRunId = () => props.attempt.response()?.installPlan.planRunId;
  const compute = () => props.attempt.response()?.installPlan.runnerComputeProvider;
  return (
    <>
    <Show when={!props.hidden && (view().stage === "choose_module" || connectionOrLink(view().applyBlock))}>
      <InputHint attempt={props.attempt} />
    </Show>
    <Show when={!props.hidden && view().progress && showProgressCard(view().progress!) ? view().progress : undefined}>
      {(kind) => (
        <Show
          when={working(kind()) ? kind() as WorkingProgress : undefined}
          fallback={
            <div
              class="iv-progress"
              id={APPLY_REASON_ID}
              role={kind() === "failed" ? "alert" : "status"}
              aria-live="polite"
              data-testid="install-progress"
              data-progress={kind()}
            >
              <span>{stoppedText(kind())}</span>
              <Show when={kind() === "failed" && planFailure()}>
                <div class="iv-plan-failure-help" data-testid="install-plan-failure-help">
                  <Show when={planRunId()}>
                    {(runId) => <div class="iv-plan-run-link"><Button variant="secondary" size="sm" href={runDetailsHref(runId(), props.handoff)}
                      target="_blank" rel="noopener noreferrer" icon={<ExternalLink size={16} />}>
                      {t("installStore.problem.openRun")}
                    </Button></div>}
                  </Show>
                  <p>{t(planRunId() ? "installStore.problem.planRunHint" : "installStore.problem.planNoRunHint")}</p>
                  <Show when={compute() === "operator"}><p>{t("installStore.problem.planSpendingOperator")}</p></Show>
                  <Show when={compute() === "customer"}><p>{t("installStore.problem.planSpendingCustomer")}</p></Show>
                  <div class="iv-plan-failure-actions">
                    <Button variant="ghost" size="sm" href="/connections" target="_blank" rel="noopener noreferrer">
                      {t("installStore.problem.checkConnections")}
                    </Button>
                    <Button variant="ghost" size="sm" href="/account#runner-settings" target="_blank" rel="noopener noreferrer">
                      {t("installStore.runnerSettings")}
                    </Button>
                    <Show when={compute() === "operator"}>
                      <Button variant="ghost" size="sm" href={WORKSPACE_BILLING_ROUTE} target="_blank" rel="noopener noreferrer">
                        {t("installStore.problem.checkUsage")}
                      </Button>
                    </Show>
                  </div>
                </div>
              </Show>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                busy={
                  props.attempt.driving() ||
                  props.attempt.mutating() === "continue" ||
                  props.attempt.mutating() === "replan"
                }
                disabled={
                  props.attempt.mutating() !== undefined &&
                  props.attempt.mutating() !== "continue" &&
                  props.attempt.mutating() !== "replan"
                }
                onClick={() => props.attempt.resume()}
              >
                {kind() === "failed" ? t("installStore.problem.retry") : t("installStore.continue")}
              </Button>
              {/* A failed Plan's reason and logs are on its run's page. */}
              <Show when={kind() === "failed" && !planFailure() ? planRunId() : undefined}>
                {(runId) => (
                  <Button variant="ghost" size="sm" href={runDetailsHref(runId(), props.handoff)} icon={<ExternalLink size={16} />}>
                    {t("installStore.runDetails")}
                  </Button>
                )}
              </Show>
            </div>
          }
        >
          {(progress) => (
            <InstallProgressCard
              stage="preparing"
              statusText={t(props.attempt.submittingInstall()
                ? "installStore.progress.submitting" : preparationStatusKey(props.attempt.response()?.installPlan.phase))}
              id={APPLY_REASON_ID}
              dispatched={props.attempt.installDispatched()}
              hint={!props.attempt.submittingInstall() &&
                props.attempt.response()?.totalInstallMaximumMicros === 200_000 &&
                props.attempt.response()?.userAction.kind === "wait"
                ? t("installStore.progress.untilAccepted") : undefined}
              testId="install-progress"
              dataProgress={progress()}
              actions={props.attempt.submittingInstall() ? undefined : <StopButton attempt={props.attempt} />}
            />
          )}
        </Show>
      )}
    </Show>
    </>
  );
}

function connectionOrLink(block?: ApplyBlock) {
  return block === "connections" || block === "interfaces";
}

function InputHint(props: { readonly attempt: InstallAttempt }) {
  const [lastHint, setLastHint] = createSignal<string>();
  const needsAccount = () => {
    const state = props.attempt.view();
    return state.applyBlock === "connections" && state.missingConnections[0]?.candidates.length === 0;
  };
  const inputHint = () => {
    const state = props.attempt.view();
    // While an older coordinator waits for its auto-preview debounce,
    // keep the status row in place as the input loses focus.
    if ((state.applyBlock === "checking" && state.readyToConfirm) ||
      (state.applyBlock === "approval" && (props.attempt.confirming() || props.attempt.driving() ||
        props.attempt.loading() || props.attempt.submitPending() || props.attempt.mutating()))) {
      return t("installStore.applyWait.checking");
    }
    if (!state.applyBlock || state.progress) return;
    if (needsAccount()) {
      return t("installStore.applyWait.addConnection");
    }
    return t(APPLY_WAIT_TEXT[state.applyBlock]);
  };
  // Committing a typed field on blur can clear the hint between pointerdown
  // and click. Retain its space until this action leaves the screen, so the
  // first click still lands on Review installation.
  createEffect(() => {
    const hint = inputHint();
    if (hint) setLastHint(hint);
  });
  return (
    <Show when={lastHint()}>
      {(hint) => (
        <div
          class="iv-input-hint"
          classList={{ "iv-single-connect-hint": needsAccount() && props.attempt.view().missingConnections.length === 1 }}
          role={inputHint() ? "status" : undefined}
          style={{ visibility: inputHint() ? "visible" : "hidden" }}
          data-testid="install-input-needed"
        >
          <span id={APPLY_REASON_ID} data-testid="install-apply-reason">{inputHint() ?? hint()}</span>
        </div>
      )}
    </Show>
  );
}

/** Reveal missing inputs/errors without collapsing a disclosure the person opened. */
function revealWhen(element: HTMLDetailsElement, needed: () => unknown) {
  createEffect(() => { if (needed()) element.open = true; });
}

/** Presentation only. Unknown and legacy profiles retain the general guidance. */
function runnerCostHint(attempt: InstallAttempt) {
  switch (attempt.response()?.installPlan.runnerComputeProvider) {
    case "operator": return t("installStore.runnerOperatorSummary");
    case "customer": return t("installStore.runnerCustomerCost");
    default: return undefined;
  }
}

function DestinationHint(props: { readonly providers: readonly string[]; readonly attempt: InstallAttempt }) {
  const destination = () => installDestination(props.providers);
  return (
    <Show when={destination()}>
      {(kind) => <span class="iv-module-providers" data-testid="install-destination-hint">
        {kind() === "cloudflare"
          ? t(runnerCostHint(props.attempt) ? "installStore.ownCloudRuntime" : "installStore.ownCloudCosts")
          : t("installStore.hostCosts")}
      </span>}
    </Show>
  );
}

/** The repository has several apps: one is chosen right here. */
function ModuleChoice(props: { readonly attempt: InstallAttempt; readonly action: ChooseModule }) {
  const [draft, setDraft] = createSignal("");
  const busy = () => props.attempt.mutating() !== undefined;
  const choose = async (path: string) => {
    if (busy() || draft() === path) return;
    setDraft(path);
    await props.attempt.chooseModule(path);
    // A refused/lost answer stays retryable by selecting the row again.
    setDraft("");
  };
  onCleanup(() => queueMicrotask(() => {
    if (!document.activeElement || document.activeElement === document.body) {
      document.getElementById("iv-sheet-title")?.focus({ preventScroll: true });
    }
  }));
  return (
    <section class="iv-sheet-block" data-testid="install-module-chooser" aria-labelledby="iv-module-title">
      <h3 id="iv-module-title">{t("installStore.moduleTitle")}</h3>
      <fieldset class="iv-module-options" aria-describedby="iv-module-hint" aria-busy={busy() ? "true" : undefined}>
        <legend class="iv-visually-hidden">{t("installStore.moduleTitle")}</legend>
        <p id="iv-module-hint" class="iv-muted">{runnerCostHint(props.attempt) ?? t("installStore.moduleHint")}</p>
        <For each={props.action.modules}>
          {(module) => (
            <button type="button" class="iv-module-option" data-module-path={module.path}
              aria-pressed={draft() === module.path}
              aria-busy={busy() && draft() === module.path ? "true" : undefined}
              aria-disabled={busy() ? "true" : undefined}
              onClick={() => void choose(module.path)}>
              <span class="iv-module-mark" aria-hidden="true" />
              <span>
                <strong>{module.path === "." ? t("installStore.rootConfiguration") : module.path}</strong>
                <Show when={module.recommended}><span class="iv-recommendation">{t("installStore.moduleRecommended")}</span></Show>
                <Show when={module.providers.length > 0}>
                  <span class="iv-module-providers">{[...new Set(module.providers.map(readableProviderSourceLabel))].join(", ")}</span>
                  <DestinationHint attempt={props.attempt} providers={module.providers} />
                </Show>
              </span>
            </button>
          )}
        </For>
      </fieldset>
    </section>
  );
}

/** Keep the next input or install action in view until the Plan is ready. */
function PlanPreview(props: {
  readonly attempt: InstallAttempt;
  readonly cloudflareHosting: boolean;
  readonly detailsMount?: HTMLElement;
  readonly composing: boolean;
  readonly onCustomerConsentVisible: (visible: boolean) => void;
}) {
  const view = () => props.attempt.view();
  const block = () => view().applyBlock;
  const isWorking = () => isActivelyWorking(props.attempt);
  const included = () => planIncludedInInstall(props.attempt.response());
  const preparedHandoff = () => props.attempt.preparedCreateHandoffEligible();
  const preparedInstallerMcp = () => preparedHandoff() && props.attempt.response()?.preparedInstallerMcp === true;
  const handoff = () => canHandOffInstall(props.attempt.response(), props.attempt.drafts()) || preparedHandoff();
  const customerApprovalScope = createMemo(() => {
    const plan = props.attempt.response()?.installPlan;
    return plan?.customerApprovalRequired && plan.options.runnerProfileId
      ? { id: plan.id, generation: plan.generation, profileId: plan.options.runnerProfileId,
        workspaceId: plan.workspaceId || undefined }
      : undefined;
  }, undefined, { equals: (left, right) => left?.id === right?.id &&
    left?.generation === right?.generation && left?.profileId === right?.profileId &&
    left?.workspaceId === right?.workspaceId });
  const session = currentSessionCheck();
  const [destination, { refetch: refetchCustomerApproval }] = createResource(customerApprovalScope, async (scope) => {
    try {
      const isCurrent = () => session() && customerApprovalScope() === scope;
      const settings = await readInstallRunnerSettings(scope.workspaceId, { isCurrent });
      if (!isCurrent()) return undefined;
      const profile = settings.profiles.find((profile) => profile.id === scope.profileId);
      if (!profile?.connectionName || profile.operatorCompute ||
        !settings.customerApprovalRequiredProfileIds?.includes(scope.profileId)) return { scope, state: "unavailable" } as const;
      if (settings.preference?.runnerProfileId !== scope.profileId) {
        return { scope, state: "changed", label: profile.connectionName } as const;
      }
      const decision = installExecutionDecision(scope.profileId, settings);
      if (decision.kind !== "customer" || !decision.approvalRequired) return { scope, state: "unavailable" } as const;
      const consent = await currentCustomerRunnerConsent(scope.profileId, settings, { isCurrent });
      if (!consent || !isCurrent()) return { scope, state: "unavailable" } as const;
      return { scope, state: "ready", label: decision.label, consent } as const;
    } catch {
      return { scope, state: "unavailable" } as const;
    }
  });
  const showSubmitInstall = () =>
    view().stage === "provide_inputs" && !isWorking();
  // Keep the same settings link mounted during a return read, even if a
  // pointer-down focused the window. A different plan never gets this label.
  const visibleDestination = () => {
    const result = destination.latest;
    return result?.scope === customerApprovalScope() ? result : undefined;
  };
  const customerApproval = () => {
    const result = visibleDestination();
    return result?.state === "ready" ? result : undefined;
  };
  createEffect(() => props.onCustomerConsentVisible(Boolean(showSubmitInstall() && customerApprovalScope())));
  // A settings visit may repair this exact destination. Only read on return.
  // Never switch the prepared plan or start work on a focus event.
  createEffect(() => {
    if (!showSubmitInstall() || !customerApprovalScope()) return;
    let away = document.hidden || !document.hasFocus();
    const left = () => { away = true; };
    const returned = () => {
      if (document.hidden) return left();
      if (!away || !session()) return;
      away = false;
      void refetchCustomerApproval();
    };
    window.addEventListener("blur", left);
    window.addEventListener("focus", returned);
    document.addEventListener("visibilitychange", returned);
    onCleanup(() => {
      window.removeEventListener("blur", left);
      window.removeEventListener("focus", returned);
      document.removeEventListener("visibilitychange", returned);
    });
  });
  onCleanup(() => props.onCustomerConsentVisible(false));
  const showInlineHint = () => showSubmitInstall() && !connectionOrLink(block()) &&
    (handoff() || !(props.attempt.response()?.installPlan.runnerComputeProvider === "operator" &&
      view().readyToConfirm));
  // The action announces only required blockers and extra permissions.
  // Optional execution and price details stay in Install settings.
  const installDescription = () => {
    const hint = handoff() && view().readyToConfirm
      ? "iv-background-note"
      : (connectionOrLink(block()) || showInlineHint()) && block() && !view().progress
      ? APPLY_REASON_ID : undefined;
    return [hint, preparedInstallerMcp() ? "iv-installer-mcp-plan-consent" : undefined,
      customerApprovalScope() ? "iv-customer-plan-consent" : undefined]
      .filter(Boolean).join(" ") || undefined;
  };
  const planned = () => (
    <details class="iv-disclosure iv-resource-disclosure" data-testid="install-planned-resources" ref={(element) => revealWhen(element, () => props.attempt.sheet()?.resources.some((resource) => !resource.allowed))}>
      <summary>{t("installStore.resourceDetails")}<ChevronDown size={16} aria-hidden="true" /></summary>
      <Show when={props.attempt.sheet()} fallback={<p class="iv-muted">{t("installStore.plannedPending")}</p>}>
        {(sheet) => (
          <>
            <PlannedResources resources={sheet().resources} />
            <p class="iv-muted">{t("installStore.plannedHint")}</p>
          </>
        )}
      </Show>
    </details>
  );
  return (
    <section class="iv-execution" data-testid="install-plan-preview" data-apply-block={block() ?? ""} aria-label={t("installStore.reviewTitle")}>
      <Show when={!isWorking()}>
        <div class="iv-preparing-actions">
          {/* A hint above the fields moving away on blur would move Install
              between pointerdown and click. Use one line by the action. */}
          <Show when={showInlineHint()}>
            <Show when={handoff() && view().readyToConfirm}
              fallback={<InputHint attempt={props.attempt} />}>
              <p class="iv-input-hint" role="status" id="iv-background-note">{t(preparedHandoff()
                ? "installStore.progress.preparedCreateHandoff" : "installStore.progress.handoff")}</p>
            </Show>
          </Show>
          <div class="iv-action-row">
            <Show when={showSubmitInstall()}>
              <Show when={preparedInstallerMcp()}>
                <p class="iv-setup-note" id="iv-installer-mcp-plan-consent" data-testid="install-prepared-installer-mcp-consent">
                  {t("installStore.installerMcpConsent")}
                </p>
              </Show>
              <Show when={customerApprovalScope()}>
                <div class="iv-customer-consent" id="iv-customer-plan-consent" data-testid="install-customer-plan-consent">
                  <Show when={customerApproval()} fallback={
                    <Show when={visibleDestination() || !destination.loading} fallback={<p role="status">{t("installStore.executionChecking")}</p>}>
                      <p role="status">
                        <Show when={visibleDestination()?.label} fallback={t("installStore.executionUnavailable")}>
                          {(label) => t("installStore.restorePreparedDestination", { name: label() })}
                        </Show>
                      </p>
                    </Show>
                  }>
                    {(approved) => <>
                      <p><strong>{t("installStore.runnerProfile")} · <bdi>{approved().label}</bdi></strong>{" "}
                        {t("installStore.runnerCustomerPlanApproval")}</p>
                    </>}
                  </Show>
                  <Show when={billingReadOnly()}><p role="status">{t("installStore.runnerReadOnly")}</p></Show>
                </div>
              </Show>
              <Show when={props.attempt.response()?.installPlan.runnerComputeProvider === "operator" &&
                (!included() || billingReadOnly())}>
                <Show when={props.detailsMount}>
                  {(mount) => <Portal mount={mount()}>
                    <div class="iv-price-summary" data-testid="install-paid-plan-review">
                      <p>{t("installStore.runnerOperatorSummary")}</p>
                      <p class="iv-muted">{t(props.cloudflareHosting
                        ? "installStore.ownCloudRuntime" : "installStore.planHostingCost")}</p>
                      <p>{t("installStore.planExecutionConsentCap")}</p>
                      <p>{t("installStore.planSharedBase")}</p>
                    </div>
                  </Portal>}
                </Show>
                <Show when={props.attempt.response()?.planExecutionReview?.status !== "ready"}>
                  <ExecutionRecovery operator reason={props.attempt.response()?.planExecutionReview?.status ?? "unavailable"}
                    busy={props.attempt.loading() || Boolean(props.attempt.mutating()) || props.attempt.submitPending()}
                    recheck={() => void props.attempt.reload()} />
                </Show>
                <Show when={billingReadOnly()}><p role="status">{t("installStore.runnerReadOnly")}</p></Show>
              </Show>
              <Show when={customerApprovalScope() && visibleDestination() && !customerApproval() && !billingReadOnly()}
                fallback={
                  <Button
                    type="button"
                    variant="primary"
                    size="lg"
                    busy={props.attempt.submitPending() || props.attempt.confirming() || props.attempt.mutating() === "continue"}
                    aria-describedby={installDescription()}
                    disabled={
                      props.composing ||
                      !view().readyToConfirm ||
                      (Boolean(customerApprovalScope()) && (destination.loading || !customerApproval() || billingReadOnly())) ||
                      (props.attempt.response()?.installPlan.runnerComputeProvider === "operator" &&
                        (props.attempt.response()?.planExecutionReview?.status !== "ready" || billingReadOnly())) ||
                      (props.attempt.mutating() !== undefined &&
                        props.attempt.mutating() !== "continue" &&
                        props.attempt.mutating() !== "answer")
                    }
                    onClick={() => void props.attempt.submitInstall(undefined, customerApproval()?.consent).finally(() => {
                      if (props.attempt.error() && customerApprovalScope()) void refetchCustomerApproval();
                    })}
                  >
                    {t(included() && handoff()
                      ? "installStore.allowInstall" : included() ? "installStore.reviewInputs" :
                      props.attempt.response()?.installPlan.runnerComputeProvider === "operator"
                        ? "installStore.planExecutionConsentButton" : "installStore.allowInstall")}
                  </Button>
                }>
                <Button variant="primary" size="lg" href="/account#runner-settings" target="_blank" rel="noopener noreferrer"
                  aria-describedby="iv-customer-plan-consent">
                  {t("installStore.runnerSettings")}
                </Button>
              </Show>
            </Show>
            <StopButton attempt={props.attempt} />
          </div>
        </div>
      </Show>
      <Show when={props.detailsMount} fallback={planned()}>
        {(mount) => <Portal mount={mount()}>{planned()}</Portal>}
      </Show>
    </section>
  );
}

/**
 * The Plan is ready: what the app creates, its cost, policy reasons and the
 * one apply click (or click-armed auto-apply on clean free installs).
 * A reopened review first asks the app where it stands (GET /capsules/:id/app);
 * a fresh attempt started in this session skips that redundant flash.
 */
function PlanReview(props: {
  readonly attempt: InstallAttempt;
  readonly action: ReviewRun;
  readonly hostOriginFor: (selected: { readonly id: string; readonly status?: string }, providerSource: string) => string | undefined;
  readonly fromStore: boolean;
  readonly statusMount?: HTMLElement;
  readonly detailsMount?: HTMLElement;
  readonly hidden?: boolean;
  readonly onApplyActive: (active: boolean) => void;
  readonly onProgressOwned: (owned: boolean) => void;
  readonly handoff?: AppHandoff;
  readonly onInitialSettled?: () => void;
  readonly onDone: (capsuleId: string, managementOnly?: boolean, runId?: string) => void;
}) {
  // Read the already-saved app and fetch the review UI in parallel. Only
  // the verified entry below may mount the execution controller.
  void InstallExecution.preload().catch(() => {});
  const fresh = () => props.attempt.isFreshSession();
  // The coordinator owns the saved Plan ID. Capsule-wide latest work is not
  // retry lineage: only an actual Apply's exact planRunId can replace it.
  let releaseHold: (() => void) | undefined = fresh() ? undefined : props.attempt.holdReview();
  let disposed = false;
  let readEpoch = 0;
  onCleanup(() => { disposed = true; readEpoch += 1; releaseHold?.(); });
  // Replacing a response object with the same canonical binding must not
  // remount execution and roll back a Retry's locally retained Plan ID.
  const binding = createMemo(
    () => fresh() ? false as const : ([props.action.capsuleId, props.action.planRunId] as const),
    undefined,
    {
      equals: (previous, next) =>
        previous === next ||
        (Array.isArray(previous) && Array.isArray(next) &&
          previous[0] === next[0] && previous[1] === next[1]),
    },
  );
  const [entry, { refetch }] = createResource(
    binding,
    async (owner) => {
      const [capsuleId, planRunId] = owner;
      const epoch = ++readEpoch;
      const current = () => !disposed && epoch === readEpoch && binding() === owner &&
        props.action.capsuleId === capsuleId && props.action.planRunId === planRunId;
      const app = await getCapsuleApp(capsuleId, { isCurrent: current });
      if (!current()) throw new Error(t("installStore.recoveryUnverified"));
      if (app.applied || app.status === "destroyed") {
        const existing = app.applied && app.state === "installed" ? "complete" : "manage";
        return { owner, app, verified: true, existing };
      }
      const latest = app.progress.run ?? app.latestRun;
      const receiptId = props.attempt.response()?.backgroundInstall?.applyRunId;
      const candidateId = receiptId ?? latest?.id ?? app.progress.review?.runId;
      if (!candidateId || candidateId === planRunId) return { owner, app, verified: !app.progress.revisionPreparing };
      const candidate = await getRun(candidateId, { isCurrent: current });
      if (!current() || candidate.id !== candidateId || candidate.capsuleId !== capsuleId ||
        candidate.workspaceId !== app.workspaceId) {
        throw new Error(t("installStore.recoveryUnverified"));
      }
      const receiptVerified = !app.progress.revisionPreparing && candidate.type === "apply" && candidate.planRunId === planRunId;
      const retryRunId = latest?.id ?? app.progress.review?.runId;
      if (
        receiptId &&
        receiptVerified &&
        (candidate.status === "failed" || candidate.status === "cancelled" || candidate.status === "expired") &&
        retryRunId &&
        retryRunId !== receiptId &&
        retryRunId !== planRunId
      ) {
        const retryCandidate = await getRun(retryRunId, { isCurrent: current });
        if (!current() || retryCandidate.id !== retryRunId || retryCandidate.capsuleId !== capsuleId ||
          retryCandidate.workspaceId !== app.workspaceId) {
          throw new Error(t("installStore.recoveryUnverified"));
        }
        const retryAt = Date.parse(retryCandidate.createdAt);
        const candidateAt = Date.parse(candidate.createdAt);
        const retryNewer = Number.isFinite(retryAt) && Number.isFinite(candidateAt) && retryAt >= candidateAt;
        const retryFollowable =
          !isTerminalRunStatus(retryCandidate.status) ||
          (retryCandidate.type === "plan" && retryCandidate.status === "succeeded");
        if (
          retryFollowable &&
          (retryCandidate.type === "apply" || retryCandidate.type === "plan") &&
          retryNewer
        ) {
          return {
            owner,
            app,
            verified: true,
            initialRunId: retryCandidate.id,
          };
        }
      }
      return {
        owner,
        app,
        verified: receiptVerified,
        initialRunId: candidate.id,
      };
    },
  );
  // Reading .latest before the first response suspends the entire sheet.
  // Retain a retry notice only for the exact binding that produced it.
  const resolved = () => {
    const value = settledOrUndefined(entry);
    return value?.owner === binding() ? value : undefined;
  };
  createEffect(() => {
    if (fresh()) {
      releaseHold?.();
      releaseHold = undefined;
      return;
    }
    const value = resolved();
    if (entry.loading || !value?.verified) {
      releaseHold ??= props.attempt.holdReview();
    } else {
      // Keep answers locked across releasing the temporary resolution hold.
      if (value.initialRunId || value.existing) props.attempt.lockAnswers();
      releaseHold?.();
      releaseHold = undefined;
      if (value.existing === "complete") {
        const app = value.app;
        // The authorized app read already resolved the correct destination.
        // An incomplete or still materializing launcher must remain retryable.
        const managementOnly = app.primaryAction === "view_resources" && app.screens.length === 0 &&
          !app.incomplete?.includes("screens") && !app.incomplete?.includes("screen_problems");
        const backgroundInstall = props.attempt.response()?.backgroundInstall;
        const completedRunId = app.latestRun?.type === "apply" && app.latestRun.status === "succeeded"
          ? app.latestRun.id
          : backgroundInstall?.stage === "complete"
            ? backgroundInstall.applyRunId
            : undefined;
        props.onDone(props.action.capsuleId, managementOnly, completedRunId);
      }
    }
  });
  createEffect(() => {
    if (fresh() || !props.onInitialSettled) return;
    if (entry.error) {
      props.onInitialSettled();
      return;
    }
    if (!entry.loading) {
      const value = resolved();
      if (!value || value.existing || !value.verified) {
        props.onInitialSettled();
      }
    }
  });
  const block = () => props.attempt.view().applyBlock;
  const committedTarget = () => {
    if (block()) return;
    const response = props.attempt.response();
    if (response?.installPlan.planRunId !== props.action.planRunId || !response.reviewSummary) return;
    const { connections, settings } = response.reviewSummary;
    const endpoints = settings.filter((setting) => setting.publicEndpoint === true);
    const inMemory = endpoints.length === 0 ? props.attempt.sheet()?.variables.find(isCloudflarePublicUrl) : undefined;
    const field = endpoints.length === 1
      ? endpoints[0]
      : inMemory && settings.find((setting) => setting.name === inMemory.name);
    const value = field?.set && field.sensitive === false && typeof field.value === "string" ? field.value : undefined;
    const parsed = value && URL.canParse(value) ? new URL(value) : undefined;
    const url = parsed?.protocol === "https:" && !parsed.port && parsed.origin === value ? value : undefined;
    return { destinations: installDestinations(connections.map((connection) => ({
      ...connection,
      hostOrigin: props.hostOriginFor({ id: connection.connectionId }, connection.provider),
    }))), url };
  };
  const placeStatus = (content: JSX.Element) => props.statusMount
    ? <Portal mount={props.statusMount}>{content}</Portal>
    : content;
  const executionElement = (initialRunId?: string) => (
    <Suspense fallback={placeStatus(
      <InstallProgressCard stage="preparing" statusText={t("installStore.progress.preparingHuman")} />
    )}>
      <InstallExecution
        showPolicyReasons
        statusMount={props.statusMount}
        detailsMount={props.detailsMount}
        autoApplyArmed={!props.attempt.response()?.backgroundInstall && props.attempt.autoApplyArmed()}
        onInstallDispatch={props.attempt.rememberSubmission}
        backgroundReview={props.attempt.response()?.backgroundInstall?.stage === "review"}
        backgroundApplyId={props.attempt.response()?.backgroundInstall?.applyRunId}
        onAutoApplyDisarm={props.attempt.disarmAutoApply}
        onInstallApplyActive={props.onApplyActive}
        onInstallProgressOwned={props.onProgressOwned}
        onInitialSettled={props.onInitialSettled}
        installTarget={<Show when={committedTarget()}>{(target) => (
          <dl class="iv-install-target" data-testid="install-plan-target">
            <Show when={target().destinations.length > 0}>
              <dt>{t("installStore.planTarget")}</dt><dd>{target().destinations.join(locale() === "ja" ? "、" : ", ")}</dd>
            </Show>
            <Show when={target().url}>{(url) => <><dt>{t("installStore.planUrl")}</dt><dd>{url()}</dd></>}</Show>
          </dl>
        )}</Show>}
        planRunId={props.action.planRunId}
        runnerComputeProvider={props.attempt.response()?.installPlan.planRunId === props.action.planRunId
          ? props.attempt.response()?.installPlan.runnerComputeProvider : undefined}
        initialRunId={initialRunId}
        capsuleId={props.action.capsuleId}
        handoff={props.handoff}
        blockedReason={block() ? t(APPLY_WAIT_TEXT[block()!]) : undefined}
        blockedReasonId={props.attempt.view().progress ? APPLY_REASON_ID : undefined}
        onApplyStarted={() => props.attempt.lockAnswers()}
        onDone={(completedRunId) => props.onDone(props.action.capsuleId, false, completedRunId)}
        restartLabel={t("installStore.problem.restart")}
        onReviewAfterBilling={async (run) => {
          const current = props.attempt.response();
          if (current?.userAction.kind !== "review_run" || run.id !== current.userAction.planRunId ||
            run.capsuleId !== current.userAction.capsuleId || run.workspaceId !== current.installPlan.workspaceId ||
            !(await props.attempt.restart("billing"))) {
            throw new Error(props.attempt.error() ?? t("installStore.error.unavailable"));
          }
        }}
        onRestart={async () => {
          if (!(await props.attempt.restart())) {
            throw new Error(props.attempt.error() ?? t("installStore.error.unavailable"));
          }
        }}
        onDiscard={async () => {
          await props.attempt.discard();
        }}
      />
    </Suspense>
  );
  return (
    <section class="iv-plan-review" data-testid="install-review" data-apply-block={block() ?? ""} hidden={props.hidden}>
      <Show when={!fresh()} fallback={executionElement(props.attempt.response()?.backgroundInstall?.applyRunId)}>
        <Show when={entry.error}>
          {placeStatus(<div class="iv-error" role="alert" data-testid="install-review-read-error">
            <span>{friendlyError(entry.error, t).message}</span>
            <Button type="button" variant="secondary" busy={entry.loading} onClick={() => void refetch()}>{t("common.retry")}</Button>
          </div>)}
        </Show>
        <Show when={!entry.error}>
        <Show
          when={!entry.loading || (resolved() !== undefined && !resolved()?.verified && !resolved()?.existing)}
          fallback={placeStatus(<div class="iv-status" role="status" data-testid="install-review-reading">
            <Spinner size={18} decorative />
            <div><strong>{t("installStore.checkingSavedApp")}</strong><span>{t("installStore.checkingSavedAppHint")}</span></div>
          </div>)}
        >
          <Show when={!resolved()?.existing} fallback={
            <Show when={resolved()?.existing === "manage" ? resolved()?.app : undefined}>
              {(app) => (
                placeStatus(<div class="iv-status" role="status" data-testid="install-existing-app">
                  <p>{t(app().state === "needs_attention"
                    ? "installStore.existingNeedsAttention"
                    : appStateSentence(app()))}</p>
                  <Button variant="primary" href={appPageHref(app().capsuleId)}>
                    {t("installStore.manageApp")}
                  </Button>
                </div>)
              )}
            </Show>
          }>
            <Show when={resolved()?.verified} fallback={
              placeStatus(<div class="iv-error" role="alert" data-testid="install-review-unverified">
                <p>{t("installStore.recoveryUnverifiedHint")}</p>
                <Button type="button" variant="secondary" busy={entry.loading} onClick={() => void refetch()}>{t("common.retry")}</Button>
                <Show when={resolved()?.initialRunId}>{(id) =>
                  <Button href={runDetailsHref(id(), props.handoff)} variant="ghost">{t("installStore.runDetails")}</Button>
                }</Show>
              </div>)
            }>
              {executionElement(resolved()?.initialRunId)}
            </Show>
          </Show>
        </Show>
        </Show>
      </Show>
    </section>
  );
}

export function InstallScreen(props: {
  readonly attempt: InstallAttempt;
  readonly workspaceId?: string;
  /** The install started from a Store listing (an empty version means its newest release). */
  readonly fromStore: boolean;
  readonly storeModulePath?: string | undefined;
  readonly provenance?: JSX.Element;
  readonly handoff?: AppHandoff;
  readonly onDone: (capsuleId: string, managementOnly?: boolean, runId?: string) => void;
}) {
  let disposed = false;
  onCleanup(() => { disposed = true; });
  const [statusMount, setStatusMount] = createSignal<HTMLElement>();
  const [detailsMount, setDetailsMount] = createSignal<HTMLElement>();
  const [customerConsentVisible, setCustomerConsentVisible] = createSignal(false);
  const [applyActive, setApplyActive] = createSignal(false);
  const [progressOwned, setProgressOwned] = createSignal(false);
  const attempt = () => props.attempt;
  const runnerReview = useInstallRunnerReview(props.attempt);
  const view = () => props.attempt.view();
  const plan = () => props.attempt.response()?.installPlan;
  const sheet = () => props.attempt.sheet();
  const summary = () => props.attempt.reviewSummary();
  const resubmitting = () => {
    const current = sheet();
    return Boolean(current && props.attempt.response()?.userAction.kind === "provide_inputs" && awaitingResubmission(current));
  };
  const busy = () => props.attempt.mutating() !== undefined;
  /** An Apply started: the answers on this screen are what it applies. */
  const locked = () => props.attempt.locked();
  /**
   * A connection can be answered while the sheet is asked for, or changed
   * once the Plan was asked for (preparing the install again); not while a
   * new attempt is still reading the repository.
   */
  const connectionsEditable = () =>
    !locked() && (view().stage === "provide_inputs" || attemptPastInputs(plan()?.phase));
  // The provider row whose connection form is open inside the screen.
  const [connecting, setConnecting] = createSignal<string>();
  const [rowErrors, setRowErrors] = createSignal<Readonly<Record<string, string>>>({});
  // Rows that started unresolved on screen stay in place after the person
  // resolves them so keyboard focus and ✓ Connected confirmation never jump.
  const [resolvedInPlace, setResolvedInPlace] = createSignal<ReadonlySet<string>>(new Set());
  // Optimistically remember newly created verified connections adopted past
  // provide_inputs (e.g. during review) so replanning does not flash a false
  // "Missing" badge before the replacement attempt offers the live candidate.
  const createdConnectionNames = new Map<string, string>();
  const [adoptedCandidates, setAdoptedCandidates] = createSignal<
    Readonly<Record<string, {
      readonly id: string;
      readonly displayName: string;
      readonly status: "verified";
      readonly sourcePlanId: string | undefined;
    }>>
  >({});
  const currentPlanId = createMemo(() => plan()?.id);
  createEffect(on(currentPlanId, () => {
    setConnecting(undefined);
    setRowErrors({});
    setResolvedInPlace(new Set<string>());
  }, { defer: true }));
  createEffect(() => {
    const current = attempt().response();
    const currentId = current?.installPlan.id;
    if (!currentId) {
      createdConnectionNames.clear();
      setAdoptedCandidates({});
      return;
    }
    if (current.userAction.kind === "provide_inputs") {
      setAdoptedCandidates((held) => {
        const remaining = Object.entries(held).filter(([, entry]) => entry.sourcePlanId === currentId);
        return remaining.length === Object.keys(held).length ? held : Object.fromEntries(remaining);
      });
    }
  });
  const resolvedSelectedCandidate = (requirement: GitInstallPlanConnectionRequirement) => {
    const live = selectedCandidate(requirement);
    if (live) return live;
    const adopted = adoptedCandidates()[connectionKey(requirement)];
    return adopted && requirement.selectedConnectionId === adopted.id ? adopted : undefined;
  };
  const rememberAdoptedCandidate = (
    requirement: GitInstallPlanConnectionRequirement,
    connectionId: string,
    displayName?: string,
  ) => {
    const key = connectionKey(requirement);
    const label = displayName ?? createdConnectionNames.get(connectionId) ?? connectionId;
    setAdoptedCandidates((held) => ({
      ...held,
      [key]: { id: connectionId, displayName: label, status: "verified", sourcePlanId: plan()?.id },
    }));
  };
  const forgetAdoptedCandidate = (requirement: GitInstallPlanConnectionRequirement, connectionId: string) => {
    const key = connectionKey(requirement);
    setAdoptedCandidates((held) => {
      if (held[key]?.id !== connectionId) return held;
      const next = { ...held };
      delete next[key];
      return next;
    });
  };
  const keepProminent = (key: string) => {
    if (!prominentConnectionKeys().includes(key)) return;
    setResolvedInPlace((current) => current.has(key) ? current : new Set(current).add(key));
  };

  const formIdForKey = (key: string) =>
    `install-connect-${key.replace(/[^A-Za-z0-9_-]/gu, "-")}`;
  const formId = (requirement: GitInstallPlanConnectionRequirement) =>
    formIdForKey(connectionKey(requirement));

  const setRowError = (requirement: GitInstallPlanConnectionRequirement, message?: string) =>
    setRowErrors((current) => {
      const next = { ...current };
      if (message) next[connectionKey(requirement)] = message;
      else delete next[connectionKey(requirement)];
      return next;
    });

  /** Closing a row's form returns focus that fell to the page to its toggle. */
  const focusToggleIfLost = (requirement: GitInstallPlanConnectionRequirement) =>
    queueMicrotask(() => {
      if (disposed) return;
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement) return;
      document
        .querySelector<HTMLElement>(`[aria-controls="${formId(requirement)}"]`)
        ?.focus({ preventScroll: true });
    });

  // Opening a row's inline connection form moves focus to its first interactive
  // control once mounted, without stealing focus if the person moved elsewhere.
  createEffect(on(connecting, (key) => {
    if (!key) return;
    const id = formIdForKey(key);
    let observer: MutationObserver | undefined;
    let frame: number | undefined;
    let cancelled = false;
    const tryFocus = (): boolean => {
      if (cancelled || disposed || connecting() !== key) return true;
      const panel = document.getElementById(id);
      if (!panel?.isConnected) return false;
      const toggle = document.querySelector<HTMLElement>(`[aria-controls="${id}"]`);
      const active = document.activeElement;
      if (
        active &&
        active !== document.body &&
        active !== document.documentElement &&
        active !== toggle
      ) {
        return true;
      }
      const target = panel.querySelector<HTMLElement>(
        "input:not([disabled]):not([type='hidden']), select:not([disabled]), textarea:not([disabled]), button:not([disabled])",
      );
      if (!target) return false;
      target.focus({ preventScroll: true });
      return true;
    };
    queueMicrotask(() => {
      if (cancelled || disposed || connecting() !== key) return;
      if (tryFocus()) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (cancelled || disposed || connecting() !== key) return;
        if (tryFocus()) return;
        const panel = document.getElementById(id);
        if (panel && typeof MutationObserver !== "undefined") {
          observer = new MutationObserver(() => {
            if (tryFocus()) observer?.disconnect();
          });
          observer.observe(panel, { childList: true, subtree: true });
        }
      });
    });
    onCleanup(() => {
      cancelled = true;
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer?.disconnect();
    });
  }));

  const toggleConnect = (requirement: GitInstallPlanConnectionRequirement) => {
    const key = connectionKey(requirement);
    keepProminent(key);
    if (connecting() === key) {
      setConnecting(undefined);
      focusToggleIfLost(requirement);
      return;
    }
    setConnecting(key);
  };

  // Capture the owner when a row opens. Saving a connection can outlive its
  // form, but a replaced attempt, session or row must never adopt the result.
  const connectionOwner = (requirement: GitInstallPlanConnectionRequirement) => {
    const currentAttempt = attempt();
    const attemptId = plan()?.id;
    const sessionIsCurrent = currentSessionCheck();
    const key = connectionKey(requirement);
    return () => !disposed && sessionIsCurrent() && !locked() &&
      attemptId !== undefined && attempt() === currentAttempt && plan()?.id === attemptId &&
      rows().some((row) => connectionKey(row) === key);
  };

  const adopt = async (
    requirement: GitInstallPlanConnectionRequirement,
    connectionId: string,
    isCurrent: () => boolean,
    displayName?: string,
  ) => {
    if (!isCurrent()) return;
    rememberAdoptedCandidate(requirement, connectionId, displayName);
    if (!isCurrent()) return;
    const adopted = await attempt().adoptConnection(requirement, connectionId, isCurrent);
    if (!isCurrent()) return;
    if (adopted === "selected") {
      setRowError(requirement);
      if (connecting() === connectionKey(requirement)) {
        setConnecting(undefined);
        focusToggleIfLost(requirement);
      }
    } else if (adopted === "not_offered") {
      forgetAdoptedCandidate(requirement, connectionId);
      setRowError(requirement, t("installStore.connectionNotAllowed"));
    } else if (adopted === "unavailable") {
      forgetAdoptedCandidate(requirement, connectionId);
      setRowError(requirement, attempt().error() ?? t("common.fetchFailedGeneric"));
    }
  };

  // Typed credentials are tested once after saving. Verified OAuth
  // connections go straight to the same guarded adoption step.
  const verify = async (
    requirement: GitInstallPlanConnectionRequirement,
    connectionId: string,
    isCurrent: () => boolean,
  ) => {
    if (!isCurrent()) return;
    try {
      const result = await testConnection(connectionId, { isCurrent });
      if (!isCurrent()) return;
      if (result.status === "unconfirmed") {
        setRowError(requirement, t("conn.test.unconfirmed"));
        return;
      }
      if (result.status !== "verified") {
        setRowError(requirement, t("conn.test.notReady", {
          status: providerConnectionStatusLabel(result.status),
        }));
        return;
      }
    } catch (cause) {
      if (isCurrent()) setRowError(requirement, friendlyError(cause, t).message);
      return;
    }
    await adopt(requirement, connectionId, isCurrent);
  };

  // Rows and fields are keyed by identity strings, so a new answer from the
  // coordinator keeps their DOM (and a half-filled connection form) in place.
  const sameKeys = (left: readonly string[], right: readonly string[]) =>
    left.length === right.length && left.every((key, index) => key === right[index]);
  const rows = () => props.attempt.connectionRows();
  const hostOriginScope = createMemo(() => {
    const current = plan();
    if (!current) return;
    const requirements = rows();
    const reviewed = summary()?.connections ?? [];
    // The Cloudflare URL comes from the selected connection's settings.
    // Only skip the separate Host lookup when every provider is Cloudflare.
    if (installDestination([...requirements, ...reviewed].map(row => row.provider)) === "cloudflare") return;
    const ids = [...new Set([
      ...requirements.flatMap((row) => row.candidates.map((candidate) => candidate.id)),
      ...reviewed.map((connection) => connection.connectionId),
    ])].sort();
    return ids.length ? JSON.stringify([current.id, current.generation, current.createdBy,
      current.workspaceId, ids]) : undefined;
  });
  const [hostConnections] = createResource(hostOriginScope, async (scope) => {
    const current = plan()!;
    const session = currentSessionCheck();
    const isCurrent = () => !disposed && session() && hostOriginScope() === scope;
    const connections = await listConnections(current.workspaceId || undefined, { cache: "no-store", isCurrent });
    return { isCurrent, connections };
  });
  const hostOriginFor = (selected: { readonly id: string; readonly status?: string }, providerSource: string) => {
    const read = settledOrUndefined(hostConnections);
    const current = plan();
    return read?.isCurrent() && current
      ? verifiedInstallHostOrigin(read.connections, selected, providerSource, current.createdBy, current.workspaceId)
      : undefined;
  };
  // Expired rows are never candidates. Keep one value-free lookup per
  // incomplete sheet and do not send an answer when the settings tab closes.
  const missingScope = createMemo(() => {
    const current = plan();
    if (!current || resubmitting() || view().stage !== "provide_inputs" ||
      !rows().some(row => !row.candidates.length && !resolvedSelectedCandidate(row))) return;
    return JSON.stringify([current.id, current.createdBy, current.workspaceId]);
  });
  const [expired] = createResource(missingScope, async scope => {
    const current = plan()!;
    const session = currentSessionCheck();
    const isCurrent = () => !disposed && session() && missingScope() === scope;
    const connections = await listConnections(current.workspaceId || undefined, { cache: "no-store", isCurrent });
    return { isCurrent, providers: expiredInstallProviders(connections, current.createdBy, current.workspaceId) };
  });
  const rowKeys = createMemo(() => rows().map(connectionKey), [], { equals: sameKeys });
  const requirementFor = (key: string) => rows().find((requirement) => connectionKey(requirement) === key);
  const interfaces = () => props.attempt.interfaceRows();
  const interfaceKeys = createMemo(() => interfaces().map((requirement) => requirement.requirementKey), [], { equals: sameKeys });
  const interfaceFor = (key: string) => interfaces().find((requirement) => requirement.requirementKey === key);

  const InterfaceRow = (rowProps: { readonly requirement: GitInstallPlanInterfaceRequirement; readonly index: number }) => {
    const requirement = () => rowProps.requirement;
    const selected = () => selectedInterfaceCandidate(requirement());
    const duplicate = () => selected() && interfaces().some((row) =>
      row.requirementKey !== requirement().requirementKey &&
      row.choice?.kind === "interface" && row.choice.interfaceId === selected()?.id
    );
    const selectedValue = () => requirement().choice?.kind === "later" ? "later" : selected()?.id ?? "";
    return (
      <article
        class="iv-connection-row"
        data-testid="install-required-interface"
        data-requirement-key={requirement().requirementKey}
        data-interface-state={duplicate() ? "duplicate" : selected() ? "selected" : requirement().choice?.kind === "later" ? "later" : "missing"}
      >
        <div class="iv-connection-head">
          <strong>{interfaceLabel(requirement().requirementKey)}</strong>
          <Show when={requirement().autoSelected && selected()}>
            <Badge tone="ok">{t("installStore.interfaces.automatic")}</Badge>
          </Show>
        </div>
        <p class="iv-muted">{t("installStore.interfaces.type")}: {interfaceLabel(requirement().type)} {requirement().version}</p>
        <Show when={requirement().permissions.length > 0}>
          <p class="iv-muted">{t("installStore.interfaces.permissions")}: {requirement().permissions.map(interfaceLabel).join(", ")}</p>
        </Show>
        <Show when={requirement().linkStoreUnavailable}>
          <p class="iv-muted" data-testid="install-interface-store-unavailable">{t("installStore.interfaces.storeUnavailable")}</p>
        </Show>
        <Show when={duplicate()}>
          <p class="iv-muted">{t("installStore.interfaces.duplicate")}</p>
        </Show>
        <Show when={requirement().candidates.length > 0} fallback={<p class="iv-muted">{t("installStore.interfaces.none")}</p>}>
          <FormField label={`${t("installStore.interfaces.choose")} ${rowProps.index + 1}: ${interfaceLabel(requirement().requirementKey)}`} required>
            <Select
              value={selectedValue()}
              disabled={busy() || resubmitting() || !connectionsEditable()}
              data-testid="install-interface-choice"
              data-requirement-key={requirement().requirementKey}
              onChange={async (event) => {
                const element = event.currentTarget;
                const value = element.value;
                const choice = value === "later" ? { kind: "later" as const }
                  : value ? { kind: "interface" as const, interfaceId: value } : undefined;
                await attempt().chooseInterface(requirement(), choice);
                element.value = selectedValue();
              }}
            >
              <option value="" disabled selected={selectedValue() === ""}>{t("installStore.interfaces.choose")}</option>
              <For each={requirement().candidates}>
                {(candidate) => <option value={candidate.id} selected={selectedValue() === candidate.id}>{candidate.capsuleName} ({candidate.name})</option>}
              </For>
              <option value="later" selected={selectedValue() === "later"}>{t("installStore.interfaces.later")}</option>
            </Select>
          </FormField>
        </Show>
      </article>
    );
  };

  const ConnectionRow = (rowProps: { readonly requirement: GitInstallPlanConnectionRequirement }) => {
    const requirement = () => rowProps.requirement;
    const selected = () => resolvedSelectedCandidate(requirement());
    const recovery = () => !selected() && !resubmitting() && connectionsEditable() && connectionRecoveryKey(requirement());
    const expiredMatch = () => {
      const result = settledOrUndefined(expired);
      return recovery() && !requirement().candidates.length && result?.isCurrent() &&
        result.providers.some(provider => sameProviderSource(provider, requirement().provider));
    };
    const open = () => connecting() === connectionKey(requirement());
    const InlineConnectionForm = () => {
      const req = requirement();
      const isCurrent = connectionOwner(req);
      return (
        <ConnectionCreateForm
          workspaceId={props.workspaceId}
          initialProviderSource={requirement().provider}
          runtimeInputProviderVersion={requirement().runtimeInputProviderVersion}
          restrictToInitialProvider
          existingConnections={requirement().candidates}
          onCreated={async (connection) => {
            if (!isCurrent()) return;
            if (connection.displayName) createdConnectionNames.set(connection.id, connection.displayName);
            if (connection.status === "verified") await adopt(req, connection.id, isCurrent, connection.displayName);
          }}
          verifyConnection={(connectionId) => verify(req, connectionId, isCurrent)}
        />
      );
    };
    const choosable = () =>
      !resubmitting() &&
      (requirement().candidates.length > 1 || (requirement().candidates.length === 1 && !selected()));
    return (
      <article
        class="iv-connection-row"
        data-testid="install-required-connection"
        data-provider-source={requirement().provider}
        data-module-local-name={requirement().moduleLocalName}
        data-child-alias={requirement().childAlias ?? ""}
        data-connection-state={selected() ? "connected" : "missing"}
      >
        <div class="iv-connection-head">
          <strong>
            {readableProviderSourceLabel(requirement().provider)}
            {requirement().childAlias ? ` (${requirement().childAlias})` : ""}
          </strong>
          <Badge tone={selected() ? "ok" : "warn"}>
            {selected()
              ? `✓ ${t("installStore.connectionReady")}`
              : requirement().candidates.length > 0
                ? t("installStore.connectionUnselected")
                : t("installStore.connectionMissing")}
          </Badge>
        </div>
        <Show
          when={choosable()}
          fallback={
            <Show when={selected()}>
              {(connection) => <p class="iv-connection-name">{installConnectionLabel(requirement().provider, connection().id, connection().displayName,
                hostOriginFor(connection(), requirement().provider))}</p>}
            </Show>
          }
        >
          <FormField label={t("installStore.destination")} required>
            <Select
              value={selected()?.id ?? ""}
              disabled={busy() || !connectionsEditable()}
              onChange={async (event) => {
                const element = event.currentTarget;
                keepProminent(connectionKey(requirement()));
                // A refused choice must not stay shown: return to the
                // current selection.
                if (!(await attempt().chooseConnection(requirement(), element.value))) {
                  element.value = resolvedSelectedCandidate(requirement())?.id ?? "";
                }
              }}
            >
              <option value="">{t("installStore.chooseConnection")}</option>
              <For each={requirement().candidates}>
                {(candidate) => (
                  <option value={candidate.id} selected={candidate.id === selected()?.id}>
                    {installConnectionLabel(requirement().provider, candidate.id, candidate.displayName,
                      hostOriginFor(candidate, requirement().provider))}
                  </option>
                )}
              </For>
              <Show when={selected() && !requirement().candidates.some((candidate) => candidate.id === selected()!.id) ? selected() : undefined}>
                {(optimistic) => (
                  <option value={optimistic().id} selected>
                    {installConnectionLabel(requirement().provider, optimistic().id, optimistic().displayName,
                      hostOriginFor(optimistic(), requirement().provider))}
                  </option>
                )}
              </Show>
            </Select>
          </FormField>
        </Show>
        <Show when={expiredMatch()}>
          <p class="iv-muted">{t("installStore.reconnectHint")}</p>
          <div class="iv-action-row">
            <Button href="/connections" target="_blank" rel="noopener noreferrer" variant="secondary" size="sm">
              {t("installStore.reconnect")}
            </Button>
            <Button type="button" variant="secondary" size="sm" disabled={busy() || attempt().loading()}
              onClick={() => void attempt().refreshConnections()}>
              {t("installStore.refreshConnections")}
            </Button>
          </div>
        </Show>
        <Show when={!resubmitting() && connectionsEditable()}>
          <div class="iv-action-row">
            <Button
              type="button"
              variant={!open() && !requirement().candidates.length ? "primary" : "secondary"}
              size="sm"
              icon={open() ? <X size={16} /> : <PlugZap size={16} />}
              aria-expanded={open()}
              aria-controls={formId(requirement())}
              onClick={() => toggleConnect(requirement())}
            >
              {open()
                ? t("installStore.closePanel")
                : requirement().candidates.length === 0
                  ? t("installStore.connect")
                  : t("installStore.addConnection")}
            </Button>
          </div>
        </Show>
        <Show when={!expiredMatch() && recovery()}>
          {(key) => (
            <p class="iv-muted" role="status" style={{ "overflow-wrap": "anywhere" }}>
              {t(key(), { provider: requirement().provider, version: requirement().runtimeInputProviderVersion ?? "" })}
            </p>
          )}
        </Show>
        <Show when={(expiredMatch() || recovery() !== "installStore.connectionVersionMissing") && requirement().incompatibleConnectionsHidden && requirement().runtimeInputProviderVersion}>
          {(version) => (
            <p class="iv-muted">
              {t("installStore.connectionVersionFilter", { version: version() })}
            </p>
          )}
        </Show>
        <Show when={!selected()}>
          <DestinationHint attempt={props.attempt} providers={[requirement().provider]} />
        </Show>
        <Show when={rowErrors()[connectionKey(requirement())]}>
          {(message) => <p class="iv-error" role="alert">{message()}</p>}
        </Show>
        <Show when={open()}>
          <div
            class="iv-inline-connect"
            id={formId(requirement())}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !event.defaultPrevented && !isImeComposing(event)) {
                event.preventDefault();
                event.stopPropagation();
                setConnecting(undefined);
                focusToggleIfLost(requirement());
              }
            }}
          >
            {/* The form reads the setup catalog; suspend here, not the page. */}
            <DeferredSettings open>
              <div>
                <InlineConnectionForm />
              </div>
            </DeferredSettings>
          </div>
        </Show>
      </article>
    );
  };

  // Settings are checked against the sheet the person sees, whatever the
  // coordinator is doing now.
  const settingsCheck = createMemo(() => {
    const current = sheet();
    return current ? continueVariables(current, props.attempt.drafts()) : undefined;
  });

  const draftText = (variable: GitInstallPlanVariablePresentation) => {
    const draft = attempt().drafts()[variable.name];
    return draft?.touched || variable.sensitive ? (draft?.value ?? "") : variableInitialText(variable);
  };

  const fieldHint = (variable: GitInstallPlanVariablePresentation) => {
    const description = localizedText(variable.description, "");
    const note = variable.sensitive
      ? variable.type === "json"
        ? `${t("installStore.secretJsonHint")} ${t("installStore.secretHint")}`
        : t("installStore.secretHint")
      : variable.derivedDefault
        ? t("installStore.derivedHint")
        : "";
    return [description, note].filter(Boolean).join(" ") || undefined;
  };

  // The last input can arrive after blur on phones with a converting
  // keyboard. Never submit an intermediate value, even via the Install button.
  const [activeComposition, setActiveComposition] = createSignal<HTMLElement>();
  function fieldEvents(type: (value: string, composing?: boolean) => void, commit: () => void) {
    type TextInput = { readonly currentTarget: HTMLInputElement | HTMLTextAreaElement };
    let composing: HTMLElement | undefined;
    let left = false;
    const end = () => {
      if (composing) setActiveComposition((active) => active === composing ? undefined : active);
      composing = undefined;
    };
    onCleanup(end);
    return {
      onInput: (event: TextInput) => type(event.currentTarget.value, !!composing),
      onCompositionStart(event: TextInput) {
        left = false;
        composing = event.currentTarget;
        setActiveComposition(composing);
      },
      onCompositionEnd(event: TextInput) {
        const input = event.currentTarget;
        if (composing !== input) return;
        // Some keyboards send the committed DOM value here without a final
        // input event. Synchronize it before re-enabling Install.
        type(input.value);
        end();
        if (!left) return;
        left = false;
        queueMicrotask(() => {
          if (!disposed && input.isConnected && !composing && input !== document.activeElement) commit();
        });
      },
      onBlur() {
        if (composing) left = true;
        else commit();
      },
      onKeyDown(event: KeyboardEvent & TextInput) {
        if (event.key === "Enter" && !(event.currentTarget instanceof HTMLTextAreaElement) &&
          !composing && !isImeComposing(event)) {
          event.preventDefault();
          commit();
        }
      },
    };
  }

  const VariableField = (fieldProps: { readonly variable: GitInstallPlanVariablePresentation }) => {
    const variable = () => fieldProps.variable;
    const fieldLocked = () => locked() || variable().userEditable === false;
    const standardUrl = () => {
      const draft = attempt().drafts()[variable().name];
      return !draft?.touched || draft.publicEndpoint !== undefined;
    };
    const suggestedUrl = () => {
      const draft = attempt().drafts()[variable().name];
      return draft?.publicEndpoint?.confirmed && !invalid() ? draft.value : undefined;
    };
    const invalid = () => {
      const check = settingsCheck();
      return Boolean(check && !check.ok && check.invalid.includes(variable().name));
    };
    // A choice counts at once; typed text counts when its field is left.
    const choose = (value: string) => attempt().setDraft(variable().name, value);
    const type = (value: string, composing?: boolean) => attempt().setDraft(variable().name, value, { typing: true, composing });
    const events = fieldEvents(type, () => attempt().commitDraft(variable().name));
    let customUrlInput: HTMLInputElement | undefined;
    return (
      <FormField
        as={isCloudflarePublicUrl(variable()) ? "group" : "label"}
        label={localizedText(variable().label, variable().name)}
        hint={fieldHint(variable())}
        error={invalid() ? t("installStore.settingInvalid") : undefined}
        required={variable().required}
      >
        <Switch
          fallback={
            <Input
              type={variable().sensitive ? "password" : "text"}
              inputmode={variable().type === "number" ? "decimal" : undefined}
              autocomplete={variable().sensitive ? "new-password" : "off"}
              value={draftText(variable())}
              placeholder={variable().sensitive ? undefined : variable().placeholder}
              spellcheck={false}
              disabled={fieldLocked()}
              data-variable-name={variable().name}
              {...events}
            />
          }
        >
          <Match when={isCloudflarePublicUrl(variable())}>
            <div class="iv-public-url" data-testid="install-public-url">
              <Show when={standardUrl()} fallback={
                <Input ref={(el) => { customUrlInput = el; }} type="url" aria-label={localizedText(variable().label, variable().name)} autocomplete="off" value={draftText(variable())} placeholder={variable().placeholder}
                  spellcheck={false} disabled={fieldLocked()} data-variable-name={variable().name}
                  {...events} />
              }>
                <Show when={suggestedUrl()} fallback={
                  <div class="iv-public-url-pending" role="status">
                    <span>{t(attempt().settingsChoicesLoading() ? "installStore.urlLoading" : "installStore.urlUnavailable")}</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      busy={attempt().settingsChoicesLoading()}
                      disabled={fieldLocked() || resubmitting()}
                      onClick={() => void attempt().loadConnectionSettings()}
                    >{t("common.retry")}</Button>
                  </div>
                }>{(url) => <output class="iv-public-url-value" data-variable-name={variable().name}>{url()}</output>}</Show>
              </Show>
              <details
                class="iv-public-url-options"
                data-testid="install-public-url-options"
              >
                <summary>{t("installStore.changePublicUrl")}<ChevronDown size={14} aria-hidden="true" /></summary>
                <div class="iv-public-url-modes" role="group" aria-label={localizedText(variable().label, variable().name)}>
                  <Button type="button" size="sm" variant="secondary" aria-pressed={standardUrl()} disabled={fieldLocked() || resubmitting()}
                    onClick={() => attempt().useStandardPublicUrl(variable().name)}>{t("installStore.standardUrl")}</Button>
                  <Button type="button" size="sm" variant="secondary" aria-pressed={!standardUrl()} disabled={fieldLocked() || resubmitting()}
                    onClick={() => {
                      if (standardUrl()) type(suggestedUrl() ?? "");
                      queueMicrotask(() => { customUrlInput?.focus(); });
                    }}>{t("installStore.customUrl")}</Button>
                </div>
              </details>
            </div>
          </Match>
          {/* A yes/no setting is a choice even when it is write-only: the
              value lives only in this page's memory either way. */}
          <Match when={variable().type === "boolean"}>
            <Select
              value={draftText(variable())}
              disabled={fieldLocked()}
              data-variable-name={variable().name}
              onChange={(event) => choose(event.currentTarget.value)}
            >
              <option value="">{t("installStore.selectValue")}</option>
              <option value="true">{t("installStore.yes")}</option>
              <option value="false">{t("installStore.no")}</option>
            </Select>
          </Match>
          {/* A JSON value gets lines to edit. A write-only one stays a
              password field instead (one line: JSON needs no line breaks),
              so no browser ever shows it as typed. */}
          <Match when={variable().type === "json" && !variable().sensitive}>
            <div>
            <Show when={variable().defaultValue === undefined && !variable().derivedDefault && !resubmitting()}>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              busy={attempt().settingsChoicesLoading()}
              disabled={fieldLocked()}
              onClick={() => void attempt().loadConnectionSettings()}
            >
              {t("installStore.connectionSettings")}
            </Button>
            <For each={attempt().connectionSettings()}>{(choice) =>
              <Button type="button" size="sm" variant="secondary" disabled={fieldLocked()}
                onClick={() => attempt().applyConnectionSettings(variable().name, choice)}>
                {choice.displayName} · {readableProviderSourceLabel(choice.provider)} · {choice.moduleLocalName}
                {choice.childAlias ? ` · ${choice.childAlias}` : ""}{choice.rootAlias ? ` · ${choice.rootAlias}` : ""}: {JSON.stringify(choice.value)}
              </Button>
            }</For>
            </Show>
            <Textarea
              value={draftText(variable())}
              spellcheck={false}
              autocomplete="off"
              disabled={fieldLocked()}
              data-variable-name={variable().name}
              {...events}
            />
            </div>
          </Match>
        </Switch>
      </FormField>
    );
  };

  const variables = () => {
    const current = sheet();
    return current ? sheetVariables(current) : [];
  };
  const requiredNames = createMemo(
    () => variables().filter((variable) => variable.required).map((variable) => variable.name),
    [],
    { equals: sameKeys },
  );
  const optionalNames = createMemo(
    () => variables().filter((variable) => !variable.required).map((variable) => variable.name),
    [],
    { equals: sameKeys },
  );
  const variableFor = (name: string) => variables().find((variable) => variable.name === name);

  // --- name and version ---------------------------------------------------------
  const currentName = () => sheet()?.name.current ?? plan()?.capsule.name ?? "";
  const [explicitName, setExplicitName] = createSignal<{ id?: string; value: string }>();
  const generatedNameHidden = () => Boolean(currentName() && !readableAppTitle(currentName(), "") &&
    !sheet()?.name.conflict && !(explicitName()?.id === plan()?.id && explicitName()?.value === currentName()));
  const nameText = () => attempt().nameDraft() ?? (generatedNameHidden() ? "" : currentName());
  const nameError = () => {
    const typed = attempt().nameDraft()?.trim();
    if (typed !== undefined && typed !== currentName() && !appNameValue(typed)) return t("installStore.invalidName");
    return view().nameProblem === "conflict" ? t("installStore.nameTaken") : undefined;
  };
  const [applyingProposedName, setApplyingProposedName] = createSignal(false);
  const proposedName = () => {
    const current = sheet();
    return current && view().stage === "provide_inputs" && current.name.conflict && !resubmitting() &&
        current.name.proposed !== current.name.current
      ? current.name.proposed
      : undefined;
  };
  const applyProposedName = async (name: string, button?: HTMLButtonElement) => {
    if (applyingProposedName() || busy()) return;
    setApplyingProposedName(true);
    try {
      setExplicitName({ id: plan()?.id, value: name });
      attempt().setNameDraft(name);
      const saved = await attempt().saveName();
      if (saved && !disposed && button) {
        queueMicrotask(() => {
          if (disposed || button.isConnected) return;
          const active = document.activeElement;
          if (!active || active === document.body || active === document.documentElement) {
            const input = document.querySelector<HTMLInputElement>('[data-testid="install-app-name"]');
            if (input?.isConnected && !input.disabled) {
              input.focus({ preventScroll: true });
            } else {
              document.getElementById("iv-sheet-title")?.focus({ preventScroll: true });
            }
          }
        });
      }
    } finally {
      if (!disposed) setApplyingProposedName(false);
    }
  };
  const versionShown = () => {
    const typed = attempt().refDraft();
    if (typed !== undefined) return typed;
    if (attempt().latestSelected()) return "";
    const ref = plan()?.source.ref ?? "";
    return ref === "HEAD" && !props.fromStore ? "" : ref;
  };
  const versionText = () => attempt().versionDraft() ?? versionShown();
  const versionEvents = fieldEvents((value) => attempt().setVersionDraft(value), () => attempt().commitVersion());
  const nameEvents = fieldEvents((value, composing) => {
    const automatic = generatedNameHidden();
    setExplicitName({ id: plan()?.id, value: value.trim() });
    attempt().setNameDraft(automatic && !composing && value === "" ? undefined : value);
  }, () => void attempt().saveName());
  const modulePath = () => sheet()?.modulePath ?? summary()?.modulePath ?? plan()?.installModulePath;
  const explicitlySelected = () => Boolean(plan()?.options.modulePath) && props.storeModulePath !== modulePath();
  const configurationLabel = () => {
    if (moduleAction()) return t("installStore.configurationRequired");
    const selected = modulePath();
    if (selected === undefined) return t("installStore.configurationChecking");
    if (props.storeModulePath === selected) return t("installStore.configurationStore");
    return t(plan()?.options.modulePath === undefined
      ? "installStore.configurationAutomatic"
      : "installStore.configurationSelected");
  };

  const reviewAction = () => {
    const action = props.attempt.response()?.userAction;
    return view().stage === "review" && action?.kind === "review_run" ? action : undefined;
  };
  const [initialReviewSettled, setInitialReviewSettled] = createSignal(
    props.attempt.isFreshSession() || Boolean(props.attempt.pendingBackgroundId()) || !reviewAction(),
  );
  const [initialReviewTimedOut, setInitialReviewTimedOut] = createSignal(false);
  if (!initialReviewSettled()) {
    if (typeof navigator === "undefined" || navigator.onLine !== false) {
      void InstallExecution.preload().catch(() => {});
    }
    const timer = setTimeout(() => {
      if (!disposed) setInitialReviewTimedOut(true);
    }, INITIAL_REVIEW_COALESCE_MS);
    onCleanup(() => clearTimeout(timer));
  }
  createEffect(() => {
    if (!initialReviewSettled() && (!reviewAction() || Boolean(props.attempt.pendingBackgroundId()))) {
      setInitialReviewSettled(true);
    }
  });
  const holdInitialReview = () =>
    !initialReviewSettled() &&
    !initialReviewTimedOut() &&
    !Boolean(props.attempt.pendingBackgroundId()) &&
    Boolean(reviewAction());
  const moduleAction = () => {
    const action = props.attempt.response()?.userAction;
    return view().stage === "choose_module" && action?.kind === "choose_module" ? action : undefined;
  };
  const workingNow = () =>
    !!props.attempt.pendingBackgroundId() || applyActive() || progressOwned() || isActivelyWorking(props.attempt);
  const prominentConnectionKeys = createMemo(() => {
    if (applyActive() || progressOwned() || props.attempt.pendingBackgroundId()) return [];
    const pinned = resolvedInPlace();
    if (workingNow() && pinned.size === 0) return [];
    return rowKeys().filter((key) => {
      const req = requirementFor(key);
      if (!req) return false;
      return !resolvedSelectedCandidate(req) || pinned.has(key);
    });
  }, [], { equals: sameKeys });
  const tuckedConnectionKeys = createMemo(
    () => rowKeys().filter((key) => !prominentConnectionKeys().includes(key)),
    [],
    { equals: sameKeys },
  );
  let title!: HTMLHeadingElement;
  onMount(() => {
    // Do not pull someone back from the Back link or another live control
    // if they have already moved on while the form was downloading.
    if (document.activeElement === document.body) title.focus({ preventScroll: true });
  });
  const showPrimaryConnections = () => prominentConnectionKeys().length > 0;
  // Read the current sheet, never the previous review's target.
  const selectedTargets = createMemo(() => {
    if (workingNow() || summary() || moduleAction() || resubmitting() ||
        view().stage !== "provide_inputs") return [];
    return tuckedConnectionKeys().flatMap((key) => {
      const row = requirementFor(key);
      const selected = row && resolvedSelectedCandidate(row);
      return row && selected ? [{
        provider: row.provider, connectionId: selected.id, displayName: selected.displayName,
        hostOrigin: hostOriginFor(selected, row.provider),
      }] : [];
    });
  });
  const showPrimaryInterfaces = () =>
    !workingNow() && (view().applyBlock === "interfaces" || interfaces().some((row) =>
      row.permissions.length > 0 || (!selectedInterfaceCandidate(row) && row.choice?.kind !== "later")));
  const showPrimarySettings = () =>
    !workingNow() && !summary() && requiredNames().length > 0;
  const hasTuckedRowError = () => {
    const errors = rowErrors();
    return tuckedConnectionKeys().some((key) => Boolean(errors[key]));
  };
  const detailsNeedsReveal = () => {
    const check = settingsCheck();
    return Boolean(
      nameError() ||
        proposedName() ||
        hasTuckedRowError() ||
        (check && !check.ok && check.invalid.some((name) => optionalNames().includes(name))) ||
        props.attempt.sheet()?.resources.some((resource) => !resource.allowed),
    );
  };

  return (
    <section
      class="iv-workbench iv-sheet"
      data-testid="install-configuration"
      data-install-state={view().applyBlock ?? "review"}
      data-apply-started={locked() ? "true" : undefined}
      data-route-pending={holdInitialReview() ? "" : undefined}
      aria-labelledby="iv-sheet-title"
    >
      <div class="iv-section-head iv-visually-hidden">
        <h2 ref={title} id="iv-sheet-title" data-stage-heading tabindex="-1">{t("installStore.sheetTitle")}</h2>
      </div>
      <Show when={holdInitialReview()}>
        <InstallProgressCard
          stage="preparing"
          statusText={t("installStore.checkingSavedApp")}
          testId="install-review-initial-pending"
        />
      </Show>
      <ScreenError attempt={props.attempt} />
      <div class="iv-install-live" data-testid="install-live-status" ref={setStatusMount} hidden={holdInitialReview()} />
      <Show when={runnerReview()}>
        {(review) => <aside class="iv-setup-note" data-testid="install-runner-review">
          <strong role="status">{t(runnerReviewMessage(review().state, billingReadOnly()))}</strong>
          <Show when={review().href && !billingReadOnly()}><p>{t("installStore.runnerReturn")}</p></Show>
          <div class="iv-action-row">
            <Show when={review().retry} keyed>
              {(retry) => <Button type="button" variant="secondary" onClick={retry}>
                {t("installStore.reloadReview")}
              </Button>}
            </Show>
            <Show when={review().href && !billingReadOnly()}>
              <Button href={review().href} target="_blank" rel="noopener noreferrer" variant="primary"
                icon={<ExternalLink size={16} />}>{t("installStore.runnerReview")}</Button>
            </Show>
            <Show when={view().canDiscard && !props.attempt.pendingBackgroundId()}>
              <StopButton attempt={props.attempt} />
            </Show>
          </div>
        </aside>}
      </Show>
      <ProgressLine attempt={props.attempt} hidden={!!runnerReview() || progressOwned() || holdInitialReview()} handoff={props.handoff} />

      <div class="iv-configuration-content" id="iv-configuration-editor" hidden={holdInitialReview()}>
        <Show when={resubmitting()}>
          <aside class="iv-setup-note" role="status" data-testid="install-resubmit">
            <strong>{t("installStore.resubmitTitle")}</strong>
            <p>{t("installStore.resubmitHint")}</p>
          </aside>
        </Show>
        <Show when={moduleAction()}>{(action) => <ModuleChoice attempt={props.attempt} action={action()} />}</Show>
        <Show when={showPrimaryConnections()}>
          <section class="iv-settings iv-connections" data-testid="install-connections" aria-labelledby="iv-connections-title">
            <h3
              id="iv-connections-title"
              classList={{ "iv-visually-hidden": view().applyBlock === "connections" && prominentConnectionKeys().length === 1 }}
            >{t("installStore.cloudConnection")}</h3>
            <For each={prominentConnectionKeys()}>
              {(key) => (
                <Show when={requirementFor(key)}>
                  {(requirement) => <ConnectionRow requirement={requirement()} />}
                </Show>
              )}
            </For>
            <Show when={!moduleAction() && !runnerCostHint(props.attempt) && view().applyBlock === "connections"}>
              <p class="iv-muted">{t("installStore.moduleHint")}</p>
            </Show>
          </section>
        </Show>

        <Show when={showPrimaryInterfaces()}>
          <section class="iv-sheet-block" aria-labelledby="iv-interfaces-title" data-testid="install-interfaces">
            <h3 id="iv-interfaces-title">{t("installStore.interfaces.title")}</h3>
            <For each={interfaceKeys()}>
              {(key, index) => <Show when={interfaceFor(key)}>{(requirement) => <InterfaceRow requirement={requirement()} index={index()} />}</Show>}
            </For>
          </section>
        </Show>

        <Show when={showPrimarySettings()}>
          <section class="iv-settings" aria-label={t("installStore.setupTitle")} data-testid="install-settings">
            <h3>{t("installStore.setupTitle")}</h3>
            <div class="iv-fields">
              <For each={requiredNames()}>
                {(name) => <Show when={variableFor(name)}>{(variable) => <VariableField variable={variable()} />}</Show>}
              </For>
            </div>
          </section>
        </Show>
      </div>

      <Show when={!props.attempt.pendingBackgroundId()} fallback={
        <Show when={!props.attempt.backgroundReadFailed()} fallback={
          <div class="iv-error" role="alert" data-testid="background-install-read-error">
            <span>{t("installStore.progress.readFailed")}</span>
            <Button
              variant="secondary"
              type="button"
              busy={props.attempt.backgroundRetrying()}
              onClick={props.attempt.retryBackgroundRead}
            >
              {t("common.retry")}
            </Button>
          </div>
        }>
          <Show when={!runnerReview()}>
            <InstallProgressCard
              stage="preparing"
              accepted
              statusText={t("installStore.progress.preparingHuman")}
              testId="background-install-progress"
            />
          </Show>
        </Show>
      }>
        <Show when={reviewAction()} fallback={<PlanPreview attempt={props.attempt} detailsMount={detailsMount()}
          cloudflareHosting={installDestination(rows().map(row => row.provider)) === "cloudflare"}
          composing={!!activeComposition()} onCustomerConsentVisible={setCustomerConsentVisible} />}>
          {(action) => (
            <PlanReview
              attempt={props.attempt}
              action={action()}
              hostOriginFor={hostOriginFor}
              fromStore={props.fromStore}
              statusMount={statusMount()}
              detailsMount={detailsMount()}
              hidden={holdInitialReview()}
              onApplyActive={setApplyActive}
              onProgressOwned={setProgressOwned}
              handoff={props.handoff}
              onInitialSettled={() => setInitialReviewSettled(true)}
              onDone={props.onDone}
            />
          )}
        </Show>
      </Show>

      <details
        class="iv-disclosure iv-unified-details"
        data-testid="install-details"
        hidden={holdInitialReview()}
        ref={(element) => revealWhen(element, detailsNeedsReveal)}
      >
        <summary>
          <span>{t("installStore.installSettings")}</span>
          <ChevronDown size={16} aria-hidden="true" />
        </summary>
        <div class="iv-unified-details-body">
          <div class="iv-details-portal" ref={setDetailsMount} />
          <Show when={summary()?.connections.length}>
            <section class="iv-settings iv-connections" aria-label={t("installStore.cloudConnection")}>
            <For each={summary()?.connections}>
              {(connection) => (
                <article class="iv-connection-row" data-testid="install-required-connection"
                  data-provider-source={connection.provider} data-module-local-name={connection.moduleLocalName}
                  data-child-alias={connection.childAlias ?? ""} data-connection-state="selected">
                  <div class="iv-connection-head">
                    <strong>{readableProviderSourceLabel(connection.provider)}{connection.childAlias ? ` (${connection.childAlias})` : ""}</strong>
                    <Show when={connection.autoSelected === true}>
                      <Badge>{t("installStore.interfaces.automatic")}</Badge>
                    </Show>
                  </div>
                  <p class="iv-connection-name">{installConnectionLabel(connection.provider, connection.connectionId, connection.displayName,
                    hostOriginFor({ id: connection.connectionId }, connection.provider))}</p>
                </article>
              )}
            </For>
            </section>
          </Show>
        <Show when={selectedTargets().length}>
          <div data-testid="install-selected-target">
            <dl class="iv-install-target">
              <dt>{t("installStore.planTarget")}</dt>
              <dd>{installDestinations(selectedTargets()).join(locale() === "ja" ? "、" : ", ")}</dd>
            </dl>
            <Show when={props.attempt.response()?.installPlan.runnerComputeProvider !== "operator" &&
              installDestination(selectedTargets().map(row => row.provider)) === "cloudflare"}>
              <DestinationHint attempt={props.attempt} providers={selectedTargets().map(row => row.provider)} />
            </Show>
          </div>
        </Show>
        <Show when={!locked() && !moduleAction() && !customerConsentVisible() && props.attempt.response()?.installPlan.runnerComputeProvider !== "operator" &&
          runnerCostHint(props.attempt)}>
          {(hint) => <p class="iv-muted" data-testid="install-runner-funding">{hint()}</p>}
        </Show>
          <Show when={summary()?.interfaces.length}>
            <section class="iv-sheet-block" aria-label={t("installStore.interfaces.title")}>
            <For each={summary()?.interfaces}>
              {(link) => (
                <article class="iv-connection-row" data-testid="install-required-interface" data-requirement-key={link.requirementKey}>
                  <div class="iv-connection-head">
                    <strong>{interfaceLabel(link.requirementKey)}</strong>
                    <Show when={link.autoSelected}><Badge>{t("installStore.interfaces.automatic")}</Badge></Show>
                  </div>
                  <p class="iv-connection-name">{link.choice.kind === "interface" ? link.displayName || link.choice.interfaceId : t("installStore.interfaces.later")}</p>
                </article>
              )}
            </For>
            </section>
          </Show>
          <Show when={props.provenance}>
            {(content) => <div class="iv-details-provenance">{content()}</div>}
          </Show>

              <Show when={tuckedConnectionKeys().length > 0}>
                <section class="iv-settings iv-connections" data-testid="install-resolved-connections" aria-label={t("installStore.cloudConnection")}>
                  <For each={tuckedConnectionKeys()}>
                    {(key) => (
                      <Show when={requirementFor(key)}>
                        {(requirement) => <ConnectionRow requirement={requirement()} />}
                      </Show>
                    )}
                  </For>
                </section>
              </Show>
          <details
            class="iv-disclosure iv-sub-disclosure"
            data-testid="install-customization"
            ref={(element) => revealWhen(element, () => {
              const check = settingsCheck();
              return nameError() || proposedName() || hasTuckedRowError() || (check && !check.ok && check.invalid.some((name) => optionalNames().includes(name)));
            })}
          >
            <summary>
              <span>{t("installStore.optionalSettings")}</span>
              <ChevronDown size={16} aria-hidden="true" />
            </summary>
            <div class="iv-sub-disclosure-body">
              <div class="iv-choices" data-testid="install-basics" role="group" aria-label={t("installStore.basicsTitle")}>
                <details class="iv-choice iv-version-choice" data-testid="install-version-choice">
                  <summary><span>{t("installStore.versionLabel")}</span><strong>{versionSummaryLabel(versionText(), props.fromStore, t)}</strong><ChevronDown size={16} aria-hidden="true" /></summary>
                  <div class="iv-choice-content">
                  <FormField
                    label={t("installStore.sourceRef")}
                    hint={props.fromStore ? t("installStore.sourceRefStableHint") : t("installStore.sourceRefHint")}
                  >
                    <Input
                      value={versionText()}
                      placeholder={props.fromStore ? t("installStore.sourceRefStable") : undefined}
                      spellcheck={false}
                      disabled={resubmitting() || !plan() || locked()}
                      data-testid="install-version"
                      {...versionEvents}
                    />
                  </FormField>
                  </div>
                </details>
                <div class="iv-configuration-summary" data-testid="install-configuration-choice">
                  <span>{t("installStore.configuration")}</span>
                  <span class="iv-choice-selection">
                    <strong data-testid="install-selected-configuration">{configurationLabel()}</strong>
                    <Show when={!moduleAction() && explicitlySelected() && modulePath() && modulePath() !== "."}>
                      <span class="iv-choice-context">{modulePath()}</span>
                    </Show>
                  </span>
                </div>
              </div>
              <section data-testid="install-name-settings">
                <FormField label={t("installStore.name")} hint={generatedNameHidden() ? undefined : t("installStore.nameHint")}
                  error={nameError()} required={!generatedNameHidden()}>
                  <Input
                    value={nameText()}
                    placeholder={generatedNameHidden() ? t("installStore.nameAutomatic") : undefined}
                    spellcheck={false}
                    disabled={!sheet() || resubmitting() || locked()}
                    data-testid="install-app-name"
                    {...nameEvents}
                  />
                </FormField>
                <Show when={proposedName()}>
                  {(proposed) => (
                    <div class="iv-action-row iv-name-proposal">
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        busy={applyingProposedName() || props.attempt.mutating() === "answer"}
                        disabled={busy() && props.attempt.mutating() !== "answer" && !applyingProposedName()}
                        onClick={(event) => void applyProposedName(proposed(), event.currentTarget)}
                      >
                        {t("installStore.useProposedName", { name: proposed() })}
                      </Button>
                    </div>
                  )}
                </Show>
              </section>
              <Show when={summary()}>
                <div class="iv-action-row">
                  <Button
                    type="button"
                    variant="secondary"
                    busy={props.attempt.mutating() === "replan"}
                    disabled={(busy() && props.attempt.mutating() !== "replan") || locked()}
                    data-testid="install-review-edit"
                    onClick={() => void attempt().editReviewSummary()}
                  >
                    {t("installStore.reviewEdit")}
                  </Button>
                  <p class="iv-muted">{t("installStore.reviewEditHint")}</p>
                </div>
              </Show>
              <Show when={summary()}>
                {(review) => (
                  <div class="iv-fields">
                    <For each={review().settings}>
                      {(setting) => (
                        <FormField label={setting.name}>
                          <output data-variable-name={setting.name}>
                            {setting.sensitive || setting.value === undefined
                              ? t(setting.set ? "installStore.reviewSet" : "installStore.reviewNotSet")
                              : typeof setting.value === "string" ? setting.value : JSON.stringify(setting.value)}
                          </output>
                        </FormField>
                      )}
                    </For>
                  </div>
                )}
              </Show>
              <Show when={!summary() && optionalNames().length > 0}>
                <section data-testid="install-optional-settings">
                  <p class="iv-muted">{t("installStore.optionalSettingsHint")}</p>
                  <div class="iv-fields">
                    <For each={optionalNames()}>
                      {(name) => <Show when={variableFor(name)}>{(variable) => <VariableField variable={variable()} />}</Show>}
                    </For>
                  </div>
                </section>
              </Show>
            </div>
          </details>
        </div>
      </details>
    </section>
  );
}
