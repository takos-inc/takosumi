import { expect, test } from "bun:test";
import { checkDashboardRouteAssets } from "../../scripts/dashboard-route-assets.ts";

// Keep the inputs independent of the dashboard build. CI test shards have no
// access to its artifact, and a local checkout can contain an obsolete one.
function fixture(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const name of [
    "hosted-login", "ja-home", "install-return-context", "install-flow-helpers",
    "new-shared", "app-overview-core", "usage-quota", "usage-format", "app-identity",
    "hosted-browser-login", "SignInView", "StandaloneSignInMethods", "LegalView",
    "ShellLayout", "AppListView", "RunView", "AppInstallPage", "StorePage", "ProfileSection",
  ]) {
    files[`${name}-X.js`] = "";
  }
  files["startup-X.css"] = "";
  files["install-sheet-X.css"] = "";
  const table = 'm.f=["assets/InstallView-X.js","assets/AppInstallPage-X.js","assets/startup-X.js","assets/install-sheet-X.css","assets/StorePage-X.js"];';
  const page = 'load(() => import("./AppInstallPage-X.js"),__vite__mapDeps([1]));';
  files["startup-X.js"] = table + 'load(() => import("./InstallView-X.js"),__vite__mapDeps([0]));' + page;
  files["InstallView-X.js"] = table + page;
  return files;
}

const verify = (files: Record<string, string>) =>
  checkDashboardRouteAssets(Object.keys(files), (name) => files[name]!);

test("a speculative profile import cannot take ownership of the account route", () => {
  const files = fixture();
  files["AccountView-X.js"] = "";
  files["ProfileSection-X.js"] = 'import "./links-X.js";';
  files["links-X.js"] = 'export function preload() { return import("./AccountView-X.js"); }';
  verify(files);
  files["links-X.js"] = 'import "./AccountView-X.js";';
  expect(() => verify(files)).toThrow(/ProfileSection.*statically imports.*AccountView/);
});

test("Vite preload checks accept exact template literals and reject incomplete quoting", () => {
  const files = fixture();
  const name = "startup-X.js";
  const entry = files[name]!;
  const target = '"./InstallView-X.js"';
  const specifier = "`./InstallView-X.js`";
  verify({ ...files, [name]: entry.replace(target, specifier) });
  expect(() => verify({ ...files, [name]: entry.replace(target, '`./InstallView-X.js"') }))
    .toThrow(/Missing Vite preload/);
  expect(() => verify({ ...files, [name]: entry.replace(target, specifier).replace("mapDeps([0])", "mapDeps([0,2])") }))
    .toThrow(/preloads deferred/);
});

test("checks built file identity, missing assets, consolidation and byte limits", () => {
  const files = fixture();
  files["startup-X.css"] = "色".repeat(4_166) + "ab";
  verify(files);
  expect(() => verify({})).toThrow(/startup/);
  expect(() => verify({ ...files, "startup-Y.js": "" })).toThrow(/found 2/);
  expect(() => verify({ ...files, "app-page-Ab_C1234.js": "" })).toThrow(/consolidated/);
  expect(() => verify({ ...files, "run-approval-X.js": "" })).toThrow(/consolidated/);
  expect(() => verify({ ...files, "startup-X.css": files["startup-X.css"] + "x" })).toThrow(/12501 bytes/);
  expect(() => verify({ ...files, "startup-X.js": "x".repeat(83_501) })).toThrow(/83501 bytes/);
  expect(() => verify({ ...files, "hosted-login-X.js": "x".repeat(6_501) })).toThrow(/6501 bytes/);
  expect(() => verify({ ...files, "ja-home-X.js": "x".repeat(9_301) })).toThrow(/9301 bytes/);
  expect(() => verify({ ...files, "startup-X.js": "ProfileSection" })).toThrow(/ProfileSection/);
  expect(() => verify({ ...files, "hosted-login-X.js": "takosumi-hosted-browser-login" })).toThrow(/runtime/);
  delete files["usage-quota-X.js"];
  expect(() => verify(files)).toThrow(/usage-quota/);
});

test("follows shared chunks through cycles, ignores lazy imports and checks every route independently", () => {
  const files = fixture();
  files["SignInView-X.js"] = 'import "./shared.js";';
  files["shared.js"] = 'import "./SignInView-X.js"; import("./StorePage-X.js");';
  verify(files);
  files["shared.js"] = 'import "./missing.js";';
  expect(() => verify(files)).toThrow(/Missing dashboard import/);
  for (const [entry, deferred] of [
    ["SignInView", "session"], ["LegalView", "shell-tools"], ["install-return-context", "controls"],
    ["AppListView", "hosted-browser-login"], ["InstallView", "InstallExecution"],
    ["AppInstallPage", "StorePage"], ["StorePage", "AppInstallPage"], ["RunView", "RunApprovalPanel"],
  ] as const) {
    const routes = fixture();
    routes[`${entry}-X.js`] += 'import "./shared.js";';
    routes["shared.js"] = `import "./${deferred}-X.js";`;
    routes[`${deferred}-X.js`] ??= "";
    expect(() => verify(routes)).toThrow(/statically imports deferred/);
  }
});

test("installation preloads require the destination and reject the running entry, Store and deferred CSS", () => {
  const files = fixture();
  for (const [from, index] of [["startup", 0], ["startup", 1], ["InstallView", 1]] as const) {
    const asset = from + "-X.js";
    const withDeps = (indices: string) => verify({
      ...files,
      [asset]: files[asset]!.replace(`mapDeps([${index}])`, `mapDeps([${indices}])`),
    });
    for (const bad of [2, 3, 4]) {
      expect(() => withDeps(`${index},${bad}`)).toThrow(/preloads deferred/);
    }
    expect(() => withDeps(String(1 - index))).toThrow(/does not preload/);
    expect(() => withDeps("99")).toThrow(/Invalid Vite preload/);
    expect(() => withDeps("")).toThrow(/Missing Vite preload/);
  }
  expect(() => verify({ ...files, "AppInstallPage-X.js": '"install-sheet-X.css"' })).toThrow(/includes install-sheet/);
  expect(() => verify({ ...files, "startup-X.js": "" })).toThrow(/Missing Vite preload/);
});
