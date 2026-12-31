/**
 * Lazy-loaded expanded detail body for a connection row in ConnectionsTab.
 *
 * Mounts only when a row's `<details>` opens (and preloads on `<summary>`
 * pointer/focus/touch or `listReturn` handoff) so cold `/connections` avoids
 * shipping expanded-row CSS, app-usage links, date formatters, and row action
 * helpers until a user inspects a connection.
 */
import "./connection-row-details.css";
import { savedHostOrigin } from "./takoform-direct-login.ts";
import {
  ErrorBoundary,
  For,
  lazy,
  Match,
  onMount,
  Show,
  Suspense,
  Switch,
} from "solid-js";
import { A } from "@solidjs/router";
import { RefreshCw } from "lucide-solid";
import type {
  ConnectionSetupCatalog,
  ConnectionUsageSummary,
  ProviderConnection,
} from "../../../lib/control-api-connections.ts";
import type { ConnectionAppRef } from "../../../lib/connection-usage.ts";
import { appPageHref } from "../../../lib/app-url.ts";
import { formatDate, formatDateTime, t } from "../../../i18n/index.ts";
import { Button, Skeleton, Toast } from "../../../components/ui/index.ts";
import {
  isOfflineChunkError,
  isStaleAssetChunkError,
  useLazyChunkError,
} from "../../../lib/lazy-chunk-error.ts";
import { routeModule } from "../../../lib/route-module.ts";
import {
  canReconnectConnection,
  confirmAndRemoveConnection,
  executeConnectionReconnect,
  type ReconnectDirectLoginPending,
  type ReconnectOAuthPending,
} from "./connection-row-actions.ts";

const ConnectionUsageBlock = lazy(
  routeModule(() => import("./ConnectionUsageBlock.tsx")),
);

const preloadUsageBlock = () => {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  void ConnectionUsageBlock.preload().catch(() => {});
};

export interface ProviderUsageReadState {
  readonly revision: string;
  readonly status: "loading" | "error" | "unavailable";
  readonly retrying?: boolean;
}

export interface ConnectionRowDetailsProps {
  readonly connection: ProviderConnection;
  readonly catalog: ConnectionSetupCatalog | undefined;
  readonly onAddHost?: () => void;
  readonly providerLabel: string;
  readonly method?: string;
  readonly embedded?: boolean;
  readonly expiringSoon: boolean;
  readonly usageSummary: ConnectionUsageSummary | undefined;
  readonly restored?: boolean;
  readonly usageReadState: ProviderUsageReadState | undefined;
  readonly onRefreshProviderUsage: (
    connection: ProviderConnection,
    retryButton?: HTMLButtonElement,
  ) => void;
  readonly priorityReturnApp: ConnectionAppRef | undefined;
  readonly appsUsing: (connectionId: string) => readonly ConnectionAppRef[] | undefined;
  readonly usageLoading: boolean;
  readonly loadUsage: (fresh?: boolean) => Promise<void>;
  readonly onRememberAppNavigation: (
    event: MouseEvent,
    connectionId: string,
    capsuleId: string,
  ) => void;
  readonly onMounted?: () => void;
  readonly reconnectingId: string | undefined;
  readonly reconnectOAuthFallback: ReconnectOAuthPending | undefined;
  readonly reconnectDirectLogin: ReconnectDirectLoginPending | undefined;
  readonly onCancelReconnect: () => void;
  readonly testBusy: boolean;
  readonly onTest: (id: string) => Promise<void>;
  readonly preparingRemoveId: string | null;
  readonly removingId: string | null;
  readonly removeBusy: boolean;
  readonly signal: AbortSignal;
  readonly isDisposed: () => boolean;
  readonly isCurrentOwner: () => () => boolean;
  readonly isCurrentForConnection: (connection: ProviderConnection) => (() => boolean) | undefined;
  readonly inUninstallReturnContext: () => boolean;
  readonly beginReconnect: (controller: AbortController, trigger: HTMLElement | null) => boolean;
  readonly setReconnectPopup: (popup: Window | null) => void;
  readonly closeReconnectPopup: () => void;
  readonly finishReconnect: (controller: AbortController, openedPopup: Window | null) => void;
  readonly setReconnectingId: (id: string | undefined) => void;
  readonly setReconnectNotice: (notice: string | undefined) => void;
  readonly setReconnectDirectLogin: (pending: ReconnectDirectLoginPending | undefined) => void;
  readonly setReconnectOAuthFallback: (pending: ReconnectOAuthPending | undefined) => void;
  readonly setReconnectError: (connectionId: string, message: string | undefined) => void;
  readonly clearTestError: (connectionId: string) => void;
  readonly clearFetchedUsageRevision: (connectionId: string) => void;
  readonly markReverifiedUninstallId: (connectionId: string) => void;
  readonly bumpConnectionListRequest: () => void;
  readonly refreshConnections: (isCurrent?: () => boolean) => Promise<void>;
  readonly restoreFocusAfterReconnect: (connectionId: string) => void;
  readonly setPreparingRemoveId: (id: string | null) => void;
  readonly setRemovingId: (id: string | null) => void;
  readonly setRemovalScope: (scope: () => boolean) => void;
  readonly setRemovalError: (message: string | null) => void;
  readonly setRemovalUnconfirmed: (unconfirmed: boolean) => void;
  readonly hasConnection: (connectionId: string) => boolean;
  readonly captureRemovalFocusRowId: (connectionId: string) => string | undefined;
  readonly restoreFocusAfterRemoval: (adjacentConnectionId: string | undefined) => void;
  readonly clearLastCreatedIfMatches: (connectionId: string) => void;
  readonly refetchProviderConnections: (isCurrent?: () => boolean) => Promise<void>;
  readonly onChanged?: () => void;
}

