import { sameProviderSource } from "takosumi-contract/provider-env-rules";
import type {
  ProviderConnection,
  TakoformV1DirectLoginCatalog,
  TakoformV1PresetHost,
} from "../../../lib/control-api-connections.ts";

export interface ExistingConnectionHint {
  readonly status?: string;
  readonly scope?: string;
  readonly workspaceId?: string;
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

/** Only a bare origin is suitable for a saved Host hint. */
export function hostInputOrigin(raw: unknown): string | undefined {
  const value = nonEmptyString(raw);
  if (!value || !/^https:\/\/[^\s/?#@\\]+\/?$/iu.test(value)) return undefined;
  return normalizedHttpsOrigin(value);
}

export function hostTargetChanged(
  values: Readonly<Record<string, string>>,
  field: string,
  next: string,
  endpointField?: string,
): boolean {
  const previous = values[field];
  if (!previous || previous === next) return false;
  // An API root can include a path. Changing the path matters even on
  // the same origin. Host origin spelling alone does not change the target.
  if (field === "config:host_api_root") return true;
  if (field !== endpointField && field !== "config:endpoint") return false;
  const origin = hostInputOrigin(previous);
  return !origin || origin !== hostInputOrigin(next);
}

export function savedHostOrigin(connection: ExistingConnectionHint): string | undefined {
  const id = connection.credentialRecipe?.id;
  if (id !== "takoform-v1" && id !== "takoform") return undefined;
  const settings = connection.scopeHints?.providerSettings?.endpoint;
  const config = connection.scopeHints?.providerConfig?.endpoint;
  if (settings !== undefined && config !== undefined &&
    hostInputOrigin(settings) !== hostInputOrigin(config)) return undefined;
  return hostInputOrigin(settings ?? config);
}

/** A public Host origin may be shown only for the same verified connection and actor. */
export function verifiedInstallHostOrigin(
  connections: readonly ProviderConnection[],
  selected: { readonly id: string; readonly status?: string },
  providerSource: string,
  ownerAccountId: string,
  workspaceId: string,
): string | undefined {
  if (selected.status !== undefined && selected.status !== "verified") return undefined;
  const connection = connections.find((row) => row.id === selected.id);
  if (!connection || connection.status !== "verified" ||
    connection.ownerAccountId !== ownerAccountId ||
    !sameProviderSource(connection.providerSource, providerSource) ||
    !(connection.scope === "personal" && connection.workspaceId === undefined ||
      connection.scope === "workspace" && connection.workspaceId === workspaceId)) return undefined;
  return savedHostOrigin(connection);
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
  if (providerSettings?.endpoint !== undefined || providerConfig?.endpoint !== undefined) return Boolean(presetOrigin) &&
    Boolean(settingsOrigin || configOrigin) &&
    (settingsOrigin === undefined || settingsOrigin === presetOrigin) &&
    (configOrigin === undefined || configOrigin === presetOrigin);
  if (presetId) return presetId === preset.id;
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
  options?: { readonly scopedToProvider?: boolean; readonly workspaceId?: string },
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
      (!preset.requiresWorkspaceAllowance || (connection.scope === "workspace" &&
        Boolean(options?.workspaceId) && connection.workspaceId === options?.workspaceId &&
        savedHostOrigin(connection) === presetOrigin)) &&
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
 * and never substitutes a catalog default for a missing or ambiguous origin.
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
  const hasEndpoint = providerSettings?.endpoint !== undefined || providerConfig?.endpoint !== undefined;
  const endpoint = savedHostOrigin(connection);
  if (hasEndpoint && !endpoint) return undefined;
  const preset = rawPresetId
    ? catalog.presets.find(candidate => candidate.id === rawPresetId)
    : undefined;
  if (!endpoint) {
    // A legacy connection with no known destination must not be sent to
    // an unrelated Host just because it is first in the current catalog.
    if (!preset) return undefined;
    const origin = hostInputOrigin(preset.endpoint);
    return origin ? { presetId: preset.id, endpoint: origin } : undefined;
  }
  // Bind to the recorded origin even if a preset was removed or repointed.
  const matching = preset && hostInputOrigin(preset.endpoint) === endpoint
    ? preset : catalog.presets.find(candidate => hostInputOrigin(candidate.endpoint) === endpoint);
  return matching ? { presetId: matching.id, endpoint } : { endpoint };
}
