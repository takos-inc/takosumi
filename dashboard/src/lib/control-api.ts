/**
 * Backward-compatible re-export barrel for the Takosumi control-plane
 * `/api/v1/*` client.
 *
 * Domain implementations live in:
 * - `control-api-core.ts` (transport, errors, shared DTOs, ownership probe, workspaces/usage/activity)
 * - `control-api-apps-read.ts`, `control-api-apps-transfers.ts`, `control-api-apps-manage.ts` (re-exported via `control-api-apps.ts`)
 * - `control-api-install.ts` (install attempts, install configs, revision plans, sources & snapshots)
 * - `control-api-runs.ts` (runs, run groups, logs, cost, plan/apply, approve/cancel)
 * - `control-api-connections.ts` (provider connections CRUD, OAuth/direct login, usage, recipes)
 *
 * Kept strictly side-effect-free so bundlers tree-shake unused domain modules
 * cleanly per route.
 */

import type {
  JsonValue as ContractJsonValue,
  ProviderResolution as ContractProviderResolution,
} from "takosumi-contract";

export type ProviderResolution = ContractProviderResolution;

/** Provider-neutral plan showback projection. */
export interface RunCostInfo {
  readonly runId: string;
  readonly billingMode: "disabled" | "showback";
  readonly estimatedUsdMicros: number;
  readonly ratingStatus: "not_applicable" | "rated" | "unrated";
  readonly blocked: boolean;
  readonly reasons: readonly string[];
  readonly extension?: Readonly<Record<string, ContractJsonValue>>;
}

export {
  appOwnershipAvailable,
  beginControlSessionVerification,
  clearControlSessionProjections,
  ControlApiError,
  ControlApiIndeterminateError,
  controlFetch,
  ControlReadTransportError,
  DASHBOARD_WORKSPACE_LIST_LIMIT,
  extractRunId,
  isMissingControlRoute,
  listAccessibleApps,
  listAccessibleAppsPage,
  listCapsules,
  listHomeAppsPage,
  listWorkspacePage,
  listWorkspaces,
  resetAppOwnershipCache,
  type AccessibleApp,
  type ActivityEvent,
  type AppRole,
  type BackupRecord,
  type BillingMode,
  type BillingSettings,
  type Capsule,
  type CapsuleAppAction,
  type CapsuleAppIncompleteSection,
  type CapsuleAppProblem,
  type CapsuleAppProblemCode,
  type CapsuleAppRunSummary,
  type CapsuleAppScreen,
  type CapsuleAppState,
  type CapsuleAppUninstall,
  type CapsuleAppVersion,
  type CapsuleAppView,
  type CapsuleCompatibilityDiagnostic,
  type CapsuleCompatibilityLevel,
  type CapsuleCompatibilityProviderPackage,
  type CapsuleCompatibilityResource,
  type CapsuleCompatibilityResult,
  type CapsuleCompatibilityRootProviderRequirement,
  type CapsuleInterfaceMaterializationFailure,
  type CapsuleInterfaceMaterializationRetryReceipt,
  type CapsuleStatus,
  type CapsuleSourceIdentity,
  type CapsuleUninstall,
  type CapsuleUsageSummary,
  type ConnectionScopeHints,
  type ConnectionScopeKind,
  type ConnectionStatus,
  type ConnectionUsageBudget,
  type ConnectionUsageQuotaItem,
  type ConnectionUsageSummary,
  type ControlApiErrorSummary,
  type ControlMembershipStatus,
  type ControlWorkspaceRole,
  type CredentialRecipe,
  type InstallConfig,
  type InterfaceMaterializationFailureListOptions,
  type PlanScopeScalar,
  type PolicyConfig,
  type ProviderBinding,
  type ProviderBindings,
  type ProviderBindingSet,
  type ProviderConnection,
  type ProviderConnectionMaterialization,
  type PublicStateVersion,
  type PublicWorkspaceMember,
  type RepositoryInstallUxPreview,
  type RetryCapsuleInterfaceMaterializationFailureInput,
  type Run,
  type RunApplyExpectedGuard,
  type RunAuditEvent,
  type RunChangeSummary,
  type RunDiagnostic,
  type RunGroupStatus,
  type RunGroupWithRuns,
  type RunLogs,
  type RunPlanOrigin,
  type RunPlanResource,
  type RunPolicyLayer,
  type RunPolicyReason,
  type RunPolicyReasonCode,
  type RunPolicyStatus,
  type RunQuotaUsageSummary,
  type RunServiceDataRestoreResult,
  type RunStatus,
  type RunType,
  type ScopeBoundaryDimension,
  type ScopeBoundaryPolicy,
  type ScopeBoundaryRule,
  type Source,
  type SourcePatchRequest,
  type SourceSnapshot,
  type SourceSnapshotOrigin,
  type UsageEvent,
  type UsageEventKind,
  type UsageEventsPage,
  type Workspace,
  type WorkspaceBilling,
  type WorkspaceListPage,
  type WorkspaceType,
} from "./control-api-core.ts";

export {
  getWorkspaceBilling,
  listPersonalUsagePage,
  listWorkspaceUsagePage,
} from "./control-api-usage.ts";

