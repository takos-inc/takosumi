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
  getCapsuleProviderBindingSet,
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
  getCapsule,
  getCapsuleApp,
  getCapsuleConfigurationContext,
  getStateVersion,
  listCapsuleActivity,
  listInstalledApps,
  listStateVersions,
  retryTransientControlRead,
  type CapsuleAppReadOptions,
} from "./control-api-apps-read.ts";

export {
  acceptAppOwnershipTransfer,
  listIncomingOwnershipTransfers,
  type AppOwnershipTransfer,
} from "./control-api-apps-transfers.ts";

export {
  abandonUnappliedCapsule,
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
