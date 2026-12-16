/**
 * Control-plane Provider Connections CRUD, OAuth/Direct Login, Usage, and
 * Credential Recipe setup catalog APIs.
 */

import type { ConnectionUsageResponse, JsonValue as ContractJsonValue } from "takosumi-contract";
import {
  controlFetch,
  getControlSessionEpoch,
  throwIfAborted,
  throwIfReadRetired,
  withControlDeadline,
  type ControlReadScope,
  type RequestOpts,
} from "./control-transport.ts";
import { notifyConnectionMutated } from "./control-session-bridge.ts";
import {
  appOwnershipAvailable,
  BASE,
  clientRejectionOnDeadline,
  ControlApiError,
  fetchAllPages,
  getAppOwnershipCached,
  getAppOwnershipEpoch,
  isMissingControlRoute,
  isMutationOutcomeUnknown,
  isRecord,
  legacyWorkspaceFor404,
  listAccessibleAppsPage,
  normalizedWorkspaceId,
  query,
  setAppOwnershipResolved,
  submitBoundedControlWrite,
  withAppReadScope,
  withAppReadSignal,
  type ConnectionScopeHints,
  type ConnectionUsageSummary,
  type CredentialRecipe,
  type ProviderConnection,
  type ResourceFetcherInfoCompatibility,
} from "./control-api-core.ts";

export type {
  ConnectionScopeHints,
  ConnectionScopeKind,
  ConnectionStatus,
  ConnectionUsageBudget,
  ConnectionUsageQuotaItem,
  ConnectionUsageSummary,
  CredentialRecipe,
  ProviderConnection,
  ProviderConnectionMaterialization,
} from "./control-api-core.ts";

export async function listConnections(
  workspaceId?: string,
  options: ControlReadScope = {},
): Promise<readonly ProviderConnection[]> {
  if (!options.isCurrent) return await listConnectionsWithSignal(workspaceId, options.signal, options);
  return await withControlDeadline("Connection list", options, (scope) =>
    listConnectionsWithSignal(workspaceId, scope.signal, scope));
}

async function resolveConnectionAppOwnership(
  scope: Pick<RequestOpts, "signal" | "cache" | "isCurrent">,
): Promise<boolean> {
  throwIfAborted(scope.signal);
  throwIfReadRetired(scope);
  if (scope.cache !== "no-store") {
    const cached = getAppOwnershipCached();
    if (cached.resolved !== undefined) return cached.resolved;
    if (cached.inflight) {
      return await withAppReadScope(cached.inflight, scope);
    }
  }
  if (!scope.isCurrent && scope.cache !== "no-store") {
    return await appOwnershipAvailable(scope.signal);
  }
  const epoch = getAppOwnershipEpoch();
  const transportEpoch = getControlSessionEpoch();
  const page = await listAccessibleAppsPage(
    undefined,
    scope.signal,
    "",
    { cache: scope.cache, isCurrent: scope.isCurrent, limit: 1 },
    "home",
  );
  const available = page !== undefined;
  if (
    epoch === getAppOwnershipEpoch() &&
    transportEpoch === getControlSessionEpoch() &&
    !scope.signal?.aborted &&
    (scope.isCurrent?.() ?? true)
  ) {
    setAppOwnershipResolved(available);
  }
  return available;
}

export async function listConnectionsWithSignal(
  workspaceId?: string,
  signal?: AbortSignal,
  options: Pick<RequestOpts, "cache" | "isCurrent"> = {},
): Promise<readonly ProviderConnection[]> {
  const scope = { signal, ...options };
  const accountOwned = await resolveConnectionAppOwnership(scope);
  throwIfReadRetired(scope);
  return await readConnectionsForOwnership(workspaceId, scope, accountOwned);
}

