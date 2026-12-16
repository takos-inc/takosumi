import { type JSX, onCleanup, Show } from "solid-js";
import { Button } from "./ui/index.ts";
import {
  cancelDashboardRecovery,
  checkingDashboardAsset,
  isLikelyStaleAssetError,
  reloadDashboard,
} from "../lib/chunk-reload.ts";
import { useConfirmDialog } from "../lib/confirm-dialog.ts";
import { createOfflineState, OfflineRouteError } from "../lib/offline.ts";
import { failedRouteModule } from "../lib/route-module.ts";
import { t } from "../i18n/index.ts";

/** Inline recovery fallback for lazy section chunks inside an already-mounted view. */
export default function LazySectionError(props: {
  readonly error: unknown;
  readonly retry: () => void;
  readonly testId?: string;
  readonly class?: string;
  readonly messageClass?: string;
  readonly actionsClass?: string;
  readonly logLabel?: string;
  readonly hasDraft?: () => boolean;
  readonly current?: () => boolean;
  readonly onClose?: () => void;
  readonly closeLabel?: string;
}): JSX.Element {
  const unrequested = props.error instanceof OfflineRouteError;
  const staleAsset = !unrequested &&
    (Boolean(failedRouteModule(props.error)) || isLikelyStaleAssetError(props.error));
  // Isolate only chunk/offline load failures here; unexpected application or
  // readiness errors must bubble to RouteErrorBoundary so the page fails closed.
  if (!unrequested && !staleAsset) throw props.error;
  if (!unrequested) {
    console.error(props.logLabel ?? "[dashboard] Lazy section render error", props.error);
  }
  const offline = createOfflineState();
  const { confirm } = useConfirmDialog();
  const lifetime = new AbortController();
  onCleanup(() => {
    lifetime.abort();
    if (!unrequested) cancelDashboardRecovery(props.error);
  });

  let confirming = false;
  const handleReload = async () => {
    if (offline() || confirming || (props.current && !props.current())) return;
    if (props.hasDraft?.()) {
      confirming = true;
      try {
        const accepted = await confirm({
          title: t("app.settings.leaveConfirm.title"),
          message: t("app.settings.leaveConfirm.body"),
          confirmText: t("errorBoundary.reload"),
          cancelText: t("common.cancel"),
          signal: lifetime.signal,
        });
        if (!accepted || lifetime.signal.aborted || offline() || (props.current && !props.current())) {
          return;
        }
      } finally {
        confirming = false;
      }
    }
    reloadDashboard(props.error);
  };

  return (
    <div
      class={props.class}
      role="alert"
      data-testid={props.testId}
    >
      <p class={props.messageClass ?? "ap-muted"}>
        {unrequested
          ? t(offline() ? "errorBoundary.routeOffline" : "errorBoundary.routeReconnected")
          : t(offline() ? "errorBoundary.routeOffline"
            : staleAsset ? "errorBoundary.routeInterrupted" : "errorBoundary.routeBody")}
      </p>
      <div class={props.actionsClass ?? "ap-row-actions"}>
        <Show when={!staleAsset}>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={unrequested && offline()}
            onClick={() => {
              if (unrequested && offline()) return;
              props.retry();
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
            onClick={() => void handleReload()}
          >
            {t("errorBoundary.reload")}
          </Button>
        </Show>
        <Show when={props.onClose}>
          {(close) => (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => close()()}
            >
              {props.closeLabel ?? t("common.cancel")}
            </Button>
          )}
        </Show>
      </div>
    </div>
  );
}
