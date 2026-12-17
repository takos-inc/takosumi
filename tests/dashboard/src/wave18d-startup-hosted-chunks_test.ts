// Source checks for forced colors, login boundaries, preloads and lazy
// translations. The build checks the emitted files in dashboard-route-assets.ts.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import * as contractRoot from "../../../contract/index.ts";
import * as credentialQueryContract from "../../../contract/credential-query.ts";
import * as safeLinkContract from "../../../contract/safe-link.ts";
import { SCOPE_SLICES } from "../../../dashboard/src/i18n/loader.ts";
import * as hostedBrowserLogin from "../../../dashboard/src/lib/hosted-browser-login.ts";
import * as signInRedirect from "../../../dashboard/src/lib/sign-in-redirect.ts";

const root = resolve(import.meta.dir, "../../..");
const srcRoot = resolve(root, "dashboard/src");
const readSrc = (rel: string) => readFileSync(resolve(srcRoot, rel), "utf8");

describe("Wave 18D — C11B-03 Forced-Colors, startup/hosted-login splits and install/home i18n", () => {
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
});