async function readConnectionsForOwnership(
  workspaceId: string | undefined,
  scope: Pick<RequestOpts, "signal" | "cache" | "isCurrent" | "reuseRecentSharedAuthProbe">,
  accountOwned: boolean,
): Promise<readonly ProviderConnection[]> {
  if (accountOwned) {
    try {
      return await fetchAllPages<ProviderConnection>(
        `${BASE}/connections`,
        (body) => (body.connections as readonly ProviderConnection[]) ?? [],
        scope,
      );
    } catch (error) {
      if (!isMissingControlRoute(error)) throw error;
    }
  }
  throwIfReadRetired(scope);
  const normalized = await legacyWorkspaceFor404(workspaceId, scope);
  if (!normalized) return [];
  return await fetchAllPages<ProviderConnection>(
    `${BASE}/connections${query({ workspaceId: normalized })}`,
    (body) => (body.connections as readonly ProviderConnection[]) ?? [],
    { signal: scope.signal, cache: scope.cache, isCurrent: scope.isCurrent },
  );
}

export async function listProviderConnections(
  workspaceId?: string,
  options: Pick<RequestOpts, "cache" | "isCurrent" | "reuseRecentSharedAuthProbe" | "signal"> = {},
): Promise<readonly ProviderConnection[]> {
  if (!options.isCurrent) return await listProviderConnectionsWithSignal(workspaceId, options.signal, options);
  return await withControlDeadline("Connection list", options, (scope) =>
    listProviderConnectionsWithSignal(workspaceId, scope.signal, { ...options, ...scope }));
}

export async function listProviderConnectionsWithSignal(
  workspaceId?: string,
  signal?: AbortSignal,
  options: Pick<RequestOpts, "cache" | "isCurrent" | "reuseRecentSharedAuthProbe"> = {},
): Promise<readonly ProviderConnection[]> {
  const scope = { signal, ...options };
  const accountOwned = await resolveConnectionAppOwnership(scope);
  throwIfReadRetired(scope);
  if (accountOwned) return await readConnectionsForOwnership(workspaceId, scope, true);
  const normalized = await legacyWorkspaceFor404(workspaceId, scope);
  if (!normalized) return [];
  return await listLegacyProviderConnectionsWithSignal(normalized, signal, {
    cache: options.cache, isCurrent: options.isCurrent,
  });
}

/** Only for a legacy OAuth start that explicitly returned this client context. */
export async function listLegacyProviderConnectionsWithSignal(
  workspaceId: string,
  signal?: AbortSignal,
  options: Pick<RequestOpts, "cache" | "isCurrent"> = {},
): Promise<readonly ProviderConnection[]> {
  const normalized = normalizedWorkspaceId(workspaceId);
  if (!normalized) return [];
  const body = await controlFetch<{
    providerConnections?: readonly ProviderConnection[];
  }>(`${BASE}/provider-connections${query({ workspaceId: normalized })}`, {
    signal, ...options,
  });
  return body.providerConnections ?? [];
}

export async function listReleaseOwnedProviderConnectionsWithSignal(
  workspaceId: string,
  signal?: AbortSignal,
): Promise<readonly ProviderConnection[]> {
  const normalized = normalizedWorkspaceId(workspaceId ?? "");
  if (!normalized) return [];
  const body = await controlFetch<{
    providerConnections?: readonly ProviderConnection[];
  }>(
    `${BASE}/provider-connections${query({
      workspaceId: normalized,
      projection: "release-owned",
    })}`,
    { signal },
  );
  return body.providerConnections ?? [];
}

/**
 * Registers a Workspace-owned provider-credential ProviderConnection. `values` are
 * write-only credential material (e.g. `{ CLOUDFLARE_API_TOKEN }`) and must be
 * cleared from caller memory immediately after this resolves; the returned
 * {@link ProviderConnection} projection carries no secret values.
 */
