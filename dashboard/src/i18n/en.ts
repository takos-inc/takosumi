import { enAccount } from "./account/en.ts";
import { enAppManage } from "./app-manage/en.ts";
import { enAppOverview } from "./app-overview/en.ts";
import { enAppPhone } from "./app-phone/en.ts";
import { enCommercialBilling } from "./commercial-billing/en.ts";
import { enConnectionUsage } from "./connection-usage/en.ts";
import { enConnections } from "./connections/en.ts";
import { enErrorCopy } from "./error-copy/en.ts";
import { enHome } from "./home/en.ts";
import { enInstall } from "./install/en.ts";
import { enNotifications } from "./notifications/en.ts";
import { enPublic } from "./public/en.ts";
import { enRunErrors } from "./run-errors/en.ts";
import { enRunReview } from "./run-review/en.ts";
import { enRuns } from "./runs/en.ts";
import { enUsage } from "./usage/en.ts";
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
  ...enUsage,
  ...enCommercialBilling,
  ...enConnectionUsage,
  ...enNotifications,
  ...enConnections,
  ...enRunErrors,
  ...enErrorCopy,
  ...enRuns,
  ...enRunReview,
  ...enAppOverview,
  ...enAppManage,
  ...enAppPhone,
  ...enInstall,
};
