import type { jaRunErrors } from "./ja.ts";

// Run failure hints and cold run/notification control error copy.
export const enRunErrors: Record<keyof typeof jaRunErrors, string> = {
  "controlError.dependencyRetired": "This app still has retired links to other apps. Move needed values into this app's own settings or Git configuration, then ask an operator to remove the old records before reviewing another change.",
  "controlError.freeQuotaCapsules": "You have reached the app limit. Uninstall an unused app from Home to make room for a new one.",
  "controlError.runQuotaConcurrency": "Another app operation is currently running. Wait for it to finish, then try again.",
  "controlError.runQuotaDaily": "You have reached the rolling 24-hour operation limit. Your limit recovers automatically over time; try again shortly.",
  "controlError.runQuotaMonthly": "You have reached the rolling 30-day operation limit. Your limit recovers over time; check Billing and usage for current headroom.",
  "controlError.stateGenerationMismatch": "Another change was applied first. Review again before applying.",
  "runError.allowanceExhausted": "Your connected cloud is out of allowance or remaining balance. Check your balance in Connections or remove unused apps, then try again.",
  "runError.applyFailed": "Check the reason and logs, then try again.",
  "runError.backupFailed": "The restore point could not be created. Please try again.",
  "runError.mutationIndeterminate": "The operation's outcome is unknown. Ask an operator to check it before running it again.",
  "runError.outputProjectionFailed": "The changes were applied and their state was saved. The app's outputs are unavailable. Review the uninstall or ask an operator about recovery.",
  "runError.planFailed": "The change review failed. Check the details, then try again.",
  "runError.providerCredentialEnvConflict": "The selected keys conflict for a setting shared by this run. Check the connections. For affected rows of the same provider, choose the same verified connection. If providers differ, correct their conflicting settings. Then review the change again.",
  "runError.resourcePreconditionFailed": "A requirement declared by this app was not met. Check the app's setup instructions, settings and connections before reviewing the change again.",
  "runError.runFailed": "The run failed. Please try again.",
  "runError.sourceRefNotFound": "The selected version was not found. Check the version, then try again.",
  "runError.sourceSyncFailed": "The app's contents couldn't be fetched. Check the link and version, then try again.",
  "runError.stateGenerationMismatch": "Another change was applied first. Review again before applying.",
};