export async function createConnection(input: {
  readonly workspaceId?: string;
  readonly provider: string;
  readonly credentialRecipe: {
    readonly id: string;
    readonly authMode: string;
    readonly secretPartition: string;
  };
  readonly kind?: string;
  readonly displayName?: string;
  readonly scopeHints?: ConnectionScopeHints;
  readonly values: Readonly<Record<string, string>>;
}): Promise<ProviderConnection> {
  const personal = await appOwnershipAvailable();
  const legacyId = personal ? undefined : await legacyWorkspaceFor404(input.workspaceId);
  if (!personal && !legacyId) throw new ControlApiError(404, "feature_unavailable", "Personal connections are not available on this server.");
  notifyConnectionMutated();
  const body = await controlFetch<{ connection: ProviderConnection }>(
    `${BASE}/connections`,
    {
      method: "POST",
      body: {
        ...(legacyId ? { workspaceId: legacyId } : {}),
        provider: input.provider,
        credentialRecipe: input.credentialRecipe,
        ...(input.kind ? { kind: input.kind } : {}),
        ...(input.displayName ? { displayName: input.displayName } : {}),
        ...(input.scopeHints ? { scopeHints: input.scopeHints } : {}),
        values: input.values,
      },
    },
  );
  return body.connection;
}

export async function createSourceHttpsTokenConnection(input: {
  readonly workspaceId?: string;
  readonly displayName?: string;
  readonly repoUrl?: string;
  readonly username?: string;
  readonly token: string;
}): Promise<ProviderConnection> {
  const providerSettings: Readonly<Record<string, ContractJsonValue>> = {
    ...(input.repoUrl ? { repositoryUrl: input.repoUrl } : {}),
    ...(input.username ? { username: input.username } : {}),
  };
  const scopeHints: ConnectionScopeHints =
    Object.keys(providerSettings).length > 0 ? { providerSettings } : {};
  const personal = await appOwnershipAvailable();
  const legacyId = personal ? undefined : await legacyWorkspaceFor404(input.workspaceId);
  if (!personal && !legacyId) throw new ControlApiError(404, "feature_unavailable", "Personal connections are not available on this server.");
  notifyConnectionMutated();
  const body = await controlFetch<{ connection: ProviderConnection }>(
    `${BASE}/connections`,
    {
      method: "POST",
      body: {
        ...(legacyId ? { workspaceId: legacyId } : {}),
        provider: "source_git_https_token",
        kind: "source_git_https_token",
        ...(input.displayName ? { displayName: input.displayName } : {}),
        ...(Object.keys(scopeHints).length > 0 ? { scopeHints } : {}),
        values: { GIT_HTTPS_TOKEN: input.token },
      },
    },
  );
  return body.connection;
}

/**
 * Re-verifies a ProviderConnection's stored credential
 * (`POST /api/v1/connections/:id/test`). Returns the backend's verification
 * projection (status etc.); secret values never round-trip.
 */
export async function testConnection(
  connectionId: string,
  scope: ControlReadScope = {},
): Promise<{ readonly status: "verified" | "pending" | "expired" | "unconfirmed"; readonly detail?: string }> {
  let dispatched = false;
  let result: unknown;
  notifyConnectionMutated();
  try {
    result = await submitBoundedControlWrite<unknown>(
      "Connection verification",
      `${BASE}/connections/${encodeURIComponent(connectionId)}/test`,
      {
        ...scope,
        method: "POST",
        beforeDispatch: () => {
          dispatched = true;
          notifyConnectionMutated();
        },
      },
    );
  } catch (failure) {
    throwIfReadRetired(scope);
    const requestTimedOut = failure instanceof ControlApiError && failure.status === 408;
    if (!dispatched || (!requestTimedOut && !isMutationOutcomeUnknown(failure))) throw failure;
  }
  throwIfReadRetired(scope);
  if (isRecord(result) && (result.status === "verified" || result.status === "pending" || result.status === "expired")) {
    return { status: result.status, ...(typeof result.detail === "string" ? { detail: result.detail } : {}) };
  }
  return { status: "unconfirmed" };
}

/**
 * Reads provider-reported usage/headroom for an owned Connection
 * (`GET /api/v1/connections/:id/usage`).
 */
