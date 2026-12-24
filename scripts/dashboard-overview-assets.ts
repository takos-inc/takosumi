import { dashboardAssetGraph } from "./dashboard-asset-graph.ts";

// Check the just-built assets, including imports through shared chunks.
// A source test may run before Vite and see yesterday's build or no build.
const deferred = [
  "AppManageWorkspace-",
  "app-page-details-",
  "capsule-uninstall-",
  "uninstall-replacement-ready-",
  "connection-verification-",
  "app-attention-problems-",
  "run-errors-",
  "app-history-return-",
  "uninstall-review-hold-",
];

export function checkDashboardOverviewImports(
  files: readonly string[],
  read: (file: string) => string,
): void {
  const { entryFor, checkImports } = dashboardAssetGraph(files, read);
  for (const pattern of [/^AppManagePage-[\w-]+\.js$/u, /^AppPage-[\w-]+\.js$/u]) {
    const entry = entryFor(pattern);
    if (checkImports(entry, deferred) < 2) throw new Error(`Incomplete dashboard import graph for ${entry}`);
  }
  const errorChunk = entryFor(/^LazySectionError-[\w-]+\.js$/u);
  if (read(errorChunk).includes("takosumi.uninstall-review-hold:")) {
    throw new Error(`${errorChunk} includes uninstall-review-hold storage`);
  }
}
