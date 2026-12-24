import { lazy } from "solid-js";
import { ensurePageMessages } from "../../i18n/index.ts";
import { routeModule } from "../../lib/route-module.ts";

// Preloading only fetches the code. The active page owns all attempt reads
// and decisions, including whether the original Store click is still valid.
export const InstallScreen = lazy(routeModule(
  () => import("./InstallSheet.tsx").then((module) => ({ default: module.InstallScreen })),
  async () => {
    await Promise.all([
      ensurePageMessages("install-execution"),
      ensurePageMessages("run-review"),
    ]);
  },
));
