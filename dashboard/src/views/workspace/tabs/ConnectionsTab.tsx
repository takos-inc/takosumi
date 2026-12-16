/**
 * 接続 — the behavior "connect my cloud". Lists personal connections at /connections
 * (or workspace connections in the retained embedded surface) on the
 * session-authed control surface (`/api/v1/connections*`), and for each one
 * shows which installed apps use it, a test, and removal that names the
 * affected apps. The create form (guided recipe fields, provider OAuth popup,
 * or keys for a cloud without a guided method) lives in
 * ../connections/ConnectionCreateForm.tsx; this component owns the list, the
 * per-connection test / remove state, and the first test of each connection
 * the form saves.
 *
 * Which apps use a connection is derived from each app's provider bindings
 * (lib/connection-usage.ts). The install review embeds this component with
 * `embedded` and skips that read: there the question is which connection to
 * pick, not who already uses it.
 *
 * A credential OAuth callback redirects to `/connections?connected=1` plus an
 * opaque `connection_id` / `connection_status`, which the router forwards here
 * query-intact; the one-time banner reads and strips those params. `/new` links
 * may also include a safe `return=/new?...` target so users can create a
 * connection, then jump back to the install.
 */
import "../../../styles/connections-views.css";
import {
  batch,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  ErrorBoundary,
  lazy,
  on,
  onCleanup,
  For,
  Match,
  Show,
  Suspense,
  Switch,
} from "solid-js";
import { A, useLocation } from "@solidjs/router";
import { createVisibleUsageObserver } from "../connections/visible-usage.ts";
import { ArrowLeft, ChevronRight, Plug, Plus, RefreshCw, Search, X } from "lucide-solid";
import type { CredentialRecipe } from "takosumi-contract";
import { credentialRecipePresentationText } from "../../account/lib/connections.ts";
import { ActionError, createAction } from "../../account/lib/action.tsx";
import { currentSessionCheck } from "../../account/lib/session.ts";
import {
  providerConnectionStatusLabel,
  providerConnectionTone,
} from "../../../lib/labels.ts";
import { useConfirmDialog } from "../../../lib/confirm-dialog.ts";
import { friendlyError } from "../../../lib/error-copy.ts";
import type { InstallReturnContext } from "../../../lib/install-return-context.ts";
import { appOwnershipAvailable } from "../../../lib/control-api-core.ts";
import {
  type ConnectionOAuthSetup,
  type ConnectionSetupCatalog,
  type ConnectionUsageSummary,
  type ProviderConnection,
  type TakoformV1DirectLoginStartResponse,
  connectionSetupCatalog,
  getConnectionUsage,
  listProviderConnections,
  revokeConnection,
  testConnection,
} from "../../../lib/control-api-connections.ts";
import { readableProviderSourceLabel } from "../../../lib/provider-labels.ts";
import { providerConnectionDisplayName } from "../../../lib/provider-connections.ts";
import type {
  ConnectionAppRef,
  ConnectionUsage,
  ConnectionUsageReadOptions,
} from "../../../lib/connection-usage.ts";
import { formatDate, formatDateTime, locale, t } from "../../../i18n/index.ts";
import {
  Badge,
  Button,
  EmptyState,
  Skeleton,
  Toast,
} from "../../../components/ui/index.ts";
import DeferredSettings from "../../../components/DeferredSettings.tsx";
import {
  cancelDashboardRecovery,
  checkingDashboardAsset,
  isLikelyStaleAssetError,
  reloadDashboard,
} from "../../../lib/chunk-reload.ts";
import { createOfflineState, OfflineRouteError } from "../../../lib/offline.ts";
import { readyOrUndefined } from "../../../lib/resource-read.ts";
import { failedRouteModule, routeModule } from "../../../lib/route-module.ts";
import {
  CONNECTION_LIST_RETURN_STATE_KEY,
  readConnectionListReturn,
  rememberConnectionListReturn,
} from "../connections/connection-details-state.ts";
import { appPageHref, uninstallReturnHref } from "../../../lib/app-url.ts";
import { currentWorkspaceId } from "../../../lib/workspace-state.ts";
import { onListInteraction, restoreListFocus } from "../../../lib/list-return.ts";
import {
  currentListReturnScope,
  forgetConnectionsReturn,
  readConnectionsReturn,
  rememberConnectionsReturn,
} from "../../../lib/list-return-cache.ts";
import { isImeComposing } from "../../../lib/ime.ts";

type InstallReturnContextModule = typeof import("../../../lib/install-return-context.ts");
type ConnectionUsageSummaryModule = typeof import("../../../lib/connection-usage-summary.ts");
type UninstallReplacementReadyModule = typeof import("../../../lib/uninstall-replacement-ready.ts");

const ConnectionCreateForm = lazy(routeModule(() => import("../connections/ConnectionCreateForm.tsx")));
const ConnectionUsageBlock = lazy(routeModule(() => import("../connections/ConnectionUsageBlock.tsx")));
const loadOAuthPopup = routeModule(() => import("../../../lib/connection-oauth-popup.ts"));
const loadConnectionUsageModule = routeModule(() => import("../../../lib/connection-usage.ts"));
const loadConnectionUsageSummaryModule = routeModule(
  () => import("../../../lib/connection-usage-summary.ts"),
);
const loadInstallReturnContextModule = routeModule(
  () => import("../../../lib/install-return-context.ts"),
);
const loadUninstallReplacementReadyModule = routeModule(
  () => import("../../../lib/uninstall-replacement-ready.ts"),
);

let cachedInstallReturnContextModule: InstallReturnContextModule | undefined;
let cachedConnectionUsageSummaryModule: ConnectionUsageSummaryModule | undefined;
let cachedUninstallReplacementReadyModule: UninstallReplacementReadyModule | undefined;

const preloadCreateForm = () => {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  void ConnectionCreateForm.preload().catch(() => {});
};

const preloadUsageBlock = () => {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  void ConnectionUsageBlock.preload().catch(() => {});
};

export { preloadCreateForm as preloadConnectionCreateForm };

const INSTALL_RETURN_QUERY_PARAM = "return";
const INSTALL_RETURN_STORAGE_KEY = "takosumi.dashboard.installReturn";
const PERSONAL_CONNECTION_USAGE_SOURCE = "personal";
const EXPIRING_SOON_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_AUTO_CONNECTION_USAGE_READS = 12;
const MIN_CONNECTIONS_FOR_SEARCH = 6;

function expiringSoonDays(connection: ProviderConnection): number | undefined {
  if (connection.status !== "verified" || !connection.expiresAt) return undefined;
  const remainingMs = Date.parse(connection.expiresAt) - Date.now();
  if (!Number.isFinite(remainingMs) || remainingMs <= 0 || remainingMs > EXPIRING_SOON_WINDOW_MS) {
    return undefined;
  }
  return Math.floor(remainingMs / (24 * 60 * 60 * 1000));
}

interface ConnectionListScope {
  readonly workspaceId?: string;
}

interface ConnectionListSnapshot {
  readonly scope: ConnectionListScope;
  readonly sessionIsCurrent: () => boolean;
  readonly connections: readonly ProviderConnection[];
}

interface PriorityReturnApp {
  readonly app: ConnectionAppRef;
  readonly connectionId: string;
  readonly workspaceId?: string;
  readonly connectionRevision: string;
  readonly listSnapshot: ConnectionListSnapshot;
  readonly sessionIsCurrent: () => boolean;
}

function providerConnectionLabels(
  connection: ProviderConnection,
  recipes: readonly CredentialRecipe[],
  language: string,
): { readonly provider: string; readonly method?: string } {
  const binding = connection.credentialRecipe;
  const recipe = binding && recipes.find((entry) =>
    entry.id === binding.id && entry.secretPartition === binding.secretPartition &&
    (entry.terraformSource === "*" || entry.terraformSource.includes(connection.providerSource)));
  const provider = recipe?.displayName ?? readableProviderSourceLabel(connection.providerSource);
  const method = credentialRecipePresentationText(
    binding ? recipe?.authModes[binding.authMode]?.presentation?.displayName : undefined,
    language,
  ) ?? (binding?.authMode === "oauth" || connection.materialization === "oauth" ? "OAuth" : undefined);
  return method ? { provider, method } : { provider };
}

/**
 * Maps a provider-owned OAuth callback failure code (`missing_code` /
 * `oauth_failed` / `forbidden`, per the account-plane redirect) to a localized
 * hint. Unknown codes fall back to the generic sentence; the raw code always
 * rides along in a folded detail area so support can still see it.
 */
function oauthErrorHint(code: string): string | null {
  switch (code) {
    case "missing_code":
      return t("conn.oauth.error.missingCode");
    case "forbidden":
      return t("conn.oauth.error.forbidden");
    case "oauth_failed":
      return t("conn.oauth.error.oauthFailed");
    default:
      return null;
  }
}

