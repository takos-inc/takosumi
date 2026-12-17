/**
 * Wave 18D regression tests:
 * - C11B-03 [P1]: Forced-Colors `:focus-visible` outlines on `.tg-input`,
 *   `.tg-select`, and `.tg-textarea` across `components.css`,
 *   `components-app.css`, and `password-auth.css` within `startup-*.css <= 12,500 B`.
 * - Auditor C Rank 1: `contract/credential-query.ts` split from `safe-link.ts`,
 *   `startup.js` budget (`<= 83,500 B`) free of `ALL_PROXY`/`OPENTOFU_`/
 *   `ProfileSection`/`BillingTab`/`accesskey`, `preloadColdAccountSection`
 *   moved to `ShellLayout.tsx`, and public-route parallel preloads in `index.tsx`.
 * - Auditor C Rank 2: `sign-in-redirect.ts` split from `hosted-browser-login.ts`,
 *   `hosted-login-*.js <= 6,500 B` (<= 6,300 B target) free of
 *   `takosumi-hosted-browser-login`, and signed-in routes free of static edges
 *   to `hosted-browser-login`.
 * - Auditor C Ranks 3 & 6: parallel `InstallDetailView` (`InstallView` +
 *   `AppInstallPage`), 2-slice cold `SCOPE_SLICES.install`, lazy
 *   `"install-execution"` scope, `ja-home-*.js <= 9,300 B`, and preserved
 *   `home` (1-slice) & `account` (2-slice) invariants.
 * - Auditor C Rank 7: zero-leak micro-chunk consolidation and built dist
 *   transitive static closure verification across public, signed-in, Store,
 *   Install, and Run routes.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import * as contractRoot from "../../../contract/index.ts";
import * as credentialQueryContract from "../../../contract/credential-query.ts";
import * as safeLinkContract from "../../../contract/safe-link.ts";
import { SCOPE_SLICES } from "../../../dashboard/src/i18n/loader.ts";
import * as hostedBrowserLogin from "../../../dashboard/src/lib/hosted-browser-login.ts";
import * as signInRedirect from "../../../dashboard/src/lib/sign-in-redirect.ts";

const root = resolve(import.meta.dir, "../../..");
const srcRoot = resolve(root, "dashboard/src");
const assetsDir = resolve(root, "dashboard/dist/assets");
const readSrc = (rel: string) => readFileSync(resolve(srcRoot, rel), "utf8");

function walkStaticImportGraph(dir: string, entry: string): string[] {
  const transpiler = new Bun.Transpiler({ loader: "js" });
  const visited = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    const src = readFileSync(resolve(dir, current), "utf8");
    for (const imp of transpiler.scanImports(src)) {
      if (
        imp.kind === "import-statement" &&
        imp.path.startsWith("./") &&
        imp.path.endsWith(".js")
      ) {
        const target = basename(imp.path);
        if (!visited.has(target)) queue.push(target);
      }
    }
  }
  visited.delete(entry);
  return [...visited].sort();
}

describe("Wave 18D — C11B-03 Forced-Colors, startup/hosted-login splits, install/home i18n, and micro-chunk consolidation", () => {
  test("C11B-03: components.css, components-app.css, and password-auth.css provide Forced-Colors focus outlines on form inputs", () => {
    const componentsCss = readSrc("styles/components.css");
    const componentsAppCss = readSrc("styles/components-app.css");
    const passwordAuthCss = readSrc("styles/password-auth.css");

    for (const [label, css] of [
      ["components.css", componentsCss],
      ["components-app.css", componentsAppCss],
    ] as const) {
      const match = css.match(
        /@media\s*\(forced-colors:\s*active\)\s*\{[^}]*\.tg-input:focus-visible[^}]*\.tg-select:focus-visible[^}]*\.tg-textarea:focus-visible[^}]*outline:\s*2px solid Highlight;\s*outline-offset:\s*2px;/su,
      );
      expect(match, `${label} must declare Forced-Colors Highlight outline for input/select/textarea`).not.toBeNull();
    }

    expect(passwordAuthCss).toMatch(
      /@media\s*\(forced-colors:\s*active\)\s*\{[^}]*\.tg-input:focus-visible[^}]*outline:\s*2px solid Highlight;\s*outline-offset:\s*2px;/su,
    );
  });

  test("Rank 1 & 2 source contracts: credential-query split, sign-in-redirect split, ShellLayout cold account preload, and public-route preloads", () => {
    // 1. contract/credential-query.ts identity parity with safe-link and contract root.
    expect(contractRoot.hasCredentialQueryParams).toBe(
      credentialQueryContract.hasCredentialQueryParams,
    );
    expect(safeLinkContract.hasCredentialQueryParams).toBe(
      credentialQueryContract.hasCredentialQueryParams,
    );
    expect(
      credentialQueryContract.hasCredentialQueryParams(
        new URLSearchParams("token=secret"),
      ),
    ).toBe(true);
    expect(
      credentialQueryContract.hasCredentialQueryParams(
        new URLSearchParams("tab=apps"),
      ),
    ).toBe(false);

    // 2. sign-in-redirect.ts barrel compatibility + signed-in callers avoid static hosted-browser-login imports.
    expect(hostedBrowserLogin.redirectToSignIn).toBe(signInRedirect.redirectToSignIn);
    expect(hostedBrowserLogin.canStartHostedBrowserLoginDirectly).toBe(
      signInRedirect.canStartHostedBrowserLoginDirectly,
    );
    expect(hostedBrowserLogin.sanitizeHostedLocalReturnPath).toBe(
      signInRedirect.sanitizeHostedLocalReturnPath,
    );
    expect(hostedBrowserLogin.signInFallbackHref).toBe(
      signInRedirect.signInFallbackHref,
    );
    const signInRedirectSrc = readSrc("lib/sign-in-redirect.ts");
    expect(signInRedirectSrc).not.toContain("oauth-return-to.ts");
    expect(signInRedirectSrc).toContain("const fallbackHref = signInFallbackHref(returnPath);");
    for (const rel of [
      "lib/control-transport.ts",
      "views/account/lib/http.ts",
      "views/account/components/auth/AuthGuard.tsx",
    ]) {
      const src = readSrc(rel);
      expect(src, `${rel} must import from sign-in-redirect.ts`).toContain(
        "sign-in-redirect.ts",
      );
      expect(src, `${rel} must not statically import hosted-browser-login.ts`).not.toMatch(
        /^\s*import\s+(?!type\b)[^;]*hosted-browser-login\.ts/mu,
      );
    }
    const authGuardSrc = readSrc("views/account/components/auth/AuthGuard.tsx");
    expect(authGuardSrc).toContain(
      'import("../../../../lib/hosted-browser-login.ts")',
    );
    expect(
      authGuardSrc.match(/if \(!active \|\| !redirectingToLogin\(\)\) return;/gu)
        ?.length,
    ).toBeGreaterThanOrEqual(2);
    expect(readSrc("views/auth/SignInView.tsx")).toContain(
      'from "../../lib/hosted-browser-login.ts"',
    );

    // 3. Public-route parallel preloads in index.tsx & cold /account* preload in ShellLayout.tsx.
    const indexTsx = readSrc("index.tsx");
    expect(indexTsx).toContain("void SignInView.preload().catch(() => {});");
    expect(indexTsx).toContain("void LegalView.preload().catch(() => {});");
    expect(indexTsx).not.toContain("preloadColdAccountSection");
    expect(indexTsx).not.toContain("ProfileSection.tsx");
    expect(indexTsx).not.toContain("BillingTab.tsx");

    const shellLayoutTsx = readSrc("views/account/components/shell/ShellLayout.tsx");
    expect(shellLayoutTsx).toContain("function preloadColdAccountSection(");
    expect(shellLayoutTsx).toContain("mod.preloadBillingSubsections()");
    expect(shellLayoutTsx).not.toContain("CommercialBillingPanel");
    expect(shellLayoutTsx).not.toContain("BillingCloudUsageSection");

    // 4. Hard i18n scope invariants + install vs install-execution split.
    expect(SCOPE_SLICES.home).toEqual(["home"]);
    expect(SCOPE_SLICES.account).toEqual(["home", "account"]);
    expect(SCOPE_SLICES.install).toEqual(["home", "install"]);
    expect(SCOPE_SLICES["install-execution"]).toEqual([
      "home",
      "connections",
      "app-overview",
      "install",
      "run-errors",
      "error-copy",
    ]);
    expect(readSrc("views/new/install-runner.ts")).toContain(
      'ensurePageMessages("install-execution")',
    );
    expect(readSrc("views/new/install-screen.ts")).toContain(
      'ensurePageMessages("install-execution")',
    );
    expect(readSrc("views/new/InstallSheet.tsx")).toContain(
      'ensurePageMessages("install-execution")',
    );
  });

  test("Built dist budgets, zero-leak closures, and Rank 7 micro-chunk consolidation", () => {
    expect(existsSync(assetsDir), "dashboard/dist/assets must be built").toBe(true);
    const allFiles = readdirSync(assetsDir);
    const jsFiles = allFiles.filter((file) => file.endsWith(".js"));
    const cssFiles = allFiles.filter((file) => file.endsWith(".css"));

    const findOne = (list: readonly string[], prefix: string): string => {
      const matches = list.filter((file) => file.startsWith(prefix));
      expect(matches.length, `expected exactly 1 asset matching ${prefix}*`).toBe(1);
      return matches[0]!;
    };

    // 1. Exact built size budgets.
    const startupCss = findOne(cssFiles, "startup-");
    const startupJs = findOne(jsFiles, "startup-");
    const hostedLoginJs = findOne(jsFiles, "hosted-login-");
    const jaHomeJs = findOne(jsFiles, "ja-home-");

    const startupCssSize = statSync(resolve(assetsDir, startupCss)).size;
    const startupJsSize = statSync(resolve(assetsDir, startupJs)).size;
    const hostedLoginSize = statSync(resolve(assetsDir, hostedLoginJs)).size;
    const jaHomeSize = statSync(resolve(assetsDir, jaHomeJs)).size;

    expect(startupCssSize).toBeLessThanOrEqual(12_500);
    expect(startupJsSize).toBeLessThanOrEqual(83_500);
    expect(hostedLoginSize).toBeLessThanOrEqual(6_500);
    expect(jaHomeSize).toBeLessThanOrEqual(9_300);

    // 2. startup.js and hosted-login.js content isolation.
    const startupContent = readFileSync(resolve(assetsDir, startupJs), "utf8");
    for (const banned of [
      "ALL_PROXY",
      "OPENTOFU_",
      "ProfileSection",
      "BillingTab",
      "accesskey",
      "xamzsignature",
      "takosumi-hosted-browser-login",
    ]) {
      expect(startupContent, `startup.js must not contain ${banned}`).not.toContain(
        banned,
      );
    }

    const hostedLoginContent = readFileSync(
      resolve(assetsDir, hostedLoginJs),
      "utf8",
    );
    expect(hostedLoginContent).not.toContain("takosumi-hosted-browser-login");

    // 3. Rank 7 micro-chunk consolidation verification.
    for (const consolidated of [
      "install-return-context-",
      "install-flow-helpers-",
      "new-shared-",
      "app-overview-core-",
      "usage-quota-",
      "usage-format-",
      "app-identity-",
      "hosted-browser-login-",
    ]) {
      expect(
        jsFiles.some((file) => file.startsWith(consolidated)),
        `expected consolidated chunk ${consolidated}*.js`,
      ).toBe(true);
    }
    for (const eliminated of [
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
    ]) {
      expect(
        jsFiles.filter((file) => file.startsWith(eliminated)),
        `micro-chunk ${eliminated}*.js should be consolidated`,
      ).toEqual([]);
    }
    expect(
      jsFiles.filter((file) => /^app-page-[A-Za-z0-9_-]{8}\.js$/u.test(file)),
      "micro-chunk app-page-<hash>.js should be consolidated into app-overview-core",
    ).toEqual([]);

    // 4. Transitive static closure isolation checks.
    const assertNoStaticLeaks = (
      entryPrefix: string,
      banned: readonly string[],
      reason: string,
    ) => {
      const chunk = findOne(jsFiles, entryPrefix);
      const closure = walkStaticImportGraph(assetsDir, chunk);
      const leaks = closure.filter((dep) =>
        banned.some((prefix) => dep.startsWith(prefix)),
      );
      expect(
        { chunk, leaks, closure },
        `${chunk} must have zero static edges to ${reason}`,
      ).toEqual(expect.objectContaining({ leaks: [] }));
    };

    const publicBanned = [
      "store-catalogue-",
      "shell-tools-",
      "control-api-core-",
      "session-",
      "controls-",
    ];
    for (const prefix of [
      "SignInView-",
      "StandaloneSignInMethods-",
      "LegalView-",
      "install-return-context-",
    ]) {
      assertNoStaticLeaks(prefix, publicBanned, "signed-in/store chunks");
    }

    // Signed-in cold routes must not statically edge to hosted-browser-login.
    for (const prefix of ["ShellLayout-", "AppListView-", "RunView-", "InstallView-"]) {
      assertNoStaticLeaks(
        prefix,
        ["hosted-browser-login-"],
        "hosted-browser-login chunk",
      );
    }

    // Plain Git URL installs & InstallView stay free of Store and InstallSheet/Execution chunks.
    const installBanned = [
      "store-catalogue-",
      "StorePage-",
      "StoreListingDetails-",
      "AppInstallStoreMeta-",
      "tcs-detail-",
      "InstallSheet-",
      "InstallExecution-",
    ];
    assertNoStaticLeaks("AppInstallPage-", installBanned, "store/sheet/execution chunks");
    assertNoStaticLeaks("InstallView-", installBanned, "store/sheet/execution chunks");

    // Verify AppInstallPage does not reference install-sheet-*.css at all, and
    // Vite's __vite__mapDeps preload lists for InstallView & AppInstallPage in
    // startup.js (and AppInstallPage inside InstallView.js) never preload
    // install-sheet-*.css or Store/Sheet/Execution chunks.
    const installSheetCss = findOne(cssFiles, "install-sheet-");
    const appInstallPageChunk = findOne(jsFiles, "AppInstallPage-");
    const installViewChunk = findOne(jsFiles, "InstallView-");
    expect(
      readFileSync(resolve(assetsDir, appInstallPageChunk), "utf8"),
    ).not.toContain(installSheetCss);

    const resolveVitePreloadDeps = (chunkContent: string, importedChunk: string): string[] => {
      const tableMatch = chunkContent.match(/m\.f=\[(\[?[^\]]+)\]/u);
      expect(tableMatch, `expected __vite__mapDeps table for ${importedChunk}`).not.toBeNull();
      const table = JSON.parse(`[${tableMatch![1]}]`) as string[];
      const escaped = importedChunk.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const callMatch = chunkContent.match(
        new RegExp(`import\\("\\./${escaped}"\\)[^)]*__vite__mapDeps\\(\\[([0-9,]*)\\]\\)`, "u"),
      );
      expect(callMatch, `expected __vite__mapDeps call for ${importedChunk}`).not.toBeNull();
      if (!callMatch![1]) return [];
      return callMatch![1]
        .split(",")
        .map((idx) => basename(table[Number(idx)]!));
    };

    const installPreloadBanned = [...installBanned, "install-sheet-"];
    for (const [hostLabel, hostContent, targetChunk] of [
      ["startup -> InstallView", startupContent, installViewChunk],
      ["startup -> AppInstallPage", startupContent, appInstallPageChunk],
      [
        "InstallView -> AppInstallPage",
        readFileSync(resolve(assetsDir, installViewChunk), "utf8"),
        appInstallPageChunk,
      ],
    ] as const) {
      const preloaded = resolveVitePreloadDeps(hostContent, targetChunk);
      // The entry has already executed. Firefox may reject preloading it
      // again, causing the entire install route to fail before it renders.
      expect(preloaded, hostLabel).not.toContain(startupJs);
      expect(preloaded, hostLabel).toContain(targetChunk);
      const leaks = preloaded.filter((dep) =>
        installPreloadBanned.some((prefix) => dep.startsWith(prefix)),
      );
      expect({ hostLabel, leaks, preloaded }).toEqual(
        expect.objectContaining({ leaks: [] }),
      );
    }

    // StorePage stays free of detail & AppInstallPage chunks.
    assertNoStaticLeaks(
      "StorePage-",
      [
        "tcs-detail-",
        "AppInstallStoreMeta-",
        "StoreListingDetails-",
        "AppInstallPage-",
      ],
      "store detail / install page chunks",
    );

    // RunView stays free of approval/manage/decision chunks.
    assertNoStaticLeaks(
      "RunView-",
      [
        "control-api-connections-manage-",
        "RunApprovalPanel-",
        "uninstall-review-hold-",
        "run-decision-actions-",
        "hosted-browser-login-",
      ],
      "approval / connections-manage / decision / hosted-browser-login chunks",
    );
  });
});
