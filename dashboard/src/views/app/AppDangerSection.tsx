import "./app-page-panes.css";
import { ErrorBoundary, type JSX, lazy, Show, Suspense } from "solid-js";
import type { DestroyProviderConnectionReplacement } from "takosumi-contract";
import LazySectionError from "../../components/LazySectionError.tsx";
import { Button } from "../../components/ui/index.ts";
import type { CapsuleAppView } from "../../lib/control-api-core.ts";
import {
  appUninstallConnectionNotice,
  appUninstallImpactMessage,
  appUninstallRecoveryMode,
} from "../../lib/capsule-uninstall.ts";
import { uninstallConnectionsHref } from "../../lib/app-url.ts";
import { routeModule } from "../../lib/route-module.ts";
import { appRemovalStateIssue, undispatchedRemoval } from "../../lib/app-access.ts";
import { runFailureHint } from "../../lib/run-errors.ts";
import { locale, t } from "../../i18n/index.ts";
import { AppSection } from "./app-ui.tsx";

export {
  executeCancelUninstall,
  executeCheckReservedRemovalReview,
  executeConfirmAndUninstall,
  executeForceRemoveCapsule,
  executeRetryUninstallRead,
  executeScheduleUninstall,
} from "./app-uninstall-actions.ts";

const AppUninstallConnectionRecovery = lazy(routeModule(() => import("./AppUninstallConnectionRecovery.tsx")));

export type AppDangerActionKind =
  | "confirm_uninstall"
  | "force_remove"
  | "schedule_uninstall"
  | "cancel_uninstall"
  | "retry_read";

export interface AppDangerController {
  readonly capsuleId: () => string;
  readonly displayName: () => string;
  readonly ownsPage: () => boolean;
  readonly hasSettingsDraft: () => boolean;
  readonly uninstallScope: () => string;
  readonly uninstallBusy: () => boolean;
  readonly busyDangerAction?: () => AppDangerActionKind | undefined;
  readonly reviewBusy: () => boolean;
  readonly hasActiveReview: () => boolean;
  readonly startingUninstallNow: () => boolean;
  readonly hasUninstallRecovery: () => boolean;
  readonly uninstallPlanUnconfirmed: () => boolean;
  readonly hasPendingUninstallReview: () => boolean;
  readonly onConfirmAndUninstall: () => void;
  readonly onForceRemove?: () => void;
  readonly onScheduleUninstall: () => void;
  readonly onReviewUninstallWithConnection: (replacements: readonly DestroyProviderConnectionReplacement[]) => void;
  readonly loadingFallback: () => JSX.Element;
}