export default function ConnectionsTab(props: {
  /** Omitted on the personal Account > Connections page. */
  readonly workspaceId?: string;
  readonly embedded?: boolean;
  readonly initialProviderSource?: string;
  readonly onChanged?: () => void;
  readonly createFormOpen?: boolean;
  readonly onCreateFormOpenChange?: (open: boolean) => void;
  readonly onHasConnectionsChange?: (hasConnections: boolean) => void;
  readonly hideInlineAddButton?: boolean;
}) {
  const { confirm } = useConfirmDialog();
  const location = useLocation();
  const workspaceId = () => props.workspaceId;
  const connectionListWorkspaceId = () => workspaceId() || currentWorkspaceId() || undefined;
  const connectionListScope = createMemo((): ConnectionListScope => ({ workspaceId: connectionListWorkspaceId() }));
  const listReturn = props.embedded ? undefined : readConnectionListReturn(location.state, connectionListWorkspaceId());
  const [connectionSearch, setConnectionSearch] = createSignal(listReturn?.search ?? "");
  const [connectionSearchWasShown, setConnectionSearchWasShown] = createSignal(Boolean(listReturn?.search));
  let connectionSearchInput!: HTMLInputElement;
  let connectionSearchComposing = false;
  const requests = new AbortController();
  let disposed = false;
  onCleanup(() => {
    disposed = true;
    requests.abort();
  });

  const hasOAuthConnectedReturn = !props.embedded && typeof window !== "undefined" &&
    Boolean(new URLSearchParams(window.location.search).get("connected"));
  if (hasOAuthConnectedReturn) forgetConnectionsReturn();
  const [returnedConnectionList, setReturnedConnectionList] = createSignal<ConnectionListSnapshot>();
  let connectionListRequest = 0;

  const [providerConnections, { refetch: refetchProviderConnections }] =
    createResource<ConnectionListSnapshot, ConnectionListScope, () => boolean>(
      connectionListScope,
      async (scope, { refetching }) => {
        const requestId = ++connectionListRequest;
        const sessionIsCurrent = currentSessionCheck();
        const returnScope = props.embedded ? undefined : currentListReturnScope(scope.workspaceId);
        if (!refetching && !props.embedded && !hasOAuthConnectedReturn) {
          const cached = returnScope ? readConnectionsReturn(returnScope) : undefined;
          setReturnedConnectionList(
            cached ? { scope, sessionIsCurrent, connections: cached } : undefined,
          );
        } else if (refetching) {
          forgetConnectionsReturn();
          setReturnedConnectionList(undefined);
        }
        try {
          const connections = await listProviderConnections(scope.workspaceId, typeof refetching === "function"
            ? { cache: "no-store", signal: requests.signal, isCurrent: refetching }
            : { signal: requests.signal, reuseRecentSharedAuthProbe: !refetching });
          if (!disposed && requestId === connectionListRequest && sessionIsCurrent() && connectionListScope() === scope) {
            if (!props.embedded) {
              const latestScope = currentListReturnScope(scope.workspaceId);
              if (latestScope) rememberConnectionsReturn(latestScope, connections, sessionIsCurrent);
              else forgetConnectionsReturn();
            }
            setReturnedConnectionList(undefined);
          }
          return { scope, sessionIsCurrent, connections };
        } catch (error) {
          forgetConnectionsReturn();
          setReturnedConnectionList(undefined);
          throw error;
        }
      },
    );
  const [credentialRecipes, { refetch: refetchCredentialRecipes }] =
    createResource<ConnectionSetupCatalog>((_, { refetching }) =>
      connectionSetupCatalog({
        signal: requests.signal,
        force: Boolean(refetching),
        reuseRecentSharedAuthProbe: !refetching,
      }),
    );
  // Personal ownership is authoritative. The selected legacy workspace is
  // only a fallback if the new /apps endpoint is missing.
  // Which owner apps use each connection. Not read inside the install review.
  const usageScope = () => {
    if (props.embedded) return null;
    const id = connectionListWorkspaceId();
    return id ? `legacy:${id}` : PERSONAL_CONNECTION_USAGE_SOURCE;
  };
  interface UsageSnapshot {
    readonly scope: string;
    readonly sessionIsCurrent: () => boolean;
    readonly loading: boolean;
    readonly result?: ConnectionUsage;
    readonly error?: unknown;
  }
  const [usageSnapshot, setUsageSnapshot] = createSignal<UsageSnapshot>();
  const [priorityReturnApp, setPriorityReturnApp] = createSignal<PriorityReturnApp>();
  let usageRequest: { readonly scope: string; readonly promise: Promise<void> } | undefined;
  const currentUsageSnapshot = () => {
    const snapshot = usageSnapshot();
    if (snapshot?.scope === usageScope() && snapshot.sessionIsCurrent()) return snapshot;
  };
  const usageLoading = () => currentUsageSnapshot()?.loading ?? false;
  const currentUsage = () => currentUsageSnapshot()?.result;
  const loadUsage = (
    fresh = false,
    priority?: NonNullable<ConnectionUsageReadOptions["priority"]>,
  ): Promise<void> => {
    const scope = usageScope();
    if (!scope) return Promise.resolve();
    let restoreSummary: HTMLElement | undefined;
    if (fresh) {
      const active = document.activeElement;
      if (active instanceof HTMLElement && active.closest(".conn-apps")) {
        restoreSummary = active.closest("details")?.querySelector("summary") ?? undefined;
      }
      setPriorityReturnApp(undefined);
    }
    const restoreRowSummaryFocus = () => {
      if (!restoreSummary) return;
      requestAnimationFrame(() => {
        if (document.activeElement === document.body && restoreSummary?.isConnected) {
          restoreSummary.focus({ preventScroll: true });
        }
      });
    };
    if (usageRequest?.scope === scope) {
      restoreRowSummaryFocus();
      return usageRequest.promise;
    }
    const current = currentUsageSnapshot();
    if (!fresh && current?.result) return Promise.resolve();
    const sessionIsCurrent = currentSessionCheck();
    const isCurrent = () => !disposed && sessionIsCurrent() && usageScope() === scope;
    setUsageSnapshot({ scope, sessionIsCurrent: isCurrent, loading: true });
    const workspace = scope === PERSONAL_CONNECTION_USAGE_SOURCE
      ? undefined
      : scope.slice("legacy:".length);
    const promise = loadConnectionUsageModule()
      .then(({ loadConnectionUsage }) =>
        loadConnectionUsage(workspace, undefined, {
          signal: requests.signal,
          isCurrent,
          ...(priority ? { priority } : {}),
        }),
      )
      .then((result) => {
        if (isCurrent()) setUsageSnapshot({ scope, sessionIsCurrent: isCurrent, loading: false, result });
      })
      .catch((error: unknown) => {
        if (isCurrent()) setUsageSnapshot({ scope, sessionIsCurrent: isCurrent, loading: false, error });
      })
      .finally(() => {
        if (usageRequest?.promise === promise) usageRequest = undefined;
      });
    usageRequest = { scope, promise };
    restoreRowSummaryFocus();
    return promise;
  };
  /** Apps using the connection; `undefined` while unknown. */
  const appsUsing = (
    connectionId: string,
  ): readonly ConnectionAppRef[] | undefined => {
    if (props.embedded || usageLoading() || currentUsageSnapshot()?.error) return undefined;
    const known = currentUsage();
    if (!known) return undefined;
    // Removal confirmation must not present a partial list as complete.
    if (known.incomplete) return undefined;
    const apps = known.appsByConnection.get(connectionId) ?? [];
    return apps;
  };
  // The saved list has its own status and display names. The optional
  // catalogue only enriches labels and authorizes matching reconnect actions.
  const installedCredentialRecipes = () => readyOrUndefined(credentialRecipes)?.recipes ?? [];
  const providerLabels = (connection: ProviderConnection) =>
    providerConnectionLabels(connection, installedCredentialRecipes(), locale());
  const providerLabel = (connection: ProviderConnection) =>
    providerLabels(connection).provider;
  const [createdConnectionName, setLastCreatedConnectionName] =
    createSignal<string | null>(null);
  const [createdConnectionId, setLastCreatedConnectionId] = createSignal<
    string | null
  >(null);
  const [createdConnectionOwner, setCreatedConnectionOwner] =
    createSignal<() => boolean>();
  const lastCreatedConnectionId = () => createdConnectionOwner()?.() ? createdConnectionId() : null;
  const lastCreatedConnectionName = () => createdConnectionOwner()?.() ? createdConnectionName() : null;
  const [lastCreatedVerifiedHint, setLastCreatedVerifiedHint] =
    createSignal(false);
  const [reverifiedUninstallConnectionIds, setReverifiedUninstallConnectionIds] =
    createSignal<ReadonlySet<string>>(new Set());
  const offline = createOfflineState();
  const currentUninstallReturn = () => props.embedded ? undefined : uninstallReturnHref(location.search);
  const uninstallReturn = currentUninstallReturn();
  const inUninstallReturnContext = () => uninstallReturn !== undefined &&
    currentUninstallReturn() === uninstallReturn;
  const [uninstallReplacementReadyModule, setUninstallReplacementReadyModule] =
    createSignal<UninstallReplacementReadyModule | undefined>(
      cachedUninstallReplacementReadyModule,
    );
  let uninstallReplacementLoadPromise:
    | Promise<UninstallReplacementReadyModule | undefined>
    | undefined;
  createEffect(() => {
    if (!inUninstallReturnContext() || uninstallReplacementReadyModule()) return;
    if (cachedUninstallReplacementReadyModule) {
      setUninstallReplacementReadyModule(() => cachedUninstallReplacementReadyModule);
      return;
    }
    if (offline()) return;
    // Also retry a prior transient failure once the user verifies or creates a connection.
    void reverifiedUninstallConnectionIds();
    void lastCreatedConnectionId();
    if (uninstallReplacementLoadPromise) return;
    const sessionIsCurrent = currentSessionCheck();
    const pending = loadUninstallReplacementReadyModule().then(
      (mod) => {
        if (uninstallReplacementLoadPromise === pending) {
          uninstallReplacementLoadPromise = undefined;
        }
        cachedUninstallReplacementReadyModule = mod;
        if (!disposed && !requests.signal.aborted && sessionIsCurrent()) {
          setUninstallReplacementReadyModule(() => mod);
        }
        return mod;
      },
      () => {
        if (uninstallReplacementLoadPromise === pending) {
          uninstallReplacementLoadPromise = undefined;
        }
        return undefined;
      },
    );
    uninstallReplacementLoadPromise = pending;
  });
  const [installReturnModule, setInstallReturnModule] =
    createSignal<InstallReturnContextModule | undefined>(
      cachedInstallReturnContextModule,
    );
  const [installReturnLoadFailed, setInstallReturnLoadFailed] = createSignal(false);
  let installReturnLoadPromise:
    | Promise<InstallReturnContextModule | undefined>
    | undefined;
  const installReturnSearch = createMemo(() => {
    if (props.embedded || currentUninstallReturn()) return undefined;
    const search = location.search;
    return mayHaveInstallReturnContext(search) ? search : undefined;
  });
  const installReturnPending = () =>
    Boolean(installReturnSearch()) &&
    !installReturnModule() &&
    !installReturnLoadFailed();
  const resolvedInstallReturn = createMemo(() => {
    const search = installReturnSearch();
    const mod = installReturnModule();
    return search && mod ? currentInstallReturnContext(search, mod) : undefined;
  });
  const installReturn = () => resolvedInstallReturn()?.context;
  const initialCreateOpen = Boolean(
    (!hasOAuthConnectedReturn && (installReturn() || uninstallReturn)) ||
      props.embedded,
  );
  const [internalCreateFormOpen, setInternalCreateFormOpen] = createSignal(initialCreateOpen);
  const [autoOpenedInstallReturn, setAutoOpenedInstallReturn] = createSignal(initialCreateOpen);
  let userToggledCreateForm = false;
  if (initialCreateOpen) {
    props.onCreateFormOpenChange?.(true);
  }
  const createFormOpen = () =>
    props.createFormOpen !== undefined ? props.createFormOpen : internalCreateFormOpen();
  const autoOpenInstallReturnIfReady = () => {
    if (
      hasOAuthConnectedReturn ||
      props.embedded ||
      userToggledCreateForm ||
      autoOpenedInstallReturn() ||
      createFormOpen() ||
      !installReturn()
    ) {
      return;
    }
    setAutoOpenedInstallReturn(true);
    setInternalCreateFormOpen(true);
    props.onCreateFormOpenChange?.(true);
  };
  createEffect(() => {
    if (!installReturnSearch()) {
      setInstallReturnLoadFailed(false);
      return;
    }
    if (installReturnModule()) return;
    if (cachedInstallReturnContextModule) {
      const mod = cachedInstallReturnContextModule;
      batch(() => {
        setInstallReturnLoadFailed(false);
        setInstallReturnModule(() => mod);
        autoOpenInstallReturnIfReady();
      });
      return;
    }
    if (offline()) {
      setInstallReturnLoadFailed(true);
      return;
    }
    if (!hasOAuthConnectedReturn) {
      preloadCreateForm();
    }
    if (installReturnLoadPromise) return;
    const sessionIsCurrent = currentSessionCheck();
    setInstallReturnLoadFailed(false);
    const pending = loadInstallReturnContextModule().then(
      (mod) => {
        if (installReturnLoadPromise === pending) {
          installReturnLoadPromise = undefined;
        }
        cachedInstallReturnContextModule = mod;
        if (!disposed && !requests.signal.aborted && sessionIsCurrent()) {
          batch(() => {
            setInstallReturnLoadFailed(false);
            setInstallReturnModule(() => mod);
            autoOpenInstallReturnIfReady();
          });
        }
        return mod;
      },
      () => {
        if (installReturnLoadPromise === pending) {
          installReturnLoadPromise = undefined;
        }
        if (!disposed && !requests.signal.aborted && sessionIsCurrent()) {
          setInstallReturnLoadFailed(true);
        }
        return undefined;
      },
    );
    installReturnLoadPromise = pending;
  });
  createEffect(() => {
    autoOpenInstallReturnIfReady();
  });
  const setCreateFormOpen = (open: boolean) => {
    userToggledCreateForm = true;
    setInternalCreateFormOpen(open);
    props.onCreateFormOpenChange?.(open);
  };
  let settingsList!: HTMLDivElement;
  const openCreateForm = () => setCreateFormOpen(true);
  // Mount once on demand; closing the form must keep its draft and any
  // pending authorization alive until the person leaves the page.
  const formRequested = createMemo<boolean>(started => started || createFormOpen(), false);
  const closeCreateForm = () => {
    setCreateFormOpen(false);
    requestAnimationFrame(() => {
      const host = settingsList.closest(".acct-page") ?? settingsList;
      host.querySelector<HTMLElement>("[data-add-connection]")?.focus();
    });
  };
  // Solid's .latest still suspends until the resource has resolved once.
  // Keep first-load feedback inside the page and preserve the rows on refetch.
  const liveConnectionList = () => {
    const state = providerConnections.state;
    if ((state !== "ready" && state !== "refreshing") || providerConnections.error) return;
    const latest = providerConnections.latest;
    if (latest?.scope === connectionListScope() && latest.sessionIsCurrent()) return latest;
  };
  const currentConnectionList = () => {
    if (providerConnections.error) return;
    const live = liveConnectionList();
    if (live) return live;
    const returned = returnedConnectionList();
    if (returned?.scope === connectionListScope() && returned.sessionIsCurrent()) return returned;
  };
  const providerUsageRevision = (connection: ProviderConnection) =>
    JSON.stringify([connectionListWorkspaceId(), connection.updatedAt, connection.status]);
  const rememberConnectionAppNavigation = (event: MouseEvent, connectionId: string, capsuleId: string) => {
    if (props.embedded || !currentConnectionList() || event.defaultPrevented ||
      event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.currentTarget as HTMLAnchorElement;
    const summary = link.closest("details")?.querySelector("summary");
    if (!summary) return;
    const key = rememberConnectionListReturn({
      workspaceId: connectionListWorkspaceId(), connectionId, capsuleId,
      rowTop: summary.getBoundingClientRect().top,
      linkTop: link.getBoundingClientRect().top,
      search: connectionSearch(),
    }, currentSessionCheck());
    window.history.replaceState({ ...window.history.state, [CONNECTION_LIST_RETURN_STATE_KEY]: key }, "");
  };

  // Recover the row as soon as the list arrives. Only the exact app link
  // waits for the new bindings read. User interaction always wins.
  let openingReturn: HTMLDetailsElement | undefined;
  if (listReturn) {
    let cancelled = false;
    let frame = 0;
    let usageDone = false;
    let focusPending = false;
    let focusedApp = false;
    const stop = onListInteraction(() => {
      cancelled = true;
    });
    onCleanup(() => {
      cancelled = true;
      stop();
      cancelAnimationFrame(frame);
      setPriorityReturnApp(undefined);
    });
    let attempted = false;
    createEffect(() => {
      const snapshot = liveConnectionList();
      if (!snapshot || attempted) return;
      attempted = true;
      const valid = () => !cancelled && listReturn.sessionIsCurrent() &&
        listReturn.workspaceId === connectionListWorkspaceId() && liveConnectionList() === snapshot;
      frame = requestAnimationFrame(() => {
        const row = [...settingsList.querySelectorAll<HTMLDetailsElement>(".conn-details")].find(
          node => node.dataset.connectionRow === listReturn.connectionId,
        );
        const summary = row?.querySelector("summary");
        if (!row || !summary || !valid()) { stop(); return; }
        const focusReturnedApp = (capsuleId: string) => {
          if (!valid() || focusedApp || focusPending) return;
          focusPending = true;
          frame = requestAnimationFrame(() => {
            focusPending = false;
            if (!valid() || !row.open || document.activeElement !== summary) {
              if (usageDone) stop();
              return;
            }
            const appLink = [...row.querySelectorAll<HTMLAnchorElement>("[data-connection-app-capsule]")]
              .find(link => link.dataset.connectionAppCapsule === capsuleId);
            if (!appLink) {
              if (usageDone) stop();
              return;
            }
            focusedApp = true;
            restoreListFocus(appLink, listReturn.linkTop);
            if (usageDone) stop();
          });
        };
        const alignFocusedReturnedApp = () => {
          if (!valid()) { stop(); return; }
          // A newly discovered app can move the same link in the sorted list.
          // User input cancels this callback; body focus here means only that DOM move.
          frame = requestAnimationFrame(() => {
            if (!valid() || !row.open) { stop(); return; }
            const appLink = [...row.querySelectorAll<HTMLAnchorElement>("[data-connection-app-capsule]")]
              .find(link => link.dataset.connectionAppCapsule === listReturn.capsuleId);
            const active = document.activeElement;
            if (appLink && (active === appLink || active === document.body ||
              active === document.documentElement || active === summary)) {
              restoreListFocus(appLink, listReturn.linkTop);
            }
            stop();
          });
        };
        openingReturn = row;
        row.open = true;
        restoreListFocus(summary, listReturn.rowTop);
        const connection = snapshot.connections.find((item) => item.id === listReturn.connectionId);
        if (!connection) { stop(); return; }
        void loadUsage(false, {
          capsuleId: listReturn.capsuleId,
          connectionId: listReturn.connectionId,
          onVerified: (app) => {
            if (!valid()) return;
            const currentConnection = snapshot.connections.find((item) => item.id === listReturn.connectionId);
            if (!currentConnection) return;
            setPriorityReturnApp({
              app,
              connectionId: listReturn.connectionId,
              workspaceId: listReturn.workspaceId,
              connectionRevision: providerUsageRevision(currentConnection),
              listSnapshot: snapshot,
              sessionIsCurrent: listReturn.sessionIsCurrent,
            });
            focusReturnedApp(app.capsuleId);
          },
        }).then(() => {
          usageDone = true;
          if (!valid()) {
            stop();
            return;
          }
          if (focusedApp) alignFocusedReturnedApp();
          else focusReturnedApp(listReturn.capsuleId);
        });
      });
    });
  }
  const providerConnectionRows = () => currentConnectionList()?.connections ?? [];
  const hasProviderConnections = () => providerConnectionRows().length > 0;
  const normalizeConnectionSearch = (value: string) => value.normalize("NFKC").toLocaleLowerCase(locale());
  const searchTerm = () => normalizeConnectionSearch(connectionSearch().trim());
  const visibleConnectionRows = createMemo(() => {
    const query = searchTerm();
    const rows = providerConnectionRows();
    if (!query) return rows;
    return rows.filter((connection) => {
      const labels = providerLabels(connection);
      return [
        providerConnectionDisplayName(connection, labels.provider),
        labels.provider,
        labels.method,
        providerConnectionStatusLabel(connection.status),
      ]
        .filter((label): label is string => Boolean(label))
        .some((label) => normalizeConnectionSearch(label).includes(query));
    });
  });
  // Keep the focused clear/Escape target mounted if a refreshed list shrinks.
  createEffect(() => {
    if (!props.embedded && providerConnectionRows().length >= MIN_CONNECTIONS_FOR_SEARCH) {
      setConnectionSearchWasShown(true);
    }
  });
  const showConnectionSearch = () => !props.embedded &&
    (connectionSearchWasShown() || providerConnectionRows().length >= MIN_CONNECTIONS_FOR_SEARCH || Boolean(connectionSearch().trim()));
  const clearConnectionSearch = () => {
    setConnectionSearchWasShown(true);
    setConnectionSearch("");
    requestAnimationFrame(() => connectionSearchInput?.focus({ preventScroll: true }));
  };
  createEffect(() => {
    props.onHasConnectionsChange?.(hasProviderConnections());
  });
  const canCloseForm = () => !props.embedded || hasProviderConnections();
  const priorityReturnAppFor = (connectionId: string) => {
    const target = priorityReturnApp();
    if (!target || target.connectionId !== connectionId || !target.sessionIsCurrent() ||
      target.workspaceId !== connectionListWorkspaceId()) return;
    const snapshot = currentConnectionList();
    if (snapshot !== target.listSnapshot) return;
    const connection = snapshot.connections.find((item) => item.id === connectionId);
    if (!connection || providerUsageRevision(connection) !== target.connectionRevision) return;
    return target.app;
  };

  // Provider-reported live usage/headroom keyed by connection id (non-embedded only).
  const [usageSummaryModule, setUsageSummaryModule] =
    createSignal<ConnectionUsageSummaryModule | undefined>(
      cachedConnectionUsageSummaryModule,
    );
  const [providerUsageById, setProviderUsageById] = createSignal<
    Record<string, ConnectionUsageSummary | undefined>
  >({});
  type ProviderUsageReadState = {
    readonly revision: string;
    readonly status: "loading" | "error" | "unavailable";
    readonly retrying?: boolean;
  };
  const [providerUsageReadStateById, setProviderUsageReadStateById] = createSignal<
    Record<string, ProviderUsageReadState | undefined>
  >({});
  const fetchedUsageRevision = new Map<string, string>();
  const providerUsageRequestById = new Map<string, symbol>();
  const providerUsageReadState = (connection: ProviderConnection) => {
    const state = providerUsageReadStateById()[connection.id];
    const revision = providerUsageRevision(connection);
    return state?.revision === revision ? state : undefined;
  };
  const refreshProviderUsageForConnection = (
    connection: ProviderConnection,
    retryButton?: HTMLButtonElement,
  ) => {
    if (props.embedded || connection.scope === "operator" || connection.status !== "verified") {
      return;
    }
    const revision = providerUsageRevision(connection);
    if (providerUsageReadState(connection)?.status === "loading") return;
    if (!retryButton && fetchedUsageRevision.get(connection.id) === revision) return;
    fetchedUsageRevision.set(connection.id, revision);
    const workspaceId = connectionListWorkspaceId();
    const requestId = Symbol(connection.id);
    providerUsageRequestById.set(connection.id, requestId);
    batch(() => {
      setProviderUsageById((prev) =>
        retryButton && prev[connection.id]?.status === "unavailable"
          ? prev
          : { ...prev, [connection.id]: undefined },
      );
      setProviderUsageReadStateById((prev) => ({
        ...prev,
        [connection.id]: { revision, status: "loading", retrying: Boolean(retryButton) },
      }));
    });
    const sessionIsCurrent = currentSessionCheck();
    const isCurrent = () => !disposed &&
      sessionIsCurrent() &&
      connectionListWorkspaceId() === workspaceId &&
      providerUsageRequestById.get(connection.id) === requestId &&
      providerConnectionRows().some((current) =>
        current.id === connection.id && providerUsageRevision(current) === revision);
    void getConnectionUsage(connection.id, {
      signal: requests.signal,
      isCurrent,
      reuseRecentSharedAuthProbe: !retryButton,
    })
      .then(async (summary) => {
        if (requests.signal.aborted || !isCurrent()) return;
        if (summary.status === "available" && !usageSummaryModule()) {
          try {
            const mod = await loadConnectionUsageSummaryModule();
            cachedConnectionUsageSummaryModule = mod;
            if (requests.signal.aborted || !isCurrent()) return;
            setUsageSummaryModule(() => mod);
          } catch {
            if (requests.signal.aborted || !isCurrent()) return;
          }
        }
        providerUsageRequestById.delete(connection.id);
        // Move focus only if the retry control that will disappear still owns it.
        if (
          retryButton &&
          summary.status !== "unavailable" &&
          document.activeElement === retryButton
        ) {
          retryButton.closest("details")?.querySelector("summary")?.focus({ preventScroll: true });
        }
        batch(() => {
          setProviderUsageById((prev) => ({ ...prev, [connection.id]: summary }));
          setProviderUsageReadStateById((prev) => ({
            ...prev,
            [connection.id]:
              summary.status === "unavailable"
                ? { revision, status: "unavailable" }
                : undefined,
          }));
        });
      })
      .catch(() => {
        if (!isCurrent()) return;
        providerUsageRequestById.delete(connection.id);
        // Keep connection management available and offer retry in this detail row.
        setProviderUsageReadStateById((prev) => ({
          ...prev,
          [connection.id]: { revision, status: "error" },
        }));
      });
  };
  createEffect(() => {
    if (props.embedded) return;
    const rows = providerConnectionRows();
    const revisions = new Map(rows.map((row) => [row.id, providerUsageRevision(row)]));
    const removedIds: string[] = [];
    for (const id of fetchedUsageRevision.keys()) {
      if (revisions.get(id) !== fetchedUsageRevision.get(id)) {
        removedIds.push(id);
        fetchedUsageRevision.delete(id);
        providerUsageRequestById.delete(id);
      }
    }
    if (removedIds.length > 0) {
      batch(() => {
        setProviderUsageById((prev) => {
          const next = { ...prev };
          for (const id of removedIds) delete next[id];
          return next;
        });
        setProviderUsageReadStateById((prev) => {
          const next = { ...prev };
          for (const id of removedIds) delete next[id];
          return next;
        });
      });
    }
  });

  // A usage read can involve a live provider call. Only prefetch the badges
  // that are on screen or about to enter it. Opening any row still reads now.
  const autoUsageIds = createMemo(() => {
    const rows = providerConnectionRows();
    const eligible = rows.filter(
      (row) => row.scope !== "operator" && row.status === "verified",
    );
    return new Set(eligible.slice(0, MAX_AUTO_CONNECTION_USAGE_READS).map((row) => row.id));
  });
  const observeUsage = props.embedded ? undefined : createVisibleUsageObserver();
  const watchUsage = (details: HTMLDetailsElement, id: string) => {
    if (props.embedded) return;
    createEffect(() => {
      const row = connectionById().get(id);
      if (!row) return;
      if (details.open) {
        if (details !== openingReturn) refreshProviderUsageForConnection(row);
        return;
      }
      if (!autoUsageIds().has(id)) return;
      observeUsage?.(details, () => {
        if (disposed || !currentConnectionList()) return;
        const current = connectionById().get(id);
        if (current && autoUsageIds().has(id)) refreshProviderUsageForConnection(current);
      });
    });
  };

  const refreshConnections = async (isCurrent?: () => boolean) => {
    forgetConnectionsReturn();
    await refetchProviderConnections(isCurrent);
    if (!disposed && (isCurrent?.() ?? true)) props.onChanged?.();
  };
  const appNames = (apps: readonly ConnectionAppRef[]) =>
    apps.map((app) => app.name).join(locale() === "ja" ? "、" : ", ");

  const afterConnectionCreated = async (connection: ProviderConnection) => {
    connectionListRequest += 1;
    forgetConnectionsReturn();
    const isCurrent = currentConnectionOwner();
    const workspace = await appOwnershipAvailable() ? undefined : workspaceId() ?? (currentWorkspaceId() || undefined);
    const matchesScope = workspace
      ? connection.workspaceId === workspace
      : connection.scope !== "operator";
    if (!isCurrent() || !matchesScope) return;
    // Never show a raw conn_… id in the toast — fall back to the provider name.
    setLastCreatedConnectionName(providerConnectionDisplayName(connection, providerLabel(connection)));
    setLastCreatedConnectionId(connection.id);
    setCreatedConnectionOwner(() => isCurrent);
    setLastCreatedVerifiedHint(false);
    await refreshConnections(isCurrent);
    if (isCurrent()) closeCreateForm();
  };
  const installReturnHref = () => resolvedInstallReturn()?.href;

  // ----- one-time URL result banner (OAuth backend callback) ---------------
  const [oauthNotice, setOauthNotice] = createSignal<
    { kind: "ok" } | { kind: "pending" } | { kind: "error"; code: string } | null
  >(null);
  const oauthErrorCode = (): string => {
    const notice = oauthNotice();
    return notice && notice.kind === "error" ? notice.code : "";
  };
  if (!props.embedded && typeof window !== "undefined") {
    const params = new URLSearchParams(window.location.search);
    const flow = params.get("connection_flow");
    if (flow && /^sha256:[a-f0-9]{64}$/u.test(flow)) {
      const channel = new BroadcastChannel(`takosumi.oauth.${flow}`);
      channel.postMessage({ kind: "connection-oauth", error: params.has("connection_error"),
        connectionId: params.get("connection_id"), connectionStatus: params.get("connection_status") });
      setTimeout(() => channel.close(), 200);
    }
    if (params.get("connected")) {
      forgetConnectionsReturn();
      const connectionStatus = params.get("connection_status");
      setOauthNotice({ kind: connectionStatus === "pending" ? "pending" : "ok" });
      const connectionId = params.get("connection_id");
      if (connectionId && !/[\r\n\0]/u.test(connectionId)) {
        setLastCreatedConnectionId(connectionId);
        setCreatedConnectionOwner(() => currentConnectionOwner());
      }
      setLastCreatedVerifiedHint(connectionStatus === "verified");
    } else {
      const err = params.get("connection_error");
      if (err) setOauthNotice({ kind: "error", code: err });
    }
    if (
      params.has("connected") ||
      params.has("connection_error") ||
      params.has("connection_id") ||
      params.has("connection_status")
    ) {
      params.delete("connected");
      params.delete("connection_error");
      params.delete("connection_id");
      params.delete("connection_status");
      params.delete("connection_flow");
      const next = params.toString();
      window.history.replaceState(
        window.history.state,
        "",
        window.location.pathname +
          (next ? `?${next}` : "") +
          window.location.hash,
      );
    }
  }

  // Per-connection test / remove. Busy and error state are tracked PER
  // connection id — a single shared signal would let concurrent tests clear
  // each other's spinner and show whichever error finished last.
  const [testBusyIds, setTestBusyIds] = createSignal<ReadonlySet<string>>(
    new Set(),
  );
  interface TestFailure {
    readonly message: string;
    readonly detail?: string;
  }
  const [testErrors, setTestErrors] = createSignal<
    Readonly<Record<string, TestFailure>>
  >({});
  const testBusy = (id: string) => testBusyIds().has(id);
  const testError = (id: string) => testErrors()[id] ?? null;
  const setTestBusy = (id: string, busy: boolean) => {
    setTestBusyIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  };
  const setTestError = (id: string, failure: TestFailure | null) => {
    setTestErrors((prev) => {
      const next = { ...prev };
      if (failure === null) delete next[id];
      else next[id] = failure;
      return next;
    });
  };

  function currentConnectionOwner(): () => boolean {
    const scope = connectionListScope();
    const sessionIsCurrent = currentSessionCheck();
    return () => !disposed && sessionIsCurrent() && connectionListScope() === scope;
  }

  const runTest = async (id: string) => {
    if (disposed || testBusy(id) || reconnectingId() === id ||
      (!providerConnectionForConnectionId(id) &&
        !(lastCreatedConnectionId() === id && lastCreatedConnectionName()))) return;
    const isCurrent = currentConnectionOwner();
    const fromUninstall = inUninstallReturnContext();
    setReverifiedUninstallConnectionIds((ids) => {
      if (!ids.has(id)) return ids;
      const next = new Set(ids);
      next.delete(id);
      return next;
    });
    setTestBusy(id, true);
    setTestError(id, null);
    connectionListRequest += 1;
    forgetConnectionsReturn();
    try {
      const result = await testConnection(id, { signal: requests.signal, isCurrent });
      forgetConnectionsReturn();
      if (!isCurrent()) return;
      if (result.status === "unconfirmed") {
        setTestError(id, { message: t("conn.test.unconfirmed") });
        // A fresh list shows the current status, but does not acknowledge
        // this verification or complete an uninstall handoff.
        await refreshConnections(isCurrent).catch(() => {});
        return;
      }
      await refreshConnections(isCurrent);
      if (!isCurrent()) return;
      // The verified hint belongs to the LAST-CREATED connection only: testing
      // some other row must not flip lastCreatedReady() (and with it the
      // install-return offer) for a connection that was never verified.
      const isLastCreated = lastCreatedConnectionId() === id;
      if (result.status !== "verified") {
        if (isLastCreated) setLastCreatedVerifiedHint(false);
        // The primary sentence stays localized (the backend enum is mapped
        // through providerConnectionStatusLabel); the raw server detail is
        // supplementary reference text, never the headline.
        setTestError(id, {
          message: t("conn.test.notReady", {
            status: providerConnectionStatusLabel(result.status),
          }),
          detail: result.detail,
        });
      } else {
        if (isLastCreated) setLastCreatedVerifiedHint(true);
        if (!disposed && fromUninstall && inUninstallReturnContext()) {
          setReverifiedUninstallConnectionIds((ids) => new Set(ids).add(id));
        }
      }
    } catch (e) {
      if (!isCurrent()) return;
      // Raw server / exception text (English internals, HTTP status) never
      // becomes the headline — friendlyError localizes it and the raw text
      // rides along as folded detail only.
      const friendly = friendlyError(e, t);
      setTestError(id, {
        message: friendly.message,
        detail: friendly.detail,
      });
    } finally {
      forgetConnectionsReturn();
      setTestBusy(id, false);
    }
  };
  // The first test of a connection the form just saved. The form calls this
  // even after it closed itself; only an unmounted tab skips it.
  const verifyCreatedConnection = async (id: string) => {
    if (!disposed) await runTest(id);
  };

  // Which connection is being revoked — remove is one shared action, so
  // without this every row's delete button would look busy during a single
  // revoke.
  const [removingId, setRemovingId] = createSignal<string | null>(null);
  const [preparingRemoveId, setPreparingRemoveId] = createSignal<string | null>(null);
  const [removalScope, setRemovalScope] = createSignal<() => boolean>();
  const [removalUnconfirmed, setRemovalUnconfirmed] = createSignal(false);
  const captureRemovalFocusRowId = (connectionId: string): string | undefined => {
    const rows = [...settingsList.querySelectorAll<HTMLDetailsElement>(".conn-details")];
    const index = rows.findIndex((row) => row.dataset.connectionRow === connectionId);
    if (index < 0) return undefined;
    return (rows[index + 1] ?? rows[index - 1])?.dataset.connectionRow;
  };
  const restoreFocusAfterRemoval = (adjacentConnectionId: string | undefined) => {
    requestAnimationFrame(() => {
      if (disposed || !settingsList?.isConnected) return;
      const active = document.activeElement;
      if (
        active &&
        active !== document.body &&
        active !== document.documentElement &&
        active.isConnected
      ) {
        return;
      }
      const adjacentSummary = adjacentConnectionId
        ? [...settingsList.querySelectorAll<HTMLDetailsElement>(".conn-details")]
            .find((row) => row.dataset.connectionRow === adjacentConnectionId)
            ?.querySelector<HTMLElement>(":scope > summary")
        : undefined;
      const fallbackSummary = settingsList.querySelector<HTMLElement>(
        ".conn-details > summary",
      );
      const host = settingsList.closest(".acct-page") ?? settingsList;
      const addButton = host.querySelector<HTMLElement>("[data-add-connection]");
      (adjacentSummary ?? fallbackSummary ?? addButton)?.focus({ preventScroll: true });
    });
  };
  const remove = createAction(async (
    id: string,
    isCurrent: () => boolean,
    adjacentConnectionId?: string,
  ) => {
    setRemovingId(id);
    setRemovalScope(() => isCurrent);
    setRemovalUnconfirmed(false);
    connectionListRequest += 1;
    forgetConnectionsReturn();
    try {
      const outcome = await revokeConnection(id, { signal: requests.signal, isCurrent });
      forgetConnectionsReturn();
      if (!isCurrent()) return;
      setRemovalUnconfirmed(outcome === "unconfirmed");
      if (lastCreatedConnectionId() === id) {
        setLastCreatedConnectionId(null);
        setLastCreatedConnectionName(null);
        setLastCreatedVerifiedHint(false);
      }
      // The list represents current visibility. An absent row is not a
      // receipt for this POST, so keep the unconfirmed notice when needed.
      await refetchProviderConnections(isCurrent);
      if (!isCurrent()) return;
      if (!providerConnectionForConnectionId(id)) {
        restoreFocusAfterRemoval(adjacentConnectionId);
      }
      props.onChanged?.();
      if (!props.embedded) void loadUsage(true);
    } catch (error) {
      if (isCurrent()) throw error;
    } finally {
      forgetConnectionsReturn();
      setRemovingId(null);
    }
  });

  const providerConnectionForConnectionId = (connectionId: string | null) =>
    providerConnectionRows().find(
      (connection) => connection.id === connectionId,
    );
  const lastCreatedProviderConnection = () =>
    providerConnectionForConnectionId(lastCreatedConnectionId());
  const resolvedLastCreatedConnectionName = () => {
    const explicit = lastCreatedConnectionName();
    if (explicit) return explicit;
    const connection = lastCreatedProviderConnection();
    return connection
      ? providerConnectionDisplayName(connection, providerLabel(connection))
      : null;
  };
  const verifiedUninstallReturn = () => {
    // The router retains this component when only the search changes. Keep
    // the verified result attached to the original app's return context.
    if (!inUninstallReturnContext() || providerConnections.state !== "ready") return;
    const readyCheck = uninstallReplacementReadyModule()?.isUninstallReplacementReady;
    if (!readyCheck) return;
    const ready = (id: string | null | undefined) => {
      if (!id || testBusy(id) || testError(id)) return false;
      const connection = providerConnectionForConnectionId(id);
      return connection !== undefined && readyCheck(connection);
    };
    if ([...reverifiedUninstallConnectionIds()].some(ready) ||
      (resolvedLastCreatedConnectionName() && ready(lastCreatedConnectionId()))) return uninstallReturn;
  };
  const lastCreatedReady = () =>
    lastCreatedProviderConnection()?.status === "verified" ||
    (lastCreatedConnectionId() !== null && lastCreatedVerifiedHint());
  const shouldOfferInstallReturn = () =>
    !lastCreatedConnectionId() || lastCreatedReady();
  const confirmRemoveProviderConnection = async (
    connection: ProviderConnection,
    trigger: HTMLElement | null = null,
  ) => {
    if (preparingRemoveId() !== null || remove.busy()) return;
    if (reconnectingId() === connection.id) return;
    const displayedList = currentConnectionList();
    if (!displayedList?.connections.includes(connection)) return;
    const isCurrent = () => !disposed && displayedList.sessionIsCurrent() && displayedList.scope === connectionListScope();
    setPreparingRemoveId(connection.id);
    let ok = false;
    try {
      // Always refresh before removal confirmation. If part of the read fails,
      // appsUsing() remains unknown and the dialog explains that limitation.
      await loadUsage(true);
      if (!isCurrent()) return;
      // Same name fallback as the list row: never a raw conn_… id, and an
      // empty-string displayName must not slip through `??` and render 「」.
      const name = providerConnectionDisplayName(connection, providerLabel(connection));
      const apps = appsUsing(connection.id);
      const consequence =
        apps === undefined
          ? t("conn.remove.appsUnknown")
          : apps.length === 0
            ? t("conn.remove.noApps")
            : t("conn.remove.affectsApps", { apps: appNames(apps) });
      const isOAuthOrSession =
        connection.materialization === "oauth" ||
        connection.credentialRecipe?.authMode === "oauth" ||
        connection.credentialRecipe?.authMode === "direct_login";
      ok = await confirm({
        title: t("conn.remove.confirmTitle", { name }),
        message: [
          consequence,
          t("conn.remove.keepsResources"),
          ...(isOAuthOrSession ? [t("conn.remove.oauthRevokeNote")] : []),
        ].join(" "),
        confirmText: t("conn.remove.confirm"),
        danger: true,
        signal: requests.signal,
      });
    } finally {
      if (preparingRemoveId() === connection.id) {
        setPreparingRemoveId(null);
      }
    }
    if (!ok) {
      if (isCurrent() && trigger?.isConnected) {
        requestAnimationFrame(() => {
          if (!disposed && trigger.isConnected) trigger.focus({ preventScroll: true });
        });
      }
      return;
    }
    if (!isCurrent() || remove.busy() || !providerConnectionForConnectionId(connection.id)) return;
    const adjacentConnectionId = captureRemovalFocusRowId(connection.id);
    void remove.run(connection.id, isCurrent, adjacentConnectionId);
  };

  /** Personal/workspace connections can be removed; operator-provided ones cannot. */
  const removable = (connection: ProviderConnection) =>
    connection.scope !== "operator";

  const oauthReconnectHelper = (
    connection: ProviderConnection,
  ): ConnectionOAuthSetup | undefined => {
    if (connection.scope === "operator" || connection.status === "revoked") return undefined;
    const helpers = readyOrUndefined(credentialRecipes)?.oauthHelpers ?? [];
    const recipe = connection.credentialRecipe;
    if (!recipe) return undefined;
    return helpers.find(
      (helper) =>
        helper.credentialRecipe.id === recipe.id &&
        helper.credentialRecipe.authMode === recipe.authMode,
    );
  };

  const directLoginReconnectConfig = (connection: ProviderConnection) => {
    if (connection.scope === "operator" || connection.status === "revoked") return undefined;
    const catalog = readyOrUndefined(credentialRecipes)?.takoformV1DirectLogin;
    const recipe = connection.credentialRecipe;
    if (!catalog?.enabled || !recipe || recipe.id !== catalog.recipeId || recipe.authMode !== "direct_login") {
      return undefined;
    }
    const rawEndpoint = connection.scopeHints?.providerConfig?.endpoint;
    const endpoint = typeof rawEndpoint === "string" && rawEndpoint.trim() ? rawEndpoint.trim() : undefined;
    const matchingPreset = endpoint
      ? catalog.presets.find((preset) => preset.endpoint === endpoint)
      : catalog.presets[0];
    if (!endpoint && !matchingPreset) return undefined;
    return {
      ...(matchingPreset ? { presetId: matchingPreset.id } : {}),
      ...(endpoint ? { endpoint } : {}),
    };
  };

  const canReconnect = (connection: ProviderConnection): boolean => {
    const needsReconnect =
      connection.status === "expired" ||
      connection.status === "error" ||
      connection.status === "pending" ||
      expiringSoonDays(connection) !== undefined;
    if (!needsReconnect) return false;
    return Boolean(oauthReconnectHelper(connection) || directLoginReconnectConfig(connection));
  };

  const [reconnectingId, setReconnectingId] = createSignal<string | undefined>(undefined);
  const [reconnectNotice, setReconnectNotice] = createSignal<string | undefined>(undefined);
  const [reconnectErrors, setReconnectErrors] = createSignal<Record<string, string | undefined>>({});
  const [reconnectDirectLogin, setReconnectDirectLogin] = createSignal<{
    readonly connectionId: string;
    readonly started: TakoformV1DirectLoginStartResponse;
    readonly verificationUrl: string;
  } | undefined>(undefined);
  const [reconnectOAuthFallback, setReconnectOAuthFallback] = createSignal<{
    readonly connectionId: string;
    readonly authorizationUrl: string;
    readonly popupBlocked: boolean;
    readonly detachPopupWatch: () => void;
  } | undefined>(undefined);
  let reconnectController: AbortController | undefined;
  let reconnectPopup: Window | null = null;
  let reconnectTrigger: HTMLElement | null = null;
  const closeReconnectPopup = () => {
    const popup = reconnectPopup;
    reconnectPopup = null;
    if (popup && !popup.closed) {
      try {
        popup.close();
      } catch {
        // Ignore cross-origin popup close restrictions.
      }
    }
  };
  onCleanup(() => {
    reconnectController?.abort();
    closeReconnectPopup();
  });
  createEffect(
    on(
      connectionListScope,
      () => {
        if (!reconnectController) return;
        reconnectController.abort();
        reconnectController = undefined;
        closeReconnectPopup();
        reconnectTrigger = null;
        setReconnectingId(undefined);
        setReconnectDirectLogin(undefined);
        setReconnectOAuthFallback(undefined);
      },
      { defer: true },
    ),
  );

  const cancelReconnect = () => {
    const trigger = reconnectTrigger;
    reconnectTrigger = null;
    reconnectController?.abort();
    reconnectController = undefined;
    closeReconnectPopup();
    setReconnectingId(undefined);
    setReconnectDirectLogin(undefined);
    setReconnectOAuthFallback(undefined);
    if (trigger?.isConnected) {
      trigger.focus({ preventScroll: true });
    }
  };

  const runReconnect = async (
    connection: ProviderConnection,
    trigger: HTMLElement | null = null,
  ) => {
    if (reconnectingId()) return;
    const helper = oauthReconnectHelper(connection);
    const directLogin = directLoginReconnectConfig(connection);
    if (!helper && !directLogin) return;
    const isCurrent = currentConnectionOwner();
    const fromUninstall = inUninstallReturnContext();
    const controller = new AbortController();
    reconnectController = controller;
    reconnectTrigger = trigger;
    setReconnectingId(connection.id);
    setReconnectNotice(undefined);
    setReconnectDirectLogin(undefined);
    setReconnectOAuthFallback(undefined);
    setReconnectErrors((prev) => ({ ...prev, [connection.id]: undefined }));
    connectionListRequest += 1;
    forgetConnectionsReturn();
    const name = providerConnectionDisplayName(connection, providerLabel(connection));
    let openedPopup: Window | null = null;
    let oauthPopup:
      | typeof import("../../../lib/connection-oauth-popup.ts")
      | undefined;
    try {
      const popup = window.open("about:blank", "_blank", "popup,width=640,height=760");
      openedPopup = popup;
      reconnectPopup = popup;
      oauthPopup = await loadOAuthPopup();
      if (!isCurrent() || controller.signal.aborted) {
        closeReconnectPopup();
        return;
      }
      const completed = await oauthPopup.reconnectProviderConnection({
        connection,
        helper,
        directLogin,
        signal: controller.signal,
        isCurrent,
        popup,
        onOAuthAuthorizationUrl: (authorizationUrl, controls) => {
          setReconnectOAuthFallback({
            connectionId: connection.id,
            authorizationUrl,
            popupBlocked: !popup,
            detachPopupWatch: controls.detachPopupWatch,
          });
        },
        onDirectLoginStarted: (started, verificationUrl) => {
          setReconnectDirectLogin({
            connectionId: connection.id,
            started,
            verificationUrl,
          });
        },
      });
      if (!completed || !isCurrent() || controller.signal.aborted) {
        closeReconnectPopup();
        return;
      }
      forgetConnectionsReturn();
      setTestError(connection.id, null);
      fetchedUsageRevision.delete(connection.id);
      await refreshConnections(isCurrent);
      if (isCurrent()) {
        if (!disposed && fromUninstall && inUninstallReturnContext()) {
          setReverifiedUninstallConnectionIds((ids) => new Set(ids).add(connection.id));
        }
        setReconnectNotice(t("conn.reconnect.success", { name }));
      }
    } catch (error) {
      if (!controller.signal.aborted && isCurrent()) {
        const errorKey = oauthPopup?.reconnectErrorKey(error);
        const message = errorKey ? t(errorKey) : friendlyError(error, t).message;
        setReconnectErrors((prev) => ({
          ...prev,
          [connection.id]: message,
        }));
      }
    } finally {
      forgetConnectionsReturn();
      if (openedPopup && !openedPopup.closed) {
        try {
          openedPopup.close();
        } catch {
          // Ignore cross-origin popup close restrictions.
        }
      }
      if (reconnectPopup === openedPopup) {
        reconnectPopup = null;
      }
      if (reconnectController === controller) {
        reconnectController = undefined;
        reconnectTrigger = null;
        setReconnectingId(undefined);
        setReconnectDirectLogin(undefined);
        setReconnectOAuthFallback(undefined);
      }
    }
  };

  const usageLine = (connection: ProviderConnection) => (
    <Show when={!props.embedded}>
      <div class="conn-apps">
        <span class="conn-apps-label">{t("conn.apps.label")}</span>
        <Switch>
          <Match when={priorityReturnAppFor(connection.id)}>
            {(app) => {
              const completeApps = () => appsUsing(connection.id);
              const displayApps = () => {
                const complete = completeApps();
                if (!complete) return [app()];
                return complete.map((item) => item.capsuleId === app().capsuleId ? app() : item);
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
                            onClick={(event) => rememberConnectionAppNavigation(event, connection.id, item.capsuleId)}
                          >
                            {item.name}
                          </A>
                        </li>
                      )}
                    </For>
                  </ul>
                  <Show when={usageLoading()}>
                    <span class="muted" role="status" aria-label={t("conn.apps.label")}>{t("conn.apps.loading")}</span>
                  </Show>
                  <Show when={!usageLoading() && !completeApps()}>
                    <span class="muted">{t("conn.apps.unknown")}</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      type="button"
                      icon={<RefreshCw size={14} />}
                      busy={usageLoading()}
                      onClick={() => void loadUsage(true)}
                    >
                      {t("common.retry")}
                    </Button>
                  </Show>
                </>
              );
            }}
          </Match>
          <Match when={usageLoading()}>
            <span class="muted" role="status" aria-label={t("conn.apps.label")}>{t("conn.apps.loading")}</span>
          </Match>
          <Match when={appsUsing(connection.id)}>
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
                          onClick={(event) => rememberConnectionAppNavigation(event, connection.id, app.capsuleId)}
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
              busy={usageLoading()}
              onClick={() => void loadUsage(true)}
            >
              {t("common.retry")}
            </Button>
          </Match>
        </Switch>
      </div>
    </Show>
  );

  const connectionById = createMemo(() =>
    new Map(providerConnectionRows().map((connection) => [connection.id, connection])),
  );
  const connectionIds = createMemo(() => visibleConnectionRows().map((connection) => connection.id));
  // A test refreshes the data. Key the rows by ID so it doesn't collapse an
  // open disclosure or replace its controls with new DOM elements.
  const providerConnectionList = () => (
    <ul class="conn-list tg-settings-group">
      <For each={connectionIds()}>
        {(id) => (
          <Show when={connectionById().get(id)}>
            {(connection) => {
              const labels = () => providerLabels(connection());
              const provider = () => labels().provider;
              const method = () => labels().method;
              const displayName = () => providerConnectionDisplayName(connection(), provider());
              const subtitle = () => {
                if (displayName() !== provider()) {
                  return method() ? `${provider()} (${method()})` : provider();
                }
                return method();
              };
              const [detailsOpen, setDetailsOpen] = createSignal(false);
              const preloadRowUsage = () => {
                if (
                  !props.embedded &&
                  connection().scope !== "operator" &&
                  connection().status === "verified" &&
                  providerUsageById()[id]?.status !== "unsupported"
                ) {
                  preloadUsageBlock();
                }
              };
              return (
                <li class="tg-settings-list-item">
                  <details class="conn-details" data-connection-row={id} ref={(node) => {
                    setDetailsOpen(node.open);
                    watchUsage(node, id);
                  }} onToggle={(event) => {
                    setDetailsOpen(event.currentTarget.open);
                    // A restore is not a fresh request for provider usage.
                    // Leave badge prefetch to the visible-row observer.
                    if (event.currentTarget === openingReturn) { openingReturn = undefined; return; }
                    if (event.currentTarget.open && !props.embedded) void loadUsage();
                    if (event.currentTarget.open && !props.embedded) refreshProviderUsageForConnection(connection());
                  }}>
                    <summary
                      class="tg-settings-row tg-settings-link"
                      onPointerEnter={preloadRowUsage}
                      onFocus={preloadRowUsage}
                      onTouchStart={preloadRowUsage}
                    >
                      <span class="tg-settings-symbol"><Plug size={17} aria-hidden="true" /></span>
                      <span class="tg-settings-row-text">
                        <strong class="tg-settings-label">{displayName()}</strong>
                        <Show when={subtitle()}>
                          {(note) => <span class="tg-settings-note">{note()}</span>}
                        </Show>
                      </span>
                      <span class="conn-summary-badges">
                        <Show when={usageSummaryModule()?.connectionUsageInlineSummary(providerUsageById()[id])}>
                          {(summaryText) => (
                            <span class="conn-usage-inline-pill" data-testid="conn-usage-inline">
                              {summaryText()}
                            </span>
                          )}
                        </Show>
                        <Show when={expiringSoonDays(connection()) !== undefined}>
                          <Badge tone="warn" data-testid="conn-expiring-badge">
                            {expiringSoonDays(connection()) === 0
                              ? t("conn.expiringToday")
                              : t("conn.expiringSoon", { days: expiringSoonDays(connection())! })}
                          </Badge>
                        </Show>
                        <Badge tone={providerConnectionTone(connection().status)}>
                          {providerConnectionStatusLabel(connection().status)}
                        </Badge>
                      </span>
                      <ChevronRight class="conn-chevron" size={16} aria-hidden="true" />
                    </summary>
                    <div class="conn-detail-body">
                      <Show when={detailsOpen() && providerUsageById()[id]?.status !== "unsupported" ? providerUsageById()[id] : undefined}>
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
                      <Show when={providerUsageReadState(connection())}>
                        {(readState) => (
                          <div
                            class="conn-usage-state"
                            aria-busy={readState().status === "loading"}
                          >
                            <Show when={readState().status === "loading"}>
                              <span class="muted" role="status">{t("conn.usage.loading")}</span>
                            </Show>
                            <Show when={readState().status === "error" && providerUsageById()[id]?.status !== "unavailable"}>
                              <span class="muted" role="alert">{t("conn.usage.unavailable")}</span>
                            </Show>
                            <Show when={readState().status === "error" || readState().status === "unavailable" || readState().retrying}>
                              <Button
                                variant="ghost"
                                size="sm"
                                type="button"
                                icon={<RefreshCw size={14} />}
                                aria-disabled={readState().status === "loading"}
                                onClick={(event) => refreshProviderUsageForConnection(connection(), event.currentTarget)}
                              >
                                {t("conn.usage.retry")}
                              </Button>
                            </Show>
                          </div>
                        )}
                      </Show>
                      <Show when={connection().scope === "operator" || connection().expiresAt || method()}>
                        <div class="conn-card-meta">
                          <Show when={method()}>
                            {(methodLabel) => <span data-testid="conn-method-meta">{methodLabel()}</span>}
                          </Show>
                          <Show when={connection().scope === "operator"}>
                            <span>{t("conn.operatorProvided")}</span>
                          </Show>
                          <Show when={connection().expiresAt}>
                            {(expiresAt) => (
                              <time datetime={expiresAt()} title={formatDateTime(expiresAt())}>
                                {t("conn.expiresAt", { date: formatDate(expiresAt()) })}
                              </time>
                            )}
                          </Show>
                        </div>
                      </Show>
                      {usageLine(connection())}
                      <Show when={reconnectOAuthFallback()?.connectionId === id ? reconnectOAuthFallback() : undefined}>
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
                            <Button variant="ghost" size="sm" type="button" onClick={cancelReconnect}>
                              {t("common.cancel")}
                            </Button>
                          </Toast>
                        )}
                      </Show>
                      <Show when={reconnectDirectLogin()?.connectionId === id ? reconnectDirectLogin() : undefined}>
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
                            <Button variant="ghost" size="sm" type="button" onClick={cancelReconnect}>
                              {t("common.cancel")}
                            </Button>
                          </Toast>
                        )}
                      </Show>
                      <div class="tg-settings-actions">
                        <Show when={canReconnect(connection())}>
                          <Button
                            variant="primary"
                            size="sm"
                            type="button"
                            data-testid="conn-reconnect-btn"
                            busy={reconnectingId() === id}
                            disabled={Boolean(reconnectingId()) && reconnectingId() !== id}
                            onClick={(event) => void runReconnect(connection(), event.currentTarget)}
                          >
                            {reconnectingId() === id
                              ? t("conn.reconnect.busy")
                              : t("conn.reconnect.cta")}
                          </Button>
                        </Show>
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() => void runTest(id)}
                          busy={testBusy(id)}
                          disabled={reconnectingId() === id}
                        >
                          {testBusy(id) ? t("conn.testing") : t("conn.test")}
                        </Button>
                        <Show when={removable(connection())}>
                          <Button
                            variant="ghost"
                            size="sm"
                            type="button"
                            class="conn-remove"
                            onClick={(event) => void confirmRemoveProviderConnection(connection(), event.currentTarget)}
                            busy={preparingRemoveId() === id || (remove.busy() && removingId() === id)}
                            disabled={remove.busy() || preparingRemoveId() !== null || reconnectingId() === id}
                          >
                            {t("conn.remove.cta")}
                          </Button>
                        </Show>
                      </div>
                    </div>
                  </details>
                  <Show when={reconnectErrors()[id]}>
                    {(message) => (
                      <div class="conn-row-feedback">
                        <Toast tone="error">{message()}</Toast>
                      </div>
                    )}
                  </Show>
                  <Show when={testError(id)}>
                    {(failure) => (
                      <div class="conn-row-feedback">
                        <Toast tone="error">
                          {failure().message}
                          <Show when={failure().detail}>
                            {(detail) => (
                              <details class="wc-conn-test-detail">
                                <summary>{t("common.details")}</summary>
                                {detail()}
                              </details>
                            )}
                          </Show>
                        </Toast>
                      </div>
                    )}
                  </Show>
                </li>
              );
            }}
          </Show>
        )}
      </For>
    </ul>
  );

  return (
    <div class="wc-stack" ref={settingsList}>
      {/* Result banner from a credential OAuth backend callback redirect. */}
      <Show when={oauthNotice()}>
        {(notice) => (
          <Switch>
            <Match when={notice().kind === "ok"}>
              <Toast tone="success">{t("conn.oauth.connected")}</Toast>
            </Match>
            <Match when={notice().kind === "pending"}>
              <Toast tone="neutral">
                {t("conn.oauth.connected")}{" "}
                {t("conn.test.notReady", {
                  status: providerConnectionStatusLabel("pending"),
                })}
              </Toast>
            </Match>
            <Match when={notice().kind === "error"}>
              <Toast tone="error">
                <span class="wc-inline-feedback">
                  <span>
                    {oauthErrorHint(oauthErrorCode()) ?? t("conn.oauth.failed")}
                  </span>
                  <Show when={oauthErrorCode()}>
                    {(code) => (
                      <details class="wc-conn-test-detail">
                        <summary>{t("common.details")}</summary>
                        {t("conn.oauth.errorCode", { code: code() })}
                      </details>
                    )}
                  </Show>
                </span>
              </Toast>
            </Match>
          </Switch>
        )}
      </Show>

      <Show when={installReturnHref()}>
        {(href) => (
          <div class="tg-settings-group">
            <div class="tg-settings-row tg-settings-row-wrap">
              <Show when={installReturn()?.label}>
                {(name) => <span class="tg-settings-label">{t("conn.return.title", { name: name() })}</span>}
              </Show>
              <div class="wc-form-actions">
                <Show when={!shouldOfferInstallReturn() && lastCreatedConnectionId()}>
                  {(id) => (
                    <Button
                      variant="secondary"
                      size="sm"
                      type="button"
                      busy={testBusy(id())}
                      onClick={() => void runTest(id())}
                    >
                      {testBusy(id()) ? t("conn.testing") : t("conn.saved.testCta")}
                    </Button>
                  )}
                </Show>
                <Button
                  variant="ghost"
                  size="sm"
                  href={href()}
                  icon={<ArrowLeft size={16} />}
                  onClick={clearStoredInstallReturn}
                >
                  {lastCreatedConnectionId()
                    ? t("conn.saved.returnCta")
                    : t("conn.return.cta")}
                </Button>
              </div>
            </div>
          </div>
        )}
      </Show>

      <Show when={reconnectNotice()}>
        {(message) => (
          <Toast tone="success" onDismiss={() => setReconnectNotice(undefined)}>
            {message()}
          </Toast>
        )}
      </Show>

      <Show when={lastCreatedConnectionName()}>
        {(name) => (
          <Toast tone={lastCreatedReady() ? "success" : "neutral"}>
            {t(lastCreatedReady() || !installReturnHref() ? "conn.saved.message" : "conn.saved.needsTest", {
              name: name(),
            })}
          </Toast>
        )}
      </Show>

      <Show when={currentUninstallReturn()}>
        {(href) => (
          <div class="conn-add-action">
            <Button variant="secondary" href={href()} icon={<ArrowLeft size={16} />}>
              {t(verifiedUninstallReturn() ? "conn.uninstall.returnCta" : "conn.uninstall.backToApp")}
            </Button>
          </div>
        )}
      </Show>

      <Show when={!props.hideInlineAddButton && hasProviderConnections() && !createFormOpen()}>
        <div class="conn-add-action">
          <Button
            variant="secondary"
            size="sm"
            type="button"
            icon={<Plus size={16} />}
            data-add-connection
            onPointerEnter={preloadCreateForm}
            onFocus={preloadCreateForm}
            onTouchStart={preloadCreateForm}
            onClick={openCreateForm}
          >
            {t("conn.add.open")}
          </Button>
        </div>
      </Show>
      <Show when={showConnectionSearch()}>
        <div class="conn-search" role="search" aria-label={t("conn.search.label")}>
          <Search size={17} aria-hidden="true" />
          <input
            ref={connectionSearchInput}
            name="connectionSearch"
            type="search"
            maxLength={160}
            aria-label={t("conn.search.label")}
            placeholder={t("conn.search.placeholder")}
            value={connectionSearch()}
            onFocus={() => setConnectionSearchWasShown(true)}
            onCompositionStart={() => { connectionSearchComposing = true; }}
            onCompositionEnd={(event) => {
              connectionSearchComposing = false;
              setConnectionSearch(event.currentTarget.value);
            }}
            onInput={(event) => {
              if (!connectionSearchComposing && !event.isComposing) {
                setConnectionSearch(event.currentTarget.value);
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !connectionSearchComposing &&
                !isImeComposing(event) && connectionSearch()) {
                event.preventDefault();
                event.stopPropagation();
                clearConnectionSearch();
              }
            }}
          />
          <Show when={connectionSearch()}>
            <button
              type="button"
              aria-label={t("conn.search.clear")}
              onClick={clearConnectionSearch}
            >
              <X size={18} aria-hidden="true" />
            </button>
          </Show>
        </div>
      </Show>
      <Show when={formRequested()}>
        <DeferredSettings open={createFormOpen()} onClose={canCloseForm() ? closeCreateForm : undefined}>
          <ConnectionCreateForm
            open={createFormOpen()}
            focusOnMount={!autoOpenedInstallReturn()}
            settingsAppearance={!props.embedded}
            workspaceId={workspaceId()}
            setupCatalog={credentialRecipes}
            onRetryCatalog={() => void refetchCredentialRecipes()}
            initialProviderSource={props.initialProviderSource}
            onCreated={afterConnectionCreated}
            verifyConnection={verifyCreatedConnection}
            onCancel={canCloseForm() ? closeCreateForm : undefined}
          />
        </DeferredSettings>
      </Show>

      <Show when={removalScope()?.()}>
        <ActionError error={remove.error} />
        <Show when={removalUnconfirmed()}>
          <Toast tone="neutral" onDismiss={() => setRemovalUnconfirmed(false)}>
            {t("conn.remove.unconfirmed")}
          </Toast>
        </Show>
      </Show>
      <Show when={hasProviderConnections()}>
        <Show when={visibleConnectionRows().length > 0} fallback={
          <p class="conn-search-empty" role="status">{t("conn.search.none")}</p>
        }>
          {providerConnectionList()}
        </Show>
      </Show>
      <Show
        when={
          !providerConnections.loading &&
          !providerConnections.error &&
          !hasProviderConnections() &&
          !createFormOpen() &&
          !(!hasOAuthConnectedReturn && installReturnPending())
        }
      >
        <EmptyState
          icon={<Plug size={28} />}
          title={t("conn.empty.title")}
          message={t("conn.empty.message")}
          action={
            <Button
              variant="primary"
              type="button"
              icon={<Plus size={16} />}
              data-add-connection
              onPointerEnter={preloadCreateForm}
              onFocus={preloadCreateForm}
              onTouchStart={preloadCreateForm}
              onClick={openCreateForm}
            >
              {t("conn.add.open")}
            </Button>
          }
        />
      </Show>
      <Show when={providerConnections.error}>
        {(error) => {
          const friendly = friendlyError(error(), t);
          return (
            <Toast tone="error">
              <span class="wc-inline-feedback">
                <span>{t("conn.list.error")}</span>
                <Show when={friendly.detail}>
                  {(detail) => (
                    <details class="wc-conn-test-detail">
                      <summary>{t("common.details")}</summary>
                      {detail()}
                    </details>
                  )}
                </Show>
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  busy={providerConnections.loading}
                  onClick={() => void refetchProviderConnections()}
                >
                  {t("common.retry")}
                </Button>
              </span>
            </Toast>
          );
        }}
      </Show>

      {/* First-load skeleton only — refetch after create/test/revoke keeps the
          list rendered instead of flashing two skeleton cards each time. */}
      <Show when={providerConnections.loading && !currentConnectionList()}>
        <Skeleton variant="card" count={2} />
      </Show>
    </div>
  );
}

