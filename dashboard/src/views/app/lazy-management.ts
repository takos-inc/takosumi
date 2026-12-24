import { lazy } from "solid-js";
import { ensurePageMessages } from "../../i18n/index.ts";
import { routeModule } from "../../lib/route-module.ts";

// Share one import between the router's code-only preload and the verified
// entry that renders it. No API calls or app state at module scope.
export const AppManagePage = lazy(
  routeModule(() => import("./AppManagePage.tsx"), () => ensurePageMessages("app-overview")),
);
