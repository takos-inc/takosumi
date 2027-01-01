/**
 * What needs the person, or is under way, for one installed app, exactly
 * as the control plane reports it in the app view (`GET /capsules/:id/app`).
 *
 * Consumer-launcher discipline:
 * - Never stack multiple warning banners. Consolidate into AT MOST ONE calm,
 *   concise banner for the single highest-priority actionable issue, with any
 *   extra distinct notices tucked in a quiet collapsed disclosure.
 * - Never leak raw backend snake_case codes on the banner face; technical
 *   details stay inside a subtle collapsed link/disclosure.
 */
import "./app-page-panes.css";
import { createMemo, createResource, createSignal, For, type JSX, Match, Show, Switch } from "solid-js";
import { ExternalLink } from "lucide-solid";
import type { DestroyProviderConnectionReplacement } from "takosumi-contract";
import { Button } from "../../components/ui/index.ts";
import type {
  CapsuleAppAction,
  CapsuleAppProblem,
  CapsuleAppView,
  RunType,
} from "../../lib/control-api-core.ts";
import type { RevisionRetry, RetryRevisionOffer } from "./revision-offers.ts";
import HostRefusalAction from "../../components/run/HostRefusalAction.tsx";
import InitialRetryButton, { RetryTermsUnavailable } from "../../components/run/InitialRetryButton.tsx";
import type { InitialRetryOffer, InitialRetryScope } from "../../lib/initial-retry-offer.ts";
import {
  appVersionChangeBusy,
  appViewIncomplete,
  pendingRecoveryReview,
  primaryProblem,
} from "../../lib/app-page.ts";
import { installAttemptHref, uninstallConnectionsHref } from "../../lib/app-url.ts";
import { appRemovalStateIssue, isAppRemovalRun, undispatchedRemoval } from "../../lib/app-access.ts";
import {
  appUninstallAuthorizationBlocked,
  appUninstallBanner,
  appUninstallConnectionNotice,
  appUninstallExportNote,
  appUninstallFailure,
  appUninstallRecoveryMode,
} from "../../lib/capsule-uninstall.ts";
import {
  appVersionCannotWork,
  hostRefusal,
  runApplyRequiresRecovery,
  runFailureHint,
  runRequiresStateCheck,
} from "../../lib/run-errors.ts";
import { locale, t, type MessageKey } from "../../i18n/index.ts";
import { readyOrUndefined } from "../../lib/resource-read.ts";
import { billingReadOnly } from "../account/lib/billing-display.ts";
import { AppSection } from "./app-ui.tsx";
import CustomerPlanAction from "./CustomerPlanAction.tsx";
import type { CustomerPlanOffer, CustomerPlanPreview } from "./customer-plan-offer.ts";
import { RevisionRecoveryLink } from "./RevisionRecoveryLink.tsx";
import RunPolicyReasons from "./RunPolicyReasons.tsx";
import AppUninstallConnectionRecovery from "./AppUninstallConnectionRecovery.tsx";
import { connectionRecoveryCopy, consolidateAttentionProblems, problemKey } from "./app-attention-problems.ts";
import type { AppDangerActionKind } from "./AppDangerSection.tsx";

export { consolidateAttentionProblems, problemKey };

export interface AttentionActions {
  readonly retry: (problem: CapsuleAppProblem, offeredRevision?: RetryRevisionOffer, initial?: InitialRetryOffer) => void | Promise<void>;
  readonly recheckRetry: () => void;
  readonly retryScreen: (problem: CapsuleAppProblem) => void;
  readonly fixConnection: () => void;
  readonly detach?: () => void;
  readonly removalAlternative?: { readonly label: MessageKey; readonly run: () => void; readonly busy: boolean } | undefined;
  readonly fixInterfaceLink: () => void;
  /** Opens the versions of this installed app. */
  readonly chooseVersion?: () => void;
  readonly continueInstall: () => void;
  readonly cancelUninstall: () => void;
  readonly uninstallNow: () => void;
  readonly reviewUninstallWithConnection: (
    replacements: readonly DestroyProviderConnectionReplacement[],
  ) => void;
  readonly openReview: (runId: string, runType: RunType) => void;
  /** Continues a revision coordinator that stopped moving. */
  readonly continueRevision: (revisionPlanId: string) => void;
  /** Dismisses a warning-level failed read-only plan on a healthy running app. */
  readonly dismissPlan?: (runId?: string) => void;
  /** Discards an unapplied draft inside `install_incomplete`. */
  readonly discardDraft?: () => void;
  /** Starts an update plan to reconcile detected cloud drift. */
  readonly reviewDrift?: () => void;
  readonly reviewCustomerPlan: (offer: CustomerPlanOffer, retryRunId?: string) => Promise<void>;
}

/** The action a problem card offers for its own problem. */
const PROBLEM_ACTION: Readonly<Partial<Record<CapsuleAppProblem["code"], CapsuleAppAction>>> = {
  connection_unavailable: "fix_connection",
  interface_link_unavailable: "fix_interface_link",
  interface_link_degraded: "fix_interface_link",
  interface_link_unset: "fix_interface_link",
  interface_link_approval_pending: "review_interface_link",
  policy_blocked: "retry",
  run_failed: "retry",
  capsule_error: "retry",
  install_incomplete: "continue_install",
  screen_unavailable: "retry_screen",
};

/** Actions whose primary CTA lives directly on the calm banner instead of duplicating in the header. */
const BANNER_OWNED_PRIMARY_ACTIONS = new Set<CapsuleAppAction>([
  "fix_connection",
  "retry",
]);