function mayHaveInstallReturnContext(search: string): boolean {
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(search);
  const explicitReturn = params.get(INSTALL_RETURN_QUERY_PARAM)?.trim();
  if (explicitReturn && explicitReturn.startsWith("/") && !explicitReturn.startsWith("//")) {
    return true;
  }
  if (!params.has("connected") && !params.has("connection_error")) {
    clearStoredInstallReturn();
    return false;
  }
  const storedReturn = readStoredInstallReturn()?.trim();
  if (!storedReturn) {
    clearStoredInstallReturn();
    return false;
  }
  return true;
}

function currentInstallReturnContext(
  search: string,
  mod: InstallReturnContextModule,
): { readonly context: InstallReturnContext; readonly href: string } | undefined {
  if (typeof window === "undefined") return undefined;
  const params = new URLSearchParams(search);
  const explicitReturn = params.get(INSTALL_RETURN_QUERY_PARAM);
  const explicitReturnPath = mod.installReturnPathFromReturnParam(explicitReturn);
  if (explicitReturnPath) {
    storeInstallReturn(explicitReturnPath);
    const context = mod.installReturnContext(explicitReturnPath);
    const href = context ? mod.installReturnPathFromContext(context) : undefined;
    return context && href ? { context, href } : undefined;
  }

  if (!params.has("connected") && !params.has("connection_error")) {
    clearStoredInstallReturn();
    return undefined;
  }

  const storedReturn = readStoredInstallReturn();
  const storedReturnPath = mod.installReturnPathFromReturnParam(storedReturn);
  if (!storedReturnPath) {
    clearStoredInstallReturn();
    return undefined;
  }
  const context = mod.installReturnContext(storedReturnPath);
  const href = context ? mod.installReturnPathFromContext(context) : undefined;
  return context && href ? { context, href } : undefined;
}

