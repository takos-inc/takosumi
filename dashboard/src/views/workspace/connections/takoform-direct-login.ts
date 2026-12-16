import { sameProviderSource } from "takosumi-contract/provider-env-rules";
import type {
  ProviderConnection,
  TakoformV1DirectLoginCatalog,
  TakoformV1PresetHost,
} from "../../../lib/control-api-connections.ts";

export interface ExistingConnectionHint {
  readonly status?: string;
  readonly scope?: string;
  readonly displayName?: string;
  readonly provider?: string;
  readonly providerSource?: string;
  readonly credentialRecipe?: { readonly id?: string };
  readonly scopeHints?: {
    readonly providerSettings?: Readonly<Record<string, unknown>>;
    readonly providerConfig?: Readonly<Record<string, unknown>>;
  };
}

function nonEmptyString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

export function normalizedHttpsOrigin(raw: unknown): string | undefined {
  const trimmed = nonEmptyString(raw);
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

function isActiveUserConnection(connection: ExistingConnectionHint): boolean {
  if (connection.scope === "operator") return false;
  return (
    connection.status !== "revoked" &&
    connection.status !== "expired" &&
    connection.status !== "error"
  );
}

function connectionBelongsToTakoformCatalog(
  connection: ExistingConnectionHint,
  catalog: Pick<TakoformV1DirectLoginCatalog, "recipeId" | "providerSources">,
  scopedToProvider: boolean,
): boolean {
  if (connection.credentialRecipe?.id === catalog.recipeId) {
    return true;
  }
  const source =
    nonEmptyString(connection.providerSource) ??
    nonEmptyString(connection.provider);
  if (!connection.credentialRecipe && source) {
    return catalog.providerSources.some(
      (candidate) =>
        candidate === source || sameProviderSource(candidate, source),
    );
  }
  return scopedToProvider && !connection.credentialRecipe && !source;
}

function presetLabelSet(preset: TakoformV1PresetHost): ReadonlySet<string> {
  const labels = new Set<string>();
  const base = nonEmptyString(preset.label);
  if (base) labels.add(base);
  if (preset.labels) {
    for (const localized of Object.values(preset.labels)) {
      const trimmed = nonEmptyString(localized);
      if (trimmed) labels.add(trimmed);
    }
  }
  return labels;
}

function connectionMatchesPreset(
  connection: ExistingConnectionHint,
  preset: TakoformV1PresetHost,
  presetOrigin: string | undefined,
  presetLabels: ReadonlySet<string>,
  catalog: Pick<TakoformV1DirectLoginCatalog, "recipeId" | "providerSources">,
  scopedToProvider: boolean,
): boolean {
  const providerSettings = connection.scopeHints?.providerSettings;
  const providerConfig = connection.scopeHints?.providerConfig;
  const presetId = nonEmptyString(providerSettings?.presetId);
  const settingsOrigin = normalizedHttpsOrigin(providerSettings?.endpoint);
  const configOrigin = normalizedHttpsOrigin(providerConfig?.endpoint);
  if (presetId && presetId === preset.id) {
    return true;
  }
  if (presetOrigin) {
    if (settingsOrigin && settingsOrigin === presetOrigin) {
      return true;
    }
    if (configOrigin && configOrigin === presetOrigin) {
      return true;
    }
  }
  if (presetId || settingsOrigin || configOrigin) {
    return false;
  }
  const displayName = nonEmptyString(connection.displayName);
  if (
    displayName &&
    presetLabels.has(displayName) &&
    connectionBelongsToTakoformCatalog(connection, catalog, scopedToProvider)
  ) {
    return true;
  }
  return false;
}

/**
 * Filters out Direct Login preset hosts that already have an active user-owned
 * connection so the connection form stays protocol-neutral once a preset host
 * is connected.
 */
export function unconnectedTakoformPresets(
  presets: readonly TakoformV1PresetHost[],
  catalog: Pick<TakoformV1DirectLoginCatalog, "recipeId" | "providerSources">,
  existingConnections: readonly ExistingConnectionHint[] | undefined,
  options?: { readonly scopedToProvider?: boolean },
): readonly TakoformV1PresetHost[] {
  if (presets.length === 0) return [];
  const activeConnections = (existingConnections ?? []).filter(
    isActiveUserConnection,
  );
  if (activeConnections.length === 0) return presets;
  const scopedToProvider = options?.scopedToProvider === true;
  return presets.filter((preset) => {
    const presetOrigin = normalizedHttpsOrigin(preset.endpoint);
    const labels = presetLabelSet(preset);
    return !activeConnections.some((connection) =>
      connectionMatchesPreset(
        connection,
        preset,
        presetOrigin,
        labels,
        catalog,
        scopedToProvider,
      ),
    );
  });
}

/**
 * Resolves the Direct Login target (`presetId` and/or `endpoint`) for in-place
 * reconnection of an existing Takoform v1 Direct Login connection. Checks both
 * `providerSettings` (used by auto-connected presets) and `providerConfig`,
 * normalizes HTTPS origins, and never falls back to `catalog.presets[0]` when
 * an explicit custom endpoint or unknown presetId was recorded.
 */
export function resolveDirectLoginReconnectConfig(
  connection: Pick<
    ProviderConnection,
    "scope" | "status" | "credentialRecipe" | "scopeHints"
  >,
  catalog: TakoformV1DirectLoginCatalog | undefined,
): { readonly presetId?: string; readonly endpoint?: string } | undefined {
  if (connection.scope === "operator" || connection.status === "revoked") {
    return undefined;
  }
  const recipe = connection.credentialRecipe;
  if (
    !catalog?.enabled ||
    !recipe ||
    recipe.id !== catalog.recipeId ||
    recipe.authMode !== "direct_login"
  ) {
    return undefined;
  }
  const providerSettings = connection.scopeHints?.providerSettings;
  const providerConfig = connection.scopeHints?.providerConfig;
  const rawPresetId = nonEmptyString(providerSettings?.presetId);
  const endpoint =
    nonEmptyString(providerSettings?.endpoint) ??
    nonEmptyString(providerConfig?.endpoint);
  const endpointOrigin =
    normalizedHttpsOrigin(providerSettings?.endpoint) ??
    normalizedHttpsOrigin(providerConfig?.endpoint);

  const presetById = rawPresetId
    ? catalog.presets.find((preset) => preset.id === rawPresetId)
    : undefined;
  const presetByEndpoint = endpointOrigin
    ? catalog.presets.find(
        (preset) => normalizedHttpsOrigin(preset.endpoint) === endpointOrigin,
      )
    : undefined;

  if (
    presetById &&
    (!endpointOrigin ||
      normalizedHttpsOrigin(presetById.endpoint) === endpointOrigin)
  ) {
    return {
      presetId: presetById.id,
      ...(endpoint ? { endpoint: endpointOrigin ?? endpoint } : {}),
    };
  }
  if (presetByEndpoint) {
    return {
      presetId: presetByEndpoint.id,
      endpoint: endpointOrigin ?? endpoint,
    };
  }
  if (endpoint) {
    return { endpoint: endpointOrigin ?? endpoint };
  }
  const fallbackPreset = !rawPresetId ? catalog.presets[0] : undefined;
  return fallbackPreset ? { presetId: fallbackPreset.id } : undefined;
}
