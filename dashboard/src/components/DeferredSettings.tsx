import "../styles/settings-surface.css";
import { createEffect, ErrorBoundary, type JSX, on, Show, Suspense } from "solid-js";
import { t } from "../i18n/index.ts";
import { Button } from "./ui/index.ts";

/** A delayed optional form must not block or replace the surrounding list. */
export default function DeferredSettings(props: {
  readonly children: JSX.Element;
  readonly open: boolean;
  readonly onClose?: () => void;
}) {
  const notice = (retry?: () => void) => (
    <Show when={props.open}>
      <div class="tg-settings-actions">
        <p class="tg-settings-note" role={retry ? "alert" : "status"}>
          {t(retry ? "common.fetchFailedGeneric" : "common.loading")}
        </p>
        <Show when={retry}>
          <Button type="button" size="sm" variant="secondary" onClick={retry}>{t("common.retry")}</Button>
        </Show>
        <Show when={props.onClose}>
          <Button type="button" size="sm" variant="ghost" onClick={props.onClose}>{t("conn.add.close")}</Button>
        </Show>
      </div>
    </Show>
  );
  const errorFallback = (_error: unknown, retry: () => void) => {
    // Closing and reopening a deferred panel retries the lazy child instead of
    // staying stuck on a stale error; wait for reopen so closing while offline
    // does not trigger a background retry loop.
    createEffect(
      on(
        () => Boolean(props.open),
        (open) => {
          if (open) retry();
        },
        { defer: true },
      ),
    );
    return notice(retry);
  };
  return (
    <ErrorBoundary fallback={errorFallback}>
      <Suspense fallback={notice()}>{props.children}</Suspense>
    </ErrorBoundary>
  );
}