function storeInstallReturn(returnPath: string): void {
  try {
    window.sessionStorage.setItem(INSTALL_RETURN_STORAGE_KEY, returnPath);
  } catch {
    // Storage may be blocked; the explicit URL return param still works.
  }
}

function readStoredInstallReturn(): string | null {
  try {
    return window.sessionStorage.getItem(INSTALL_RETURN_STORAGE_KEY);
  } catch {
    return null;
  }
}

function clearStoredInstallReturn(): void {
  try {
    window.sessionStorage.removeItem(INSTALL_RETURN_STORAGE_KEY);
  } catch {
    // Ignore storage failures; the navigation itself is the important action.
  }
}

/** Isolates chunk/offline load errors for expanded usage details without losing the row. */
function UsageBlockLoadError(props: {
  readonly error: unknown;
  readonly retry: () => void;
}) {
  const unrequested = props.error instanceof OfflineRouteError;
  const staleAsset = !unrequested &&
    (Boolean(failedRouteModule(props.error)) || isLikelyStaleAssetError(props.error));
  if (!unrequested && !staleAsset) throw props.error;
  if (!unrequested) console.error("[dashboard] Connection usage block error", props.error);
  const offline = createOfflineState();
  onCleanup(() => {
    if (!unrequested) cancelDashboardRecovery(props.error);
  });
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
          variant="ghost"
          size="sm"
          type="button"
          busy={checkingDashboardAsset(props.error)}
          disabled={offline()}
          onClick={() => {
            if (!offline()) reloadDashboard(props.error);
          }}
        >
          {t("errorBoundary.reload")}
        </Button>
      </Show>
    </div>
  );
}
