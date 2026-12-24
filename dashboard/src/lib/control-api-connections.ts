/**
 * Control-plane Provider Connections CRUD, OAuth/Direct Login, Usage, and
 * Credential Recipe setup catalog APIs.
 *
 * Pure re-export barrel preserving backward compatibility for callers that
 * import both read and manage paths together. Read-only screens should import
 * directly from `./control-api-connections-read.ts`.
 */

export {
  connectionSetupCatalog,
  getConnectionUsage,
  listConnections,
  listConnectionsWithSignal,
  listCredentialRecipes,
  listLegacyProviderConnectionsWithSignal,
  listProviderConnections,
  listProviderConnectionsWithSignal,
  listReleaseOwnedProviderConnectionsWithSignal,
  type ConnectionOAuthSetup,
  type ConnectionScopeHints,
  type ConnectionScopeKind,
  type ConnectionSetupCatalog,
  type ConnectionSetupCatalogOptions,
  type ConnectionStatus,
  type ConnectionUsageBudget,
  type ConnectionUsageQuotaItem,
  type ConnectionUsageSummary,
  type CredentialRecipe,
  type ProviderConnection,
  type ProviderConnectionMaterialization,
  type TakoformV1DirectLoginCatalog,
  type TakoformV1PresetHost,
} from "./control-api-connections-read.ts";

export {
  createConnection,
  createSourceHttpsTokenConnection,
  isOAuthUnavailable,
  pollTakoformV1DirectLogin,
  revokeConnection,
  startConnectionOAuth,
  startTakoformV1DirectLogin,
  testConnection,
  type ConnectionOAuthStart,
  type TakoformV1DirectLoginPollResponse,
  type TakoformV1DirectLoginStartResponse,
} from "./control-api-connections-manage.ts";
