/**
 * Cycle 8 Wave 15 Track C verification suite (Auditor W Ranks 1, 2, 5):
 * 1. Control API read splits (`control-api-app-view.ts`, `control-api-source-read.ts`,
 *    `control-api-installed-apps.ts`, lazy `control-api-installed-apps-legacy.ts`):
 *    zero static import edges to heavy install/plan/runs/apps-read modules,
 *    full re-export identity parity, and direct caller import wiring.
 * 2. `error-copy-core.ts` + `errors` i18n slice:
 *    core mapper relies strictly on `home`-slice keys, full `error-copy.ts`
 *    preserves every quota/402/uninstall/run mapping and degrades safely to
 *    `error.generic` if called before the `errors` slice loads, `errors/{ja,en}.ts`
 *    has exact parity and zero overlap with `home/{ja,en}.ts`, and cold `/` (1 slice)
 *    & `/account` (2 slices) preserve `home_search_case.ts`.
 * 3. `recipe-presentation-text.ts`:
 *    pure zero-runtime-dep helper re-exported identically by `connections.ts`
 *    and `api.ts`; `ConnectionsTab.tsx` no longer statically imports `connections.ts`.
 */
import { describe, expect, jest, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { setImmediate as realSetImmediate } from "node:timers";
import { resolve } from "node:path";
import * as controlApi from "../../../dashboard/src/lib/control-api.ts";
import * as controlApiApps from "../../../dashboard/src/lib/control-api-apps.ts";
import * as controlApiAppsRead from "../../../dashboard/src/lib/control-api-apps-read.ts";
import * as controlApiAppView from "../../../dashboard/src/lib/control-api-app-view.ts";
import * as controlApiInstall from "../../../dashboard/src/lib/control-api-install.ts";
import * as controlApiInstalledApps from "../../../dashboard/src/lib/control-api-installed-apps.ts";
import * as controlApiSourceRead from "../../../dashboard/src/lib/control-api-source-read.ts";
import { ControlApiError } from "../../../dashboard/src/lib/control-api-error.ts";
import { ApiError } from "../../../dashboard/src/lib/account-api-error.ts";
import {
  fetchFailedMessage as coreFetchFailedMessage,
  friendlyError as coreFriendlyError,
} from "../../../dashboard/src/lib/error-copy-core.ts";
import {
  fetchFailedMessage as fullFetchFailedMessage,
  friendlyError as fullFriendlyError,
} from "../../../dashboard/src/lib/error-copy.ts";
import { en } from "../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../dashboard/src/i18n/ja.ts";
import { enHome } from "../../../dashboard/src/i18n/home/en.ts";
import { jaHome } from "../../../dashboard/src/i18n/home/ja.ts";
import { enAppOverview } from "../../../dashboard/src/i18n/app-overview/en.ts";
import { jaAppOverview } from "../../../dashboard/src/i18n/app-overview/ja.ts";
import { enErrorCopy } from "../../../dashboard/src/i18n/error-copy/en.ts";
import { jaErrorCopy } from "../../../dashboard/src/i18n/error-copy/ja.ts";
import { enRunErrors } from "../../../dashboard/src/i18n/run-errors/en.ts";
import { jaRunErrors } from "../../../dashboard/src/i18n/run-errors/ja.ts";
import { setLocale, t as globalT } from "../../../dashboard/src/i18n/index.ts";
import { SCOPE_SLICES, resolveInitialScope } from "../../../dashboard/src/i18n/loader.ts";
import type { MessageKey } from "../../../dashboard/src/i18n/runtime.ts";
import {
  clearSharedAuthSessionPreflight,
  probeInitialSharedAuthSession,
} from "../../../dashboard/src/lib/shared-auth-session-preflight.ts";
import { credentialRecipePresentationText } from "../../../dashboard/src/views/account/lib/recipe-presentation-text.ts";
import { credentialRecipePresentationText as connectionsPresentationText } from "../../../dashboard/src/views/account/lib/connections.ts";
import { credentialRecipePresentationText as apiPresentationText } from "../../../dashboard/src/views/account/lib/api.ts";

const repoRoot = resolve(import.meta.dir, "../../..");
const dashboardSrc = resolve(repoRoot, "dashboard/src");
const readSrc = (rel: string) => readFileSync(resolve(dashboardSrc, rel), "utf8");

if (Bun.env.TAKOSUMI_WAVE15C_ACTION_CLIENT === "1") {
  mock.module("react/jsx-dev-runtime", () => ({
    Fragment: () => null,
    jsxDEV: () => null,
  }));
  mock.module("react/jsx-runtime", () => ({
    Fragment: () => null,
    jsx: () => null,
    jsxs: () => null,
  }));
  const { createRoot } = await import(
    resolve(repoRoot, "dashboard/node_modules/solid-js/dist/solid.js")
  );
  const { createAction } = await import(
    "../../../dashboard/src/views/account/lib/action.tsx"
  );

  test("createAction with full friendlyError maps 409 state_generation_mismatch and 429 free_quota_connections_exceeded in JA and EN", async () => {
    const stateConflict = new ControlApiError(
      409,
      "failed_precondition",
      "state_generation_mismatch: stale plan",
      { error: { details: { reason: "state_generation_mismatch" } } },
    );
    const quotaExceeded = new ControlApiError(
      429,
      "free_quota_connections_exceeded",
      "raw connection quota exceeded",
      { error: { details: { current: 5, limit: 5, retryAfterSeconds: 3600 } } },
    );

    try {
      for (const loc of ["ja", "en"] as const) {
        setLocale(loc);
        let disposeState!: () => void;
        const stateAction = createRoot((d: () => void) => {
          disposeState = d;
          return createAction(
            async () => { throw stateConflict; },
            { friendlyError: fullFriendlyError },
          );
        });
        await stateAction.run();
        expect(stateAction.error()).toBe(globalT("controlError.stateGenerationMismatch"));
        disposeState();

        let disposeQuota!: () => void;
        const quotaAction = createRoot((d: () => void) => {
          disposeQuota = d;
          return createAction(
            async () => { throw quotaExceeded; },
            { friendlyError: fullFriendlyError },
          );
        });
        await quotaAction.run();
        expect(quotaAction.error()).toContain(globalT("controlError.freeQuotaConnections"));
        expect(quotaAction.error()).toContain("5");
        expect(quotaAction.error()).toContain("60");
        expect(quotaAction.error()).not.toContain("raw connection quota exceeded");
        disposeQuota();
      }
    } finally {
      setLocale("ja");
    }
  });
} else {

/** Extract all static import/export-from specifiers (excluding `import type`). */
function staticRuntimeSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const re = /^\s*(?:import|export)\s+(?!type\b)(?:[\s\S]*?\s+from\s+)?["']([^"']+)["'];?/gmu;
  for (const match of source.matchAll(re)) {
    if (match[1]) specs.push(match[1]);
  }
  return specs;
}

/** Extract all static + type-only import/export-from specifiers. */
function allStaticSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const re = /^\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["'];?/gmu;
  for (const match of source.matchAll(re)) {
    if (match[1]) specs.push(match[1]);
  }
  return specs;
}

function makeHomeOnlyTranslator(dict: Record<string, string>) {
  const accessedKeys: string[] = [];
  const t = (key: MessageKey, params?: Record<string, string | number>): string => {
    accessedKeys.push(key);
    const raw = Object.hasOwn(dict, key) ? dict[key]! : key;
    if (!params) return raw;
    return raw.replace(/\{(\w+)\}/g, (match, name: string) =>
      name in params ? String(params[name]) : match,
    );
  };
  return { t, accessedKeys };
}

describe("Wave 15C Rank 1: Control API read splits", () => {
  test("control-api-app-view, control-api-installed-apps, and control-api-source-read have zero static import edges to heavy modules", () => {
    const forbidden = [
      "control-api-install",
      "git-revision-plan",
      "git-plan-reconcile",
      "control-api-runs",
      "control-api-apps-read",
    ];
    for (const file of [
      "lib/control-api-app-view.ts",
      "lib/control-api-installed-apps.ts",
      "lib/control-api-source-read.ts",
    ]) {
      const source = readSrc(file);
      const specs = allStaticSpecifiers(source);
      for (const banned of forbidden) {
        expect(
          { file, banned, matched: specs.filter((s) => s.includes(banned)) },
          `${file} must not statically import ${banned}`,
        ).toEqual({ file, banned, matched: [] });
      }
    }

    // Modern installed-apps loads legacy fallback lazily via routeModule only.
    const installedAppsSource = readSrc("lib/control-api-installed-apps.ts");
    expect(installedAppsSource).toContain(
      'routeModule(\n  () => import("./control-api-installed-apps-legacy.ts"),\n)',
    );
    expect(installedAppsSource).not.toMatch(/import\s*\(\s*["'][^"']*control-api-install\.ts["']\s*\)/u);

    // Legacy fallback uses control-api-source-read and never imports install/reconcile/runs.
    const legacySource = readSrc("lib/control-api-installed-apps-legacy.ts");
    expect(legacySource).toContain('from "./control-api-source-read.ts"');
    const legacySpecs = [
      ...allStaticSpecifiers(legacySource),
      ...[...legacySource.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/gu)].map((m) => m[1]!),
    ];
    for (const banned of [
      "control-api-install.ts",
      "git-revision-plan.ts",
      "git-plan-reconcile.ts",
      "control-api-runs.ts",
    ]) {
      expect(legacySpecs.some((s) => s.includes(banned))).toBe(false);
    }
  });

  test("barrels preserve exact identity re-exports for getCapsuleApp, listInstalledApps, getInstallConfig, and getSource", () => {
    expect(controlApiAppsRead.getCapsuleApp).toBe(controlApiAppView.getCapsuleApp);
    expect(controlApiApps.getCapsuleApp).toBe(controlApiAppView.getCapsuleApp);
    expect(controlApi.getCapsuleApp).toBe(controlApiAppView.getCapsuleApp);

    expect(controlApiAppsRead.listInstalledApps).toBe(
      controlApiInstalledApps.listInstalledApps,
    );
    expect(controlApiApps.listInstalledApps).toBe(
      controlApiInstalledApps.listInstalledApps,
    );
    expect(controlApi.listInstalledApps).toBe(
      controlApiInstalledApps.listInstalledApps,
    );

    expect(controlApiInstall.getInstallConfig).toBe(
      controlApiSourceRead.getInstallConfig,
    );
    expect(controlApi.getInstallConfig).toBe(controlApiSourceRead.getInstallConfig);
    expect(controlApiInstall.getSource).toBe(controlApiSourceRead.getSource);
    expect(controlApi.getSource).toBe(controlApiSourceRead.getSource);
  });

  test("owned callers import split read modules directly instead of heavy barrels", () => {
    expect(readSrc("lib/home-apps.ts")).toContain("./control-api-app-view.ts");
    expect(readSrc("lib/home-apps.ts")).not.toContain("control-api-apps-read.ts");

    const reader = readSrc("lib/install-activity-reader.ts");
    expect(reader).toContain('from "./control-api-app-view.ts"');
    expect(reader).not.toContain('from "./control-api.ts"');

    expect(readSrc("views/app/app-management-reads.ts")).toContain(
      'from "../../lib/control-api-app-view.ts"',
    );
    expect(readSrc("views/app/AppManageWorkspace.tsx")).toContain(
      'from "../../lib/control-api-source-read.ts"',
    );
    expect(readSrc("views/app/app-secondary-actions.ts")).toContain(
      'from "../../lib/control-api-source-read.ts"',
    );
    expect(readSrc("views/apps/HomeInstallTile.tsx")).toContain(
      "../../lib/control-api-app-view.ts",
    );
    expect(readSrc("views/apps/HomeInstallTile.tsx")).not.toContain(
      "control-api-apps-read.ts",
    );

    const installRoute = readSrc("views/new/install-route.ts");
    expect(installRoute).toContain('from "../../lib/control-api-installed-apps.ts"');
    expect(installRoute).not.toContain('from "../../lib/control-api-apps.ts"');

    const installSheet = readSrc("views/new/InstallSheet.tsx");
    expect(installSheet).toContain('from "../../lib/control-api-app-view.ts"');
    expect(installSheet).not.toContain('from "../../lib/control-api-apps.ts"');

    const retryActions = readSrc("views/runs/run-retry-actions.ts");
    expect(retryActions).toContain('from "../../lib/control-api-source-read.ts"');
    expect(retryActions).not.toContain('from "../../lib/control-api-install.ts"');

    const runView = readSrc("views/runs/RunView.tsx");
    expect(runView).toContain('from "../../lib/control-api-apps-read.ts"');
    expect(runView).not.toContain('from "../../lib/control-api-apps.ts"');

    const appLaunch = readSrc("views/app/AppLaunch.tsx");
    expect(appLaunch).toContain('from "../../lib/control-api-app-view.ts"');
    expect(appLaunch).not.toContain('from "../../lib/control-api-apps.ts"');
  });

  test("control-api-app-view clears retry timer and aborts immediately when signal aborts during retry sleep", async () => {
    const realFetch = globalThis.fetch;
    jest.useFakeTimers();
    const fetchApp = jest.fn(async () =>
      Response.json({ error: "unavailable" }, { status: 503 }),
    );
    globalThis.fetch = fetchApp as unknown as typeof fetch;
    const controller = new AbortController();
    let outcome: { value?: unknown; error?: unknown } | undefined;
    try {
      const pending = controlApiAppView.getCapsuleApp("cap_abort_sleep", {
        signal: controller.signal,
        retryTransient: true,
      });
      void pending.then(
        (value) => { outcome = { value }; },
        (error) => { outcome = { error }; },
      );
      await new Promise<void>((r) => { realSetImmediate(r); });
      expect(fetchApp).toHaveBeenCalledTimes(1);
      // Still sleeping before attempt 2 (250ms backoff).
      expect(outcome).toBeUndefined();
      // Abort during retry sleep: rejects immediately and clears retry timer.
      controller.abort();
      await new Promise<void>((r) => { realSetImmediate(r); });
      expect(outcome?.error).toMatchObject({ name: "AbortError" });
      expect(fetchApp).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
      globalThis.fetch = realFetch;
    }
  });

  test("control-api-installed-apps runLegacyFallback honors abort/offline and rejects directly without re-entering modern catch", async () => {
    const installedSource = readSrc("lib/control-api-installed-apps.ts");
    expect(installedSource).toContain("throwIfAborted(scope.signal);");
    expect(installedSource).toContain("return runLegacyFallback(workspaceId, scope, body);");
    expect(installedSource).not.toContain("return await runLegacyFallback(workspaceId, scope, body);");

    const realFetch = globalThis.fetch;
    const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    try {
      // Mark shared-auth route absent so legacy fallback path is eligible.
      globalThis.fetch = (async () =>
        Response.json(
          { error: "not_found" },
          {
            status: 404,
            headers: { "cache-control": "no-store", "x-takosumi-shared-auth-absent": "1" },
          },
        )) as typeof fetch;
      await probeInitialSharedAuthSession();
      controlApi.resetAppOwnershipCache();

      // 1. Rejection inside legacy fallback exits directly (502, never swallowed or retried).
      const calls: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const path = String(input);
        calls.push(path);
        return Response.json({ apps: [{ capsuleId: "broken" }] });
      }) as typeof fetch;
      await expect(
        controlApiInstalledApps.listInstalledApps(),
      ).rejects.toMatchObject({
        status: 502,
        code: "invalid_installed_apps_response",
      });
      expect(calls).toEqual(["/api/v1/apps?projection=installed&limit=50"]);

      // 2. Abort triggered as first legacy page arrives prevents legacy detail fetches.
      const abortController = new AbortController();
      const abortCalls: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const path = String(input);
        abortCalls.push(path);
        const res = Response.json({
          apps: [
            {
              capsuleId: "cap_1",
              name: "cap_1",
              role: "owner",
              ownerDisplayName: "Owner",
              state: "installed",
              primaryAction: "open",
            },
          ],
        });
        abortController.abort();
        return res;
      }) as typeof fetch;
      await expect(
        controlApiInstalledApps.listInstalledApps(undefined, {
          signal: abortController.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(abortCalls).toEqual(["/api/v1/apps?projection=installed&limit=50"]);

      // 3. Offline check when legacy module import hasn't been cached on a fresh routeModule
      //    is enforced by routeModule; verify throwIfAborted + routeModule guard coexist cleanly.
      Object.defineProperty(globalThis, "navigator", {
        value: { onLine: false },
        configurable: true,
        writable: true,
      });
      const alreadyAborted = new AbortController();
      alreadyAborted.abort();
      await expect(
        controlApiInstalledApps.listInstalledApps(undefined, {
          signal: alreadyAborted.signal,
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      globalThis.fetch = realFetch;
      clearSharedAuthSessionPreflight();
      if (origNav) Object.defineProperty(globalThis, "navigator", origNav);
      else Reflect.deleteProperty(globalThis, "navigator");
    }
  });
});

describe("Wave 15C Rank 2: error-copy-core.ts and errors i18n slice", () => {
  test("error-copy-core.ts maps generic network/auth/HTTP/offline/chunk errors using ONLY keys in the home slice", () => {
    const coreSource = readSrc("lib/error-copy-core.ts");
    for (const forbidden of [
      "controlError.",
      "runError.",
      "app.uninstall.replacement",
      "error.planReconcileTimeout",
    ]) {
      expect(coreSource).not.toContain(forbidden);
    }

    const cases: readonly unknown[] = [
      new TypeError("Failed to fetch"),
      new TypeError("Load failed"),
      new ControlApiError(500, "internal", "500 Internal Server Error", undefined, true),
      new ControlApiError(503, "unavailable", "Backend pool exhausted"),
      new ApiError(401, "unauthorized", "Unauthorized"),
      new ApiError(400, "invalid", "Display name must be shorter."),
      new DOMException("Aborted", "AbortError"),
      Object.assign(new Error(), { name: "OfflineRouteError" }),
      new TypeError(
        "Failed to fetch dynamically imported module: https://app.example.test/assets/foo.js",
      ),
    ];

    for (const dict of [jaHome, enHome]) {
      const { t, accessedKeys } = makeHomeOnlyTranslator(dict);
      for (const err of cases) {
        const mapped = coreFriendlyError(err, t);
        expect(mapped.message.length).toBeGreaterThan(0);
        const fetchMsg = coreFetchFailedMessage(err, t);
        expect(fetchMsg.length).toBeGreaterThan(0);
      }
      for (const key of accessedKeys) {
        expect(
          Object.hasOwn(dict, key),
          `error-copy-core accessed key not in home slice: ${key}`,
        ).toBe(true);
        expect(Object.hasOwn(jaRunErrors, key)).toBe(false);
        expect(Object.hasOwn(jaErrorCopy, key)).toBe(false);
      }
    }
  });

  test("full error-copy.ts preserves detailed control mappings and safely degrades to error.generic when errors slice is unloaded", () => {
    const quotaErr = new ControlApiError(429, "run_quota_daily_exceeded", "raw", {
      error: { details: { current: 20, limit: 20, retryAfterSeconds: 3600 } },
    });
    const allowanceErr = new ControlApiError(402, "payment_required", "raw");
    const uninstallErr = new ControlApiError(409, "failed_precondition", "raw", {
      error: {
        details: {
          reason: "destroy_connection_recovery_unproven",
          connectionRecoveryFailure: "replacement_verify_first",
        },
      },
    });
    const verifyFirstErr = new ControlApiError(409, "failed_precondition", "raw", {
      error: {
        details: {
          reason: "destroy_connection_recovery_unproven",
          connectionRecoveryFailure: "replacement_unverified",
        },
      },
    });

    // With full catalog loaded: exact detailed messages match in both locales.
    expect(fullFriendlyError(quotaErr, (k) => ja[k]).message).toContain(
      ja["controlError.runQuotaDaily"],
    );
    expect(fullFriendlyError(quotaErr, (k) => en[k]).message).toContain(
      en["controlError.runQuotaDaily"],
    );
    expect(fullFriendlyError(allowanceErr, (k) => ja[k]).message).toBe(
      ja["runError.allowanceExhausted"],
    );
    expect(fullFriendlyError(allowanceErr, (k) => en[k]).message).toBe(
      en["runError.allowanceExhausted"],
    );
    expect(fullFriendlyError(verifyFirstErr, (k) => en[k]).message).toBe(
      en["app.uninstall.replacementVerifyFirst"],
    );
    expect(fullFriendlyError(uninstallErr, (k) => ja[k]).message).toBe(
      ja["app.uninstall.replacementUnproven"],
    );

    // Without errors slice loaded (home-only translator): NEVER leaks raw i18n keys!
    for (const [homeDict, label] of [
      [jaHome, "ja"],
      [enHome, "en"],
    ] as const) {
      const { t } = makeHomeOnlyTranslator(homeDict);
      for (const err of [quotaErr, allowanceErr, verifyFirstErr, uninstallErr]) {
        const res = fullFriendlyError(err, t);
        expect(res.message, `${label} fallback must use error.generic`).toBe(
          homeDict["error.generic"],
        );
        expect(res.message).not.toMatch(/^(?:controlError|runError|app\.uninstall)\./u);
        expect(fullFetchFailedMessage(err, t)).toBe(homeDict["common.fetchFailedGeneric"]);
      }
    }
  });

  test("i18n/{run-errors,error-copy}/{ja,en}.ts preserve exact 110-key parity (72 + 38), zero overlap with home, zero em-dashes, and 1-slice home / 2-slice account", () => {
    const jaCombinedErrors = { ...jaRunErrors, ...jaErrorCopy };
    const enCombinedErrors = { ...enRunErrors, ...enErrorCopy };
    const jaKeys = Object.keys(jaCombinedErrors).sort();
    const enKeys = Object.keys(enCombinedErrors).sort();
    expect(jaKeys).toEqual(enKeys);
    expect(Object.keys(jaRunErrors).length).toBe(72);
    expect(jaKeys).toContain("run.retrySavedState");
    expect(jaKeys).toContain("run.retrySettings");
    expect(Object.keys(jaErrorCopy).length).toBe(38);
    expect(jaKeys.length).toBe(110);
    expect(jaKeys).toContain("runError.uninstallStateMismatch");
    expect(jaKeys).toContain("controlError.executionReviewRequired");
    expect(jaKeys).toContain("controlError.executionReviewChanged");

    for (const key of jaKeys) {
      expect(Object.hasOwn(jaHome, key), `${key} must not remain in jaHome`).toBe(false);
      expect(Object.hasOwn(enHome, key), `${key} must not remain in enHome`).toBe(false);
      expect(jaCombinedErrors[key as keyof typeof jaCombinedErrors]).not.toContain("\u2014");
      expect(enCombinedErrors[key as keyof typeof enCombinedErrors]).not.toContain("\u2014");
      expect(ja[key as MessageKey]).toBe(jaCombinedErrors[key as keyof typeof jaCombinedErrors]);
      expect(en[key as MessageKey]).toBe(enCombinedErrors[key as keyof typeof enCombinedErrors]);
    }

    // Strict home_search_case.ts slice-count contract.
    expect(resolveInitialScope("/")).toBe("home");
    expect(resolveInitialScope("/new")).toBe("home");
    expect(SCOPE_SLICES.home).toEqual(["home"]);
    expect(resolveInitialScope("/account")).toBe("account");
    expect(SCOPE_SLICES.account).toEqual(["home", "account"]);
    expect(SCOPE_SLICES.billing).toEqual(["home", "account", "usage", "connection-usage"]);
    expect(SCOPE_SLICES.connections).toEqual(["home", "connections", "connection-usage"]);
    expect(SCOPE_SLICES.app).toEqual(["home", "app-overview"]);
    expect(SCOPE_SLICES.runs).toContain("run-errors");
    expect(SCOPE_SLICES.runs).not.toContain("error-copy");
    expect(SCOPE_SLICES.install).toEqual(["home", "install"]);
    expect(SCOPE_SLICES["install-execution"]).toContain("error-copy");
    expect(SCOPE_SLICES.notifications).toContain("run-errors");
    expect(SCOPE_SLICES.notifications).not.toContain("error-copy");
  });

  test("owned cold/shell/account/read callers use error-copy-core.ts, lazy transfers list keeps error-copy.ts, AppManagePage maps app_access_denied, and vite.config keeps error-copy.ts out of shell-tools", () => {
    for (const rel of [
      "views/account/components/shell/WorkspaceSwitcher.tsx",
      "views/account/lib/action.tsx",
      "views/account/components/TakosumiApiKeysCard.tsx",
      "views/account/components/NotificationDevicesCard.tsx",
      "views/app/AppLaunch.tsx",
      "views/app/AppManagePage.tsx",
      "views/apps/IncomingOwnershipTransfers.tsx",
      "views/notifications/NotificationsView.tsx",
      "views/workspace/tabs/BillingTab.tsx",
      "views/workspace/tabs/ConnectionsTab.tsx",
      "components/billing/CommercialBillingPanel.tsx",
    ]) {
      const source = readSrc(rel);
      expect(source, `${rel} should import error-copy-core.ts`).toContain(
        "error-copy-core.ts",
      );
      expect(source, `${rel} must not import full error-copy.ts`).not.toMatch(
        /from\s+["'][^"']*\/error-copy\.ts["']/u,
      );
    }

    // IncomingOwnershipTransfersList is lazy-only and keeps full error-copy.ts
    // while IncomingOwnershipTransfers loads the `errors` slice in parallel.
    const transfers = readSrc("views/apps/IncomingOwnershipTransfers.tsx");
    const transfersList = readSrc("views/apps/IncomingOwnershipTransfersList.tsx");
    expect(transfers).toContain('ensurePageMessages("errors")');
    expect(transfersList).toContain('from "../../lib/error-copy.ts"');

    // AppManagePage maps 403 app_access_denied directly via app-overview `app.accessDenied`.
    const appManagePage = readSrc("views/app/AppManagePage.tsx");
    expect(appManagePage).toContain('error.code === "app_access_denied"');
    expect(appManagePage).toContain('t("app.accessDenied")');
    expect(jaAppOverview["app.accessDenied"]).toBe(jaErrorCopy["controlError.appAccessDenied"]);
    expect(enAppOverview["app.accessDenied"]).toBe(enErrorCopy["controlError.appAccessDenied"]);
    expect(jaAppOverview["app.accessDenied"]).not.toContain("\u2014");
    expect(enAppOverview["app.accessDenied"]).not.toContain("\u2014");

    const viteConfig = readFileSync(
      resolve(repoRoot, "dashboard/vite.config.ts"),
      "utf8",
    );
    const shellToolsMatch = /name:\s*"shell-tools",\s*test:\s*\/(.+?)\/,/u.exec(
      viteConfig,
    );
    expect(shellToolsMatch).not.toBeNull();
    expect(shellToolsMatch![1]).toContain("error-copy-core");
    expect(shellToolsMatch![1]).not.toMatch(/error-copy(?!-core)/u);
    expect(viteConfig).toContain('name: "error-copy"');
  });

  test("createAction accepts full friendlyError override for ConnectionCreateForm and RunView and maps 409/429 errors in JA and EN", async () => {
    const childEnv = { ...process.env, TAKOSUMI_WAVE15C_ACTION_CLIENT: "1" };
    delete childEnv.NODE_ENV;
    const child = Bun.spawn(
      [process.execPath, "test", "--conditions=browser", import.meta.path],
      {
        env: childEnv,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 8_000,
        killSignal: "SIGKILL",
      },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ code, stdout, stderr }).toMatchObject({ code: 0 });
    expect(stderr).toContain("1 pass");
    expect(stderr).toContain("0 fail");

    // Verify all 2 ConnectionCreateForm and all 6 RunView createAction call sites pass { friendlyError }.
    const formSource = readSrc("views/workspace/connections/ConnectionCreateForm.tsx");
    expect(formSource.match(/\bcreateAction\(/gu)?.length).toBe(2);
    expect(formSource.match(/\}, \{ friendlyError \}\);/gu)?.length).toBe(2);

    const runViewSource = readSrc("views/runs/RunView.tsx");
    expect(runViewSource.match(/\bcreateAction\(/gu)?.length ?? 0).toBe(0);
    expect(runViewSource).not.toMatch(/from\s+"\.\.\/\.\.\/lib\/error-copy\.ts"/u);

    const decisionActionsSource = readSrc("views/runs/run-decision-actions.ts");
    expect(decisionActionsSource).toContain('import { friendlyError } from "../../lib/error-copy.ts";');
    expect(decisionActionsSource.match(/\bcreateAction\(/gu)?.length).toBe(6);
    expect(decisionActionsSource.match(/\}, \{ friendlyError \}\);/gu)?.length).toBe(6);
  });
});