export async function getConnectionUsage(
  connectionId: string,
  options: ControlReadScope & Pick<RequestOpts, "reuseRecentSharedAuthProbe"> = {},
): Promise<ConnectionUsageSummary> {
  try {
    const baseScope: ControlReadScope = {
      signal: options.signal,
      cache: options.cache,
      isCurrent: options.isCurrent,
    };
    const body = await withControlDeadline("Connection usage", baseScope, (scope) =>
      controlFetch<ConnectionUsageResponse>(
        `${BASE}/connections/${encodeURIComponent(connectionId)}/usage`,
        {
          ...scope,
          ...(options.reuseRecentSharedAuthProbe ? { reuseRecentSharedAuthProbe: true } : {}),
        },
      ),
    );
    if (
      body &&
      typeof body === "object" &&
      body.usage &&
      (body.usage.status === "available" ||
        body.usage.status === "unsupported" ||
        body.usage.status === "unavailable")
    ) {
      return body.usage;
    }
    return { status: "unavailable" };
  } catch (error) {
    if (isMissingControlRoute(error)) {
      return { status: "unsupported" };
    }
    if (error instanceof ControlApiError && error.status === 404) {
      return { status: "unavailable" };
    }
    throw error;
  }
}

/**
 * Revokes the selected ProviderConnection once. An unknown outcome requires
 * a list read, never another POST. Only a 204 acknowledges the removal.
 */
export async function revokeConnection(connectionId: string, scope: ControlReadScope): Promise<"acknowledged" | "unconfirmed"> {
  let dispatched = false;
  let responseStatus: number | undefined;
  notifyConnectionMutated();
  try {
    await withControlDeadline("Connection removal", scope, (requestScope) => controlFetch<void>(
      `${BASE}/connections/${encodeURIComponent(connectionId)}/revoke`,
      {
        ...requestScope,
        method: "POST",
        beforeDispatch: () => {
          dispatched = true;
          notifyConnectionMutated();
        },
        onResponseStatus: (status) => { responseStatus = status; },
      },
    ));
  } catch (failure) {
    throwIfReadRetired(scope);
    const rejection = clientRejectionOnDeadline(responseStatus, failure);
    if (rejection && responseStatus !== 408) throw rejection;
    if (!dispatched || (responseStatus !== 408 && !isMutationOutcomeUnknown(failure))) throw failure;
  }
  throwIfReadRetired(scope);
  return responseStatus === 204 ? "acknowledged" : "unconfirmed";
}

export interface ConnectionOAuthStart {
  readonly authorizationUrl: string;
  readonly state: string;
  readonly expiresAt?: string;
  /** Client-only context of the legacy start route, when used. */
  readonly legacyWorkspaceId?: string;
}

/**
 * Begins an OPTIONAL provider-owned credential OAuth helper flow.
 */
export async function startConnectionOAuth(input: {
  readonly helperId: string;
  readonly workspaceId?: string;
  readonly displayName?: string;
  readonly scopeHints?: ConnectionScopeHints;
  readonly reconnectConnectionId?: string;
  readonly signal?: AbortSignal;
}): Promise<ConnectionOAuthStart> {
  throwIfAborted(input.signal);
  const personal = await appOwnershipAvailable(input.signal);
  throwIfAborted(input.signal);
  const legacyId = personal
    ? undefined
    : await legacyWorkspaceFor404(input.workspaceId, { signal: input.signal });
  throwIfAborted(input.signal);
  if (!personal && !legacyId) throw new ControlApiError(404, "feature_unavailable", "Personal connections are not available on this server.");
  const start = async (workspaceId?: string): Promise<ConnectionOAuthStart> => {
    notifyConnectionMutated();
    const started = await controlFetch<ConnectionOAuthStart>(`${BASE}/connections/oauth/${encodeURIComponent(input.helperId)}/start`, {
      method: "POST",
      signal: input.signal,
      body: {
        ...(workspaceId ? { workspaceId } : {}),
        ...(input.scopeHints ? { scopeHints: input.scopeHints } : {}),
        ...(input.displayName ? { displayName: input.displayName } : {}),
        ...(input.reconnectConnectionId ? { reconnectConnectionId: input.reconnectConnectionId } : {}),
      },
    });
    return { ...started, ...(workspaceId ? { legacyWorkspaceId: workspaceId } : {}) };
  };
  try {
    return await start(legacyId);
  } catch (error) {
    throwIfAborted(input.signal);
    if (!personal || !isMissingControlRoute(error)) throw error;
    const fallbackId = await legacyWorkspaceFor404(input.workspaceId, { signal: input.signal });
    throwIfAborted(input.signal);
    if (fallbackId) return await start(fallbackId);
    throw new ControlApiError(404, "feature_unavailable", "Provider authorization is unavailable on this server.");
  }
}

