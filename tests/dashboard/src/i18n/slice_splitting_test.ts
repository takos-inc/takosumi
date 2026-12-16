/**
 * Wave 8A verification suite for public & domain i18n dictionary chunk splitting:
 * 1. Disjointness, JA/EN key parity, and lossless assembly of `ja.ts` / `en.ts`.
 * 2. Static route-to-slice key-coverage audit across every route's transitive
 *    import graph so no screen can ever render an untranslated raw key.
 * 3. Behavioral unit tests for `createI18nLoader`, `resolveInitialScope`, and
 *    `resolveImplicitScope` covering cold public/home/domain entries, atomic
 *    language switching, in-flight races (`oldFailsFirst` false/true),
 *    cancellation + cache reuse, fallback recovery, and scoped preloads.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bootMessages } from "../../../../dashboard/src/i18n/boot.ts";
import { en } from "../../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../../dashboard/src/i18n/ja.ts";
import { enAccount } from "../../../../dashboard/src/i18n/account/en.ts";
import { jaAccount } from "../../../../dashboard/src/i18n/account/ja.ts";
import { enApp } from "../../../../dashboard/src/i18n/app/en.ts";
import { jaApp } from "../../../../dashboard/src/i18n/app/ja.ts";
import { enBilling } from "../../../../dashboard/src/i18n/billing/en.ts";
import { jaBilling } from "../../../../dashboard/src/i18n/billing/ja.ts";
import { enConnections } from "../../../../dashboard/src/i18n/connections/en.ts";
import { jaConnections } from "../../../../dashboard/src/i18n/connections/ja.ts";
import { enErrors } from "../../../../dashboard/src/i18n/errors/en.ts";
import { jaErrors } from "../../../../dashboard/src/i18n/errors/ja.ts";
import { enFlow } from "../../../../dashboard/src/i18n/flow/en.ts";
import { jaFlow } from "../../../../dashboard/src/i18n/flow/ja.ts";
import { enHome } from "../../../../dashboard/src/i18n/home/en.ts";
import { jaHome } from "../../../../dashboard/src/i18n/home/ja.ts";
import { enInstall } from "../../../../dashboard/src/i18n/install/en.ts";
import { jaInstall } from "../../../../dashboard/src/i18n/install/ja.ts";
import { enNotifications } from "../../../../dashboard/src/i18n/notifications/en.ts";
import { jaNotifications } from "../../../../dashboard/src/i18n/notifications/ja.ts";
import { enPublic } from "../../../../dashboard/src/i18n/public/en.ts";
import { jaPublic } from "../../../../dashboard/src/i18n/public/ja.ts";
import { enRuns } from "../../../../dashboard/src/i18n/runs/en.ts";
import { jaRuns } from "../../../../dashboard/src/i18n/runs/ja.ts";
import {
  ALL_MESSAGE_SLICES,
  createI18nLoader,
  resolveImplicitScope,
  resolveInitialScope,
  SCOPE_SLICES,
  type MessageSlice,
  type SliceLoaders,
} from "../../../../dashboard/src/i18n/loader.ts";
import type {
  Locale,
  PageMessageScope,
  PartialDictionary,
} from "../../../../dashboard/src/i18n/runtime.ts";

const here = dirname(fileURLToPath(import.meta.url));
const dashboardSrc = resolve(here, "../../../../dashboard/src");
const allKeys = new Set(Object.keys(ja));

const SLICES: Readonly<
  Record<
    MessageSlice,
    { readonly ja: Record<string, string>; readonly en: Record<string, string> }
  >
> = {
  public: { ja: jaPublic, en: enPublic },
  home: { ja: jaHome, en: enHome },
  account: { ja: jaAccount, en: enAccount },
  billing: { ja: jaBilling, en: enBilling },
  notifications: { ja: jaNotifications, en: enNotifications },
  connections: { ja: jaConnections, en: enConnections },
  errors: { ja: jaErrors, en: enErrors },
  flow: { ja: jaFlow, en: enFlow },
  runs: { ja: jaRuns, en: enRuns },
  app: { ja: jaApp, en: enApp },
  install: { ja: jaInstall, en: enInstall },
};

const IMPORT_RE =
  /^\s*(?:import|export)\s+(?!type\s)(?:([^"']*?)\s+from\s*)?["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)/gm;
const STATIC_IMPORT_RE =
  /^\s*(?:import|export)\s+(?!type\s)(?:([^"']*?)\s+from\s*)?["']([^"']+)["']/gm;
const KEY_LITERAL_RE = /["'`]([A-Za-z][A-Za-z0-9_.-]+)["'`]/gu;
const KEY_TEMPLATE_PREFIX_RE = /`([A-Za-z][A-Za-z0-9_.-]+\.)\$\{/gu;

// Shared multi-helper modules whose exports belong to distinct route domains.
// Every key referenced anywhere in each module must appear in its export map
// (verified by a dedicated test below), and any wildcard/unmapped import falls
// back to the full file's keys so coverage stays airtight.
const EXPORT_SCOPED_MODULE_KEYS: Readonly<
  Record<string, Readonly<Record<string, readonly string[]>>>
> = {
  "lib/labels.ts": {
    capsuleStatusLabel: [
      "common.unknown",
      "status.capsule.active",
      "status.capsule.destroyed",
      "status.capsule.disabled",
      "status.capsule.error",
      "status.capsule.needsAttention",
      "status.capsule.pending",
      "status.capsule.stale",
      "status.capsule.uninstalled",
    ],
    runStatusLabel: [
      "common.unknown",
      "status.run.cancelled",
      "status.run.expired",
      "status.run.failed",
      "status.run.queued",
      "status.run.ready_to_deploy",
      "status.run.running",
      "status.run.succeeded",
      "status.run.waiting_approval",
    ],
    policyStatusLabel: [
      "common.unknown",
      "status.policy.deny",
      "status.policy.pass",
      "status.policy.warn",
    ],
    diagnosticSeverityLabel: [
      "common.unknown",
      "run.diag.severity.error",
      "run.diag.severity.info",
      "run.diag.severity.warning",
    ],
    connectionStatusLabel: [
      "common.unknown",
      "status.connection.error",
      "status.connection.expired",
      "status.connection.pending",
      "status.connection.revoked",
      "status.connection.verified",
    ],
    providerConnectionStatusLabel: [
      "common.unknown",
      "status.connection.error",
      "status.connection.pending",
      "status.connection.revoked",
      "status.connection.verified",
      "status.providerConnection.blocked",
      "status.providerConnection.expired",
      "status.providerConnection.needs_setup",
      "status.providerConnection.ready",
    ],
    operationLabel: [
      "op.apply",
      "op.artifact",
      "op.backup",
      "op.compatibility_check",
      "op.create",
      "op.destroy_apply",
      "op.destroy_plan",
      "op.drift_check",
      "op.generic",
      "op.plan",
      "op.restore",
      "op.source_sync",
      "op.state_recovery",
      "op.update",
    ],
    capsuleTone: [],
    runTone: [],
    policyTone: [],
    connectionTone: [],
    providerConnectionTone: [],
  },
  "lib/app-page.ts": {
    appStateSentence: [
      "app.state.sentence.changeWaiting",
      "app.state.sentence.installReview",
      "app.state.sentence.installRunning",
      "app.state.sentence.installing",
      "app.state.sentence.needsAttention",
      "app.state.sentence.preparing",
      "app.state.sentence.ready",
      "app.state.sentence.stopped",
      "app.state.sentence.uninstalled",
      "app.state.sentence.uninstalling",
      "app.state.sentence.uninstallingNow",
      "app.state.sentence.unknown",
      "app.state.sentence.updateAvailable",
      "app.state.sentence.updatePreparing",
      "app.state.sentence.updating",
    ],
    appPrimaryActionLabel: [
      "app.action.fixConnection",
      "app.action.fixInterfaceLink",
      "app.action.reinstall",
      "app.action.review",
      "app.action.viewResources",
      "app.problem.continueInstall",
      "app.problem.retry",
      "app.problem.screenRetry",
      "app.uninstall.cancel",
      "app.uninstall.now",
    ],
    // Pure data/formatting helpers in lib/app-page.ts that emit no i18n keys.
    appActionLabel: [],
    appIsBusy: [],
    appPageSectionFromHash: [],
    appRunHistory: [],
    appViewIncomplete: [],
    formatRelativeVersion: [],
    isSettled: [],
    mergeAppHistoryPages: [],
    openableAppScreens: [],
    primaryProblem: [],
    providerName: [],
    providerRowLabels: [],
    repositoryLabel: [],
    settledValue: [],
    versionLabel: [],
  },
};

function parseImportedSymbols(clause: string | undefined): readonly string[] {
  if (!clause) return ["*"];
  const trimmed = clause.trim();
  const namedMatch = /^\{\s*([\s\S]*?)\s*\}$/u.exec(trimmed);
  if (!namedMatch) return ["*"];
  const symbols: string[] = [];
  for (const part of namedMatch[1]!.split(",")) {
    const item = part.trim();
    if (!item || item.startsWith("type ")) continue;
    const original = item.split(/\s+as\s+/u)[0]?.trim();
    if (original) symbols.push(original);
  }
  return symbols;
}

function resolveLocalModule(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), specifier);
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    resolve(base, "index.ts"),
    resolve(base, "index.tsx"),
  ]) {
    if (existsSync(candidate) && !candidate.endsWith(".css")) return candidate;
  }
  return null;
}

function extractReferencedKeys(absPath: string): Set<string> {
  const text = readFileSync(absPath, "utf8");
  const keys = new Set<string>();
  for (const match of text.matchAll(KEY_LITERAL_RE)) {
    const key = match[1];
    if (key && allKeys.has(key)) keys.add(key);
  }
  for (const match of text.matchAll(KEY_TEMPLATE_PREFIX_RE)) {
    const prefix = match[1];
    if (!prefix) continue;
    for (const key of allKeys) {
      if (key.startsWith(prefix)) keys.add(key);
    }
  }
  return keys;
}

function collectTransitiveKeys(
  entries: readonly string[],
  options?: { readonly includeDynamic?: boolean; readonly stopAt?: readonly string[] },
): Set<string> {
  const includeDynamic = options?.includeDynamic ?? true;
  const stopAt = new Set(options?.stopAt ?? []);
  const re = includeDynamic ? IMPORT_RE : STATIC_IMPORT_RE;
  const visited = new Set<string>();
  const importedSymbolsByModule = new Map<string, Set<string>>();
  const queue = entries.map((entry) => resolve(dashboardSrc, entry));
  while (queue.length > 0) {
    const current = queue.shift()!;
    const rel = relative(dashboardSrc, current);
    if (visited.has(rel) || stopAt.has(rel) || rel.startsWith("i18n/")) continue;
    visited.add(rel);
    const text = readFileSync(current, "utf8");
    for (const match of text.matchAll(re)) {
      const clause = match[1];
      const specifier = match[2] ?? match[3];
      if (!specifier) continue;
      const target = resolveLocalModule(current, specifier);
      if (!target || !target.startsWith(dashboardSrc)) continue;
      const targetRel = relative(dashboardSrc, target);
      if (Object.hasOwn(EXPORT_SCOPED_MODULE_KEYS, targetRel)) {
        const imported = importedSymbolsByModule.get(targetRel) ?? new Set<string>();
        const symbols = match[3] ? ["*"] : parseImportedSymbols(clause);
        for (const sym of symbols) imported.add(sym);
        importedSymbolsByModule.set(targetRel, imported);
      }
      if (!visited.has(targetRel) && !stopAt.has(targetRel) && !targetRel.startsWith("i18n/")) {
        queue.push(target);
      }
    }
  }
  const keys = new Set<string>();
  for (const rel of visited) {
    const scopedMap = EXPORT_SCOPED_MODULE_KEYS[rel];
    const imported = importedSymbolsByModule.get(rel);
    if (
      scopedMap &&
      imported &&
      imported.size > 0 &&
      !imported.has("*") &&
      [...imported].every((sym) => Object.hasOwn(scopedMap, sym))
    ) {
      for (const sym of imported) {
        for (const key of scopedMap[sym]!) keys.add(key);
      }
      continue;
    }
    for (const key of extractReferencedKeys(resolve(dashboardSrc, rel))) {
      keys.add(key);
    }
  }
  return keys;
}

function scopeDictionaryKeys(scope: PageMessageScope, locale: Locale): Set<string> {
  const keys = new Set<string>(Object.keys(bootMessages[locale]));
  for (const slice of SCOPE_SLICES[scope]) {
    for (const key of Object.keys(SLICES[slice][locale])) keys.add(key);
  }
  return keys;
}

describe("i18n dictionary slice partitioning", () => {
  test("bootMessages and every slice have identical JA and EN key sets", () => {
    expect(Object.keys(bootMessages.en).sort()).toEqual(
      Object.keys(bootMessages.ja).sort(),
    );
    for (const slice of ALL_MESSAGE_SLICES) {
      expect({
        slice,
        keys: Object.keys(SLICES[slice].en).sort(),
      }).toEqual({
        slice,
        keys: Object.keys(SLICES[slice].ja).sort(),
      });
    }
  });

  test("bootMessages stays minimal (6 pre-i18n startup keys), signed-in slices are strictly disjoint, shared public keys stay exact, and ja/en assemble losslessly", () => {
    const expectedBootKeys = [
      "common.loading",
      "common.startupFailed",
      "common.startupOffline",
      "common.startupRetry",
      "common.startupSlow",
      "errorBoundary.reload",
    ].sort();
    expect(Object.keys(bootMessages.ja).sort()).toEqual(expectedBootKeys);

    const bootKeys = new Set(Object.keys(bootMessages.ja));
    const signedInSlices: readonly MessageSlice[] = [
      "home",
      "account",
      "billing",
      "notifications",
      "connections",
      "errors",
      "flow",
      "runs",
      "app",
      "install",
    ];
    const ownerByKey = new Map<string, string>();
    for (const key of bootKeys) ownerByKey.set(key, "boot");

    // Signed-in slices never duplicate keys with each other; only `home` spreads
    // minimal `bootMessages`.
    for (const slice of signedInSlices) {
      for (const key of Object.keys(SLICES[slice].ja)) {
        if (bootKeys.has(key)) {
          expect(slice).toBe("home");
          continue;
        }
        expect({ key, existingOwner: ownerByKey.get(key), slice }).toEqual({
          key,
          existingOwner: undefined,
          slice,
        });
        ownerByKey.set(key, slice);
      }
    }

    // `public` is only loaded on signed-out/public routes (never on signed-in
    // cold starts). It may overlap ONLY with minimal `bootMessages`, `home`
    // (footer/theme/root-error/UI copy), and `account` (`password.*` copy),
    // and every shared key must match character-for-character in both locales.
    for (const key of Object.keys(jaPublic)) {
      if (bootKeys.has(key)) {
        expect(jaPublic[key as keyof typeof jaPublic]).toBe(
          bootMessages.ja[key as keyof typeof bootMessages.ja],
        );
        expect(enPublic[key as keyof typeof enPublic]).toBe(
          bootMessages.en[key as keyof typeof bootMessages.en],
        );
        continue;
      }
      const existingOwner = ownerByKey.get(key);
      if (existingOwner !== undefined) {
        expect(["home", "account"]).toContain(existingOwner);
        const ownerSlice = existingOwner as "home" | "account";
        expect({ key, ja: jaPublic[key as keyof typeof jaPublic] }).toEqual({
          key,
          ja: SLICES[ownerSlice].ja[key],
        });
        expect({ key, en: enPublic[key as keyof typeof enPublic] }).toEqual({
          key,
          en: SLICES[ownerSlice].en[key],
        });
      } else {
        ownerByKey.set(key, "public");
      }
    }

    expect([...ownerByKey.keys()].sort()).toEqual(Object.keys(ja).sort());
    expect([...ownerByKey.keys()].sort()).toEqual(Object.keys(en).sort());
  });

  test("public slice stays compact so cold public routes never pay for the full dictionary", () => {
    const publicOnlyKeys = Object.keys(jaPublic).filter(
      (key) => !Object.hasOwn(bootMessages.ja, key),
    );
    expect(publicOnlyKeys.length).toBeLessThan(80);
    const jaBytes = Buffer.byteLength(JSON.stringify(jaPublic), "utf8");
    const enBytes = Buffer.byteLength(JSON.stringify(enPublic), "utf8");
    expect(jaBytes).toBeLessThan(10 * 1024);
    expect(enBytes).toBeLessThan(8 * 1024);
  });

  test("export-scoped helper maps cover 100% of key literals in each helper module", () => {
    for (const [rel, exportMap] of Object.entries(EXPORT_SCOPED_MODULE_KEYS)) {
      const mappedKeys = new Set<string>();
      for (const keys of Object.values(exportMap)) {
        for (const key of keys) mappedKeys.add(key);
      }
      const actualKeys = extractReferencedKeys(resolve(dashboardSrc, rel));
      expect({ module: rel, keys: [...mappedKeys].sort() }).toEqual({
        module: rel,
        keys: [...actualKeys].sort(),
      });
    }
  });

  test("every route's transitive source keys are 100% covered by its loaded scope slices", () => {
    const routeAudits: readonly {
      readonly route: string;
      readonly scope: PageMessageScope;
      readonly entries: readonly string[];
      readonly includeDynamic?: boolean;
      readonly stopAt?: readonly string[];
    }[] = [
      {
        route: "/sign-in & /sign-in/callback",
        scope: "public",
        entries: [
          "views/auth/SignInView.tsx",
          "views/auth/SignInCallbackView.tsx",
          "components/ErrorBoundary.tsx",
          "components/StartupStatus.tsx",
          "components/RuntimeDiscovery.tsx",
        ],
      },
      {
        route: "/legal/* & /support",
        scope: "public",
        entries: [
          "views/legal/LegalView.tsx",
          "components/ErrorBoundary.tsx",
          "components/StartupStatus.tsx",
          "components/RuntimeDiscovery.tsx",
        ],
      },
      {
        route: "404 NotFound",
        scope: "public",
        entries: [
          "views/NotFoundView.tsx",
          "components/ErrorBoundary.tsx",
          "components/StartupStatus.tsx",
        ],
      },
      {
        route: "/ Home, bare /new Store, /apps/:id?launch=",
        scope: "home",
        entries: [
          "views/account/components/shell/ShellLayout.tsx",
          "views/apps/AppListView.tsx",
          "views/new/InstallView.tsx",
          "views/new/GitInstallPage.tsx",
          "views/app/AppLaunch.tsx",
          "views/app/AppPage.tsx",
          "components/ErrorBoundary.tsx",
          "components/RouteErrorBoundary.tsx",
          "components/StartupStatus.tsx",
          "components/RuntimeDiscovery.tsx",
          "components/ConfirmDialogRenderer.tsx",
        ],
        includeDynamic: false,
        // `AppFace` only imports `isUrlString` from `capsules-ui.ts` and
        // `IncomingOwnershipTransfers` only imports `settledValue` from `app-page.ts`;
        // neither invokes any `t()` call in those helper modules on Home/Store.
        stopAt: ["lib/capsules-ui.ts", "lib/app-page.ts"],
      },
      {
        route: "/account, /account/cli, /account/devices",
        scope: "account",
        entries: ["views/account/AccountView.tsx"],
        // BillingTab loads the `billing` slice in parallel via routeModule when
        // opening /account/usage, keeping Profile/CLI/Devices free of billing copy.
        stopAt: ["views/workspace/tabs/BillingTab.tsx"],
      },
      {
        route: "/account/usage",
        scope: "billing",
        entries: [
          "views/account/AccountView.tsx",
          "views/workspace/tabs/BillingTab.tsx",
        ],
      },
      {
        route: "/notifications",
        scope: "notifications",
        entries: ["views/notifications/NotificationsView.tsx"],
      },
      {
        route: "/connections",
        scope: "connections",
        entries: ["views/workspace/ConnectionsView.tsx"],
        // ConnectionCreateForm loads the `errors` slice in parallel via routeModule,
        // keeping cold `/connections` free of detailed quota/run error copy.
        stopAt: ["views/workspace/connections/ConnectionCreateForm.tsx"],
      },
      {
        route: "/apps/:id management (overview & non-connections panes)",
        scope: "app",
        entries: ["views/app/AppManagePage.tsx"],
        // AppManageWorkspace loads the `errors` slice in parallel via routeModule,
        // and Settings, Version, Re-adoption, and Sharing load `connections` in
        // parallel, keeping cold `/apps/:id` Overview free of both slices.
        stopAt: [
          "views/app/AppManageWorkspace.tsx",
          "views/app/AppDangerSection.tsx",
          "views/app/AppLinkedSection.tsx",
          "views/app/AppSettingsSection.tsx",
          "views/app/AppVersionSection.tsx",
          "views/app/AppReAdoptionInputs.tsx",
          "views/app/AppSharingSection.tsx",
        ],
      },
      {
        route: "/runs/:id & /run-groups/:id",
        scope: "runs",
        entries: ["views/runs/RunView.tsx", "views/runs/RunGroupView.tsx"],
      },
      {
        route: "/new?tcsListing=... & /new?git=...",
        scope: "install",
        entries: [
          "views/new/AppInstallPage.tsx",
          "views/new/InstallSheet.tsx",
        ],
      },
    ];

    for (const audit of routeAudits) {
      const usedKeys = collectTransitiveKeys(audit.entries, {
        includeDynamic: audit.includeDynamic,
        stopAt: audit.stopAt,
      });
      expect(usedKeys.size).toBeGreaterThan(0);
      for (const loc of ["ja", "en"] as const) {
        const available = scopeDictionaryKeys(audit.scope, loc);
        const missing = [...usedKeys].filter((key) => !available.has(key)).sort();
        expect({ route: audit.route, scope: audit.scope, locale: loc, missing }).toEqual({
          route: audit.route,
          scope: audit.scope,
          locale: loc,
          missing: [],
        });
      }
    }

    // Verify lazy `/apps/:id` panes that load `ensurePageMessages("connections")`
    // are 100% covered once `app` + `connections` slices are loaded, and that
    // AppManagePage wires `ensurePageMessages("connections")` onto each of them.
    const appManageSource = readFileSync(
      resolve(dashboardSrc, "views/app/AppManagePage.tsx"),
      "utf8",
    );
    expect(appManageSource).toContain(
      'const loadConnectionsMessages = () => ensurePageMessages("connections");',
    );
    expect(appManageSource).toContain(
      'const loadErrorsMessages = () => ensurePageMessages("errors");',
    );
    expect(appManageSource).toContain(
      'const loadWorkspace = routeModule(() => import("./AppManageWorkspace.tsx"), loadErrorsMessages);',
    );
    expect(appManageSource).toContain(
      'const loadDangerBundle = routeModule(() => import("./AppDangerSection.tsx"), loadErrorsMessages);',
    );
    expect(appManageSource).toContain(
      'const AppLinkedSection = lazy(routeModule(() => import("./AppLinkedSection.tsx"), loadErrorsMessages));',
    );
    for (const pane of [
      "AppSettingsSection.tsx",
      "AppVersionSection.tsx",
      "AppReAdoptionInputs.tsx",
      "AppSharingSection.tsx",
    ]) {
      expect(appManageSource).toContain(
        `routeModule(() => import("./${pane}"), loadConnectionsMessages)`,
      );
    }
    const workspaceKeys = collectTransitiveKeys([
      "views/app/AppManageWorkspace.tsx",
      "views/app/AppDangerSection.tsx",
      "views/app/AppLinkedSection.tsx",
    ], {
      stopAt: [
        "views/app/AppSettingsSection.tsx",
        "views/app/AppVersionSection.tsx",
        "views/app/AppReAdoptionInputs.tsx",
        "views/app/AppSharingSection.tsx",
      ],
    });
    for (const loc of ["ja", "en"] as const) {
      const available = new Set<string>([
        ...scopeDictionaryKeys("app", loc),
        ...scopeDictionaryKeys("errors", loc),
      ]);
      const missing = [...workspaceKeys].filter((key) => !available.has(key)).sort();
      expect({
        route: "/apps/:id lazy workspace",
        locale: loc,
        missing,
      }).toEqual({
        route: "/apps/:id lazy workspace",
        locale: loc,
        missing: [],
      });
    }
    const lazyAppConnKeys = collectTransitiveKeys([
      "views/app/AppSettingsSection.tsx",
      "views/app/AppVersionSection.tsx",
      "views/app/AppReAdoptionInputs.tsx",
      "views/app/AppSharingSection.tsx",
    ]);
    for (const loc of ["ja", "en"] as const) {
      const available = new Set<string>([
        ...scopeDictionaryKeys("app", loc),
        ...scopeDictionaryKeys("connections", loc),
        ...scopeDictionaryKeys("errors", loc),
      ]);
      const missing = [...lazyAppConnKeys]
        .filter((key) => !available.has(key))
        .sort();
      expect({
        route: "/apps/:id lazy connections panes",
        locale: loc,
        missing,
      }).toEqual({
        route: "/apps/:id lazy connections panes",
        locale: loc,
        missing: [],
      });
    }

    // Verify lazy IncomingOwnershipTransfersList wires ensurePageMessages("errors")
    // in IncomingOwnershipTransfers and is 100% covered by home + errors.
    const transfersSource = readFileSync(
      resolve(dashboardSrc, "views/apps/IncomingOwnershipTransfers.tsx"),
      "utf8",
    );
    expect(transfersSource).toContain(
      'const loadErrorsMessages = () => ensurePageMessages("errors");',
    );
    expect(transfersSource).toContain(
      'routeModule(() => import("./IncomingOwnershipTransfersList.tsx"), loadErrorsMessages)',
    );
    const transfersListKeys = collectTransitiveKeys([
      "views/apps/IncomingOwnershipTransfersList.tsx",
    ]);
    for (const loc of ["ja", "en"] as const) {
      const available = new Set<string>([
        ...scopeDictionaryKeys("home", loc),
        ...scopeDictionaryKeys("errors", loc),
      ]);
      const missing = [...transfersListKeys]
        .filter((key) => !available.has(key))
        .sort();
      expect({
        route: "/ Home lazy IncomingOwnershipTransfersList",
        locale: loc,
        missing,
      }).toEqual({
        route: "/ Home lazy IncomingOwnershipTransfersList",
        locale: loc,
        missing: [],
      });
    }

    // Verify lazy ConnectionCreateForm wires ensurePageMessages("errors") in
    // ConnectionsTab and is 100% covered by connections + errors.
    const connectionsTabSource = readFileSync(
      resolve(dashboardSrc, "views/workspace/tabs/ConnectionsTab.tsx"),
      "utf8",
    );
    expect(connectionsTabSource).toContain(
      'const loadErrorsMessages = () => ensurePageMessages("errors");',
    );
    expect(connectionsTabSource).toContain(
      'routeModule(() => import("../connections/ConnectionCreateForm.tsx"), loadErrorsMessages)',
    );
    const createFormKeys = collectTransitiveKeys([
      "views/workspace/connections/ConnectionCreateForm.tsx",
    ]);
    for (const loc of ["ja", "en"] as const) {
      const available = new Set<string>([
        ...scopeDictionaryKeys("connections", loc),
        ...scopeDictionaryKeys("errors", loc),
      ]);
      const missing = [...createFormKeys].filter((key) => !available.has(key)).sort();
      expect({
        route: "/connections lazy ConnectionCreateForm",
        locale: loc,
        missing,
      }).toEqual({
        route: "/connections lazy ConnectionCreateForm",
        locale: loc,
        missing: [],
      });
    }
  });
});

describe("browser i18n slice loader", () => {
  interface Harness {
    readonly loader: ReturnType<typeof createI18nLoader>;
    readonly requested: string[];
    readonly getLocale: () => Locale;
    readonly getDictionary: () => PartialDictionary;
    readonly getLoadState: () => "idle" | "loading" | "failed";
    readonly getPersisted: () => Locale | undefined;
    readonly setPath: (pathname: string, search?: string) => void;
    readonly hold: (locale: Locale, slice: MessageSlice) => {
      readonly resolve: () => void;
      readonly reject: (error?: Error) => void;
    };
    readonly fail: (locale: Locale, slice: MessageSlice, error?: Error) => void;
    readonly clearRule: (locale: Locale, slice: MessageSlice) => void;
  }

  function createHarness(options: {
    readonly initialLocale?: Locale;
    readonly pathname: string;
    readonly search?: string;
    readonly holdInitial?: readonly `${Locale}:${MessageSlice}`[];
    readonly failInitial?: readonly `${Locale}:${MessageSlice}`[];
  }): Harness {
    let activeLocale: Locale = options.initialLocale ?? "ja";
    let currentDict: PartialDictionary = { ...bootMessages[activeLocale] };
    let loadState: "idle" | "loading" | "failed" = "idle";
    let persisted: Locale | undefined;
    let pathname = options.pathname;
    let search = options.search ?? "";
    const requested: string[] = [];
    const gates = new Map<string, Promise<void>>();
    const failures = new Map<string, Error>();

    const initialHolds = new Map<
      string,
      { resolve: () => void; reject: (error?: Error) => void }
    >();
    for (const id of options.holdInitial ?? []) {
      const deferred = Promise.withResolvers<void>();
      gates.set(id, deferred.promise);
      initialHolds.set(id, deferred);
    }
    for (const id of options.failInitial ?? []) {
      failures.set(id, new Error(`simulated failure for ${id}`));
    }

    const makeLoader = (locale: Locale, slice: MessageSlice) => async () => {
      const id = `${locale}:${slice}`;
      requested.push(id);
      const gate = gates.get(id);
      if (gate) await gate;
      const failure = failures.get(id);
      if (failure) throw failure;
      return SLICES[slice][locale];
    };

    const loaders: SliceLoaders = {
      ja: {
        public: makeLoader("ja", "public"),
        home: makeLoader("ja", "home"),
        account: makeLoader("ja", "account"),
        billing: makeLoader("ja", "billing"),
        notifications: makeLoader("ja", "notifications"),
        connections: makeLoader("ja", "connections"),
        errors: makeLoader("ja", "errors"),
        flow: makeLoader("ja", "flow"),
        runs: makeLoader("ja", "runs"),
        app: makeLoader("ja", "app"),
        install: makeLoader("ja", "install"),
      },
      en: {
        public: makeLoader("en", "public"),
        home: makeLoader("en", "home"),
        account: makeLoader("en", "account"),
        billing: makeLoader("en", "billing"),
        notifications: makeLoader("en", "notifications"),
        connections: makeLoader("en", "connections"),
        errors: makeLoader("en", "errors"),
        flow: makeLoader("en", "flow"),
        runs: makeLoader("en", "runs"),
        app: makeLoader("en", "app"),
        install: makeLoader("en", "install"),
      },
    };

    const loader = createI18nLoader({
      loaders,
      getLocale: () => activeLocale,
      applyLocale: (next, dict, persist) => {
        activeLocale = next;
        currentDict = dict;
        if (persist) persisted = next;
      },
      setLocaleLoadState: (state) => {
        loadState = state;
      },
      getLocation: () => ({ pathname, search }),
    });

    return {
      loader,
      requested,
      getLocale: () => activeLocale,
      getDictionary: () => currentDict,
      getLoadState: () => loadState,
      getPersisted: () => persisted,
      setPath: (nextPath, nextSearch = "") => {
        pathname = nextPath;
        search = nextSearch;
      },
      hold: (locale, slice) => {
        const id = `${locale}:${slice}`;
        const existing = initialHolds.get(id);
        if (existing) return existing;
        const deferred = Promise.withResolvers<void>();
        gates.set(id, deferred.promise);
        return {
          resolve: () => {
            gates.delete(id);
            deferred.resolve();
          },
          reject: (error = new Error(`aborted ${id}`)) => {
            gates.delete(id);
            deferred.reject(error);
          },
        };
      },
      fail: (locale, slice, error = new Error(`failed ${locale}:${slice}`)) => {
        failures.set(`${locale}:${slice}`, error);
      },
      clearRule: (locale, slice) => {
        gates.delete(`${locale}:${slice}`);
        failures.delete(`${locale}:${slice}`);
      },
    };
  }

  test("resolveInitialScope routes public, launcher, and domain entries to minimal scopes", () => {
    for (const path of [
      "/sign-in",
      "/sign-in/",
      "/sign-in/callback",
      "/legal/terms-of-service",
      "/legal/privacy-policy",
      "/support",
      "/signup",
      "/login",
      "/unknown-404-path",
    ]) {
      expect({ path, scope: resolveInitialScope(path) }).toEqual({
        path,
        scope: "public",
      });
    }
    expect(resolveInitialScope("/")).toBe("home");
    expect(resolveInitialScope("/new")).toBe("home");
    expect(resolveInitialScope("/apps/cap_1")).toBe("home");
    expect(resolveInitialScope("/apps/cap_1", "?launch=1")).toBe("home");
    expect(resolveInitialScope("/new", "?tcsListing=demo")).toBe("install");
    expect(resolveInitialScope("/account")).toBe("account");
    expect(resolveInitialScope("/account/cli")).toBe("account");
    expect(resolveInitialScope("/account/devices")).toBe("account");
    expect(resolveInitialScope("/account/usage")).toBe("billing");
    expect(resolveInitialScope("/account/billing")).toBe("billing");
    expect(resolveInitialScope("/connections")).toBe("connections");
    expect(resolveInitialScope("/account/connections")).toBe("connections");
    expect(resolveInitialScope("/notifications")).toBe("notifications");
    expect(resolveInitialScope("/runs/run_1")).toBe("runs");
    expect(resolveInitialScope("/run-groups/rg_1")).toBe("runs");
    expect(SCOPE_SLICES.runs).toEqual(["home", "flow", "runs", "errors"]);
    expect(SCOPE_SLICES.account).toEqual(["home", "account"]);
    expect(SCOPE_SLICES.billing).toEqual(["home", "account", "billing"]);
    expect(SCOPE_SLICES.connections).toEqual(["home", "connections"]);
    expect(SCOPE_SLICES.errors).toEqual(["home", "errors"]);
    expect(SCOPE_SLICES.app).toEqual(["home", "flow", "app"]);
    expect(SCOPE_SLICES.install).toEqual(["home", "connections", "flow", "install", "errors"]);
    expect(SCOPE_SLICES.notifications).toEqual(["home", "notifications", "errors"]);
  });

  test("cold public routes load only the public slice and switch languages with only the public slice", async () => {
    const h = createHarness({ initialLocale: "ja", pathname: "/sign-in" });
    expect(await h.loader.initializeI18n()).toBe(true);
    expect(h.requested).toEqual(["ja:public"]);
    expect(h.getDictionary()["auth.signIn"]).toBe(ja["auth.signIn"]);
    expect(h.getDictionary()["password.login"]).toBe(ja["password.login"]);
    expect(h.getDictionary()["notFound.title"]).toBe(ja["notFound.title"]);
    // Non-public slices were NOT downloaded.
    expect(h.getDictionary()["account.section.usage"]).toBeUndefined();

    // Switching language on /sign-in only loads en:public.
    expect(await h.loader.setLocale("en")).toBe(true);
    expect(h.requested).toEqual(["ja:public", "en:public"]);
    expect(h.getLocale()).toBe("en");
    expect(h.getPersisted()).toBe("en");
    expect(h.getDictionary()["auth.signIn"]).toBe(en["auth.signIn"]);

    // SPA sign-in transition into ShellLayout loads en:home while keeping en:public.
    h.setPath("/");
    await h.loader.ensurePageMessages("home");
    expect(h.requested).toEqual(["ja:public", "en:public", "en:home"]);
    expect(h.getDictionary()["nav.home"]).toBe(en["nav.home"]);
    expect(h.getDictionary()["auth.signIn"]).toBe(en["auth.signIn"]);

    // Switching back to ja reuses cached ja:public and loads only ja:home.
    expect(await h.loader.setLocale("ja")).toBe(true);
    expect(h.requested).toEqual(["ja:public", "en:public", "en:home", "ja:home"]);
    expect(h.getDictionary()["nav.home"]).toBe(ja["nav.home"]);
    expect(h.getDictionary()["auth.signIn"]).toBe(ja["auth.signIn"]);
  });

  test("Home -> Store -> Account -> switch to EN -> Home fetches exactly 2 JA and 2 EN slices (home_search_case contract)", async () => {
    const h = createHarness({ initialLocale: "ja", pathname: "/" });
    expect(await h.loader.initializeI18n()).toBe(true);
    // Home + bare Store only need ja:home.
    await h.loader.ensurePageMessages("home");
    expect(h.requested).toEqual(["ja:home"]);

    // Navigate to Account -> adds ja:account (2nd JA slice).
    h.setPath("/account");
    await h.loader.ensurePageMessages("account");
    expect(h.requested).toEqual(["ja:home", "ja:account"]);
    expect(h.getDictionary()["account.section.usage"]).toBe(ja["account.section.usage"]);

    // Switch to English -> loads en:home and en:account atomically (2 EN slices).
    expect(await h.loader.setLocale("en")).toBe(true);
    expect(h.requested.filter((x) => x.startsWith("ja:")).length).toBe(2);
    expect(h.requested.filter((x) => x.startsWith("en:")).sort()).toEqual([
      "en:account",
      "en:home",
    ]);
    expect(h.getDictionary()["account.section.usage"]).toBe(en["account.section.usage"]);
    expect(h.getDictionary()["nav.home"]).toBe(en["nav.home"]);

    // Navigate back to Home -> already loaded, zero additional slices!
    h.setPath("/");
    await h.loader.ensurePageMessages("home");
    expect(h.requested.length).toBe(4);
  });

  test("an in-flight route opens immediately when the user switches to a fast language (oldFailsFirst = false)", async () => {
    const h = createHarness({ initialLocale: "ja", pathname: "/" });
    await h.loader.initializeI18n();

    const stalledJaAccount = h.hold("ja", "account");
    h.setPath("/account");
    const routeReady = h.loader.ensurePageMessages("account");

    // Switch to English while ja:account is still stalled.
    expect(await h.loader.setLocale("en")).toBe(true);
    // Account opens immediately in English without waiting for stalled ja:account!
    await routeReady;
    expect(h.getLocale()).toBe("en");
    expect(h.getDictionary()["account.section.usage"]).toBe(en["account.section.usage"]);

    // Later retiring/aborting the old ja:account import causes no error.
    stalledJaAccount.reject(new Error("aborted stale ja:account"));
    await Promise.resolve();
    expect(h.getLocale()).toBe("en");
  });

  test("an in-flight route waits for the newly selected language when the previous slice fails first (oldFailsFirst = true)", async () => {
    const h = createHarness({ initialLocale: "ja", pathname: "/" });
    await h.loader.initializeI18n();

    const stalledJaAccount = h.hold("ja", "account");
    const heldEnHome = h.hold("en", "home");
    const heldEnAccount = h.hold("en", "account");

    h.setPath("/account");
    const routeReady = h.loader.ensurePageMessages("account");
    const switchDone = h.loader.setLocale("en");
    expect(h.getLoadState()).toBe("loading");

    // Old language fails FIRST while English is still held.
    stalledJaAccount.reject(new Error("aborted ja:account"));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.getLoadState()).toBe("loading");

    // Release English -> both switchDone and routeReady succeed with zero errors.
    heldEnHome.resolve();
    heldEnAccount.resolve();
    expect(await switchDone).toBe(true);
    await routeReady;
    expect(h.getLocale()).toBe("en");
    expect(h.getLoadState()).toBe("idle");
    expect(h.getDictionary()["account.section.usage"]).toBe(en["account.section.usage"]);
  });

  test("cancelling a pending locale change keeps current language and caches loaded slices for later", async () => {
    const h = createHarness({ initialLocale: "en", pathname: "/account" });
    await h.loader.initializeI18n();

    const heldJaHome = h.hold("ja", "home");
    const heldJaAccount = h.hold("ja", "account");
    const firstSwitch = h.loader.setLocale("ja");
    expect(h.getLoadState()).toBe("loading");

    // Cancel by re-selecting English.
    expect(await h.loader.setLocale("en")).toBe(true);
    expect(await firstSwitch).toBe(false);
    expect(h.getLoadState()).toBe("idle");
    expect(h.getLocale()).toBe("en");

    // Held ja slices finish later -> locale stays English, but cache is populated.
    heldJaHome.resolve();
    heldJaAccount.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.getLocale()).toBe("en");

    // Next switch to ja succeeds immediately from cache with zero new fetches.
    const countBefore = h.requested.length;
    expect(await h.loader.setLocale("ja")).toBe(true);
    expect(h.requested.length).toBe(countBefore);
    expect(h.getLocale()).toBe("ja");
    expect(h.getDictionary()["account.section.usage"]).toBe(ja["account.section.usage"]);
  });

  test("concurrent route navigation during setLocale loads the newly added slice before committing", async () => {
    const h = createHarness({ initialLocale: "ja", pathname: "/" });
    await h.loader.initializeI18n();

    const heldEnHome = h.hold("en", "home");
    const switchDone = h.loader.setLocale("en");
    // While en:home is still loading, navigate to /connections (adds connections slice).
    h.setPath("/connections");
    const connReady = h.loader.ensurePageMessages("connections");

    heldEnHome.resolve();
    expect(await switchDone).toBe(true);
    await connReady;

    expect(h.getLocale()).toBe("en");
    expect(h.getDictionary()["conn.register"]).toBe(en["conn.register"]);
    expect(h.getDictionary()["nav.home"]).toBe(en["nav.home"]);
  });

  test("initializeI18n falls back to the opposite locale on failure and returns false if both fail", async () => {
    const fallbackHarness = createHarness({
      initialLocale: "ja",
      pathname: "/sign-in",
      failInitial: ["ja:public"],
    });
    expect(await fallbackHarness.loader.initializeI18n()).toBe(true);
    expect(fallbackHarness.getLocale()).toBe("en");
    expect(fallbackHarness.getPersisted()).toBeUndefined();
    expect(fallbackHarness.getDictionary()["auth.signIn"]).toBe(en["auth.signIn"]);

    const offlineHarness = createHarness({
      initialLocale: "ja",
      pathname: "/sign-in",
      failInitial: ["ja:public", "en:public"],
    });
    expect(await offlineHarness.loader.initializeI18n()).toBe(false);
  });

  test("zero-argument ensurePageMessages infers route scope and respects withPageMessageScope", async () => {
    expect(resolveImplicitScope("/apps/cap_demo")).toBe("app");
    expect(resolveImplicitScope("/new")).toBe("install");
    expect(resolveImplicitScope("/install")).toBe("install");
    expect(resolveImplicitScope("/store")).toBe("install");
    expect(resolveImplicitScope("/account/usage")).toBe("billing");
    expect(resolveImplicitScope("/account/billing")).toBe("billing");
    expect(resolveImplicitScope("/other")).toBe("full");

    const h = createHarness({ initialLocale: "ja", pathname: "/" });
    await h.loader.initializeI18n();

    // Hovering /apps/cap_demo from / scopes AppManagePage.preload() to "app", not "full".
    await h.loader.withPageMessageScope("app", () => h.loader.ensurePageMessages());
    expect(h.requested).toEqual(["ja:home", "ja:flow", "ja:app"]);
    expect(h.requested).not.toContain("ja:connections");
    expect(h.requested).not.toContain("ja:account");
    expect(h.requested).not.toContain("ja:billing");
    expect(h.requested).not.toContain("ja:notifications");
    expect(h.requested).not.toContain("ja:runs");
    expect(h.requested).not.toContain("ja:install");
    expect(h.requested).not.toContain("ja:public");
  });

  test("Wave 10C / Wave 12C: cold /runs/:id loads home + flow + runs (skipping app/install), /apps/:id & /new?... skip runs slice, and /account loads billing lazily", async () => {
    // 1. Cold /runs/:id loads home + flow + runs (never app or install).
    const runsHarness = createHarness({ initialLocale: "ja", pathname: "/runs/run_1" });
    expect(await runsHarness.loader.initializeI18n()).toBe(true);
    expect(runsHarness.requested).toEqual(["ja:home", "ja:flow", "ja:runs", "ja:errors"]);
    expect(runsHarness.requested).not.toContain("ja:app");
    expect(runsHarness.requested).not.toContain("ja:install");
    expect(runsHarness.getDictionary()["run.summary.applySucceeded"]).toBe(
      ja["run.summary.applySucceeded"],
    );
    expect(runsHarness.getDictionary()["runGroup.progressStatus"]).toBe(
      ja["runGroup.progressStatus"],
    );
    expect(runsHarness.getDictionary()["apps.openApp"]).toBe(ja["apps.openApp"]);
    expect(runsHarness.getDictionary()["status.policy.pass"]).toBe(ja["status.policy.pass"]);
    expect(runsHarness.getDictionary()["run.diag.severity.error"]).toBe(
      ja["run.diag.severity.error"],
    );
    expect(runsHarness.getDictionary()["app.sharing.title"]).toBeUndefined();

    expect(await runsHarness.loader.setLocale("en")).toBe(true);
    expect(runsHarness.requested.filter((x) => x.startsWith("en:")).sort()).toEqual([
      "en:errors",
      "en:flow",
      "en:home",
      "en:runs",
    ]);
    expect(runsHarness.getDictionary()["run.summary.applySucceeded"]).toBe(
      en["run.summary.applySucceeded"],
    );

    // 1b. /apps/:id (app scope) and /new?git=... (install scope) never load runs slice.
    const runsSliceKeys = Object.keys(jaRuns);
    expect(runsSliceKeys.length).toBe(149);
    for (const [scope, pathname, search] of [
      ["app", "/apps/cap_1", ""],
      ["install", "/new", "?git=https://github.com/example/app"],
    ] as const) {
      const h = createHarness({ initialLocale: "ja", pathname, search });
      expect(await h.loader.initializeI18n()).toBe(true);
      await h.loader.ensurePageMessages(scope);
      expect(h.requested).not.toContain("ja:runs");
      for (const key of runsSliceKeys) {
        expect(h.getDictionary()[key as keyof typeof ja]).toBeUndefined();
      }
    }

    // 2. Cold /account/usage and /account/billing preload home + account + billing.
    for (const path of ["/account/usage", "/account/billing"]) {
      const coldUsage = createHarness({ initialLocale: "ja", pathname: path });
      expect(await coldUsage.loader.initializeI18n()).toBe(true);
      expect(coldUsage.requested).toEqual(["ja:home", "ja:account", "ja:billing"]);
      expect(coldUsage.getDictionary()["account.title"]).toBe(ja["account.title"]);
      expect(coldUsage.getDictionary()["billing.commercial.credits.title"]).toBe(
        ja["billing.commercial.credits.title"],
      );
      expect(coldUsage.getDictionary()["billing.usage.title"]).toBe(
        ja["billing.usage.title"],
      );
    }

    // 3. SPA /account -> /account/usage keeps /account Profile free of billing slice
    // until BillingTab loads `ensurePageMessages("billing")`.
    const accountHarness = createHarness({ initialLocale: "ja", pathname: "/account" });
    expect(await accountHarness.loader.initializeI18n()).toBe(true);
    expect(accountHarness.requested).toEqual(["ja:home", "ja:account"]);
    expect(accountHarness.getDictionary()["billing.quota.title"]).toBe(
      ja["billing.quota.title"],
    );
    expect(accountHarness.getDictionary()["billing.quota.viewUsage"]).toBe(
      ja["billing.quota.viewUsage"],
    );
    expect(accountHarness.getDictionary()["billing.usage.title"]).toBeUndefined();
    expect(accountHarness.getDictionary()["billing.commercial.credits.title"]).toBeUndefined();

    accountHarness.setPath("/account/usage");
    await accountHarness.loader.ensurePageMessages("billing");
    expect(accountHarness.requested).toEqual(["ja:home", "ja:account", "ja:billing"]);
    expect(accountHarness.getDictionary()["billing.usage.title"]).toBe(
      ja["billing.usage.title"],
    );
    expect(accountHarness.getDictionary()["billing.commercial.credits.title"]).toBe(
      ja["billing.commercial.credits.title"],
    );

    expect(await accountHarness.loader.setLocale("en")).toBe(true);
    expect(accountHarness.requested.filter((x) => x.startsWith("en:")).sort()).toEqual([
      "en:account",
      "en:billing",
      "en:home",
    ]);
    expect(accountHarness.getDictionary()["billing.usage.title"]).toBe(
      en["billing.usage.title"],
    );
  });

  test("cross-route SPA navigation /apps/:id -> /new?git=... loads install slice even while window.location.pathname is still /apps/:id", async () => {
    // 1. Verify NewRoute mounts the explicit `"install"`-scoped InstallDetailView
    // when entered with non-empty router location.search (captured once via
    // untrack so bare /new -> /new?tcsListing=... keeps InstallView mounted),
    // while keeping NewRoute.preload scoped to bare InstallView (home only).
    const routerSource = readFileSync(resolve(dashboardSrc, "index.tsx"), "utf8");
    expect(routerSource).toContain(
      'const InstallDetailView = page(() => import("./views/new/InstallView.tsx"), "install");',
    );
    const newRouteStart = routerSource.indexOf("function NewRoute()");
    const newRouteEnd = routerSource.indexOf("function legacyWorkspaceSettingsTarget");
    expect(newRouteStart).toBeGreaterThan(-1);
    expect(newRouteEnd).toBeGreaterThan(newRouteStart);
    const newRouteBlock = routerSource.slice(newRouteStart, newRouteEnd);
    expect(newRouteBlock).toContain("const initialSearch = untrack(() => location.search);");
    expect(newRouteBlock).toContain("return initialSearch ? <InstallDetailView /> : <InstallView />;");
    expect(newRouteBlock).toContain("void InstallView.preload().catch(() => {});");
    expect(newRouteBlock).not.toContain("InstallDetailView.preload()");
    expect(routerSource).toContain("setPageMessageLocation(");
    expect(routerSource).toContain("new: window.location.search ? InstallDetailView : InstallView,");

    // 2. Behavioral loader regression: after loading `"app"` scope on `/apps/cap_1`,
    // invoking `ensurePageMessages("install")` while `window.location.pathname`
    // is still `"/apps/cap_1"` downloads `"ja:install"` and merges all 166
    // `installStore.*` keys.
    const h = createHarness({ initialLocale: "ja", pathname: "/apps/cap_1" });
    expect(await h.loader.initializeI18n()).toBe(true);
    await h.loader.ensurePageMessages("app");
    expect(h.requested).toEqual(["ja:home", "ja:flow", "ja:app"]);
    const installSliceKeys = Object.keys(jaInstall);
    expect(installSliceKeys.length).toBe(166);
    for (const key of installSliceKeys) {
      expect(h.getDictionary()[key as keyof typeof ja]).toBeUndefined();
    }

    // Still at window.location.pathname === "/apps/cap_1" during router transition.
    await h.loader.ensurePageMessages("install");
    expect(h.requested).toEqual([
      "ja:home",
      "ja:flow",
      "ja:app",
      "ja:connections",
      "ja:install",
      "ja:errors",
    ]);
    for (const key of installSliceKeys) {
      expect(h.getDictionary()[key as keyof typeof ja]).toBe(
        ja[key as keyof typeof ja],
      );
    }

    // Switching locale afterward atomically loads `en:install` too.
    expect(await h.loader.setLocale("en")).toBe(true);
    expect(h.requested).toContain("en:install");
    for (const key of installSliceKeys) {
      expect(h.getDictionary()[key as keyof typeof en]).toBe(
        en[key as keyof typeof en],
      );
    }

    // 3. Zero-arg ensurePageMessages() during a router transition from `/apps/cap_1`
    // or `/` to `/new?git=...` uses the live router location (never skipping
    // `"install"` as `"app"` and never falling back to `"full"`).
    const transitionHarness = createHarness({
      initialLocale: "ja",
      pathname: "/apps/cap_1",
    });
    expect(await transitionHarness.loader.initializeI18n()).toBe(true);
    await transitionHarness.loader.ensurePageMessages("app");
    const clearLocation = transitionHarness.loader.setPageMessageLocation(() => ({
      pathname: "/new",
      search: "?git=https://github.com/example/app",
    }));
    try {
      await transitionHarness.loader.ensurePageMessages();
    } finally {
      clearLocation();
    }
    expect(transitionHarness.requested).toEqual([
      "ja:home",
      "ja:flow",
      "ja:app",
      "ja:connections",
      "ja:install",
      "ja:errors",
    ]);
    expect(transitionHarness.requested).not.toContain("ja:account");
    expect(transitionHarness.requested).not.toContain("ja:notifications");
    expect(transitionHarness.requested).not.toContain("ja:public");
    for (const key of installSliceKeys) {
      expect(transitionHarness.getDictionary()[key as keyof typeof ja]).toBe(
        ja[key as keyof typeof ja],
      );
    }
  });

  test("index.ts and index.browser.ts export matching public symbols", () => {
    const syncSource = readFileSync(resolve(dashboardSrc, "i18n/index.ts"), "utf8");
    const browserSource = readFileSync(
      resolve(dashboardSrc, "i18n/index.browser.ts"),
      "utf8",
    );
    for (const symbol of [
      "initializeI18n",
      "ensurePageMessages",
      "withPageMessageScope",
      "setPageMessageLocation",
      "setLocale",
      "locale",
      "localeLoadState",
      "PageMessageScope",
    ]) {
      expect(syncSource).toContain(symbol);
      expect(browserSource).toContain(symbol);
    }
  });
});
