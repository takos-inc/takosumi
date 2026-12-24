import { ja as jaMessages } from "../../../../../../dashboard/src/i18n/ja.ts";
import { en as enMessages } from "../../../../../../dashboard/src/i18n/en.ts";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ControlApiError } from "../../../../../../dashboard/src/lib/control-api-error.ts";
import { friendlyError } from "../../../../../../dashboard/src/lib/error-copy.ts";
import { setLocale, t } from "../../../../../../dashboard/src/i18n/index.ts";
import {
  runQuotaDisplayRows,
  runQuotaMaxDurationMinutes,
} from "../../../../../../dashboard/src/views/account/lib/run-quota.ts";
import { runFailureHint } from "../../../../../../dashboard/src/lib/run-errors.ts";

const dashboardRoot = resolve(
  import.meta.dir,
  "../../../../../../dashboard/src",
);

function readDashboard(path: string): string {
  return readFileSync(resolve(dashboardRoot, path), "utf8");
}

describe("Dashboard free-tier quotas, Takoform v1 Direct Login, and P1 launch polish", () => {
  test("friendlyError maps all 6 free-tier quota error codes and auto_sync_disabled in JA and EN", () => {
    const quotaCodes = [
      "run_quota_concurrency_exceeded",
      "run_quota_daily_exceeded",
      "run_quota_monthly_exceeded",
      "free_quota_capsules_exceeded",
      "free_quota_sources_exceeded",
      "free_quota_connections_exceeded",
    ] as const;

    for (const loc of ["ja", "en"] as const) {
      setLocale(loc);
      for (const code of quotaCodes) {
        const result = friendlyError(new ControlApiError(429, code, "raw"), t);
        expect(result.message).toBeTruthy();
        expect(result.message).not.toBe("raw");
        expect(result.message).not.toContain(code);
      }
      const autoSyncResult = friendlyError(
        new ControlApiError(403, "permission_denied", "raw", {
          error: { details: { reason: "auto_sync_disabled" } },
        }),
        t,
      );
      expect(autoSyncResult.message).toBeTruthy();
      expect(autoSyncResult.message).not.toBe("raw");
      expect(autoSyncResult.message).not.toContain("auto_sync_disabled");

      const sourceBuildResult = friendlyError(
        new ControlApiError(403, "permission_denied", "raw", {
          error: { details: { reason: "source_build_disabled" } },
        }),
        t,
      );
      expect(sourceBuildResult.message).toBeTruthy();
      expect(sourceBuildResult.message).not.toContain("source_build_disabled");
      const repositoryBuildResult = friendlyError(
        new ControlApiError(403, "permission_denied", "raw", {
          error: { details: { reason: "repository_source_build_disabled" } },
        }),
        t,
      );
      expect(repositoryBuildResult.message).toBe(sourceBuildResult.message);

      // Quota counts (current/limit) and retryAfterSeconds are surfaced cleanly
      const dailyDetailed = friendlyError(
        new ControlApiError(429, "run_quota_daily_exceeded", "raw", {
          error: { details: { current: 30, limit: 30, retryAfterSeconds: 3600 } },
        }),
        t,
      );
      expect(dailyDetailed.message).toContain("30");
      expect(dailyDetailed.message).toContain("60");

      // Draft capsule cap is distinguished from installed app cap
      const draftCap = friendlyError(
        new ControlApiError(429, "free_quota_capsules_exceeded", "raw", {
          error: { details: { current: 15, limit: 15, scope: "drafts" } },
        }),
        t,
      );
      const installedCap = friendlyError(
        new ControlApiError(429, "free_quota_capsules_exceeded", "raw", {
          error: { details: { current: 5, limit: 5 } },
        }),
        t,
      );
      expect(draftCap.message).not.toBe(installedCap.message);
      expect(draftCap.message).toContain("15");

      // Takoserver 402 / allowance exhaustion maps cleanly in both friendlyError and runFailureHint
      const http402 = friendlyError(new ControlApiError(402, "payment_required", "raw"), t);
      expect(http402.message).toBe(t("runError.allowanceExhausted"));
      expect(runFailureHint("allowance_exhausted")).toBe(t("runError.allowanceExhausted"));
      expect(
        runFailureHint("apply_failed", [
          { message: "Host returned 402 Payment Required: allowance exhausted" },
        ]),
      ).toBe(t("runError.allowanceExhausted"));
    }
    expect(runQuotaMaxDurationMinutes({ active: 0, usedToday: 0, usedMonth: 0, maxDurationMs: 600_000 })).toBe(10);
    setLocale("ja");
  });

  test("ConnectionCreateForm wires vendor-neutral Takoform v1 Direct Login with HTTPS popup hardening", () => {
    const form = readDashboard(
      "views/workspace/connections/ConnectionCreateForm.tsx",
    );
    expect(form).toContain("startTakoformV1DirectLogin");
    expect(form).toContain("pollTakoformV1DirectLogin");
    expect(form).toContain("directLoginCatalog");
    expect(form).toContain("directLoginPending");
    expect(form).toContain("verificationUrl");
    expect(form).toContain("parseHttpsVerificationUrl");
    expect(form).toContain("popupModule.navigateDirectLoginPopup(popup, verifiedUrl)");
    expect(form).toContain('.replace(/\\/+$/u, "")');
    expect(form).toContain("userCode");
    expect(form).toContain("conn.directLogin.openVerification");
    expect(form).toContain("conn.directLogin.manual");
    expect(form).not.toContain("api.takoserver.com");
    expect(form).not.toContain("takoserver.com");
  });

  test("ConnectionCreateForm keeps #connection-provider and #connection-auth-method selects synchronized when options resolve asynchronously", () => {
    const form = readDashboard(
      "views/workspace/connections/ConnectionCreateForm.tsx",
    );
    const uiForm = readDashboard("components/ui/Form.tsx");
    expect(form).toContain("selected={group.id === provider()}");
    expect(form).toContain("selected={option.id === setupOption()?.id}");
    expect(form).toContain("ref={setProviderSelectEl}");
    expect(form).toContain("ref={setMethodSelectEl}");
    expect(form).toContain("el.value = current;");
    expect(uiForm).toContain("ref={assignRef}");
    expect(uiForm).toContain("local.ref(el)");
  });

  test("BillingTab renders free-tier Run quota usage readout only when limits exist", () => {
    const billingTab = readDashboard("views/workspace/tabs/BillingTab.tsx");
    const quotaHelper = readDashboard("views/account/lib/run-quota.ts");
    expect(billingTab).toContain('data-testid="run-quota-summary"');
    expect(billingTab).toContain('runQuotaDisplayRows(runQuota(), "usage")');
    expect(billingTab).toContain("quotaRows().length > 0 || durationLabel()");
    expect(billingTab).toContain("runQuota");
    expect(billingTab).toContain("billing.quota.runLimits");
    expect(quotaHelper).toContain("billing.quota.today");
    expect(quotaHelper).toContain("billing.quota.month");
    expect(quotaHelper).toContain("billing.quota.active");
    expect(runQuotaDisplayRows(undefined)).toEqual([]);
    expect(
      runQuotaDisplayRows({ active: 0, usedToday: 0, usedMonth: 0 }),
    ).toEqual([]);
    expect(
      runQuotaDisplayRows({
        active: 1,
        maxConcurrent: 2,
        usedToday: 3,
        maxPerDay: 20,
        usedMonth: 7,
        maxPerMonth: 150,
        resources: {
          capsules: 2,
          maxCapsules: 5,
          connections: 1,
          maxConnections: 5,
          sources: 2,
          maxSources: 10,
        },
      }).map((row) => row.key),
    ).toEqual(["today", "month", "active", "apps", "connections"]);
  });

  test("StoreBrowser and InstallView gate in_development listings while keeping source link", () => {
    const storeBrowser = readDashboard("views/store/StoreBrowser.tsx");
    const storeBrowserStandalone = readDashboard("views/store/StoreBrowserStandalone.tsx");
    const storeFallbackDrawer = readDashboard("views/store/StoreFallbackDrawer.tsx");
    const storeBrowserCss = readDashboard("views/store/StoreBrowser.css");
    const installView = readDashboard("views/new/AppInstallPage.tsx");
    expect(storeBrowser).toContain('listing.badges?.includes("in_development")');
    expect(storeBrowser).toContain('inDevelopment: { ja: "開発中", en: "In development" }');
    expect(storeBrowser).toContain('data-testid="tcs-in-development"');
    expect(storeBrowserStandalone).toContain('class="tcs-status-pill"');
    expect(storeBrowserStandalone).toContain("const disabled = () => props.isInDevelopment(listing);");
    // The development notice must win before either installed or new app
    // actions. The mobile browser case also clicks through the real listing.
    const actions = storeBrowserStandalone.slice(storeBrowserStandalone.indexOf("const installButtonWithoutActivity ="));
    const development = actions.indexOf("<Match when={disabled()}>");
    expect(development).toBeGreaterThanOrEqual(0);
    expect(actions.indexOf("<Match when={installed().length > 0}>")).toBeGreaterThan(development);
    expect(actions.indexOf("<Match when={verifiedComplete()}>")).toBeGreaterThan(development);
    expect(storeFallbackDrawer).toContain('s("openRepo", props.locale)');
    expect(storeBrowserCss).toContain(".tcs-status-pill");
    expect(installView).toContain("listingInDevelopment");
    expect(installView).toContain('badges?.includes("in_development")');
    expect(installView).toContain('data-testid="install-in-development"');
  });

  test("stale tako0614/takosumi sample is removed and LegalView stays operator-neutral with dynamic operator metadata", () => {
    const returnCtx = readDashboard("lib/install-return-context.ts");
    const appList = readDashboard("views/apps/AppListView.tsx");
    const installView = readDashboard("views/new/InstallView.tsx");
    const gitInstallPage = readDashboard("views/new/GitInstallPage.tsx");
    const legalView = readDashboard("views/legal/LegalView.tsx");
    const ja = Object.values(jaMessages).join("\n");
    const en = Object.values(enMessages).join("\n");

    expect(returnCtx).not.toContain("STANDALONE_EXAMPLE_INSTALL");
    expect(returnCtx).not.toContain("tako0614/takosumi");
    expect(appList).not.toContain("STANDALONE_EXAMPLE_INSTALL");
    expect(appList).toContain("PROVIDER_CONNECTIONS_PATH");
    expect(appList).toContain('t("apps.start.optionConnect")');
    expect(installView).not.toContain("STANDALONE_EXAMPLE_INSTALL");
    expect(gitInstallPage).not.toContain("STANDALONE_EXAMPLE_INSTALL");
    expect(gitInstallPage).toContain("PROVIDER_CONNECTIONS_PATH");
    expect(gitInstallPage).toContain('t("installStore.connectFirst")');

    // OSS LegalView must stay operator-neutral (no hardcoded Takos Inc. / support@takos.jp)
    // and read optional operator legal info from runtime capabilities.
    expect(legalView).toContain("legal-section");
    expect(legalView).toContain("runtimeOperatorLegal");
    expect(legalView).not.toContain("Takos Inc.");
    expect(legalView).not.toContain("support@takos.jp");
    expect(legalView).toContain("Google");
    expect(legalView).toContain("encrypted at rest");
    expect(legalView).toContain("OSS Takosumi does not process payments");

    // Rolling 24h / 30d quota error copy (not fixed calendar reset wording).
    expect(ja).toContain("直近24時間");
    expect(ja).toContain("直近30日間");
    expect(en).toContain("rolling 24-hour");
    expect(en).toContain("rolling 30-day");
  });
});
