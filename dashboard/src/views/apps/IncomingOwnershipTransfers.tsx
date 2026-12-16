import { createEffect, createMemo, createResource, createSignal, ErrorBoundary, lazy, onCleanup, Show, Suspense } from "solid-js";
import { Button, Toast } from "../../components/ui/index.ts";
import { listIncomingOwnershipTransfers } from "../../lib/control-api-apps-transfers.ts";
import { friendlyError } from "../../lib/error-copy-core.ts";
import { settledOrUndefined } from "../../lib/resource-read.ts";
import { routeModule } from "../../lib/route-module.ts";
import { ensurePageMessages, t } from "../../i18n/index.ts";
import { currentSessionCheck } from "../account/lib/session.ts";

const loadErrorsMessages = () => ensurePageMessages("errors");
const IncomingOwnershipTransfersList = lazy(
  routeModule(() => import("./IncomingOwnershipTransfersList.tsx"), loadErrorsMessages),
);

/** Recipients can discover and accept a transfer without already being a member. */
export default function IncomingOwnershipTransfers(props: {
  readonly id: string;
  readonly onPending: (pending: boolean) => void;
  readonly onChanged: () => Promise<unknown>;
  readonly appNames?: ReadonlyMap<string, string>;
}) {
  const controller = new AbortController();
  const sessionIsCurrent = currentSessionCheck();
  const isCurrent = () => !controller.signal.aborted && sessionIsCurrent();
  const owner = { signal: controller.signal, isCurrent };
  onCleanup(() => controller.abort());
  const [transfers, { refetch }] = createResource(() => listIncomingOwnershipTransfers(owner));
  // Solid's latest accessor can suspend until the first response. Ownership
  // notices should never hold back the app list or flash stale rows during retry.
  const incoming = () => settledOrUndefined(transfers);
  createEffect(() => props.onPending((incoming()?.length ?? 0) > 0));
  const hasEverHadIncoming = createMemo<boolean>(
    (loaded) => loaded || (incoming()?.length ?? 0) > 0,
    false,
  );
  const [error, setError] = createSignal<string>();

  return (
    <>
      <Show when={transfers.error}>
        <Toast tone="error">
          {friendlyError(transfers.error, t).message}
          <Button variant="secondary" type="button" busy={transfers.loading} onClick={() => { setError(undefined); void refetch(); }}>{t("common.retry")}</Button>
        </Toast>
      </Show>
      <Show when={error()}>
        {(message) => (
          <Toast tone="error" onDismiss={() => setError(undefined)}>
            {message()}
          </Toast>
        )}
      </Show>
      <Show when={hasEverHadIncoming()}>
        <ErrorBoundary
          fallback={(cause, retry) => (
            <Toast tone="error">
              {friendlyError(cause, t).message}
              <Button variant="secondary" type="button" onClick={retry}>{t("common.retry")}</Button>
            </Toast>
          )}
        >
          <Suspense
            fallback={
              <Show when={(incoming()?.length ?? 0) > 0}>
                <section id={props.id} class="av-incoming-transfers" tabindex="-1" aria-label={t("app.sharing.incomingApp")} aria-busy="true" />
              </Show>
            }
          >
            <IncomingOwnershipTransfersList
              id={props.id}
              incoming={incoming() ?? []}
              appNames={props.appNames}
              owner={owner}
              onError={setError}
              onRefetch={refetch}
              onChanged={props.onChanged}
            />
          </Suspense>
        </ErrorBoundary>
      </Show>
    </>
  );
}
