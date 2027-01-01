/**
 * Lazy interactive review / decision / retry panel for `/runs/:id`.
 *
 * Keeps approval, deploy, destructive double-confirmation, cancel, retry,
 * restart-from-latest-source, cost summary, and action-error UI out of cold
 * non-interactive `/runs/:id` visits (e.g. `running` or `succeeded` apply runs)
 * while preloading inside `RunView`'s `preloadInitialReviewChunks()` on
 * interactive review/failed/queued runs so first paint settles with 0 CLS.
 *
 * IMPORTANT: Never import `run-decision-actions.ts` here — mutation code stays
 * strictly lazy-on-intent/click via `props.preloadDecisionActions` / action
 * callbacks.
 */
import {
  type Component,
  createMemo,
  ErrorBoundary,
  type JSX,
  Show,
  Suspense,
} from "solid-js";
import type { Capsule, Run } from "../../lib/control-api-core.ts";
import { initialRetryScope, needsRecoveryQuote, sameRetryScope, type InitialRetryOffer } from "../../lib/initial-retry-offer.ts";
import HostRefusalAction from "../../components/run/HostRefusalAction.tsx";
import InitialRetryButton, { RetryTermsUnavailable } from "../../components/run/InitialRetryButton.tsx";
import type { RunCostDisplayState } from "../../lib/run-cost.ts";
import type { CostSummaryProps } from "../../components/run/CostSummary.tsx";
import type { ConfirmDialogOptions } from "../../lib/confirm-dialog.ts";
import { isTerminalRunStatus } from "../../lib/run-logs.ts";
import { billingReadOnly } from "../account/lib/billing-display.ts";
import { billingSetupUrlForRunFailure, type HostRefusal } from "../../lib/run-errors.ts";
import { hasPlatformExtensionCapability, isTakosEmbeddedRuntime, runtimeStandaloneAccountOrigin } from "../../lib/runtime-capabilities.ts";
import {
  canApproveRun,
  isDeployApprovalCandidate,
  isFirstInstallReview,
} from "../../lib/run-approval.ts";
import { canCancelRun } from "../../lib/run-cancel.ts";
import { operationLabel } from "../../lib/labels.ts";
import { appPageHref } from "../../lib/app-url.ts";
import { fetchFailedMessage } from "../../lib/error-copy-core.ts";
import { t } from "../../i18n/index.ts";
import { Button, Skeleton } from "../../components/ui/index.ts";
import type { ApplyAttempt } from "./run-apply-recovery.ts";

export interface RunApprovalActionRefs {
  approve?: HTMLButtonElement;
  cancel?: HTMLButtonElement;
  deploy?: HTMLButtonElement;
  destructiveConfirm?: HTMLButtonElement;
  retryPlan?: HTMLButtonElement;
}

export interface RunApprovalDecisionConfirmation {
  readonly controller: AbortController;
  readonly isCurrent: () => boolean;
}

