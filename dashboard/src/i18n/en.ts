import { enAccount } from "./account/en.ts";
import { enApp } from "./app/en.ts";
import { enBilling } from "./billing/en.ts";
import { enConnections } from "./connections/en.ts";
import { enErrors } from "./errors/en.ts";
import { enFlow } from "./flow/en.ts";
import { enHome } from "./home/en.ts";
import { enInstall } from "./install/en.ts";
import { enNotifications } from "./notifications/en.ts";
import { enPublic } from "./public/en.ts";
import { enRuns } from "./runs/en.ts";
import type { ja } from "./ja.ts";

/**
 * English dictionary. The `Record<keyof typeof ja, string>` constraint makes
 * `ja.ts` the single source of truth for the key set — a missing or extra key
 * here is a type error, so the locales cannot drift.
 */
export const en: Record<keyof typeof ja, string> = {
  ...enPublic,
  ...enHome,
  ...enAccount,
  ...enBilling,
  ...enNotifications,
  ...enConnections,
  ...enErrors,
  ...enFlow,
  ...enRuns,
  ...enApp,
  ...enInstall,
};