describe("Wave 15C Rank 5: recipe-presentation-text.ts extraction", () => {
  test("recipe-presentation-text.ts has zero runtime imports, preserves localization semantics, and is re-exported identically", () => {
    const helperSource = readSrc("views/account/lib/recipe-presentation-text.ts");
    expect(staticRuntimeSpecifiers(helperSource)).toEqual([]);

    expect(connectionsPresentationText).toBe(credentialRecipePresentationText);
    expect(apiPresentationText).toBe(credentialRecipePresentationText);

    expect(credentialRecipePresentationText(undefined, "ja")).toBeUndefined();
    expect(credentialRecipePresentationText("  API Token  ", "ja")).toBe("API Token");
    expect(credentialRecipePresentationText("   ", "ja")).toBeUndefined();
    expect(
      credentialRecipePresentationText({ en: "API token", ja: "API トークン" }, "ja-JP"),
    ).toBe("API トークン");
    expect(
      credentialRecipePresentationText({ en: "API token", "ja-JP": "専用" }, "ja-JP"),
    ).toBe("専用");
    expect(
      credentialRecipePresentationText({ en: "API token", fr: "Jeton" }, "de-DE"),
    ).toBe("API token");
    expect(
      credentialRecipePresentationText({ fr: "Jeton" }, "de-DE"),
    ).toBe("Jeton");
  });

  test("ConnectionsTab.tsx imports recipe-presentation-text.ts directly and does NOT statically import connections.ts", () => {
    const tabSource = readSrc("views/workspace/tabs/ConnectionsTab.tsx");
    const specs = allStaticSpecifiers(tabSource);
    expect(specs).toContain("../../account/lib/recipe-presentation-text.ts");
    expect(specs.some((s) => s.includes("account/lib/connections.ts"))).toBe(false);
  });
});
}
