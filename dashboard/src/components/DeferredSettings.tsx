import { ErrorBoundary, type JSX, Show, Suspense } from "solid-js";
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
  return (
    <ErrorBoundary fallback={(_, retry) => notice(retry)}>
      <Suspense fallback={notice()}>{props.children}</Suspense>
    </ErrorBoundary>
  );
}