export {
  acknowledgeNotificationsOnServer,
  listActivity,
} from "./control-api-notifications.ts";

export { createWorkspace } from "./control-api-write.ts";

export { safeInstalledAppIcon } from "./safe-app-icon.ts";

export {
  getCapsuleApp,
  type CapsuleAppReadOptions,
} from "./control-api-app-view.ts";

export {
  listInstalledApps,
  type InstalledAppsResult,
} from "./control-api-installed-apps.ts";

export {
  getInstallConfig,
  getSource,
  type GetInstallConfigOptions,
} from "./control-api-source-read.ts";

export {
  getCapsule,
  getCapsuleConfigurationContext,
  getCapsuleProviderBindingSet,
  getStateVersion,
  getWorkspace,
  listCapsuleActivity,
  listMembers,
  listStateVersions,
} from "./control-api-apps-read.ts";

export {
  acceptAppOwnershipTransfer,
  listIncomingOwnershipTransfers,
  type AppOwnershipTransfer,
} from "./control-api-apps-transfers.ts";

export {
  abandonUnappliedCapsule,
  readRemovalOffer,
  type RemovalIntent,
  cancelAppOwnershipTransfer,
  cancelCapsuleUninstall,
  capsuleAbandonmentCompleted,
  createCapsuleBackup,
  createCapsuleConfigurationPlan,
  createCapsuleDestroyRecoveryPlan,
  createCapsuleInstallConfigReAdoption,
  createStateVersionRollbackPlan,
  decideInterfaceLink,
  deleteCapsule,
  forceRemoveCapsule,
  dismissCapsulePlan,
  getAppConnectionChoices,
  getAppConnectionLabels,
  getAppMembers,
  getCapsuleInstallConfigReAdoptionContext,
  getCapsuleUsageSummary,
  getCurrentResourceInventory,
  getInterfaceLinkCandidates,
  inviteAppMember,
  isInterfaceMaterializationRetryStale,
  listAppOwnershipTransfers,
  removeAppMember,
  resumeCapsuleConfigurationPlan,
  retryCapsuleInterfaceMaterializationFailure,
  revokeInterfaceLink,
  scheduleCapsuleUninstall,
  setCapsuleAutoUpdate,
  setInterfaceLink,
  transferAppOwnership,
  type AppConnectionChoice,
  type AppMember,
  type AppMembers,
  type CapsuleAbandonmentExpectation,
  type CapsuleCurrentResourceInventory,
  type DeleteCapsuleOptions,
  type DeleteCapsuleResult,
  type InterfaceLinkCandidate,
  type ScheduleCapsuleUninstallResult,
} from "./control-api-apps-manage.ts";

export {
  advanceGitInstallPlan,
  advanceGitRevisionPlan,
  answerGitInstallAttempt,
  createGitInstallAttempt,
  createGitRevisionPlan,
  createReviewableGitRevisionPlan,
  discardGitInstallAttempt,
  findSourceSnapshotsByIds,
  getGitInstallPlan,
  gitPlanReconcileDelayMs,
  isImmutableSourceRevision,
  isRevisionAlreadyCurrent,
  legacyInstallWorkspaceId,
  listInstallConfigs,
  listOpenGitInstallAttempts,
  listSources,
  listSourceSnapshots,
  patchSource,
  planCapsuleUpdate,
  reconcileGitInstallPlan,
  reconcileGitRevisionPlan,
  requireReviewableRevisionPlan,
  revisionCheckStarted,
  resolveStableSourceTag,
  STORE_VIEW,
  syncSource,
  waitForLatestSourceSnapshot,
  type GitPlanPollCadence,
  type InstallConfigView,
  type SourceSnapshotWaitProgress,
} from "./control-api-install.ts";

export {
  approveRun,
  cancelRun,
  CAPSULE_RUN_PAGE_MAX,
  createApplyRun,
  destroyPlanCapsule,
  getRun,
  getRunCostInfo,
  getRunGroup,
  getRunLogs,
  getRunWithOptions,
  listCapsuleRuns,
  listPlanApplyRuns,
  listPlanApplyRunsWithDeadline,
  listRuns,
  matchesReviewedApplyRun,
  openRunStream,
  planCapsule,
  type ApplyReviewRun,
  type CapsuleRunPage,
} from "./control-api-runs.ts";

export {
  connectionSetupCatalog,
  createConnection,
  createSourceHttpsTokenConnection,
  getConnectionUsage,
  isOAuthUnavailable,
  listConnections,
  listConnectionsWithSignal,
  listCredentialRecipes,
  listLegacyProviderConnectionsWithSignal,
  listProviderConnections,
  listProviderConnectionsWithSignal,
  listReleaseOwnedProviderConnectionsWithSignal,
  pollTakoformV1DirectLogin,
  revokeConnection,
  startConnectionOAuth,
  startTakoformV1DirectLogin,
  testConnection,
  type ConnectionOAuthSetup,
  type ConnectionOAuthStart,
  type ConnectionSetupCatalog,
  type ConnectionSetupCatalogOptions,
  type TakoformV1DirectLoginCatalog,
  type TakoformV1DirectLoginPollResponse,
  type TakoformV1DirectLoginStartResponse,
  type TakoformV1PresetHost,
} from "./control-api-connections.ts";