export interface RunApprovalPanelProps {
  readonly run: Run;
  readonly runLatest: () => Run | undefined;
  readonly runEpoch: () => number;
  readonly isRouting: () => boolean;
  readonly ownsApply: (attempt: ApplyAttempt) => boolean;
  readonly appName: () => string | undefined;
  readonly capsuleId: () => string | null;
  readonly capsuleLoading: () => boolean;
  readonly capsuleError: () => unknown;
  readonly refetchCapsule: () => unknown;
  readonly CostSummary: Component<CostSummaryProps>;
  readonly preserveReview: boolean;
  readonly lazySectionFallback: (error: unknown, retry: () => void) => JSX.Element;
  readonly isDeployableRun: (r: Run) => boolean;
  readonly deployApprovalConsumed: (r: Run) => boolean;
  readonly deployCtaReady: (r: Run) => boolean;
  readonly requiresDestructiveConfirmation: (r: Run) => boolean;
  readonly canApproveCurrentRun: (r: Run | undefined) => boolean;
  readonly heldUninstallApp: (r: Run | undefined) => string | undefined;
  readonly linkedApplyHref: (r: Run) => string | undefined;
  readonly isPolicyBlockedReview: (r: Run) => boolean;
  readonly connectionVerificationRequired: () => boolean;
  readonly canRestartFailedInitialPlan: () => boolean;
  readonly failedPlanNeedsCapsuleRetry: () => boolean;
  readonly ordinaryRetryAllowed: () => boolean;
  readonly hostRefusal: () => HostRefusal | undefined;
  /** The app's versions, when the one in this Run can never pass. */
  readonly chooseVersionHref: () => string | undefined;
  readonly cancellable: () => boolean;
  readonly applied: () => boolean;
  readonly costLoading: () => boolean;
  readonly costRead: () => unknown;
  readonly costDisplay: () => RunCostDisplayState | undefined;
  readonly costBlocked: () => boolean;
  readonly canApplyWithCost: () => boolean;
  readonly retryCost: (trigger?: HTMLElement) => Promise<void>;
  readonly setNeedsConfirm: (value: boolean) => void;
  readonly groupReturnPath: () => string | undefined;
  readonly verifiedAppHistoryReturnKey: (appId: string) => string | undefined;
  readonly appReturnHref: (id: string) => string;
  readonly navigate: (
    path: string,
    options?: { readonly state?: unknown; readonly scroll?: boolean },
  ) => void;
  readonly confirm: (options: ConfirmDialogOptions) => Promise<boolean>;
  readonly decisionConfirmation: () => RunApprovalDecisionConfirmation | undefined;
  readonly setDecisionConfirmation: (
    next: RunApprovalDecisionConfirmation | undefined,
  ) => void;
  readonly decisionLoadError: () => string | null;
  readonly unconfirmedApply: () => ApplyAttempt | undefined;
  readonly checkingApply: () => boolean;
  readonly approve: {
    readonly busy: () => boolean;
    readonly error: () => string | null;
    readonly run: (attempt: ApplyAttempt) => Promise<unknown>;
  };
  readonly cancel: {
    readonly busy: () => boolean;
    readonly error: () => string | null;
    readonly run: (attempt: ApplyAttempt) => Promise<unknown>;
  };
  readonly deploy: {
    readonly busy: () => boolean;
    readonly error: () => string | null;
    readonly run: (confirmedReview?: boolean) => Promise<unknown>;
  };
  readonly recheckApply: {
    readonly busy: () => boolean;
    readonly run: () => Promise<unknown>;
  };
  readonly restartFailedInitialPlan: {
    readonly busy: () => boolean;
    readonly error: () => string | null;
    readonly run: () => Promise<unknown>;
  };
  readonly retryCapsule: () => Capsule | undefined;
  readonly retryPlan: {
    readonly busy: () => boolean;
    readonly error: () => string | null;
    readonly run: (offer?: InitialRetryOffer) => Promise<unknown>;
  };
  readonly preloadDecisionActions: () => void;
  readonly preloadRetryActions: () => void;
  readonly actionRefs: RunApprovalActionRefs;
  readonly restoreRunActionFocus: (
    trigger: HTMLElement | null | undefined,
    preferred: readonly (() => HTMLElement | undefined)[],
  ) => void;
  readonly summaryHeadingRef: () => HTMLElement | undefined;
}

