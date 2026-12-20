/**
 * Control-plane Provider Connections read-only APIs: listing connections,
 * reading provider-reported usage/headroom, and fetching the credential recipe
 * setup catalog. Separated from `control-api-connections-manage.ts` so cold
 * read-only screens (`/connections`, `/account/usage`) never load write,
 * OAuth-start, or Direct Login mutation paths.
 */

import type { ConnectionUsageResponse } from "takosumi-contract";
import {
  controlFetch,
  getControlSessionEpoch,
  throwIfAborted,
  throwIfReadRetired,
  withControlDeadline,
  type ControlReadScope,
  type RequestOpts,
} from "./control-transport.ts";
import {
  appOwnershipAvailable,
  BASE,
  ControlApiError,
  fetchAllPages,
  getAppOwnershipCached,
  getAppOwnershipEpoch,
  isMissingControlRoute,
  isRecord,
  legacyWorkspaceFor404,
  listAccessibleAppsPage,
  normalizedWorkspaceId,
  query,
  setAppOwnershipResolved,
  withAppReadScope,
  withAppReadSignal,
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
  if (!options.isCurrent) {
    return await listConnectionsWithSignal(workspaceId, options.signal, options);
  }
  return await withControlDeadline("Connection list", options, (scope) =>
    listConnectionsWithSignal(workspaceId, scope.signal, scope),
  );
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
  scope: Pick<
    RequestOpts,
    "signal" | "cache" | "isCurrent" | "reuseRecentSharedAuthProbe"
  >,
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
  options: Pick<
    RequestOpts,
    "cache" | "isCurrent" | "reuseRecentSharedAuthProbe" | "signal"
  > = {},
): Promise<readonly ProviderConnection[]> {
  if (!options.isCurrent) {
    return await listProviderConnectionsWithSignal(
      workspaceId,
      options.signal,
      options,
    );
  }
  return await withControlDeadline("Connection list", options, (scope) =>
    listProviderConnectionsWithSignal(workspaceId, scope.signal, {
      ...options,
      ...scope,
    }),
  );
}

export async function listProviderConnectionsWithSignal(
  workspaceId?: string,
  signal?: AbortSignal,
  options: Pick<
    RequestOpts,
    "cache" | "isCurrent" | "reuseRecentSharedAuthProbe"
  > = {},
): Promise<readonly ProviderConnection[]> {
  const scope = { signal, ...options };
  const accountOwned = await resolveConnectionAppOwnership(scope);
  throwIfReadRetired(scope);
  if (accountOwned) {
    return await readConnectionsForOwnership(workspaceId, scope, true);
  }
  const normalized = await legacyWorkspaceFor404(workspaceId, scope);
  if (!normalized) return [];
  return await listLegacyProviderConnectionsWithSignal(normalized, signal, {
    cache: options.cache,
    isCurrent: options.isCurrent,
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
    signal,
    ...options,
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
 * Reads provider-reported usage/headroom for an owned Connection
 * (`GET /api/v1/connections/:id/usage`).
 */
export async function getConnectionUsage(
  connectionId: string,
  options: ControlReadScope &
    Pick<RequestOpts, "reuseRecentSharedAuthProbe"> = {},
): Promise<ConnectionUsageSummary> {
  try {
    const baseScope: ControlReadScope = {
      signal: options.signal,
      cache: options.cache,
      isCurrent: options.isCurrent,
    };
    const body = await withControlDeadline(
      "Connection usage",
      baseScope,
      (scope) =>
        controlFetch<ConnectionUsageResponse>(
          `${BASE}/connections/${encodeURIComponent(connectionId)}/usage`,
          {
            ...scope,
            ...(options.reuseRecentSharedAuthProbe
              ? { reuseRecentSharedAuthProbe: true }
              : {}),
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
  readonly setupFields?: readonly {
    readonly key: string;
    readonly envName: string;
  }[];
}

export interface TakoformV1PresetHost {
  /** Bind a previously approved allowance to the selected Workspace only. */
  readonly requiresWorkspaceAllowance?: true;
  readonly id: string;
  readonly label: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly endpoint: string;
}

export interface TakoformV1DirectLoginCatalog {
  readonly enabled: boolean;
  readonly recipeId: string;
  readonly authMode: string;
  readonly providerSources: readonly string[];
  readonly presets: readonly TakoformV1PresetHost[];
}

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
    Date.now() - connectionSetupCatalogCache.cachedAt <
      CONNECTION_SETUP_CATALOG_TTL_MS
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
    ...(!force && opts.reuseRecentSharedAuthProbe
      ? { reuseRecentSharedAuthProbe: true }
      : {}),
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