export default function ConnectionRowDetails(props: ConnectionRowDetailsProps) {
  onMount(() => {
    if (
      !props.embedded &&
      props.connection.scope !== "operator" &&
      props.connection.status === "verified" &&
      props.usageSummary?.status !== "unsupported"
    ) {
      preloadUsageBlock();
    }
    props.onMounted?.();
  });

  const id = () => props.connection.id;
  const removable = () => props.connection.scope !== "operator";
  const canReconnect = () =>
    canReconnectConnection(props.connection, props.catalog, props.expiringSoon);

  const runReconnect = (trigger: HTMLElement | null) => {
    if (props.reconnectingId) return;
    void executeConnectionReconnect({
      connection: props.connection,
      catalog: props.catalog,
      providerLabel: props.providerLabel,
      trigger,
      isCurrent: props.isCurrentOwner(),
      isDisposed: props.isDisposed,
      fromUninstall: props.inUninstallReturnContext(),
      inUninstallReturnContext: props.inUninstallReturnContext,
      beginReconnect: props.beginReconnect,
      setReconnectPopup: props.setReconnectPopup,
      closeReconnectPopup: props.closeReconnectPopup,
      finishReconnect: props.finishReconnect,
      setReconnectingId: props.setReconnectingId,
      setReconnectNotice: props.setReconnectNotice,
      setReconnectDirectLogin: props.setReconnectDirectLogin,
      setReconnectOAuthFallback: props.setReconnectOAuthFallback,
      setReconnectError: props.setReconnectError,
      clearTestError: props.clearTestError,
      clearFetchedUsageRevision: props.clearFetchedUsageRevision,
      markReverifiedUninstallId: props.markReverifiedUninstallId,
      bumpConnectionListRequest: props.bumpConnectionListRequest,
      refreshConnections: props.refreshConnections,
      restoreFocusAfterReconnect: props.restoreFocusAfterReconnect,
    });
  };

  const confirmRemove = (trigger: HTMLElement | null) => {
    if (props.preparingRemoveId !== null || props.removeBusy) return;
    if (props.reconnectingId === id()) return;
    const isCurrent = props.isCurrentForConnection(props.connection);
    if (!isCurrent) return;
    void confirmAndRemoveConnection({
      connection: props.connection,
      providerLabel: props.providerLabel,
      trigger,
      signal: props.signal,
      isCurrent,
      isDisposed: props.isDisposed,
      isRemoveBusy: () => props.removeBusy,
      getPreparingRemoveId: () => props.preparingRemoveId,
      setPreparingRemoveId: props.setPreparingRemoveId,
      setRemovingId: props.setRemovingId,
      setRemovalScope: props.setRemovalScope,
      setRemovalError: props.setRemovalError,
      setRemovalUnconfirmed: props.setRemovalUnconfirmed,
      loadUsage: props.loadUsage,
      appsUsing: props.appsUsing,
      hasConnection: props.hasConnection,
      captureRemovalFocusRowId: props.captureRemovalFocusRowId,
      restoreFocusAfterRemoval: props.restoreFocusAfterRemoval,
      clearLastCreatedIfMatches: props.clearLastCreatedIfMatches,
      bumpConnectionListRequest: props.bumpConnectionListRequest,
      refetchProviderConnections: props.refetchProviderConnections,
      onChanged: props.onChanged,
      embedded: props.embedded,
    });
  };

  const usageLine = () => (
    <Show when={!props.embedded}>
      <div class="conn-apps">
        <span class="conn-apps-label">{t("conn.apps.label")}</span>
        <Switch>
          <Match when={props.priorityReturnApp}>
            {(app) => {
              const completeApps = () => props.appsUsing(id());
              const displayApps = () => {
                const complete = completeApps();
                if (!complete) return [app()];
                return complete.map((item) =>
                  item.capsuleId === app().capsuleId ? app() : item,
                );
              };
              return (
                <>
                  <ul class="conn-apps-list">
                    <For each={displayApps()}>
                      {(item) => (
                        <li>
                          <A
                            href={appPageHref(item.capsuleId)}
                            data-connection-app-capsule={item.capsuleId}
                            onClick={(event) =>
                              props.onRememberAppNavigation(event, id(), item.capsuleId)
                            }
                          >
                            {item.name}
                          </A>
                        </li>
                      )}
                    </For>
                  </ul>
                  <Show when={props.usageLoading}>
                    <span class="muted" role="status" aria-label={t("conn.apps.label")}>
                      {t("conn.apps.loading")}
                    </span>
                  </Show>
                  <Show when={!props.usageLoading && !completeApps()}>
                    <span class="muted">{t("conn.apps.unknown")}</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      icon={<RefreshCw size={14} />}
                      busy={props.usageLoading}
                      onClick={() => void props.loadUsage(true)}
                    >
                      {t("common.retry")}
                    </Button>
                  </Show>
                </>
              );
            }}
          </Match>
          <Match when={props.usageLoading}>
            <span class="muted" role="status" aria-label={t("conn.apps.label")}>
              {t("conn.apps.loading")}
            </span>
          </Match>
          <Match when={props.appsUsing(id())}>
            {(apps) => (
              <Show
                when={apps().length > 0}
                fallback={<span class="muted">{t("conn.apps.none")}</span>}
              >
                <ul class="conn-apps-list">
                  <For each={apps()}>
                    {(app) => (
                      <li>
                        <A
                          href={appPageHref(app.capsuleId)}
                          data-connection-app-capsule={app.capsuleId}
                          onClick={(event) =>
                            props.onRememberAppNavigation(event, id(), app.capsuleId)
                          }
                        >
                          {app.name}
                        </A>
                      </li>
                    )}
                  </For>
                </ul>
              </Show>
            )}
          </Match>
          <Match when>
            <span class="muted">{t("conn.apps.unknown")}</span>
            <Button
              variant="ghost"
              size="sm"
              type="button"
              icon={<RefreshCw size={14} />}
              busy={props.usageLoading}
              onClick={() => void props.loadUsage(true)}
            >
              {t("common.retry")}
            </Button>
          </Match>
        </Switch>
      </div>
    </Show>
  );

  return (
    <div class="conn-detail-body">
      <Show when={props.usageSummary?.status !== "unsupported" || props.usageSummary.resumeUrl
        ? props.usageSummary
        : undefined}>
        {(summary) => (
          <ErrorBoundary fallback={(error, retry) => (
            <UsageBlockLoadError error={error} retry={retry} />
          )}>
            <Suspense fallback={<Skeleton variant="row" count={1} />}>
              <ConnectionUsageBlock usage={summary()} />
            </Suspense>
          </ErrorBoundary>
        )}
      </Show>
      <Show when={props.usageReadState}>
        {(readState) => (
          <div
            class="conn-usage-state"
            aria-busy={readState().status === "loading"}
          >
            <Show when={readState().status === "loading"}>
              <span class="muted" role="status">{t("conn.usage.loading")}</span>
            </Show>
            <Show when={readState().status === "error" && props.usageSummary?.status !== "unavailable"}>
              <span class="muted" role="alert">{t("conn.usage.unavailable")}</span>
            </Show>
            <Show when={readState().status === "error" || readState().status === "unavailable" || readState().retrying}>
              <Button
                variant="ghost"
                size="sm"
                type="button"
                icon={<RefreshCw size={14} />}
                aria-disabled={readState().status === "loading"}
                onClick={(event) => props.onRefreshProviderUsage(props.connection, event.currentTarget)}
              >
                {t("conn.usage.retry")}
              </Button>
            </Show>
          </div>
        )}
      </Show>
      <Show when={props.connection.scope === "operator" || props.connection.expiresAt || props.method}>
        <div class="conn-card-meta">
          <Show when={props.method}>
            {(methodLabel) => <span data-testid="conn-method-meta">{methodLabel()}</span>}
          </Show>
          <Show when={props.connection.scope === "operator"}>
            <span>{t("conn.operatorProvided")}</span>
          </Show>
          <Show when={props.connection.expiresAt}>
            {(expiresAt) => (
              <time datetime={expiresAt()} title={formatDateTime(expiresAt())}>
                {t("conn.expiresAt", { date: formatDate(expiresAt()) })}
              </time>
            )}
          </Show>
        </div>
      </Show>
      <Show when={props.connection.scope !== "operator" &&
        ["takoform-v1", "takoform"].includes(props.connection.credentialRecipe?.id ?? "")}>
        <div class="conn-apps">
          <span class="conn-apps-label">{t("conn.directLogin.customEndpointLabel")}</span>
          <code style={{ "overflow-wrap": "anywhere" }}>
            {savedHostOrigin(props.connection) ?? t("conn.host.unknown")}
          </code>
          <Show when={props.connection.credentialRecipe?.id === "takoform-v1"}
            fallback={<span class="muted">{t("conn.host.installHelp")}</span>}>
            <span class="muted">{t("conn.host.changeHelp")}</span>
            <Show when={props.onAddHost}>
              <Button type="button" variant="secondary" size="sm" onClick={() => props.onAddHost?.()}>
                {t("conn.host.add")}
              </Button>
            </Show>
          </Show>
        </div>
      </Show>
      {usageLine()}
      <Show when={props.restored && !props.embedded && props.connection.scope !== "operator" &&
        props.connection.status === "verified" && !props.usageSummary && !props.usageReadState}>
        <Button
          variant="ghost"
          size="sm"
          type="button"
          onClick={(event) => {
            // A restored row has no live usage yet. Keep keyboard focus in the
            // row when this action gives way to its progress and result.
            const button = event.currentTarget;
            if (button === document.activeElement) {
              button.closest("details")?.querySelector("summary")?.focus({ preventScroll: true });
            }
            props.onRefreshProviderUsage(props.connection);
          }}
        >
          {t("conn.usage.show")}
        </Button>
      </Show>
      <Show when={props.reconnectOAuthFallback?.connectionId === id() ? props.reconnectOAuthFallback : undefined}>
        {(pending) => (
          <Toast tone="neutral">
            <span>
              {pending().popupBlocked
                ? t("conn.oauth.popupBlockedHint")
                : t("conn.oauth.waiting")}
            </span>
            <Button
              variant="secondary"
              size="sm"
              href={pending().authorizationUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => pending().detachPopupWatch()}
              onAuxClick={() => pending().detachPopupWatch()}
            >
              {t("conn.oauth.openPage")}
            </Button>
            <Button variant="ghost" size="sm" type="button" onClick={props.onCancelReconnect}>
              {t("common.cancel")}
            </Button>
          </Toast>
        )}
      </Show>
      <Show when={props.reconnectDirectLogin?.connectionId === id() ? props.reconnectDirectLogin : undefined}>
        {(pending) => (
          <Toast tone="neutral">
            <span>{t("conn.reconnect.directLoginPrompt")}</span>
            <Show when={pending().started.userCode}>
              {(code) => (
                <span>
                  {t("conn.directLogin.userCodeLabel")}:{" "}
                  <strong data-testid="direct-login-user-code">{code()}</strong>
                </span>
              )}
            </Show>
            <Button
              variant="secondary"
              size="sm"
              href={pending().verificationUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              {t("conn.directLogin.openVerification")}
            </Button>
            <Button variant="ghost" size="sm" type="button" onClick={props.onCancelReconnect}>
              {t("common.cancel")}
            </Button>
          </Toast>
        )}
      </Show>
      <div class="tg-settings-actions">
        <Show when={canReconnect()}>
          <Button
            variant="primary"
            size="sm"
            type="button"
            data-testid="conn-reconnect-btn"
            busy={props.reconnectingId === id()}
            disabled={Boolean(props.reconnectingId) && props.reconnectingId !== id()}
            onClick={(event) => runReconnect(event.currentTarget)}
          >
            {props.reconnectingId === id()
              ? t("conn.reconnect.busy")
              : t("conn.reconnect.cta")}
          </Button>
        </Show>
        <Button
          variant="secondary"
          size="sm"
          type="button"
          data-testid="conn-test-btn"
          onClick={() => void props.onTest(id())}
          busy={props.testBusy}
          disabled={props.reconnectingId === id()}
        >
          {props.testBusy ? t("conn.testing") : t("conn.test")}
        </Button>
        <Show when={removable()}>
          <Button
            variant="ghost"
            size="sm"
            type="button"
            class="conn-remove"
            onClick={(event) => confirmRemove(event.currentTarget)}
            busy={props.preparingRemoveId === id() || (props.removeBusy && props.removingId === id())}
            disabled={props.removeBusy || props.preparingRemoveId !== null || props.reconnectingId === id()}
          >
            {t("conn.remove.cta")}
          </Button>
        </Show>
      </div>
    </div>
  );
}

/** Isolates chunk/offline load errors for expanded usage details without losing the row. */
function UsageBlockLoadError(props: {
  readonly error: unknown;
  readonly retry: () => void;
}) {
  const unrequested = isOfflineChunkError(props.error);
  const staleAsset = isStaleAssetChunkError(props.error);
  if (!unrequested && !staleAsset) throw props.error;
  const chunkError = useLazyChunkError(props.error, {
    logLabel: "[dashboard] Connection usage block error",
  });
  const { offline } = chunkError;
  const handleRetry = (event: MouseEvent & { currentTarget: HTMLButtonElement }) => {
    if (unrequested && offline()) return;
    const summary = event.currentTarget
      .closest("details")
      ?.querySelector<HTMLElement>(":scope > summary");
    const hadFocus = typeof document !== "undefined" && document.activeElement === event.currentTarget;
    props.retry();
    if (!hadFocus) return;
    queueMicrotask(() => {
      const active = document.activeElement;
      if (active && active !== document.body && active !== document.documentElement) return;
      if (summary?.isConnected) summary.focus({ preventScroll: true });
    });
  };
  return (
    <div class="conn-usage-state" role="alert" data-testid="conn-usage-block-error">
      <span class="muted">
        {unrequested
          ? t(offline() ? "errorBoundary.routeOffline" : "errorBoundary.routeReconnected")
          : t(offline() ? "errorBoundary.routeOffline" : "errorBoundary.routeInterrupted")}
      </span>
      <Show when={!staleAsset}>
        <Button
          variant="ghost"
          size="sm"
          type="button"
          disabled={unrequested && offline()}
          onClick={handleRetry}
        >
          {t("errorBoundary.tryAgain")}
        </Button>
      </Show>
      <Show when={!unrequested}>
        <Button
          variant="ghost"
          size="sm"
          type="button"
          busy={chunkError.isCheckingReload()}
          disabled={offline()}
          onClick={chunkError.reload}
        >
          {t("errorBoundary.reload")}
        </Button>
      </Show>
    </div>
  );
}
