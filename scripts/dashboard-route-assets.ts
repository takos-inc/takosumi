import { Buffer } from "node:buffer";
import { basename } from "node:path";
import { dashboardAssetGraph } from "./dashboard-asset-graph.ts";

const publicDeferred = ["store-catalogue-", "shell-tools-", "control-api-core-", "session-", "controls-"];
const installDeferred = [
  "store-catalogue-", "StorePage-", "StoreListingDetails-", "AppInstallStoreMeta-",
  "tcs-detail-", "InstallSheet-", "InstallExecution-",
];
const hostedRuntime = "takosumi-hosted-browser-login";

// Vite generates a table of preload URLs and an index list for each import.
// Treat a changed or missing table as a build failure, never an empty list.
function preloads(source: string, target: string): string[] {
  const table = source.match(/m\.f=\[([^\]]+)\]/u);
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  // esbuild emits quoted specifiers, Oxc can emit a plain template literal.
  // Require matching delimiters around the exact filename in either case.
  const call = source.match(
    new RegExp(`import\\((["'\`])\\./${escaped}\\1\\)[^)]*__vite__mapDeps\\(\\[([0-9,]*)\\]\\)`, "u"),
  );
  const indices = call?.[2];
  if (!table || !indices) throw new Error(`Missing Vite preload information for ${target}`);
  const paths: unknown[] = JSON.parse(`[${table[1]}]`);
  return indices.split(",").map((index) => {
    const path = paths[Number(index)];
    if (!index || typeof path !== "string" || !path) throw new Error(`Invalid Vite preload for ${target}`);
    return basename(path);
  });
}

// Run once on the assets Vite just emitted. Source-only tests and CI test
// shards deliberately do not depend on a pre-existing dashboard/dist.
export function checkDashboardRouteAssets(
  files: readonly string[],
  read: (file: string) => string,
): void {
  const { entryFor, checkImports } = dashboardAssetGraph(files, read);
  const javascript = files.filter((file) => file.endsWith(".js"));
  const js = (entry: string) => entryFor(new RegExp(`^${entry}-.+\\.js$`, "u"));
  const startup = js("startup");
  const hosted = js("hosted-login");
  for (const [file, limit] of [
    [startup, 83_500],
    [entryFor(/^startup-.+\.css$/u), 12_500],
    [hosted, 6_500],
    [js("ja-home"), 9_300],
  ] as const) {
    const bytes = Buffer.byteLength(read(file), "utf8");
    if (bytes > limit) throw new Error(`${file} is ${bytes} bytes, limit ${limit}`);
  }
  const startupCode = read(startup);
  for (const value of [
    "ALL_PROXY", "OPENTOFU_", "ProfileSection", "BillingTab", "accesskey", "xamzsignature", hostedRuntime,
  ]) {
    if (startupCode.includes(value)) throw new Error(`${startup} contains ${value}`);
  }
  if (read(hosted).includes(hostedRuntime)) throw new Error(`${hosted} includes the hosted login runtime`);

  for (const prefix of [
    "install-return-context-",
    "install-flow-helpers-",
    "new-shared-",
    "app-overview-core-",
    "usage-quota-",
    "usage-format-",
    "app-identity-",
    "hosted-browser-login-",
  ]) {
    if (!javascript.some((file) => file.startsWith(prefix))) {
      throw new Error(`Missing consolidated dashboard chunk ${prefix}*.js`);
    }
  }
  const eliminated = [
    "app-handoff-",
    "install-draft-history-",
    "install-labels-",
    "install-runner-",
    "install-screen-",
    "install-view-",
    "tcs-listing-identity-",
    "install-store-loaders-",
    "installed-apps-",
    "state-version-readiness-",
    "app-management-reads-",
    "control-api-app-view-",
    "app-access-",
    "control-api-usage-",
    "run-quota-",
    "visible-usage-",
    "billing-format-",
    "connection-usage-summary-",
    "run-approval-",
    "control-api-notifications-",
    "list-return-cache-",
    "lazy-chunk-error-",
    "arrow-right-",
    "settings-2-",
    "chevron-left-",
  ];
  for (const file of javascript) {
    if (eliminated.some((prefix) => file.startsWith(prefix)) || /^app-page-[\w-]{8}\.js$/u.test(file)) {
      throw new Error(`Dashboard chunk ${file} should be consolidated`);
    }
  }

  for (const entry of ["SignInView", "StandaloneSignInMethods", "LegalView", "install-return-context"]) {
    checkImports(js(entry), publicDeferred);
  }
  for (const entry of ["ShellLayout", "AppListView", "RunView", "InstallView"]) {
    checkImports(js(entry), ["hosted-browser-login-"]);
  }
  // ShellLayout speculatively loads the profile. If this pulls in the
  // account route, its own loader cannot observe a failed preload and retry.
  checkImports(js("ProfileSection"), ["AccountView-"]);
  const install = js("InstallView");
  const page = js("AppInstallPage");
  for (const entry of [install, page]) checkImports(entry, installDeferred);
  checkImports(js("StorePage"), ["tcs-detail-", "AppInstallStoreMeta-", "StoreListingDetails-", "AppInstallPage-"]);
  checkImports(js("RunView"), [
    "control-api-connections-manage-", "RunApprovalPanel-", "uninstall-review-hold-", "run-decision-actions-",
  ]);

  const sheet = entryFor(/^install-sheet-.+\.css$/u);
  if (read(page).includes(sheet)) throw new Error(`${page} includes ${sheet}`);
  for (const [from, target] of [[startup, install], [startup, page], [install, page]] as const) {
    const deps = preloads(read(from), target);
    if (!deps.includes(target)) throw new Error(`${from} does not preload ${target}`);
    // Firefox can reject a route when it preloads its own running entry.
    for (const file of deps) {
      if (!files.includes(file)) throw new Error(`${from} preloads missing asset ${file}`);
      if (file === startup || file.startsWith("install-sheet-") || installDeferred.some((prefix) => file.startsWith(prefix))) {
        throw new Error(`${from} preloads deferred asset ${file} while opening ${target}`);
      }
    }
  }
}