export default function AppDangerSection(props: {
  readonly id?: string;
  readonly app: CapsuleAppView;
  readonly controller: AppDangerController;
}): JSX.Element {
  const view = () => props.app;
  const ctrl = props.controller;
  const stateIssue = () => appRemovalStateIssue(view());
  const uninstallConnectionNotice = () => appUninstallConnectionNotice(view());
  const graceDays = () => {
    const terms = view().uninstall;
    return terms.mode === "scheduled" ? terms.graceDays : undefined;
  };
  const uninstallScheduleLabel = () => {
    const days = graceDays();
    if (days === 0) return t("app.uninstall.scheduleWithoutGrace");
    return days === undefined ? t("app.uninstall.schedule") : t("app.uninstall.scheduleAfter", { days });
  };
  const uninstallImpact = () =>
    appUninstallImpactMessage(view().uninstall.impact?.usedBy, ctrl.displayName(), locale());
  const confirmBusy = () =>
    ctrl.startingUninstallNow() ||
    ctrl.busyDangerAction?.() === "confirm_uninstall" ||
    (ctrl.busyDangerAction === undefined && view().uninstall.mode === "discard" && ctrl.uninstallBusy());
  const scheduleBusy = () =>
    ctrl.busyDangerAction?.() === "schedule_uninstall" ||
    (ctrl.busyDangerAction === undefined && ctrl.uninstallBusy());
  const forceRemoveBusy = () =>
    ctrl.busyDangerAction?.() === "force_remove" ||
    (ctrl.busyDangerAction === undefined && ctrl.uninstallBusy());
  const detachBlocked = () =>
    otherDangerBusy(forceRemoveBusy()) || ctrl.reviewBusy() || ctrl.hasActiveReview() ||
    ctrl.hasUninstallRecovery() || ctrl.uninstallPlanUnconfirmed() ||
    (Boolean(stateIssue()) && !undispatchedRemoval(view()));
  const otherDangerBusy = (selfBusy: boolean) => ctrl.uninstallBusy() && !selfBusy;
  const recoveryErrorFallback = (error: unknown, retry: () => void) => (
    <LazySectionError
      error={error}
      retry={retry}
      testId="app-danger-recovery-error"
      logLabel="[dashboard] App danger recovery error"
      hasDraft={ctrl.hasSettingsDraft}
      current={ctrl.ownsPage}
    />
  );

  const detach = () => (
    <Show when={view().applied && ctrl.onForceRemove}>
      <div class="ap-row-actions" data-testid="app-detach-from-takosumi">
        <Button
          variant="secondary"
          type="button"
          busy={forceRemoveBusy()}
          disabled={detachBlocked()}
          onClick={() => ctrl.onForceRemove?.()}
        >
          {t("app.uninstall.forceRemoveCta")}
        </Button>
        <p class="ap-muted">{t(undispatchedRemoval(view()) ? "app.uninstall.undispatchedHint" : "app.uninstall.forceRemoveHint")}</p>
      </div>
    </Show>
  );

  return (
    <AppSection
      id={props.id ?? "danger"}
      title={t("app.uninstall.title")}
      subtitle={
        undispatchedRemoval(view()) ? t("app.uninstall.undispatchedTitle")
          : stateIssue() ? runFailureHint(stateIssue())
          : view().uninstall.mode === "discard"
            ? t("app.uninstall.bodyUnapplied", { name: ctrl.displayName() })
            : uninstallConnectionNotice() ? undefined : t("app.uninstall.bodyImmediate")
      }
      testId="app-uninstall"
    >
      <Show when={uninstallConnectionNotice()}>
        {(notice) => <>
          {detach()}
          <p role="status">{t(notice())}</p>
        </>}
      </Show>
      <Show when={uninstallImpact()}>
        {(impact) => <p class="ap-muted">{impact()}</p>}
      </Show>
      <Show when={view().incomplete?.includes("links")}>
        <p class="ap-muted">{t("app.links.unreadable")}</p>
      </Show>
      <Show when={!stateIssue() && appUninstallRecoveryMode(view()) === "unavailable" && ctrl.uninstallScope()} keyed>
        {(_scope) => (
          <ErrorBoundary fallback={recoveryErrorFallback}>
            <Suspense fallback={ctrl.loadingFallback()}>
              <AppUninstallConnectionRecovery
                app={view()}
                mode="unavailable"
                disabled={ctrl.reviewBusy() || ctrl.uninstallBusy() || ctrl.hasActiveReview()}
                onReview={ctrl.onReviewUninstallWithConnection}
              />
            </Suspense>
          </ErrorBoundary>
        )}
      </Show>
      <div class="ap-row-actions">
        <Show when={uninstallConnectionNotice() === "app.uninstall.connectionUnavailable" &&
          appUninstallRecoveryMode(view()) !== "unavailable"}>
          <Button variant="secondary" href={uninstallConnectionsHref(ctrl.capsuleId())}>{t("app.uninstall.viewConnections")}</Button>
        </Show>
        <Show
          when={view().uninstall.mode === "discard"}
          fallback={
            <Show when={appUninstallRecoveryMode(view()) !== "unavailable"}>
              <Button
                variant="danger"
                type="button"
                busy={confirmBusy()}
                disabled={
                  (ctrl.reviewBusy() && !ctrl.startingUninstallNow()) ||
                  otherDangerBusy(confirmBusy()) ||
                  ctrl.hasUninstallRecovery() ||
                  Boolean(uninstallConnectionNotice()) ||
                  ctrl.uninstallPlanUnconfirmed() ||
                  Boolean(stateIssue())
                }
                onClick={ctrl.onConfirmAndUninstall}
              >
                {t("app.uninstall.cta")}
              </Button>
            </Show>
          }
        >
          <Button
            variant="danger"
            type="button"
            busy={confirmBusy()}
            disabled={Boolean(stateIssue()) || otherDangerBusy(confirmBusy()) || ctrl.reviewBusy()}
            onClick={ctrl.onConfirmAndUninstall}
          >
            {t("app.uninstall.cta")}
          </Button>
        </Show>
      </div>
      <Show when={!stateIssue() && view().uninstall.mode === "scheduled" && !ctrl.hasPendingUninstallReview()}>
        <details class="ap-uninstall-schedule-disclosure" data-testid="app-uninstall-schedule-options">
          <summary>{t("app.uninstall.scheduleToggle")}</summary>
          <div class="ap-uninstall-schedule-body">
            <Button
              variant="secondary"
              type="button"
              busy={scheduleBusy()}
              disabled={otherDangerBusy(scheduleBusy()) || ctrl.reviewBusy() || ctrl.uninstallPlanUnconfirmed()}
              onClick={ctrl.onScheduleUninstall}
            >
              {uninstallScheduleLabel()}
            </Button>
          </div>
        </details>
      </Show>
      <Show when={!uninstallConnectionNotice()}>{detach()}</Show>
    </AppSection>
  );
}
