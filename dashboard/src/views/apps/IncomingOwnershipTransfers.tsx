import { createEffect, createMemo, createResource, createSignal, ErrorBoundary, lazy, onCleanup, Show, Suspense } from "solid-js";
import { Button, Toast } from "../../components/ui/index.ts";
import {
  cancelDashboardRecovery,
  checkingDashboardAsset,
  isLikelyStaleAssetError,
  reloadDashboard,
} from "../../lib/chunk-reload.ts";
import { listIncomingOwnershipTransfers } from "../../lib/control-api-apps-transfers.ts";
import { friendlyError } from "../../lib/error-copy-core.ts";
import { createOfflineState, OfflineRouteError } from "../../lib/offline.ts";
import { settledOrUndefined } from "../../lib/resource-read.ts";
import { failedRouteModule, routeModule } from "../../lib/route-module.ts";
import { ensurePageMessages, t } from "../../i18n/index.ts";
import { currentSessionCheck } from "../account/lib/session.ts";

const loadErrorsMessages = () => ensurePageMessages("errors");
const IncomingOwnershipTransfersList = lazy(
  routeModule(() => import("./IncomingOwnershipTransfersList.tsx"), loadErrorsMessages),
);

function IncomingTransfersLoadError(props: {
  readonly cause: unknown;
  readonly retry: () => void;
}) {
  const unrequested = props.cause instanceof OfflineRouteError;
  const staleAsset =
    !unrequested &&
    (Boolean(failedRouteModule(props.cause)) || isLikelyStaleAssetError(props.cause));
  const offline = createOfflineState();
  if (!unrequested) {
    console.error("[dashboard] Incoming ownership transfers load error", props.cause);
  }
  onCleanup(() => {
    if (!unrequested) cancelDashboardRecovery(props.cause);
  });

  return (
    <Toast tone="error">
      {unrequested
        ? t(offline() ? "errorBoundary.routeOffline" : "errorBoundary.routeReconnected")
        : staleAsset
          ? t(offline() ? "errorBoundary.routeOffline" : "errorBoundary.routeInterrupted")
          : friendlyError(props.cause, t).message}
      <Show when={!staleAsset}>
        <Button
          variant="secondary"
          type="button"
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
          variant="secondary"
          type="button"
          busy={checkingDashboardAsset(props.cause)}
          disabled={offline()}
          onClick={() => {
            if (offline()) return;
            reloadDashboard(props.cause);
          }}
        >
          {t("errorBoundary.reload")}
        </Button>
      </Show>
    </Toast>
  );
}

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
            <IncomingTransfersLoadError cause={cause} retry={retry} />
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
