import "../styles/settings-surface.css";
import { createEffect, ErrorBoundary, type JSX, on, Show, Suspense } from "solid-js";
import { t } from "../i18n/index.ts";
import { useLazyChunkError } from "../lib/lazy-chunk-error.ts";
import { Button } from "./ui/index.ts";

function DeferredSettingsError(props: {
  readonly error: unknown;
  readonly open: boolean;
  readonly retry: () => void;
  readonly onClose?: () => void;
}) {
  const chunkError = useLazyChunkError(props.error, {
    logLabel: "[dashboard] Deferred settings load error",
  });
  const { offline, isOfflineError: unrequested, isStaleAsset: staleAsset } = chunkError;

  // Closing and reopening a deferred panel retries the lazy child when back
  // online and not a post-deploy stale chunk; wait for reopen so closing while
  // offline or stale-asset does not trigger a background retry loop.
  createEffect(
    on(
      () => Boolean(props.open),
      (open) => {
        if (open && !staleAsset && !offline()) props.retry();
      },
      { defer: true },
    ),
  );

  return (
    <Show when={props.open}>
      <div class="tg-settings-actions">
        <p class="tg-settings-note" role="alert">
          {unrequested
            ? t(offline() ? "errorBoundary.routeOffline" : "errorBoundary.routeReconnected")
            : staleAsset
              ? t(offline() ? "errorBoundary.routeOffline" : "errorBoundary.routeInterrupted")
              : t("common.fetchFailedGeneric")}
        </p>
        <Show when={!staleAsset}>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={offline()}
            onClick={() => {
              if (offline()) return;
              props.retry();
            }}
          >
            {t(unrequested ? "errorBoundary.tryAgain" : "common.retry")}
          </Button>
        </Show>
        <Show when={staleAsset}>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            busy={chunkError.isCheckingReload()}
            disabled={offline()}
            onClick={chunkError.reload}
          >
            {t("errorBoundary.reload")}
          </Button>
        </Show>
        <Show when={props.onClose}>
          <Button type="button" size="sm" variant="ghost" onClick={props.onClose}>{t("conn.add.close")}</Button>
        </Show>
      </div>
    </Show>
  );
}

/** A delayed optional form must not block or replace the surrounding list. */
export default function DeferredSettings(props: {
  readonly children: JSX.Element;
  readonly open: boolean;
  readonly onClose?: () => void;
}) {
  const loadingNotice = () => (
    <Show when={props.open}>
      <div class="tg-settings-actions">
        <p class="tg-settings-note" role="status">
          {t("common.loading")}
        </p>
        <Show when={props.onClose}>
          <Button type="button" size="sm" variant="ghost" onClick={props.onClose}>{t("conn.add.close")}</Button>
        </Show>
      </div>
    </Show>
  );
  return (
    <ErrorBoundary
      fallback={(error, retry) => (
        <DeferredSettingsError
          error={error}
          open={props.open}
          retry={retry}
          onClose={props.onClose}
        />
      )}
    >
      <Suspense fallback={loadingNotice()}>{props.children}</Suspense>
    </ErrorBoundary>
  );
}
