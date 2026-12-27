/**
 * Backward-compatible re-export barrel for App/Capsule control-plane clients.
 *
 * Implementations live in:
 * - `control-api-apps-read.ts` (app detail view, capsule read, activity, installed apps)
 * - `control-api-apps-transfers.ts` (incoming ownership transfers, accept)
 * - `control-api-apps-manage.ts` (settings, re-adoption, uninstall, links, state versions, sharing)
 *
 * Kept strictly side-effect-free so bundlers tree-shake unused domain modules
 * cleanly per route.
 */

export {
  listCapsules,
  type AccessibleApp,
  type AppRole,
  type Capsule,
  type CapsuleAppView,
  type CapsuleStatus,
  type CapsuleUsageSummary,
} from "./control-api-core.ts";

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
  getCapsule,
  getCapsuleConfigurationContext,
  getCapsuleProviderBindingSet,
  getStateVersion,
  getWorkspace,
  listCapsuleActivity,
  listMembers,
  listStateVersions,
  retryTransientControlRead,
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
