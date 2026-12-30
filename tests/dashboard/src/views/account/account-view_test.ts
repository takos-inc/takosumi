/**
 * アカウント (`/account[/:section]`): profile, usage,
 * and CLI/API keys as one page with sections. Source-text tests, like
 * the rest of the dashboard view suite.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { en } from "../../../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../../../dashboard/src/i18n/ja.ts";
import { compactRunQuotaDisplayRows, runQuotaDisplayRows } from "../../../../../dashboard/src/views/account/lib/run-quota.ts";

const read = (relativePath: string) =>
  readFileSync(
    resolve(import.meta.dir, "../../../../../dashboard/src", relativePath),
    "utf8",
  );

const source = read("views/account/AccountView.tsx");
const profile = read("views/account/sections/ProfileSection.tsx");

describe("AccountView", () => {
  test("one page with personal sections as sub-routes", () => {
    for (const [href, key] of [
      ["/account", "account.section.me"],
      ["/account/usage", "account.section.usage"],
      ["/account/cli", "account.section.cli"],
    ] as const) {
      expect(source).toContain(`href: "${href}", labelKey: "${key}"`);
    }
    expect(source).toContain('class="tg-settings-back"');
    expect(source).toContain('href="/account"');
    expect(profile).toContain('<nav class="tg-settings-group"');
    expect(source).toMatch(/<ProfileSection\s+session=\{props\.session\}\s+links=\{profileLinks\}\s+preloadSection=\{preloadAccountSection\}/u);
    expect(profile).toContain("<For each={props.links}>");
    expect(profile).not.toContain("../AccountView.tsx");
    expect(source).not.toContain("ConnectionsTab");
    expect(source).not.toContain("/account/connections");
    expect(source).toContain("<BillingTab actionTarget={billingActions()} />");
    expect(source).not.toContain("MembersTab");
    expect(source).not.toContain("WorkspaceTab");
    expect(source).toContain("TakosumiApiKeysCard");
    expect(source).not.toContain("currentWorkspaceId");
    // An unknown section returns to the account page instead of a blank one.
    expect(source).toContain('fallback={<Navigate href="/account" />}');
    expect(ja["account.section.cli"]).toBe("CLI・APIから使う");
    expect(ja["account.section.usage"]).toBe("料金と利用量");
    expect(en["account.section.usage"]).toBe("Billing and usage");
  });

  test("personal account sections do not load or ask the visitor to select a workspace", () => {
    expect(source).not.toContain("WorkspaceScopeNote");
    expect(source).not.toContain("createCurrentWorkspace");
    expect(source).not.toContain("workspace.noneCta");
  });

  test("lazy account sub-sections wrap dynamic imports with routeModule for offline recovery", () => {
    expect(source).toContain(
      'const TakosumiApiKeysCard = lazy(routeModule(() => import("./components/TakosumiApiKeysCard.tsx")));',
    );
    expect(source).toContain(
      'const NotificationDevicesCard = lazy(routeModule(() => import("./components/NotificationDevicesCard.tsx")));',
    );
    expect(source).toContain(
      'const BillingTab = lazy(routeModule(() => import("../workspace/tabs/BillingTab.tsx"), () => ensurePageMessages("billing")));',
    );
  });

  test("Profile shows identity and preferences before its confirmed sign-out action", () => {
    expect(profile).toContain('label: t("account.profile.displayName")');
    expect(profile).toContain('label: t("account.profile.email")');
    // No folded session/debug layer: subject ids and user agents are gone.
    expect(profile).not.toContain("<details");
    expect(profile).not.toContain("account.profile.subject");
    expect(profile).not.toContain("navigator.userAgent");
    // Sign-out stays a secondary action with a confirmation, and late-loading
    // sign-in methods sit below it so they never shift sign-out under a pointer.
    const signOutSection = profile.indexOf('t("account.signOut.title")');
    expect(signOutSection).toBeGreaterThan(profile.indexOf('t("account.preferences.title")'));
    expect(signOutSection).toBeGreaterThan(profile.indexOf('t("account.installTarget.title")'));
    expect(profile.indexOf("<SignInMethodsCard")).toBeGreaterThan(signOutSection);
    expect(profile).not.toContain('variant="danger"');
    expect(profile).toContain('t("account.signOut.confirm")');
    // Who sees your name and email is stated where you read them.
    expect(ja["account.profile.nameHint"]).toContain("アプリの所有者");
  });

  test("operator account pages stay listed and leave the SPA", () => {
    expect(profile).toContain('"navigation.manage"');
    expect(profile).toContain('rel="external"');
  });

  test("missing profile data reads as 未設定 / Not set, not a bare dash", () => {
    expect(profile).toContain('t("account.profile.notSet")');
    expect(profile).not.toContain('props.session.displayName ?? "—"');
    expect(profile).not.toContain('props.session.email ?? "—"');
    expect(en["account.profile.notSet"]).toBe("Not set");
    expect(ja["account.profile.notSet"]).toBe("未設定");
  });

  test("Account page surfaces a compact quota summary linking to /account/usage without internal sources row", () => {
    expect(profile).toContain('data-testid="account-run-quota-summary"');
    expect(profile).toContain("runQuotaDisplayRows");
    expect(profile).toContain('href="/account/usage"');
    expect(profile).toContain(
      'quotaRows().some((row) => row.key === "today" || row.key === "month") ? "billing.quota.title" : "billing.quota.safetyTitle"',
    );
    expect(ja["billing.quota.safetyTitle"]).toBe("安全のための上限");
    expect(en["billing.quota.safetyTitle"]).toBe("Safety limits");

    expect(runQuotaDisplayRows(undefined)).toEqual([]);
    expect(
      runQuotaDisplayRows({
        active: 0,
        usedToday: 2,
        usedMonth: 5,
      }),
    ).toEqual([]);

    const rows = runQuotaDisplayRows({
      active: 1,
      maxConcurrent: 1,
      usedToday: 4,
      maxPerDay: 30,
      usedMonth: 19,
      maxPerMonth: 200,
      resources: {
        capsules: 2,
        maxCapsules: 5,
        connections: 1,
        maxConnections: 5,
        sources: 2,
        maxSources: 5,
      },
    });
    expect(rows.map((r) => [r.key, r.used, r.limit, r.ratioKey])).toEqual([
      ["today", 4, 30, "billing.quota.ratioRuns"],
      ["month", 19, 200, "billing.quota.ratioRuns"],
      ["active", 1, 1, "billing.quota.ratioRuns"],
      ["apps", 2, 5, "billing.quota.ratioItems"],
      ["connections", 1, 5, "billing.quota.ratioItems"],
    ]);
    for (const row of rows) {
      expect(ja[row.labelKey].length).toBeGreaterThan(0);
      expect(en[row.labelKey].length).toBeGreaterThan(0);
      expect(ja[row.ratioKey].length).toBeGreaterThan(0);
      expect(en[row.ratioKey].length).toBeGreaterThan(0);
    }
    expect(ja["billing.quota.ratioRuns"]).toContain("回");
    expect(ja["billing.quota.ratioItems"]).toContain("件");
  });

  test("compact Account quota favors the tighter period and a full active-run limit", () => {
    const rows = runQuotaDisplayRows({
      active: 0,
      usedToday: 3,
      maxPerDay: 12,
      usedMonth: 139,
      maxPerMonth: 140,
      resources: { capsules: 3, maxCapsules: 5 },
    });
    expect(compactRunQuotaDisplayRows(rows).map((row) => row.key)).toEqual(["month", "apps"]);

    const blockedRows = runQuotaDisplayRows({
      active: 2,
      maxConcurrent: 2,
      usedToday: 3,
      maxPerDay: 12,
      usedMonth: 140,
      maxPerMonth: 140,
      resources: { capsules: 3, maxCapsules: 5 },
    });
    expect(compactRunQuotaDisplayRows(blockedRows).map((row) => row.key)).toEqual(["month", "active"]);
    expect(compactRunQuotaDisplayRows(blockedRows)).toHaveLength(2);

    const legacyRows = runQuotaDisplayRows({
      active: 0,
      usedToday: 3,
      maxPerDay: 12,
      usedMonth: 14,
      resources: { capsules: 3, maxCapsules: 5 },
    });
    expect(compactRunQuotaDisplayRows(legacyRows).map((row) => row.key)).toEqual(["today", "apps"]);
  });

  test("SignInMethodsCard collapses the password form behind a toggle and skips username when already set", () => {
    const signInMethods = read("views/account/components/SignInMethodsCard.tsx");
    const passwordForm = read("views/account/components/SignInPasswordForm.tsx");
    expect(signInMethods).toContain("const [formOpen, setFormOpen] = createSignal(false)");
    expect(passwordForm).toContain("const showUsername = () => !props.hasPassword && !props.hasUsername;");
    expect(signInMethods).toContain('aria-expanded={false}');
  });

  test("Account section links intent-preload their lazy chunks without preloading usage on /account mount", () => {
    expect(source).toContain("export function preloadAccountSection(");
    expect(source).toContain('if (typeof navigator !== "undefined" && navigator.onLine === false) return;');
    expect(source).toContain("BillingTab.preload()");
    expect(source).toContain("TakosumiApiKeysCard.preload()");
    expect(source).toContain("NotificationDevicesCard.preload()");
    expect(profile).toContain("onPointerEnter={() => preloadAccountSection(item.id)}");
    expect(profile).toContain("onFocus={() => preloadAccountSection(item.id)}");
    expect(profile).toContain("onTouchStart={() => preloadAccountSection(item.id)}");
    expect(profile).toContain('onPointerEnter={() => preloadAccountSection("usage")}');
    expect(profile).toContain('onFocus={() => preloadAccountSection("usage")}');
    expect(profile).toContain('onTouchStart={() => preloadAccountSection("usage")}');
    expect(profile).toContain('<Button variant="secondary" size="sm" type="button" onClick={registerThisDevice}>');
  });

  test("derives heading and document title from Show's current() accessor so suspended i18n transitions stay in sync", () => {
    const showIndex = source.indexOf('<Show when={section()} fallback={<Navigate href="/account" />}>');
    expect(showIndex).toBeGreaterThan(-1);
    const showBlock = source.slice(showIndex);
    expect(source).toContain("const titleFor = (current: AccountSection) => {");
    expect(source).not.toContain("const title = () => {");
    expect(showBlock).toContain("setDocumentTitle(titleFor(current()));");
    expect(showBlock).toContain('<h1 class="tg-page-title" tabindex="-1" ref={heading}>{titleFor(current())}</h1>');
    // Nothing inside the <Show> branch reads section() directly and bypasses current().
    expect(showBlock.slice(showBlock.indexOf("{(current) =>"))).not.toContain("section()");
  });
});