function sameKeys(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((key, index) => key === b[index]);
}

function sameProblem(
  a: CapsuleAppProblem | undefined,
  b: CapsuleAppProblem | undefined,
): boolean {
  return (
    a === b ||
    (a !== undefined && b !== undefined && JSON.stringify(a) === JSON.stringify(b))
  );
}

function failedRunTitle(problem: CapsuleAppProblem): MessageKey {
  if (problem.runType === "destroy_plan" || problem.runType === "destroy_apply") {
    return "app.problem.uninstallFailed";
  }
  return problem.runType === "apply"
    ? "app.problem.applyFailed"
    : "app.problem.reviewFailed";
}

export default function AppAttentionSection(props: {
  readonly app: CapsuleAppView;
  readonly uninstallScope: string;
  readonly displayName: string;
  /** A review or change is being started, so other changes wait. */
  readonly busy: boolean;
  /** Which action is starting right now, for its busy spinner. */
  readonly startingAction?: CapsuleAppAction | "continue_revision" | "review_drift";
  readonly canUninstall?: boolean;
  readonly canFixConnection?: boolean;
  readonly dismissBusy?: boolean;
  readonly uninstallBusy: boolean;
  readonly busyDangerAction?: AppDangerActionKind;
  readonly screenRetryBusy: boolean;
  readonly error?: string;
  readonly notice?: string;
  /** The run of the review open in this section, if any. */
  readonly reviewRunId?: string;
  /** The current removal Plan that the owner can open in place of the open review. */
  readonly switchableReviewId?: string;
  readonly review: JSX.Element;
  /** The exact destination and target displayed beside the retry action. */
  readonly revisionRetry?: RevisionRetry;
  readonly customerPlanPreview?: CustomerPlanPreview;
  readonly customerRetryRunId?: string;
  readonly initialRetry?: InitialRetryScope;
  /** Exact partial install whose quote/review is currently being resumed. */
  readonly initialRetryInProgress?: InitialRetryScope;
  /** A change was applied after this app view was read, so its failed runs are out of date. */
  readonly runFailuresResolved?: boolean;
  readonly checkingRetry?: boolean;
  readonly retryTermsUnavailable?: boolean;
  /** The version change being prepared is at its compatibility check. */
  readonly checkingCompatibility?: boolean;
  readonly actions: AttentionActions;
}): JSX.Element {
  const app = () => props.app;
  const signInRecovery = () => app().viewerRole === "owner" ? app().signInRecovery : undefined;
  const signInRecoveryWithoutProblem = () => cards().some((problem) => problem.code === "oidc_issuer_mismatch")
    ? undefined : signInRecovery();
  // Keep each value on one line, including pasted names with line separators
  // or text-direction controls. Never put the reference into the support URL.
  const supportReference = () => [
    [t("app.problem.signInReferenceName"), props.displayName],
    [t("app.problem.signInReferenceAppId"), app().capsuleId],
    [t("app.problem.signInReferenceWorkspaceId"), app().workspaceId],
  ].map(([label, value]) => label + "  " +
    (value ?? "").replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]+/gu, " ").trim()).join("\n");
  const first = () => primaryProblem(app());
  /** True when this card's action matches the server's primary action. */
  const isPrimary = (problem: CapsuleAppProblem, action: CapsuleAppAction | undefined) => {
    const primary = first();
    return (
      action !== undefined &&
      app().primaryAction === action &&
      primary !== undefined &&
      problemKey(primary) === problemKey(problem)
    );
  };
  const scheduled = () => app().uninstall.scheduled;
  const uninstallFailed = createMemo(() => appUninstallFailure(app()));
  const recoveryMode = createMemo(() => appUninstallRecoveryMode(app()));
  const recoveryKey = createMemo(() => {
    const mode = recoveryMode();
    return props.canUninstall && props.reviewRunId === undefined && mode
      ? JSON.stringify([
          props.uninstallScope,
          mode,
          mode === "failed" ? app().latestRun?.id : undefined,
        ])
      : undefined;
  });
  const uninstallBlocked = () =>
    app().problems.find((problem) => problem.code === "uninstall_blocked");
  const showUninstallCard = () =>
    Boolean(scheduled() || uninstallFailed() || uninstallBlocked());
  const uninstallConnectionNotice = () =>
    showUninstallCard() ? appUninstallConnectionNotice(app()) : undefined;
  const partialRetryScopeFor = (problem: CapsuleAppProblem) => {
    if (problem.code !== "run_failed" || problem.runType !== "apply" || !problem.runId) return;
    return [props.initialRetryInProgress, props.initialRetry].find(scope =>
      scope !== undefined && scope.runId === problem.runId && !!scope.partialStateVersionId);
  };
  const isSavedPartialInstallFailure = (problem: CapsuleAppProblem) =>
    partialRetryScopeFor(problem) !== undefined;
  const hideResumedPartialInstallFailure = (problem: CapsuleAppProblem) => {
    const inProgress = props.initialRetryInProgress;
    return props.busy && isSavedPartialInstallFailure(problem) && !!inProgress &&
      inProgress.runId === problem.runId &&
      inProgress.partialStateVersionId === partialRetryScopeFor(problem)?.partialStateVersionId;
  };
  // A first Apply can be only partially complete. Resolve its receipt before
  // choosing between a saved install and the generic failure instructions.
  const checkingApply = (problem: CapsuleAppProblem) =>
    props.checkingRetry && problem.code === "run_failed" && problem.runType === "apply" &&
    isPrimary(problem, "retry") && !isSavedPartialInstallFailure(problem);
  const startingSavedReview = () => props.busy && props.reviewRunId === undefined &&
    props.startingAction === "retry" && !!props.initialRetryInProgress?.partialStateVersionId;
  const cards = createMemo(() =>
    consolidateAttentionProblems(
      app().problems.filter(problem => !hideResumedPartialInstallFailure(problem) &&
        !(props.runFailuresResolved && problem.code === "run_failed")),
      uninstallFailed(),
      Boolean(uninstallConnectionNotice()),
    ),
  );
  const leadCard = createMemo(() => cards()[0], undefined, { equals: sameProblem });
  // The app view carries only an error code. A refusal is in the Run's diagnostics.
  const failedRunId = () => {
    const problem = leadCard();
    return problem?.code === "run_failed" && !runApplyRequiresRecovery(problem) ? problem.runId : undefined;
  };
  const [failedRun] = createResource(failedRunId, async (runId) => {
    try {
      const { getRunLogs } = await import("../../lib/control-api-runs-read.ts");
      const { diagnostics } = await getRunLogs(runId, { isCurrent: () => failedRunId() === runId });
      return { runId, diagnostics };
    } catch {
      return undefined; // The card keeps its general explanation.
    }
  });
  const diagnosticsFor = (problem: CapsuleAppProblem) => {
    const run = readyOrUndefined(failedRun);
    return run && problem.code === "run_failed" && problem.runId === run.runId ? run.diagnostics : undefined;
  };
  const refusalFor = (problem: CapsuleAppProblem) => hostRefusal(problem.errorCode, diagnosticsFor(problem));
  const versionCannotWork = (problem: CapsuleAppProblem) => problem.runType === "apply" &&
    appVersionCannotWork(problem.errorCode, diagnosticsFor(problem));
  const secondaryCards = () => cards().slice(1);
  const secondaryKeys = createMemo(
    () => secondaryCards().map(problemKey),
    undefined,
    { equals: sameKeys },
  );
  const cardByKey = () =>
    new Map(cards().map((problem) => [problemKey(problem), problem]));

  /** The app asking for a link, by the usedBy row the problem names. */
  const requesterName = (problem: CapsuleAppProblem) => {
    const row = app().links?.usedBy.find(
      (link) =>
        (problem.interfaceLinkId !== undefined &&
          link.linkId === problem.interfaceLinkId) ||
        (link.consumerCapsuleId === problem.consumerCapsuleId &&
          link.requirementKey === problem.requirementKey),
    );
    return (
      row?.otherApp?.displayName?.[locale()] ||
      row?.otherApp?.name ||
      t("common.unknown")
    );
  };

  const pendingReview = () => {
    const view = app();
    const review = view.progress.review;
    const latest = view.latestRun;
    const awaitingRemovalReview =
      view.state === "needs_attention" &&
      view.applied &&
      !view.uninstall.scheduled &&
      review?.runType === "destroy_plan" &&
      latest?.id === review.runId &&
      latest.type === "destroy_plan" &&
      (latest.status === "waiting_approval" || latest.status === "succeeded");
    return review &&
      (props.canUninstall !== false || !isAppRemovalRun(review.runType)) &&
      review.runId !== props.reviewRunId &&
      (view.state === "installed" || awaitingRemovalReview || pendingRecoveryReview(view))
      ? review
      : undefined;
  };
  const awaitingInput = () => app().progress.installPlanAwaitingInput;
  const resumeInstallHref = () => {
    const attempt = app().progress.installPlanId;
    if (awaitingInput() !== "viewer" || !attempt) return undefined;
    try {
      return installAttemptHref(attempt);
    } catch {
      return undefined;
    }
  };
  const preparing = () =>
    app().progress.revisionPreparing &&
    !app().progress.run &&
    !app().progress.review &&
    !awaitingInput() &&
    props.reviewRunId === undefined;
  const preparingRevisionPlanId = () =>
    preparing() && app().state === "updating" &&
      !(props.checkingCompatibility && props.startingAction === "continue_revision")
      ? app().progress.revisionPlanId
      : undefined;
  const stalledRevision = () =>
    !app().progress.revisionPreparing && props.reviewRunId === undefined
      ? app().progress.revisionPlanId
      : undefined;
  const revisionWaits = () => appVersionChangeBusy(app());
  const screenProblemsUnknown = () => appViewIncomplete(app(), "screen_problems");
  const hasActionableProblem = () =>
    cards().some(
      (problem) => problem.severity === "error" || problem.severity === "warning",
    );
  const onlyNotices = () =>
    cards().length > 0 &&
    cards().every((problem) => problem.severity === "info") &&
    !pendingReview() &&
    !preparing() &&
    !awaitingInput() &&
    !stalledRevision() &&
    props.reviewRunId === undefined;
  const completedNoticeOnly = () =>
    Boolean(props.notice) && !props.error && !props.busy &&
    app().status === "active" && app().state === "installed" &&
    cards().length === 0 && !showUninstallCard() && !screenProblemsUnknown() &&
    !app().progress.run && !app().progress.revisionPreparing &&
    !pendingReview() && !preparing() && !awaitingInput() &&
    !stalledRevision() && props.reviewRunId === undefined;
  const visible = () =>
    app().state !== "uninstalled" &&
    (cards().length > 0 ||
      startingSavedReview() ||
      showUninstallCard() ||
      Boolean(pendingReview()) ||
      preparing() ||
      Boolean(awaitingInput()) ||
      Boolean(stalledRevision()) ||
      screenProblemsUnknown() ||
      props.reviewRunId !== undefined ||
      Boolean(props.error) ||
      Boolean(props.notice));

  const banner = () => appUninstallBanner(app(), props.displayName);
  const authorizationBlocked = () => appUninstallAuthorizationBlocked(app());
  const exportNote = () => appUninstallExportNote(app());
  const teardownRunning = () =>
    scheduled()?.phase === "destroying" &&
    !scheduled()?.blocked &&
    !uninstallFailed();
  const offerCancel = () =>
    props.canUninstall !== false &&
    scheduled()?.cancellable === true &&
    app().primaryAction !== "cancel_uninstall";
  const outcomeUnknown = () => Boolean(appRemovalStateIssue(app()));
  const offerUninstallNow = () =>
    props.canUninstall !== false &&
    !outcomeUnknown() &&
    !teardownRunning() &&
    app().primaryAction !== "uninstall_now" &&
    app().state !== "uninstalling";

  const discardDraftBusy = () =>
    props.busyDangerAction === "confirm_uninstall" ||
    (props.busyDangerAction === undefined && props.uninstallBusy);
  const cancelUninstallBusy = () =>
    props.busyDangerAction === "cancel_uninstall" ||
    (props.busyDangerAction === undefined && props.uninstallBusy);
  const uninstallNowBusy = () =>
    props.startingAction === "uninstall_now" ||
    props.busyDangerAction === "confirm_uninstall";

  // The uninstall card replaces the connection problem card. Preserve the
  // owner's local removal choice there without duplicating the cloud action.
  const detachOnFailedRemoval = () => Boolean(props.actions.detach && props.canUninstall !== false &&
    !scheduled() && uninstallFailed() &&
    (undispatchedRemoval(app()) || (!outcomeUnknown() && uninstallConnectionNotice())));
  const detachButton = () => (
    <Show when={props.actions.detach}>
      {(detach) => <Button type="button" variant="secondary"
        busy={props.busyDangerAction === "force_remove"}
        disabled={(props.busy || props.uninstallBusy) && props.busyDangerAction !== "force_remove"}
        onClick={() => detach()()}>
        {t("app.uninstall.forceRemoveCta")}
      </Button>}
    </Show>
  );
  const signInSupportBody = () => (
    <Show when={supportReference()} keyed>{reference => {
      const [status, setStatus] = createSignal<"copied" | "select">();
      let field!: HTMLTextAreaElement;
      let attempt = 0;
      const copy = async () => {
        const current = ++attempt;
        setStatus(undefined);
        try {
          await navigator.clipboard.writeText(reference);
          if (current === attempt && field.isConnected) setStatus("copied");
        } catch {
          if (current !== attempt || !field.isConnected) return;
          field.focus();
          field.select();
          setStatus("select");
        }
      };
      return (
        <div class="ap-problem-details-body">
          <Show when={signInRecovery()?.currentLoginOrigin}>
            {(origin) => <p data-testid="current-sign-in-origin">{t("app.problem.currentSignInOrigin")}: <bdi>{origin()}</bdi></p>}
          </Show>
          <p>{t("app.problem.signInReferenceHint")}</p>
          <textarea
            ref={field}
            readOnly
            rows={4}
            value={reference}
            aria-label={t("app.problem.signInReferenceTitle")}
            style={{ width: "100%", "box-sizing": "border-box" }}
          />
          <Button variant="secondary" type="button" onClick={() => void copy()}>
            {t("app.problem.signInReferenceCopy")}
          </Button>
          <Show when={status()}>
            {(result) => <p role="status">{t(result() === "copied"
              ? "app.problem.signInReferenceCopied" : "app.problem.signInReferenceSelect")}</p>}
          </Show>
        </div>
      );
    }}</Show>
  );
  const signInSupportDetails = () => (
    <details class="ap-problem-details" data-testid="sign-in-support-reference">
      <summary>{t("app.problem.signInReferenceTitle")}</summary>
      {signInSupportBody()}
    </details>
  );
  const signInStatus = (insideDetails = false) => (
    <Show when={signInRecoveryWithoutProblem()}>
      {(recovery) => <div data-testid="sign-in-recovery-help">
        <p class="ap-muted">
          <span role="status" data-testid="sign-in-recovery-status">
            {t(recovery().status === "mismatch" ? "app.problem.signInRecoveryPending" : "app.problem.signInUnverified")}
          </span>{" "}
          <a class="ap-problem-run-link" href="/support">{t("app.problem.signInSupport")}</a>
        </p>
        {insideDetails
          ? <div data-testid="sign-in-support-reference">{signInSupportBody()}</div>
          : signInSupportDetails()}
      </div>}
    </Show>
  );
  const detailsDisclosure = (runId: string, extra?: JSX.Element) => (
    <details class="ap-problem-details">
      <summary>{t("app.problem.details")}</summary>
      <div class="ap-problem-details-body">
        {extra}
        <a
          class="ap-problem-run-link"
          href={`/runs/${encodeURIComponent(runId)}`}
        >
          <ExternalLink size={14} aria-hidden="true" />
          {t("run.viewExecution")}
        </a>
      </div>
    </details>
  );

  const actionButton = (problem: CapsuleAppProblem, lead: boolean) => {
    const action = PROBLEM_ACTION[problem.code];
    if (
      !action ||
      (isPrimary(problem, action) && !BANNER_OWNED_PRIMARY_ACTIONS.has(action)) ||
      (action === "retry" &&
        (runApplyRequiresRecovery(app().latestRun) ||
          runApplyRequiresRecovery(problem))) ||
      (props.canUninstall === false &&
        (isAppRemovalRun(problem.runType) || problem.code === "uninstall_failed"))
    ) {
      return null;
    }
    // Read only inside the buttons: the cause arrives later, and rebuilding
    // the action here would request its retry terms again.
    const needsChange = () => refusalFor(problem)?.retryable === false || versionCannotWork(problem);
    const variant = () =>
      lead && BANNER_OWNED_PRIMARY_ACTIONS.has(action) && !needsChange() ? "primary" : "secondary";
    switch (action) {
      case "review_interface_link":
        return (
          <Button
            variant="secondary"
            type="button"
            onClick={() => props.actions.fixInterfaceLink()}
          >
            {t("app.action.reviewInterfaceLink")}
          </Button>
        );
      case "fix_interface_link":
        return (
          <Button
            variant="secondary"
            type="button"
            onClick={() => props.actions.fixInterfaceLink()}
          >
            {t("app.action.fixInterfaceLink")}
          </Button>
        );
      case "fix_connection":
        if (props.canFixConnection === false) return null;
        return (
          <>
            <Button variant={variant()} type="button" onClick={() => props.actions.fixConnection()}>
              {t(connectionRecoveryCopy(problem.connectionStatus).action)}
            </Button>
            <Show when={lead && isPrimary(problem, "fix_connection")}>{detachButton()}</Show>
          </>
        );
      case "continue_install":
        return (
          <Button
            variant="secondary"
            type="button"
            busy={props.startingAction === "continue_install"}
            disabled={props.busy && props.startingAction !== "continue_install"}
            onClick={() => props.actions.continueInstall()}
          >
            {t("app.problem.continueInstall")}
          </Button>
        );
      case "retry_screen":
        return (
          <Button
            variant="secondary"
            type="button"
            busy={props.screenRetryBusy}
            onClick={() => props.actions.retryScreen(problem)}
          >
            {t("app.problem.screenRetry")}
          </Button>
        );
      default: {
        const retry = () => isPrimary(problem, "retry") && props.revisionRetry?.runId === problem.runId
          ? props.revisionRetry : undefined;
        const quote = () => {
          const value = retry();
          return value?.status === "ready" ? value : undefined;
        };
        const refusal = () => {
          const value = retry();
          return value?.status === "unavailable" ? value : undefined;
        };
        const busy = () => props.startingAction === "retry";
        const disabled = () => props.busy && !busy();
        return (
          <Switch fallback={
            <Button variant={variant()} type="button" busy={busy()} disabled={disabled()}
              onClick={() => props.actions.retry(problem)}>
              {t(!problem.runId && app().applied ? "app.problem.retryInstalled" : "app.problem.retry")}
            </Button>
          }>
            <Match when={isPrimary(problem, "retry") && props.initialRetry?.runId === problem.runId && props.initialRetry} keyed>
              {(scope) => <InitialRetryButton scope={scope} busy={busy()} blocked={disabled()} secondary={needsChange()}
                failed={() => Boolean(props.error)} submit={async (offer) => props.actions.retry(problem, undefined, offer)} />}
            </Match>
            <Match when={retry()?.status === "checking" || (isPrimary(problem, "retry") && props.checkingRetry)}>
              <p role="status">{t("app.version.checkingDestination")}</p>
            </Match>
            <Match when={isPrimary(problem, "retry") && props.retryTermsUnavailable}>
              <RetryTermsUnavailable refresh={props.actions.recheckRetry} />
            </Match>
            <Match when={refusal()}>
              {(failed) => <>
                <p role="alert">{failed().reason}</p>
                <RevisionRecoveryLink reason={failed().operatorStatus} onReturn={props.actions.recheckRetry} />
                <Button type="button" variant="ghost" size="sm" disabled={props.busy}
                  onClick={props.actions.recheckRetry}>
                  {t("app.version.recheckDestination")}
                </Button>
              </>}
            </Match>
            <Match when={isPrimary(problem, "retry") && !!problem.runId &&
                props.customerRetryRunId === problem.runId && props.customerPlanPreview} keyed>
              {(preview) => <CustomerPlanAction preview={preview}
                retryRunId={problem.runId} busy={busy()} blocked={disabled()}
                submit={props.actions.reviewCustomerPlan} />}
            </Match>
            <Match when={quote()}>
              {(offer) => <div class="ap-retry-offer" data-testid="retry-revision-offer">
                <p>{t("app.version.retryTarget")}: <bdi>{offer().ref}</bdi></p>
                <Show when={offer().destination.customerExecutionDestination}
                  fallback={<p>{t("app.version.runnerDestination")}: <bdi>Takoserver</bdi></p>}>
                  {(destination) => <p>{t("app.version.runnerDestination")}: <bdi>{destination().destinationLabel}</bdi></p>}
                </Show>
                <Button variant={variant()} type="button" busy={busy()} disabled={disabled()}
                  onClick={() => props.actions.retry(problem, offer())}>
                  {t("app.version.retryAction")}
                </Button>
              </div>}
            </Match>
          </Switch>
        );
      }
    }
  };

  const renderProblemCard = (problem: () => CapsuleAppProblem, lead: boolean) => (
    <article
      class={
        problem().severity === "info"
          ? "ap-problem ap-problem-info"
          : problem().severity === "warning"
            ? "ap-problem ap-problem-warn"
            : checkingApply(problem())
              ? "ap-problem ap-problem-info"
              : isSavedPartialInstallFailure(problem())
              ? "ap-problem ap-problem-warn"
            : "ap-problem"
      }
      data-problem={problem().code}
    >
      <Switch>
        <Match when={problem().code === "interface_link_unavailable"}>
          <strong>{t("app.problem.interfaceLinkUnavailable")}</strong>
        </Match>
        <Match when={problem().code === "interface_link_degraded"}>
          <strong>{t("app.problem.interfaceLinkDegraded")}</strong>
        </Match>
        <Match when={problem().code === "interface_link_unset"}>
          <strong>{t("app.problem.interfaceLinkUnset")}</strong>
        </Match>
        <Match when={problem().code === "interface_link_approval_pending"}>
          <strong>
            {t("app.problem.interfaceLinkApprovalPending", {
              name: requesterName(problem()),
            })}
          </strong>
        </Match>
        <Match when={problem().code === "drift_detected"}>
          <strong>{t("app.problem.driftDetected")}</strong>
          <p>{t("app.problem.driftDetectedHint")}</p>
          <Show when={problem().driftSummary}>
            {(summary) => (
              <p class="ap-detail" data-testid="drift-summary">
                {t("app.problem.driftDetectedSummary", {
                  add: summary().add,
                  change: summary().change,
                  destroy: summary().destroy,
                })}
              </p>
            )}
          </Show>
        </Match>
        <Match when={problem().code === "oidc_issuer_mismatch"}>
          <strong>{t("app.problem.signInChanged")}</strong>
          <p>{t(app().viewerRole === "owner" ? "app.problem.signInOwner" : "app.problem.signInMember")}</p>
        </Match>
        <Match when={problem().code === "connection_unavailable"}>
          <strong>{t(connectionRecoveryCopy(problem().connectionStatus).title)}</strong>
          <Show
            when={props.canFixConnection === false}
            fallback={<p>{t(connectionRecoveryCopy(problem().connectionStatus).hint)}</p>}
          >
            <p class="ap-detail" data-testid="connection-owner-only">
              {t("app.problem.connectionOwnerOnly")}
            </p>
          </Show>
        </Match>
        <Match when={problem().code === "policy_blocked"}>
          <strong>{t("app.problem.policyBlocked")}</strong>
          <Show when={problem().dismissible && app().screens.length > 0}>
            <p class="ap-notice" data-testid="healthy-app-reassurance">
              {t("app.problem.healthyStillRunning")}
            </p>
          </Show>
          <p>{t("app.problem.policyBlockedHint")}</p>
          <Show when={problem().runId}>
            {(runId) => <RunPolicyReasons runId={runId()} capsuleId={app().capsuleId} reportLoadFailure />}
          </Show>
        </Match>
        <Match when={problem().code === "run_failed"}>
          <Show when={!checkingApply(problem())}>
            <strong>{t(isSavedPartialInstallFailure(problem())
              ? "app.problem.initialInstallPartial" : failedRunTitle(problem()))}</strong>
          </Show>
          <Show when={!checkingApply(problem()) && problem().dismissible && app().screens.length > 0 && !isSavedPartialInstallFailure(problem())}>
            <p class="ap-notice" data-testid="healthy-app-reassurance">
              {t("app.problem.healthyStillRunning")}
            </p>
          </Show>
          <Show when={refusalFor(problem())} fallback={
            <Show when={!checkingApply(problem()) &&
              (versionCannotWork(problem()) || !isSavedPartialInstallFailure(problem())) &&
              !(problem().runType === "plan" &&
                (problem().errorCode === "plan_failed" || problem().errorCode === "opentofu_plan_failed"))}>
              <p>{runFailureHint(problem().errorCode, diagnosticsFor(problem()))}</p>
            </Show>
          }>
            {(refusal) => <p>{t(refusal().key)}</p>}
          </Show>
        </Match>
        <Match when={problem().code === "capsule_error"}>
          <strong>{t("app.problem.error")}</strong>
          <p>{runRequiresStateCheck(problem()) ? runFailureHint(problem().errorCode) : t("app.problem.errorHint")}</p>
        </Match>
        <Match when={problem().code === "install_incomplete"}>
          <strong>{t("app.problem.installIncomplete")}</strong>
          <p>{t("app.problem.installIncompleteHint")}</p>
        </Match>
        <Match when={problem().code === "screen_unavailable"}>
          <strong>{t("app.problem.screen")}</strong>
          <p>{t("app.problem.screenHint")}</p>
        </Match>
        <Match when={true}>
          <strong>{t("app.problem.error")}</strong>
          <p>{t("app.problem.errorHint")}</p>
        </Match>
      </Switch>
      <div class="ap-row-actions">
        <HostRefusalAction refusal={refusalFor(problem())} billingReadOnly={billingReadOnly()} />
        <Show when={versionCannotWork(problem()) ? props.actions.chooseVersion : undefined}>
          {(choose) => <Button type="button" variant="primary" disabled={props.busy} onClick={() => choose()()}>
            {t("runError.chooseVersionCta")}
          </Button>}
        </Show>
        {actionButton(problem(), lead)}
        <Show when={problem().code === "oidc_issuer_mismatch" && app().viewerRole === "owner"}>
          <Button variant="secondary" href="/support">{t("app.problem.signInSupport")}</Button>
        </Show>
        <Show when={problem().code === "drift_detected" && props.actions.reviewDrift}>
          <Show when={props.customerPlanPreview} keyed fallback={<Button
            variant="secondary" type="button"
            busy={props.startingAction === "review_drift"}
            disabled={props.busy && props.startingAction !== "review_drift"}
            onClick={() => props.actions.reviewDrift?.()}>
            {t("app.problem.driftCheckReview")}
          </Button>}>
            {(preview) => <CustomerPlanAction preview={preview}
              busy={props.startingAction === "review_drift"}
              blocked={props.busy && props.startingAction !== "review_drift"}
              submit={props.actions.reviewCustomerPlan} />}
          </Show>
        </Show>
        <Show when={problem().dismissible && props.actions.dismissPlan}>
          <Button
            variant="ghost"
            type="button"
            busy={props.dismissBusy}
            disabled={props.busy && !props.dismissBusy}
            onClick={() => props.actions.dismissPlan?.(problem().runId)}
          >
            {props.dismissBusy
              ? t("app.problem.dismissingPlan")
              : t("app.problem.dismissPlan")}
          </Button>
        </Show>
        <Show
          when={
            problem().code === "install_incomplete" &&
            props.canUninstall !== false &&
            app().uninstall.mode === "discard" && !outcomeUnknown() &&
            props.actions.discardDraft
          }
        >
          <Button
            variant="ghost"
            type="button"
            busy={discardDraftBusy()}
            disabled={props.busy && !discardDraftBusy()}
            onClick={() => props.actions.discardDraft?.()}
          >
            {t("app.problem.discardDraft")}
          </Button>
        </Show>
      </div>
      <Show when={problem().code === "oidc_issuer_mismatch" && app().viewerRole === "owner"}>
        {signInSupportDetails()}
      </Show>
      <Show when={problem().runId}>{(runId) => detailsDisclosure(runId())}</Show>
    </article>
  );

  return (
    <Show when={visible()}>
      <AppSection
        id="attention"
        visuallyHiddenTitle={app().state === "needs_attention" && !showUninstallCard() &&
          (hasActionableProblem() || pendingRecoveryReview(app()))}
        title={
          showUninstallCard()
            ? t(detachOnFailedRemoval() ? "app.uninstall.failedTitle" : "app.uninstall.title")
            : hasActionableProblem()
              ? t("app.problem.title")
              : onlyNotices() || completedNoticeOnly()
                ? t("app.problem.noticeTitle")
                : t("app.progress.title")
        }
        testId="app-problems"
      >
        <div class="ap-problems">
          <Show when={startingSavedReview()}>
            <p class="ap-muted" role="status" data-progress="remaining-review">{t("app.review.loading")}</p>
          </Show>
          <Show when={showUninstallCard()}>
            <article class="ap-problem" data-problem="uninstall"
              classList={{ "ap-problem-warn": !detachOnFailedRemoval(), "ap-removal-options": detachOnFailedRemoval() }}>
              <Show when={detachOnFailedRemoval()} fallback={
                <>
                  <strong>{banner()}</strong>
                  <Show when={uninstallConnectionNotice()}>
                    {(notice) => <p>{t(notice())}</p>}
                  </Show>
                  <Show when={uninstallFailed()}>
                    {(problem) => <p>{runFailureHint(problem().errorCode)}</p>}
                  </Show>
                </>
              }>
                <strong>{t(undispatchedRemoval(app()) ? "app.uninstall.undispatchedTitle" : "app.problem.connectionErrorTitle")}</strong>
                <p>{t(undispatchedRemoval(app()) ? "app.uninstall.undispatchedHint" : "app.uninstall.forceRemoveHint")}</p>
                <Show when={!uninstallFailed()?.runId}><p>{runFailureHint(uninstallFailed()?.errorCode)}</p></Show>
              </Show>
              <Show when={authorizationBlocked()}>
                <Show when={props.canUninstall !== false && scheduled()?.cancellable === true}>
                  <p>{t("app.uninstall.rescheduleAfterAuthorization")}</p>
                </Show>
              </Show>
              <Show when={exportNote()}>{(note) => <p>{note()}</p>}</Show>
              <div class="ap-row-actions">
                <Show when={detachOnFailedRemoval()}>{detachButton()}</Show>
                <Show when={offerCancel()}>
                  <Button
                    variant="secondary"
                    type="button"
                    busy={cancelUninstallBusy()}
                    disabled={props.busy && !cancelUninstallBusy()}
                    onClick={() => props.actions.cancelUninstall()}
                  >
                    {t("app.uninstall.cancel")}
                  </Button>
                </Show>
                <Show
                  when={uninstallFailed()}
                  fallback={
                    <Show when={offerUninstallNow() && !uninstallConnectionNotice()}>
                      <Button
                        variant="danger"
                        type="button"
                        busy={uninstallNowBusy()}
                        disabled={props.busy && !uninstallNowBusy()}
                        onClick={() => props.actions.uninstallNow()}
                      >
                        {t("app.uninstall.now")}
                      </Button>
                    </Show>
                  }
                >
                  {(problem) => (
                    <Show
                      when={
                        props.canUninstall !== false &&
                        !outcomeUnknown() &&
                        !uninstallConnectionNotice()
                      }
                    >
                      <Button
                        variant={isPrimary(problem(), "retry") ? "primary" : "secondary"}
                        type="button"
                        busy={props.startingAction === "retry"}
                        disabled={props.busy && props.startingAction !== "retry"}
                        onClick={() => props.actions.retry(problem())}
                      >
                        {t("app.problem.retry")}
                      </Button>
                    </Show>
                  )}
                </Show>
                <Show
                  when={
                    uninstallConnectionNotice() === "app.uninstall.connectionUnavailable" &&
                    props.canUninstall !== false && !detachOnFailedRemoval() &&
                    app().primaryAction !== "fix_connection"
                  }
                >
                  <Button
                    variant="secondary"
                    href={uninstallConnectionsHref(app().capsuleId)}
                  >
                    {t("app.uninstall.viewConnections")}
                  </Button>
                </Show>
              </div>
              <Show when={recoveryKey()} keyed>
                {(_scope) => (
                  <AppUninstallConnectionRecovery
                    app={app()}
                    mode={recoveryMode()!}
                    disabled={props.busy}
                    onReview={props.actions.reviewUninstallWithConnection}
                  />
                )}
              </Show>
              <Show when={uninstallFailed()?.runId}>
                {(runId) => detailsDisclosure(runId(), (
                  <Show when={detachOnFailedRemoval()}>
                    <p>{runFailureHint(uninstallFailed()?.errorCode)}</p>
                    <Show when={props.actions.removalAlternative}>
                      {(action) => <Button type="button" variant="secondary" data-testid="app-removal-alternative" busy={action().busy}
                        disabled={!action().busy && (props.busy || props.uninstallBusy)} onClick={() => action().run()}>
                        {t(action().label)}
                      </Button>}
                    </Show>
                    {signInStatus(true)}
                  </Show>
                ))}
              </Show>
            </article>
          </Show>

          {/* At most ONE visible problem banner for the highest-priority actionable issue. */}
          <Show when={leadCard()}>{(problem) => renderProblemCard(problem, true)}</Show>

          {/* Any additional distinct notices stay collapsed so banners never stack. */}
          <Show when={secondaryKeys().length > 0}>
            <details class="ap-more-notices" data-testid="app-more-notices">
              <summary>
                {t("app.problem.moreItems", { n: secondaryKeys().length })}
              </summary>
              <div class="ap-problems">
                <For each={secondaryKeys()}>
                  {(key) => {
                    const problem = createMemo(
                      () => cardByKey().get(key),
                      undefined,
                      { equals: sameProblem },
                    );
                    return (
                      <Show when={problem()}>
                        {(item) => renderProblemCard(item, false)}
                      </Show>
                    );
                  }}
                </For>
              </div>
            </details>
          </Show>

          <Show when={!detachOnFailedRemoval() || !uninstallFailed()?.runId}>{signInStatus()}</Show>

          <Show when={screenProblemsUnknown()}>
            <p class="ap-muted" role="status" data-incomplete="screen_problems">
              {t("app.incomplete.screen_problems")}
            </p>
          </Show>

          <Show when={pendingReview()}>
            {(review) => (
              <article
                class="ap-problem ap-problem-info"
                data-problem="review-waiting"
              >
                <strong>{t(isAppRemovalRun(review().runType)
                  ? "app.progress.uninstallWaiting" : "app.progress.reviewWaiting")}</strong>
                <p>{t(isAppRemovalRun(review().runType)
                  ? "app.progress.uninstallWaitingHint" : "app.progress.reviewWaitingHint")}</p>
                <div class="ap-row-actions">
                  <Button
                    variant="secondary"
                    type="button"
                    disabled={
                      props.busy && props.switchableReviewId !== review().runId
                    }
                    onClick={() =>
                      props.actions.openReview(review().runId, review().runType)
                    }
                  >
                    {t("app.action.review")}
                  </Button>
                </div>
              </article>
            )}
          </Show>

          <Show when={preparing()}>
            <p class="ap-notice" role="status" data-progress="preparing">
              {t(props.checkingCompatibility ? "app.progress.checkingCompatibility" : "app.progress.preparing")}
            </p>
          </Show>

          <Show when={preparingRevisionPlanId()}>
            {(revisionPlanId) => (
              <div class="ap-row-actions">
                <Button
                  variant="secondary"
                  type="button"
                  busy={props.startingAction === "continue_revision"}
                  disabled={props.busy && props.startingAction !== "continue_revision"}
                  onClick={() => props.actions.continueRevision(revisionPlanId())}
                >
                  {t("app.progress.continueRevision")}
                </Button>
              </div>
            )}
          </Show>

          <Show when={awaitingInput()}>
            {(who) => (
              <>
                <p class="ap-notice" role="status" data-progress="awaiting-input">
                  {who() === "viewer" ? t("app.progress.awaitingYourInput") : t("app.progress.awaitingStarterInput")}
                </p>
                <Show when={resumeInstallHref()}>
                  {(href) => (
                    <div class="ap-row-actions">
                      <Button variant="primary" href={href()}>
                        {t("app.problem.continueInstall")}
                      </Button>
                    </div>
                  )}
                </Show>
              </>
            )}
          </Show>

          <Show when={stalledRevision()}>
            {(revisionPlanId) => (
              <article
                class="ap-problem ap-problem-info"
                data-problem="revision-stalled"
              >
                <strong>{t("app.progress.revisionStalled")}</strong>
                <p>
                  {revisionWaits()
                    ? t("app.progress.revisionStalledWaits")
                    : t("app.progress.revisionStalledHint")}
                </p>
                <div class="ap-row-actions">
                  <Button
                    variant="secondary"
                    type="button"
                    busy={props.startingAction === "continue_revision"}
                    disabled={(props.busy && props.startingAction !== "continue_revision") || revisionWaits()}
                    onClick={() => props.actions.continueRevision(revisionPlanId())}
                  >
                    {t("app.progress.continueRevision")}
                  </Button>
                </div>
              </article>
            )}
          </Show>

          <Show when={props.error}>
            {(message) => (
              <p class="wa-error" role="alert">
                {message()}
              </p>
            )}
          </Show>
          <Show when={props.notice}>
            {(message) => (
              <p class="ap-notice" role="status">
                {message()}
              </p>
            )}
          </Show>
          {props.review}
        </div>
      </AppSection>
    </Show>
  );
}