export default function RunApprovalPanel(props: RunApprovalPanelProps) {
  const confirmApprove = async (): Promise<void> => {
    const r = props.runLatest();
    if (
      props.isRouting() ||
      !r ||
      !props.canApproveCurrentRun(r) ||
      props.approve.busy() ||
      props.heldUninstallApp(r)
    ) {
      return;
    }
    if (props.cancel.busy()) return;
    const trigger = props.actionRefs.approve;
    const attempt = { plan: r, epoch: props.runEpoch() };
    if (!props.ownsApply(attempt)) return;
    if (r.type !== "destroy_plan") {
      await props.approve.run(attempt);
      if (props.ownsApply(attempt)) {
        props.restoreRunActionFocus(trigger, [
          () => props.actionRefs.deploy,
          () => props.actionRefs.destructiveConfirm,
          props.summaryHeadingRef,
        ]);
      }
      return;
    }
    const name = props.appName();
    const pending = {
      controller: new AbortController(),
      isCurrent: () =>
        !props.isRouting() &&
        props.ownsApply(attempt) &&
        props.canApproveCurrentRun(props.runLatest()) &&
        !props.cancel.busy() &&
        !props.heldUninstallApp(r),
    };
    props.setDecisionConfirmation(pending);
    const ok = await props.confirm({
      title: t("run.approveConfirm.destroyTitle"),
      message: name
        ? t("run.approveConfirm.destroyMessage", { name })
        : t("run.approveConfirm.destroyMessageGeneric"),
      confirmText: t("run.approve"),
      cancelText: t("common.cancel"),
      danger: true,
      signal: pending.controller.signal,
    });
    if (props.decisionConfirmation() === pending) {
      props.setDecisionConfirmation(undefined);
    }
    if (
      !ok ||
      !props.ownsApply(attempt) ||
      !props.canApproveCurrentRun(props.runLatest()) ||
      props.approve.busy() ||
      props.heldUninstallApp(r)
    ) {
      return;
    }
    if (props.cancel.busy()) return;
    await props.approve.run(attempt);
    if (props.ownsApply(attempt)) {
      props.restoreRunActionFocus(trigger, [
        () => props.actionRefs.deploy,
        () => props.actionRefs.destructiveConfirm,
        props.summaryHeadingRef,
      ]);
    }
  };

  const confirmCancel = async (): Promise<void> => {
    const r = props.runLatest();
    if (
      props.isRouting() ||
      !r ||
      !canCancelRun(r) ||
      props.cancel.busy() ||
      props.approve.busy()
    ) {
      return;
    }
    const trigger = props.actionRefs.cancel;
    const attempt = { plan: r, epoch: props.runEpoch() };
    if (!props.ownsApply(attempt)) return;
    const operation = operationLabel(r?.type);
    const name = props.appName();
    const pending = {
      controller: new AbortController(),
      isCurrent: () => {
        const current = props.runLatest();
        return (
          !props.isRouting() &&
          props.ownsApply(attempt) &&
          current !== undefined &&
          canCancelRun(current) &&
          !props.approve.busy()
        );
      },
    };
    props.setDecisionConfirmation(pending);
    const ok = await props.confirm({
      title: t("run.cancelConfirm.title"),
      message: name
        ? t("run.cancelConfirm.message", { name, operation })
        : t("run.cancelConfirm.messageGeneric", { operation }),
      confirmText: t("run.cancelConfirm.cta"),
      cancelText: t("run.cancelConfirm.keep"),
      danger: true,
      signal: pending.controller.signal,
    });
    if (props.decisionConfirmation() === pending) {
      props.setDecisionConfirmation(undefined);
    }
    const current = props.runLatest();
    if (
      !ok ||
      !props.ownsApply(attempt) ||
      !current ||
      !canCancelRun(current) ||
      props.cancel.busy() ||
      props.approve.busy()
    ) {
      return;
    }
    await props.cancel.run(attempt);
    if (props.ownsApply(attempt)) {
      props.restoreRunActionFocus(trigger, [
        () => props.actionRefs.retryPlan,
        props.summaryHeadingRef,
      ]);
    }
  };

  const CostSummary = props.CostSummary;
  const inDashboard = () => hasPlatformExtensionCapability("takosumi.web-billing.v1") && !isTakosEmbeddedRuntime();
  const r = () => props.run;
  const retryScope = createMemo(() => initialRetryScope(r(), props.retryCapsule()), undefined, {
    equals: sameRetryScope,
  });

  return (
    <>
      {/* cost (backend values only). A failed read is an explicit
          unknown-cost line, never silence; a rated-zero or
          billing-disabled cost renders nothing unless blocked. */}
      <Show when={props.isDeployableRun(r()) && props.costLoading() && !props.costRead()}>
        <p class="wa-cost-line" role="status">{t("run.cost.loading")}</p>
      </Show>
      <Show when={props.isDeployableRun(r()) ? props.costDisplay() : undefined}>
        {(state) => (
          <>
            <ErrorBoundary fallback={props.lazySectionFallback}>
              <Suspense fallback={<p class="wa-cost-line" role="status">{t("run.cost.loading")}</p>}>
                <CostSummary state={state()} preserveReview={props.preserveReview} />
              </Suspense>
            </ErrorBoundary>
            <Show when={state().kind === "unavailable" || (props.preserveReview && props.costBlocked())}>
              <Button
                variant="secondary"
                size="sm"
                type="button"
                busy={props.costLoading()}
                onClick={(event) => void props.retryCost(event.currentTarget)}
              >
                {t("run.cost.retry")}
              </Button>
            </Show>
          </>
        )}
      </Show>

      {/* primary action */}
      <div class="wa-form-actions">
        <Show when={props.linkedApplyHref(r())}>
          {(href) => <Button variant="secondary" href={href()}>{t("run.viewExecution")}</Button>}
        </Show>
        <Show
          when={
            (canApproveRun(r()) ||
              (isDeployApprovalCandidate(r()) && !props.deployApprovalConsumed(r()))) &&
            props.heldUninstallApp(r())
          }
        >
          {(id) => (
            <>
              <p role="status">{t("app.uninstall.replacementReviewUnconfirmed")}</p>
              <Button variant="secondary" href={appPageHref(id())}>{t("run.backToApp")}</Button>
            </>
          )}
        </Show>
        <Show when={props.canApproveCurrentRun(r()) && !props.heldUninstallApp(r())}>
          <Button
            ref={(el: HTMLButtonElement) => {
              props.actionRefs.approve = el;
            }}
            variant={r().type === "destroy_plan" ? "danger" : "primary"}
            type="button"
            disabled={props.cancel.busy()}
            busy={props.approve.busy()}
            onPointerEnter={props.preloadDecisionActions}
            onFocus={props.preloadDecisionActions}
            onTouchStart={props.preloadDecisionActions}
            onClick={() => void confirmApprove()}
          >
            {props.approve.busy() ? t("run.approving") : t("run.approve")}
          </Button>
        </Show>

        {/* Deploy CTA counts aren't trustworthy until the logs
            land — hold the deploy / destructive gate as a skeleton
            so it doesn't flash the wrong button first. */}
        <Show when={props.isDeployableRun(r()) && !props.deployCtaReady(r())}>
          <Skeleton variant="row" count={1} />
        </Show>

        <Show
          when={
            !props.applied() &&
            props.isDeployableRun(r()) &&
            props.deployCtaReady(r()) &&
            !props.requiresDestructiveConfirmation(r())
          }
        >
          <Button
            ref={(el: HTMLButtonElement) => {
              props.actionRefs.deploy = el;
            }}
            variant={r().type === "destroy_plan" ? "danger" : "primary"}
            type="button"
            disabled={!props.canApplyWithCost()}
            busy={props.deploy.busy()}
            onPointerEnter={props.preloadDecisionActions}
            onFocus={props.preloadDecisionActions}
            onTouchStart={props.preloadDecisionActions}
            onClick={() => void props.deploy.run(undefined)}
          >
            {props.deploy.busy()
              ? t("run.deploying")
              : props.costBlocked()
                ? t("run.deployBlocked")
                : t(isFirstInstallReview(r()) ? "op.create" : "run.deploy")}
          </Button>
        </Show>

        <HostRefusalAction refusal={props.hostRefusal()} billingReadOnly={billingReadOnly()} />
        <Show when={props.chooseVersionHref()}>
          {(href) => <Button href={href()} variant="primary">{t("runError.chooseVersionCta")}</Button>}
        </Show>
        <Show when={r().status === "failed" ? billingSetupUrlForRunFailure(r().errorCode, runtimeStandaloneAccountOrigin(), { readOnly: billingReadOnly() }) : undefined}>
          {(setupUrl) => (
            <Button
              href={inDashboard() ? "/account/usage?intent=management" : setupUrl()}
              target={inDashboard() ? undefined : "_blank"}
              rel="noopener noreferrer"
              variant="primary"
            >
              {t(setupUrl().endsWith("/payment-method") ? "runError.billingSetupCta" : "runError.billingReviewCta")}
            </Button>
          )}
        </Show>

        {/* Same-source first-install retries preserve their exact
            review; an installed app's change repeats the change
            its plan records (lib/run-retry.ts). */}
        <Show
          when={
            Boolean(r().capsuleId) &&
            props.ordinaryRetryAllowed() &&
            ((isTerminalRunStatus(r().status) && r().status !== "succeeded") ||
              props.isPolicyBlockedReview(r()) ||
              props.connectionVerificationRequired())
          }
        >
          <Show when={retryScope()} keyed fallback={
            <Show when={needsRecoveryQuote(r(), props.retryCapsule())} fallback={
              <Button
                ref={(el: HTMLButtonElement) => {
                  props.actionRefs.retryPlan = el;
                }}
                variant="secondary"
                type="button"
                disabled={props.restartFailedInitialPlan.busy()}
                busy={props.retryPlan.busy()}
                onPointerEnter={props.preloadRetryActions}
                onFocus={props.preloadRetryActions}
                onTouchStart={props.preloadRetryActions}
                onClick={() => void props.retryPlan.run()}
              >
                {t("run.retryPlan")}
              </Button>
            }>
              <RetryTermsUnavailable refresh={props.refetchCapsule} />
            </Show>
          }>
            {(scope) => (
              <InitialRetryButton
                scope={scope}
                blocked={props.restartFailedInitialPlan.busy() || props.isRouting()}
                busy={props.retryPlan.busy()}
                failed={() => Boolean(props.retryPlan.error())}
                secondary={props.hostRefusal()?.retryable === false || props.chooseVersionHref() !== undefined}
                trigger={(el) => { props.actionRefs.retryPlan = el; }}
                preload={props.preloadRetryActions}
                submit={(offer) => props.retryPlan.run(offer)}
              />
            )}
          </Show>
        </Show>

        {/* A failed first-install Plan must abandon its never-
            applied Capsule before resolving fresh source. Retrying
            the same Plan would reuse its immutable stale snapshot. */}
        <Show when={props.canRestartFailedInitialPlan()}>
          <Button
            variant="secondary"
            type="button"
            disabled={props.retryPlan.busy()}
            busy={props.restartFailedInitialPlan.busy()}
            onPointerEnter={props.preloadRetryActions}
            onFocus={props.preloadRetryActions}
            onTouchStart={props.preloadRetryActions}
            onClick={() => void props.restartFailedInitialPlan.run()}
          >
            {t("run.restartLatestSource")}
          </Button>
        </Show>

        <Show when={props.cancellable()}>
          <Button
            ref={(el: HTMLButtonElement) => {
              props.actionRefs.cancel = el;
            }}
            variant="ghost"
            type="button"
            disabled={props.approve.busy()}
            busy={props.cancel.busy()}
            onPointerEnter={props.preloadDecisionActions}
            onFocus={props.preloadDecisionActions}
            onTouchStart={props.preloadDecisionActions}
            onClick={() => void confirmCancel()}
          >
            {t("run.cancel")}
          </Button>
        </Show>
      </div>

      {/* destructive double-confirmation */}
      <Show
        when={
          !props.applied() &&
          props.requiresDestructiveConfirmation(r()) &&
          props.deployCtaReady(r())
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
            disabled={props.deploy.busy()}
            onClick={() => {
              props.setNeedsConfirm(false);
              const groupPath = props.groupReturnPath();
              if (groupPath) {
                props.navigate(groupPath);
                return;
              }
              const id = props.capsuleId();
              if (!id) {
                props.navigate("/apps");
                return;
              }
              const key = props.verifiedAppHistoryReturnKey(id);
              props.navigate(
                props.appReturnHref(id),
                key ? { state: { takosumiAppHistory: key }, scroll: false } : undefined,
              );
            }}
          >
            {t("run.stopGoBack")}
          </Button>
          <Button
            ref={(el: HTMLButtonElement) => {
              props.actionRefs.destructiveConfirm = el;
            }}
            variant="danger"
            type="button"
            disabled={!props.canApplyWithCost()}
            busy={props.deploy.busy()}
            onPointerEnter={props.preloadDecisionActions}
            onFocus={props.preloadDecisionActions}
            onTouchStart={props.preloadDecisionActions}
            onClick={() => void props.deploy.run(true)}
          >
            {props.deploy.busy()
              ? t("run.deploying")
              : props.costBlocked()
                ? t("run.deployBlocked")
                : t("run.destructiveConfirm")}
          </Button>
        </div>
      </Show>

      <Show when={props.failedPlanNeedsCapsuleRetry()}>
        <div class="wa-stack" data-testid="run-capsule-retry">
          <p class="wa-error" role="alert">
            {fetchFailedMessage(props.capsuleError(), t)}
          </p>
          <div class="wa-form-actions">
            <Button
              variant="secondary"
              type="button"
              busy={props.capsuleLoading()}
              onClick={() => void props.refetchCapsule()}
            >
              {t("common.retry")}
            </Button>
          </div>
        </div>
      </Show>

      <Show when={props.decisionLoadError()}>
        {(m) => (
          <p class="wa-error" role="alert">
            {m()}
          </p>
        )}
      </Show>
      <Show when={props.approve.error()}>
        {(m) => (
          <p class="wa-error" role="alert">
            {m()}
          </p>
        )}
      </Show>
      <Show when={props.unconfirmedApply()}>
        <p class="wa-error" role="alert">{t("run.applyUnconfirmed")}</p>
        <Button
          variant="secondary"
          type="button"
          disabled={props.deploy.busy()}
          busy={props.checkingApply() || props.recheckApply.busy()}
          onPointerEnter={props.preloadDecisionActions}
          onFocus={props.preloadDecisionActions}
          onTouchStart={props.preloadDecisionActions}
          onClick={() => void props.recheckApply.run()}
        >
          {t("common.retry")}
        </Button>
      </Show>
      <Show when={!props.unconfirmedApply() && props.deploy.error()}>
        {(m) => (
          <p class="wa-error" role="alert">
            {m()}
          </p>
        )}
      </Show>
      <Show when={props.retryPlan.error()}>
        {(m) => (
          <p class="wa-error" role="alert">
            {m()}
          </p>
        )}
      </Show>
      <Show when={props.restartFailedInitialPlan.error()}>
        {(m) => (
          <p class="wa-error" role="alert">
            {m()}
          </p>
        )}
      </Show>
      <Show when={r().status !== "cancelled" && props.cancel.error()}>
        {(m) => (
          <p class="wa-error" role="alert">
            {m()}
          </p>
        )}
      </Show>
    </>
  );
}