/** True when a control error means the OAuth helper is not configured (501). */
export function isOAuthUnavailable(error: unknown): boolean {
  return (
    error instanceof ControlApiError &&
    (error.status === 501 || error.code === "feature_unavailable")
  );
}

// --- Credential Recipes ----------------------------------------------------

export async function listCredentialRecipes(): Promise<
  readonly CredentialRecipe[]
> {
  return (await connectionSetupCatalog()).recipes;
}

export interface ConnectionOAuthSetup {
  readonly id: string;
  readonly providerSource: string;
  readonly credentialRecipe: { readonly id: string; readonly authMode: string };
  readonly setupFields?: readonly { readonly key: string; readonly envName: string }[];
}

export interface TakoformV1PresetHost {
  readonly id: string;
  readonly label: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly endpoint: string;
  readonly defaultAllowanceLimit?: string;
  readonly defaultAllowanceWindow?: "utc-month" | "standing";
}

export interface TakoformV1DirectLoginCatalog {
  readonly enabled: boolean;
  readonly recipeId: string;
  readonly authMode: string;
  readonly providerSources: readonly string[];
  readonly presets: readonly TakoformV1PresetHost[];
}

export interface TakoformV1DirectLoginStartResponse {
  readonly state: string;
  readonly userCode: string;
  readonly verificationUrl: string;
  readonly expiresAt: string;
  readonly pollIntervalSeconds: number;
  readonly hostName?: string;
}

export type TakoformV1DirectLoginPollResponse =
  | { readonly status: "pending" }
  | { readonly status: "denied" }
  | { readonly status: "expired" }
  | {
      readonly status: "approved";
      readonly connection: ProviderConnection;
      readonly allowanceId?: string;
    };

export interface ConnectionSetupCatalog {
  readonly recipes: readonly CredentialRecipe[];
  readonly oauthHelpers: readonly ConnectionOAuthSetup[];
  readonly takoformV1DirectLogin?: TakoformV1DirectLoginCatalog;
  readonly allowedProviders?: readonly string[];
}

export interface ConnectionSetupCatalogOptions {
  readonly force?: boolean;
  readonly signal?: AbortSignal;
  readonly reuseRecentSharedAuthProbe?: boolean;
}

const CONNECTION_SETUP_CATALOG_TTL_MS = 30_000;
let connectionSetupCatalogCache:
  | { readonly value: ConnectionSetupCatalog; readonly cachedAt: number }
  | undefined;
let connectionSetupCatalogInflight: Promise<ConnectionSetupCatalog> | undefined;
let connectionSetupCatalogSeq = 0;
let connectionSetupCatalogEpoch = -1;

function syncConnectionSetupCatalogEpoch(): number {
  const epoch = getAppOwnershipEpoch();
  if (connectionSetupCatalogEpoch !== epoch) {
    connectionSetupCatalogCache = undefined;
    connectionSetupCatalogInflight = undefined;
    connectionSetupCatalogSeq += 1;
    connectionSetupCatalogEpoch = epoch;
  }
  return epoch;
}

export function connectionSetupCatalog(
  options?: ConnectionSetupCatalogOptions,
): Promise<ConnectionSetupCatalog>;
export function connectionSetupCatalog(
  source: unknown,
  info?: ResourceFetcherInfoCompatibility,
): Promise<ConnectionSetupCatalog>;
export async function connectionSetupCatalog(
  optionsOrSource?: ConnectionSetupCatalogOptions | unknown,
  info?: ResourceFetcherInfoCompatibility,
): Promise<ConnectionSetupCatalog> {
  const opts: ConnectionSetupCatalogOptions =
    isRecord(optionsOrSource) && !("refetching" in optionsOrSource)
      ? (optionsOrSource as ConnectionSetupCatalogOptions)
      : {};
  const force =
    opts.force === true || Boolean(info && isRecord(info) && info.refetching);
  const signal = opts.signal;
  throwIfAborted(signal);
  const epoch = syncConnectionSetupCatalogEpoch();
  if (
    !force &&
    connectionSetupCatalogCache &&
    Date.now() - connectionSetupCatalogCache.cachedAt < CONNECTION_SETUP_CATALOG_TTL_MS
  ) {
    return connectionSetupCatalogCache.value;
  }
  if (!force && connectionSetupCatalogInflight) {
    return await withAppReadSignal(connectionSetupCatalogInflight, signal);
  }
  const transportEpoch = getControlSessionEpoch();
  const requestSeq = ++connectionSetupCatalogSeq;
  const request = controlFetch<{
    recipes?: readonly CredentialRecipe[];
    oauthHelpers?: readonly ConnectionOAuthSetup[];
    takoformV1DirectLogin?: TakoformV1DirectLoginCatalog;
    allowedProviders?: readonly string[];
  }>(`${BASE}/credential-recipes`, {
    ...(!force && opts.reuseRecentSharedAuthProbe ? { reuseRecentSharedAuthProbe: true } : {}),
  })
    .then((body): ConnectionSetupCatalog => {
      const catalog: ConnectionSetupCatalog = {
        recipes: body.recipes ?? [],
        oauthHelpers: body.oauthHelpers ?? [],
        ...(body.takoformV1DirectLogin
          ? { takoformV1DirectLogin: body.takoformV1DirectLogin }
          : {}),
        ...(Array.isArray(body.allowedProviders)
          ? { allowedProviders: body.allowedProviders }
          : {}),
      };
      if (
        epoch === getAppOwnershipEpoch() &&
        transportEpoch === getControlSessionEpoch() &&
        requestSeq === connectionSetupCatalogSeq
      ) {
        connectionSetupCatalogCache = { value: catalog, cachedAt: Date.now() };
      }
      return catalog;
    })
    .finally(() => {
      if (connectionSetupCatalogInflight === request) {
        connectionSetupCatalogInflight = undefined;
      }
    });
  connectionSetupCatalogInflight = request;
  return await withAppReadSignal(request, signal);
}

export async function startTakoformV1DirectLogin(input: {
  readonly workspaceId?: string;
  readonly presetId?: string;
  readonly endpoint?: string;
  readonly provider?: string;
  readonly displayName?: string;
  readonly allowanceLimit?: string;
  readonly reconnectConnectionId?: string;
  readonly signal?: AbortSignal;
}): Promise<TakoformV1DirectLoginStartResponse> {
  const { signal, ...body } = input;
  notifyConnectionMutated();
  return await controlFetch<TakoformV1DirectLoginStartResponse>(
    `${BASE}/connections/takoform-v1/login/start`,
    {
      method: "POST",
      body,
      ...(signal ? { signal } : {}),
    },
  );
}

export async function pollTakoformV1DirectLogin(
  state: string,
  signal?: AbortSignal,
): Promise<TakoformV1DirectLoginPollResponse> {
  notifyConnectionMutated();
  return await controlFetch<TakoformV1DirectLoginPollResponse>(
    `${BASE}/connections/takoform-v1/login/poll`,
    {
      method: "POST",
      body: { state },
      signal,
    },
  );
}
