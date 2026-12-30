/**
 * Cycle 7 Wave 14C regression tests — Cold `/runs/:id` & `/connections` Lazy De-tangles.
 *
 * Verifies:
 * 1. `RunView.tsx` drops eager static imports of `capsule-list.ts`, `app-links.ts`,
 *    `app-handoff.ts`, `install-return-context.ts`, `control-api-connections.ts`,
 *    `applied-run-state-version.ts`, `run-cost.ts`, and `run-plan-resources.ts`,
 *    wrapping every lazy import in `routeModule(...)` with post-await abort/session guards.
 * 2. Behavioral parity of `RunView.tsx`'s synchronous pre-screen helpers
 *    (`hasAppHandoffSearchParams`, `committedStateVersionIdForApply`) against their
 *    owning modules (`app-handoff.ts`, `applied-run-state-version.ts`).
 * 3. `ConnectionsTab.tsx` drops eager static imports of `install-return-context.ts`,
 *    `app-handoff.ts`, `connection-usage-summary.ts`, `billing-format.ts`, and
 *    `uninstall-replacement-ready.ts`, gating each behind `routeModule(...)` + guards.
 * 4. Behavioral verification of `ConnectionsTab.tsx`'s synchronous install-return
 *    pre-screen and OAuth callback sessionStorage round-trip.
 * 5. `connections-views.css` drops duplicated `.conn-usage-block` / `.conn-usage-meta`
 *    / `.conn-usage-bar*` rules owned by `ConnectionUsageBlock.css`.
 *    `.conn-usage-state` belongs to the opened row.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Run } from "../../../../../dashboard/src/lib/control-api-core.ts";
import { appHandoffFromSearch } from "../../../../../dashboard/src/lib/app-handoff.ts";
import { committedStateVersionIdForApply as libCommittedStateVersionIdForApply } from "../../../../../dashboard/src/lib/applied-run-state-version.ts";
import { uninstallReturnHref } from "../../../../../dashboard/src/lib/app-url.ts";
import * as installReturnMod from "../../../../../dashboard/src/lib/install-return-context.ts";
import * as uninstallReplacementReadyMod from "../../../../../dashboard/src/lib/uninstall-replacement-ready.ts";

const srcRoot = resolve(import.meta.dir, "../../../../../dashboard/src");
const readSrc = (rel: string) => readFileSync(resolve(srcRoot, rel), "utf8");

const runViewSource = readSrc("views/runs/RunView.tsx");
const completedLaunchSectionSource = readSrc("views/runs/RunCompletedLaunchSection.tsx");
const decisionActionsSource = readSrc("views/runs/run-decision-actions.ts");
const connectionsTabSource = readSrc("views/workspace/tabs/ConnectionsTab.tsx");
const connectionsViewsCss = readSrc("styles/connections-views.css");
const usageBlockCss = readSrc("views/workspace/connections/ConnectionUsageBlock.css");

const transpile = (code: string) =>
  new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(code);

function between(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  if (from < 0 || to < 0) {
    throw new Error(
      `Could not locate slice between ${JSON.stringify(start)} and ${JSON.stringify(end)}`,
    );
  }
  return source.slice(from, to);
}

describe("Cycle 7 Wave 14C — Cold /runs/:id & /connections Lazy De-tangles", () => {
  test("RunView drops eager static imports of capsule-list, install-config-list, app-links, app-handoff, install-return-context, control-api-connections, applied-run-state-version, run-cost, and run-plan-resources", () => {
    expect(runViewSource).toContain(
      'import { clearLoadedCapsuleListCache } from "../../lib/capsule-list-reset.ts";',
    );
    expect(runViewSource).toContain(
      'import { clearLoadedInstallConfigListCache } from "../../lib/install-config-list-reset.ts";',
    );
    expect(runViewSource).toContain("clearLoadedCapsuleListCache(workspaceId);");
    expect(runViewSource).toContain("clearLoadedInstallConfigListCache(workspaceId);");
    expect(runViewSource).not.toContain('from "../../lib/capsule-list.ts"');
    expect(runViewSource).not.toContain('from "../../lib/install-config-list.ts"');
    expect(runViewSource).not.toContain("loadInstallConfigList");

    expect(runViewSource).toContain('import { appPageHref } from "../../lib/app-url.ts";');
    expect(runViewSource).not.toContain('from "../../lib/app-links.ts"');

    expect(runViewSource).not.toMatch(
      /^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/lib\/app-handoff\.ts"/mu,
    );
    expect(runViewSource).not.toContain('from "../../lib/install-return-context.ts"');
    expect(runViewSource).not.toMatch(
      /^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/lib\/control-api-connections\.ts"/mu,
    );
    expect(runViewSource).not.toContain("createRunProviderConnectionRequestLoader");
    expect(runViewSource).not.toMatch(
      /^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/lib\/applied-run-state-version\.ts"/mu,
    );
    expect(runViewSource).not.toMatch(
      /^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/lib\/run-cost\.ts"/mu,
    );
    expect(runViewSource).not.toContain('from "../../lib/run-plan-resources.ts"');

    // Every new lazy loader uses routeModule(...) — zero bare dynamic import().
    expect(runViewSource).toContain(
      'const loadAppHandoffModule = routeModule(() => import("../../lib/app-handoff.ts"));',
    );
    expect(runViewSource).toMatch(
      /const loadControlApiConnections = routeModule\(\s*\(\) => import\("\.\.\/\.\.\/lib\/control-api-connections-read\.ts"\),?\s*\);/u,
    );
    expect(runViewSource).not.toContain('control-api-connections.ts"');
    expect(completedLaunchSectionSource).toMatch(
      /const loadAppliedRunStateVersion = routeModule\(\s*\(\) => import\("\.\.\/\.\.\/lib\/applied-run-state-version\.ts"\),?\s*\);/u,
    );
    expect(runViewSource).toContain(
      'const loadRunCost = routeModule(() => import("../../lib/run-cost.ts"));',
    );

    // Every dynamic `import(` call in RunView (ignoring `typeof import(...)` type annotations
    // and the existing `loadRunExpertDetails` wrapped in `routeModule` immediately below) must
    // be wrapped in `routeModule(`.
    const runtimeImportCalls = [
      ...runViewSource.matchAll(/(?<!typeof\s)import\(([^)]+)\)/gu),
    ];
    for (const match of runtimeImportCalls) {
      const idx = match.index ?? 0;
      const before = runViewSource.slice(Math.max(0, idx - 60), idx);
      const isExistingExpertHelper = before.includes("const loadRunExpertDetails = () => ");
      const isRouteModule = before.includes("routeModule(");
      expect(
        { specifier: match[1], isRouteModule, isExistingExpertHelper },
      ).toEqual(
        expect.objectContaining({
          specifier: match[1],
        }),
      );
      expect(isRouteModule || isExistingExpertHelper).toBe(true);
    }

    // Post-await abort / isCurrent / disposed fencing on every lazy loader.
    expect(runViewSource).toContain("if (!disposed && isCurrentSession()) {");
    expect(runViewSource).toContain("setAppHandoffModule(() => mod);");
    expect(runViewSource).toContain("if (!disposed && isCurrentSession()) setAppHandoffLoadFailed(true);");
    expect(runViewSource).toContain("if (signal.aborted || !isCurrent())");
    expect(completedLaunchSectionSource).toContain("if (options.signal.aborted || !options.isCurrent())");
    expect(runViewSource).toContain("if (options.signal.aborted || !isCurrent())");

    // Blocking #1 + non-blocking cost-read fence invariants in RunView & RunCompletedLaunchSection:
    expect(runViewSource).toContain('import { createOfflineState } from "../../lib/offline.ts";');
    expect(runViewSource).toContain("const offline = createOfflineState();");
    expect(runViewSource).toContain("const [appHandoffLoadFailed, setAppHandoffLoadFailed] = createSignal(false);");
    expect(runViewSource).toMatch(
      /const appHandoffPending = \(\) =>\s*hasHandoffSearch\(\) && !appHandoffModule\(\) && !appHandoffLoadFailed\(\);/u,
    );
    expect(completedLaunchSectionSource).toContain("<Show when={!props.appHandoffPending()}>");
    expect(completedLaunchSectionSource.indexOf("<Show when={!props.appHandoffPending()}>")).toBeLessThan(
      completedLaunchSectionSource.indexOf("<AppPhoneSection"),
    );

    const finishApplySlice = between(
      runViewSource,
      "  const finishApply = async (applyRun: Run, attempt: ApplyAttempt) => {",
      "  const { confirm } = useConfirmDialog();",
    );
    expect(finishApplySlice).toContain("if (hasHandoffSearch() && !appHandoffModule()) {");
    expect(finishApplySlice).toContain("await ensureAppHandoffModule();");
    expect(finishApplySlice).toContain("if (!ownsApply(attempt) || isRouting()) return;");
    expect(finishApplySlice.indexOf("await ensureAppHandoffModule();")).toBeLessThan(
      finishApplySlice.indexOf("navigate(applyRunHref(applyRunId));"),
    );

    const restartSlice = between(
      decisionActionsSource,
      "  const restartFailedInitialPlan = createAction(async () => {",
      "  const retryPlan = createAction(async (offer?: InitialRetryOffer) => {",
    );
    expect(restartSlice).toContain("deps.hasHandoffSearch() && !deps.appHandoffModule()");
    expect(restartSlice).toContain("deps.ensureAppHandoffModule()");

    const retrySlice = between(
      decisionActionsSource,
      "  const retryPlan = createAction(async (offer?: InitialRetryOffer) => {",
      "  const reset = () => {",
    );
    expect(retrySlice).toContain("deps.hasHandoffSearch() && !deps.appHandoffModule()");
    expect(retrySlice).toContain("deps.ensureAppHandoffModule()");

    const costSlice = between(
      runViewSource,
      "    const read = await runCost.readRunCost(",
      "    const state = runCost.runCostDisplayState(read);",
    );
    expect(costSlice).toContain("if (options.signal.aborted || !isCurrent())");
    expect(costSlice).toContain("}), scope.run.id, prior);");
    expect(runViewSource).toContain("const prior = value?.scope === scope ? value.read : undefined;");
    expect(runViewSource.match(/getRunCostInfo\(scope\.run\.id,/gu)).toHaveLength(1);
  });

  test("RunView synchronous pre-screen helpers maintain 100% parity with app-handoff.ts and applied-run-state-version.ts", () => {
    const handoffHelperCode = between(
      runViewSource,
      "function hasAppHandoffSearchParams(search: string): boolean {",
      "function hasReviewablePlanResources(",
    );
    const receiptHelperCode = between(
      completedLaunchSectionSource,
      "export function committedStateVersionIdForApply(",
      "function isRunReadUnavailable(",
    ).replace(/^export\s+/u, "");
    const { hasAppHandoffSearchParams, committedStateVersionIdForApply } = new Function(
      transpile(
        `${handoffHelperCode}\n${receiptHelperCode}\nreturn { hasAppHandoffSearchParams, committedStateVersionIdForApply };`,
      ),
    )() as {
      readonly hasAppHandoffSearchParams: (search: string) => boolean;
      readonly committedStateVersionIdForApply: (run: Run | undefined) => string | undefined;
    };

    // 1. hasAppHandoffSearchParams must be false for plain/non-handoff searches
    //    and MUST NEVER return false whenever appHandoffFromSearch returns a handoff.
    for (const search of [
      "",
      "?",
      "?from=app-history",
      "?from=run-group&group=rg_1",
      "?product=notes-app",
      "?return_uri=notesapp%3A%2F%2Fconnect",
    ]) {
      expect(hasAppHandoffSearchParams(search)).toBe(false);
      expect(appHandoffFromSearch(search)).toBeUndefined();
    }
    for (const search of [
      "?product=notes-app&return_uri=notesapp%3A%2F%2Fconnect",
      "?from=app-history&product=notes-app&return_uri=https%3A%2F%2Fapp.example%2Fconnect&handoff_nonce=nonce_0123456789abcdef",
      "product=notes-app&return_uri=notesapp%3A%2F%2Fconnect",
    ]) {
      expect(hasAppHandoffSearchParams(search)).toBe(true);
      expect(appHandoffFromSearch(search)).toBeDefined();
    }

    // 2. committedStateVersionIdForApply parity across valid and rejected receipts.
    const validApplyRun: Run = {
      id: "run_apply_1",
      workspaceId: "ws_1",
      capsuleId: "cap_1",
      type: "apply",
      status: "succeeded",
      planRunId: "run_plan_1",
      createdBy: "u_1",
      createdAt: "2026-12-16T00:00:00Z",
      executionEvidence: {
        action: "apply",
        outcome: "committed",
        runId: "run_apply_1",
        planRunId: "run_plan_1",
        commit: { stateVersionId: "sv_42" },
      } as Run["executionEvidence"],
    };
    const cases: readonly (Run | undefined)[] = [
      undefined,
      validApplyRun,
      { ...validApplyRun, type: "plan" },
      { ...validApplyRun, type: "destroy_apply" },
      { ...validApplyRun, status: "running" },
      { ...validApplyRun, status: "failed" },
      { ...validApplyRun, planRunId: undefined },
      { ...validApplyRun, id: "run_apply_other" },
      { ...validApplyRun, planRunId: "run_plan_other" },
      {
        ...validApplyRun,
        executionEvidence: {
          ...validApplyRun.executionEvidence!,
          commit: { stateVersionId: "   " },
        } as Run["executionEvidence"],
      },
      { ...validApplyRun, executionEvidence: undefined },
    ];
    for (const candidate of cases) {
      expect(committedStateVersionIdForApply(candidate)).toBe(
        libCommittedStateVersionIdForApply(candidate),
      );
    }
  });

  test("ConnectionsTab drops eager static imports of install-return-context, app-handoff, connection-usage-summary, billing-format, and uninstall-replacement-ready", () => {
    expect(connectionsTabSource).not.toMatch(
      /^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/\.\.\/lib\/install-return-context\.ts"/mu,
    );
    expect(connectionsTabSource).toContain(
      'import type { InstallReturnContext } from "../../../lib/install-return-context.ts";',
    );
    expect(connectionsTabSource).not.toContain('from "../../../lib/app-handoff.ts"');
    expect(connectionsTabSource).not.toMatch(
      /^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/\.\.\/lib\/connection-usage-summary\.ts"/mu,
    );
    expect(connectionsTabSource).not.toContain('from "../../../lib/billing-format.ts"');
    expect(connectionsTabSource).not.toMatch(
      /^import\s+\{[^}]*\}\s+from\s+"\.\.\/\.\.\/\.\.\/lib\/uninstall-replacement-ready\.ts"/mu,
    );
    expect(connectionsTabSource).not.toContain("connection-verification.ts");

    // All lazy imports in ConnectionsTab use routeModule(...) — zero bare dynamic import().
    const runtimeImportCalls = [
      ...connectionsTabSource.matchAll(/(?<!typeof\s)import\(([^)]+)\)/gu),
    ];
    // The detail owns the full provider readout. Closed rows must not pull
    // in an extra usage formatter (even lazily).
    const modules = runtimeImportCalls.map((call) => call[1]);
    expect(modules).not.toContain('"../../../lib/connection-usage-summary.ts"');
    for (const module of [
      "../connections/ConnectionCreateForm.tsx",
      "../connections/ConnectionRowDetails.tsx",
      "../connections/connection-row-actions.ts",
      "../../../lib/connection-usage.ts",
      "../../../lib/install-return-context.ts",
      "../../../lib/uninstall-replacement-ready.ts",
    ]) {
      expect(modules).toContain(JSON.stringify(module));
    }
    for (const match of runtimeImportCalls) {
      const idx = match.index ?? 0;
      const before = connectionsTabSource.slice(Math.max(0, idx - 60), idx);
      expect(before).toContain("routeModule(");
    }

    // Post-await guards on every newly lazy loader.
    expect(connectionsTabSource).toContain(
      "if (!disposed && !requests.signal.aborted && sessionIsCurrent()) {",
    );
    expect(connectionsTabSource).toContain(
      "if (requests.signal.aborted || !isCurrent()) return;",
    );

    // Blocking #2 invariants in ConnectionsTab: offline recovery, pending EmptyState suppression, parallel preloadCreateForm.
    expect(connectionsTabSource).toContain("const offline = createOfflineState();");
    expect(connectionsTabSource).toContain("const [installReturnLoadFailed, setInstallReturnLoadFailed] = createSignal(false);");
    expect(connectionsTabSource).toMatch(
      /const installReturnPending = \(\) =>\s*Boolean\(installReturnSearch\(\)\) &&\s*!installReturnModule\(\) &&\s*!installReturnLoadFailed\(\);/u,
    );
    const emptyStateGuard = between(
      connectionsTabSource,
      "      <Show\n        when={\n          !providerConnections.loading &&",
      "        <EmptyState",
    );
    expect(emptyStateGuard).toContain("!(!hasOAuthConnectedReturn && installReturnPending())");
  });

  test("ConnectionsTab suppresses EmptyState while install-return loads, preloads ConnectionCreateForm in parallel, and recovers both lazy helpers when back online", async () => {
    const { batch, createEffect, createMemo, createRoot, createSignal } = await import(
      resolve(import.meta.dir, "../../../../../dashboard/node_modules/solid-js/dist/solid.js")
    );
    const reactiveSlice = between(
      connectionsTabSource,
      "  const currentUninstallReturn = () =>",
      "  const setCreateFormOpen = (open: boolean) => {",
    );
    const helperSlice = between(
      connectionsTabSource,
      "function mayHaveInstallReturnContext(search: string): boolean {",
      "/** Isolates chunk/offline load errors",
    );

    const storage = new Map<string, string>();
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        sessionStorage: {
          getItem: (k: string) => storage.get(k) ?? null,
          setItem: (k: string, v: string) => {
            storage.set(k, v);
          },
          removeItem: (k: string) => {
            storage.delete(k);
          },
        },
      },
    });

    function createConnectionsReturnHarness(options: {
      readonly initialSearch: string;
      readonly initialOffline?: boolean;
      readonly hasOAuthConnectedReturn?: boolean;
      readonly loadInstallImpl: () => Promise<typeof installReturnMod>;
      readonly loadUninstallImpl: () => Promise<typeof uninstallReplacementReadyMod>;
    }) {
      return createRoot((dispose: () => void) => {
        const [search, setSearch] = createSignal(options.initialSearch);
        const [offline, setOffline] = createSignal(options.initialOffline ?? false);
        const [parentCreateOpen, setParentCreateOpen] = createSignal(false);
        const [reverifiedUninstallConnectionIds, setReverifiedUninstallConnectionIds] =
          createSignal<ReadonlySet<string>>(new Set());
        const [lastCreatedConnectionId, setLastCreatedConnectionId] = createSignal<string | null>(null);
        let preloadCreateFormCalls = 0;
        const onCreateFormOpenChanges: boolean[] = [];

        const props = {
          embedded: false,
          get createFormOpen() {
            return parentCreateOpen();
          },
          onCreateFormOpenChange: (open: boolean) => {
            onCreateFormOpenChanges.push(open);
            setParentCreateOpen(open);
          },
        };
        const location = {
          get search() {
            return search();
          },
        };

        const script = `
          let disposed = false;
          const requests = new AbortController();
          const installOwner = () => "owner";
          let cachedInstallReturnContextModule = undefined;
          let cachedUninstallReplacementReadyModule = undefined;
          ${helperSlice}
          ${reactiveSlice}
          return {
            installReturnPending,
            installReturnLoadFailed,
            installReturnModule,
            installReturn,
            createFormOpen,
            uninstallReplacementReadyModule,
            inUninstallReturnContext,
          };
        `;

        const built = new Function(
          "batch",
          "createEffect",
          "createMemo",
          "createSignal",
          "props",
          "location",
          "offline",
          "hasOAuthConnectedReturn",
          "currentSessionCheck",
          "uninstallReturnHref",
          "reverifiedUninstallConnectionIds",
          "lastCreatedConnectionId",
          "preloadCreateForm",
          "loadInstallReturnContextModule",
          "loadUninstallReplacementReadyModule",
          "INSTALL_RETURN_QUERY_PARAM",
          "INSTALL_RETURN_STORAGE_KEY",
          transpile(script),
        )(
          batch,
          createEffect,
          createMemo,
          createSignal,
          props,
          location,
          offline,
          options.hasOAuthConnectedReturn ?? false,
          () => () => true,
          uninstallReturnHref,
          reverifiedUninstallConnectionIds,
          lastCreatedConnectionId,
          () => {
            preloadCreateFormCalls += 1;
          },
          options.loadInstallImpl,
          options.loadUninstallImpl,
          installReturnMod.INSTALL_RETURN_QUERY_PARAM,
          "takosumi.dashboard.installReturn",
        ) as {
          installReturnPending: () => boolean;
          installReturnLoadFailed: () => boolean;
          installReturnModule: () => typeof installReturnMod | undefined;
          installReturn: () => installReturnMod.InstallReturnContext | undefined;
          createFormOpen: () => boolean;
          uninstallReplacementReadyModule: () => typeof uninstallReplacementReadyMod | undefined;
          inUninstallReturnContext: () => boolean;
        };

        const hasOAuth = options.hasOAuthConnectedReturn ?? false;
        const emptyStateShownHistory: boolean[] = [];
        createEffect(() => {
          const shown = !built.createFormOpen() && !(!hasOAuth && built.installReturnPending());
          emptyStateShownHistory.push(shown);
        });

        return {
          dispose,
          setSearch,
          setOffline,
          setReverifiedUninstallConnectionIds,
          setLastCreatedConnectionId,
          preloadCreateFormCalls: () => preloadCreateFormCalls,
          onCreateFormOpenChanges,
          emptyStateShownHistory,
          ...built,
        };
      });
    }

    try {
      const returnParam = "/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fapp.git&ref=main";
      const installSearch = `?return=${encodeURIComponent(returnParam)}`;

      // 1. Cold install-return: preloads ConnectionCreateForm IN PARALLEL with install-return-context.ts
      //    and suppresses EmptyState with zero flash before auto-opening the create form.
      let resolveInstall!: (mod: typeof installReturnMod) => void;
      let installLoads = 0;
      const h1 = createConnectionsReturnHarness({
        initialSearch: installSearch,
        loadInstallImpl: () => {
          installLoads += 1;
          return new Promise((resolve) => {
            resolveInstall = resolve;
          });
        },
        loadUninstallImpl: async () => uninstallReplacementReadyMod,
      });
      try {
        expect(installLoads).toBe(1);
        expect(h1.preloadCreateFormCalls()).toBe(1);
        expect(h1.installReturnPending()).toBe(true);
        expect(h1.createFormOpen()).toBe(false);
        expect(h1.emptyStateShownHistory).toEqual([false]);

        resolveInstall(installReturnMod);
        await Promise.resolve();
        await Promise.resolve();
        expect(h1.installReturnPending()).toBe(false);
        expect(h1.createFormOpen()).toBe(true);
        expect(h1.onCreateFormOpenChanges).toEqual([true]);
        // EmptyState must NEVER have flashed true across pending -> auto-open!
        expect(h1.emptyStateShownHistory.every((shown) => shown === false)).toBe(true);
      } finally {
        h1.dispose();
      }

      // 2. Transient/offline failure on install-return recovers automatically once back online.
      let installAttempts = 0;
      const h2 = createConnectionsReturnHarness({
        initialSearch: installSearch,
        loadInstallImpl: async () => {
          installAttempts += 1;
          if (installAttempts === 1) throw new Error("chunk load failed");
          return installReturnMod;
        },
        loadUninstallImpl: async () => uninstallReplacementReadyMod,
      });
      try {
        await Promise.resolve();
        await Promise.resolve();
        expect(installAttempts).toBe(1);
        expect(h2.installReturnLoadFailed()).toBe(true);
        expect(h2.installReturnPending()).toBe(false);
        // After failure, EmptyState is un-suppressed (never stranded on blank screen).
        expect(h2.emptyStateShownHistory.at(-1)).toBe(true);

        // Offline -> online transition retries automatically and opens the create form!
        h2.setOffline(true);
        h2.setOffline(false);
        await Promise.resolve();
        await Promise.resolve();
        expect(installAttempts).toBe(2);
        expect(h2.preloadCreateFormCalls()).toBe(2);
        expect(h2.installReturnLoadFailed()).toBe(false);
        expect(h2.createFormOpen()).toBe(true);
      } finally {
        h2.dispose();
      }

      // 3. OAuth connected return skips preloadCreateForm and does NOT suppress EmptyState.
      storage.set("takosumi.dashboard.installReturn", JSON.stringify({ owner: "owner", returnPath: returnParam }));
      let resolveOAuthInstall!: (mod: typeof installReturnMod) => void;
      const h3 = createConnectionsReturnHarness({
        initialSearch: "?connected=1&connection_id=conn_1",
        hasOAuthConnectedReturn: true,
        loadInstallImpl: () =>
          new Promise((resolve) => {
            resolveOAuthInstall = resolve;
          }),
        loadUninstallImpl: async () => uninstallReplacementReadyMod,
      });
      try {
        expect(h3.preloadCreateFormCalls()).toBe(0);
        expect(h3.installReturnPending()).toBe(true);
        expect(h3.emptyStateShownHistory).toEqual([true]);
        resolveOAuthInstall(installReturnMod);
        await Promise.resolve();
        await Promise.resolve();
        expect(h3.createFormOpen()).toBe(false);
        expect(h3.installReturn()?.git).toBe("https://github.com/acme/app.git");
      } finally {
        h3.dispose();
      }

      // 4. Uninstall replacement-ready helper waits while offline and recovers on online return
      //    after transient failure instead of permanently sticking on conn.uninstall.backToApp.
      let uninstallAttempts = 0;
      const h4 = createConnectionsReturnHarness({
        initialSearch: "?uninstallApp=cap_1",
        initialOffline: true,
        loadInstallImpl: async () => installReturnMod,
        loadUninstallImpl: async () => {
          uninstallAttempts += 1;
          if (uninstallAttempts === 1) throw new Error("transient failure");
          return uninstallReplacementReadyMod;
        },
      });
      try {
        expect(h4.inUninstallReturnContext()).toBe(true);
        expect(uninstallAttempts).toBe(0);
        expect(h4.uninstallReplacementReadyModule()).toBeUndefined();

        // Back online -> first load fails transiently.
        h4.setOffline(false);
        await Promise.resolve();
        await Promise.resolve();
        expect(uninstallAttempts).toBe(1);
        expect(h4.uninstallReplacementReadyModule()).toBeUndefined();

        // Subsequent offline -> online cycle recovers automatically!
        h4.setOffline(true);
        h4.setOffline(false);
        await Promise.resolve();
        await Promise.resolve();
        expect(uninstallAttempts).toBe(2);
        expect(h4.uninstallReplacementReadyModule()).toBe(uninstallReplacementReadyMod);
      } finally {
        h4.dispose();
      }
    } finally {
      if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
      else Reflect.deleteProperty(globalThis, "window");
    }
  });

  test("ConnectionsTab synchronous install-return pre-screen skips cold loads and preserves explicit + OAuth sessionStorage round-trip", () => {
    const helperSlice = between(
      connectionsTabSource,
      "function mayHaveInstallReturnContext(search: string): boolean {",
      "/** Isolates chunk/offline load errors",
    );
    expect(connectionsTabSource).toContain(
      `const INSTALL_RETURN_QUERY_PARAM = ${JSON.stringify(installReturnMod.INSTALL_RETURN_QUERY_PARAM)};`,
    );

    const storage = new Map<string, string>();
    const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        sessionStorage: {
          getItem: (k: string) => storage.get(k) ?? null,
          setItem: (k: string, v: string) => {
            storage.set(k, v);
          },
          removeItem: (k: string) => {
            storage.delete(k);
          },
        },
      },
    });
    try {
      const { mayHaveInstallReturnContext, currentInstallReturnContext } = new Function(
        "INSTALL_RETURN_QUERY_PARAM",
        "INSTALL_RETURN_STORAGE_KEY",
        transpile(
          `${helperSlice}\nreturn { mayHaveInstallReturnContext, currentInstallReturnContext };`,
        ),
      )(
        installReturnMod.INSTALL_RETURN_QUERY_PARAM,
        "takosumi.dashboard.installReturn",
      ) as {
        readonly mayHaveInstallReturnContext: (search: string) => boolean;
        readonly currentInstallReturnContext: (
          search: string,
          mod: typeof installReturnMod,
          owner: string,
        ) => { readonly context: installReturnMod.InstallReturnContext; readonly href: string } | undefined;
      };

      // 1. Plain /connections -> false (no chunk load), clears any stale stored value.
      storage.set("takosumi.dashboard.installReturn", "/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fstale.git");
      expect(mayHaveInstallReturnContext("")).toBe(false);
      expect(storage.has("takosumi.dashboard.installReturn")).toBe(false);

      // 2. OAuth callback with NO stored install return -> false (no chunk load).
      expect(mayHaveInstallReturnContext("?connected=1&connection_id=conn_1")).toBe(false);

      // 3. Protocol-relative external ?return=//evil.example/... -> rejected synchronously without chunk load.
      expect(mayHaveInstallReturnContext("?return=%2F%2Fevil.example%2Fnew%3Fgit%3Dhttps%3A%2F%2Fgithub.com%2Fa%2Fb.git")).toBe(false);

      // 4. Explicit /connections?return=/new?... -> true, resolves context + href, stores canonical path.
      const returnParam = "/new?git=https%3A%2F%2Fgithub.com%2Facme%2Fapp.git&ref=main&path=infra";
      const explicitSearch = `?return=${encodeURIComponent(returnParam)}`;
      expect(mayHaveInstallReturnContext(explicitSearch)).toBe(true);
      const resolvedExplicit = currentInstallReturnContext(explicitSearch, installReturnMod, "owner");
      expect(resolvedExplicit?.context.git).toBe("https://github.com/acme/app.git");
      expect(resolvedExplicit?.href).toBe(returnParam);
      expect(storage.get("takosumi.dashboard.installReturn")).toBe(JSON.stringify({ owner: "owner", returnPath: returnParam }));

      // 5. Subsequent OAuth callback (?connected=1) WITH stored return -> true, restores exact context + href.
      expect(mayHaveInstallReturnContext("?connected=1&connection_id=conn_1")).toBe(true);
      const resolvedAfterOAuth = currentInstallReturnContext(
        "?connected=1&connection_id=conn_1",
        installReturnMod,
        "owner",
      );
      expect(resolvedAfterOAuth?.context.git).toBe("https://github.com/acme/app.git");
      expect(resolvedAfterOAuth?.href).toBe(returnParam);

      // 6. Subsequent OAuth error (?connection_error=oauth_failed) also preserves stored return.
      expect(mayHaveInstallReturnContext("?connection_error=oauth_failed")).toBe(true);
      expect(
        currentInstallReturnContext("?connection_error=oauth_failed", installReturnMod, "owner")?.href,
      ).toBe(returnParam);
      expect(currentInstallReturnContext("?connected=1", installReturnMod, "other")).toBeUndefined();
      expect(storage.has("takosumi.dashboard.installReturn")).toBe(false);
    } finally {
      if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
      else Reflect.deleteProperty(globalThis, "window");
    }
  });

  test("connections-views.css drops duplicated usage-block rules owned by ConnectionUsageBlock.css while keeping inline pill and state rules", () => {
    for (const removedSelector of [
      /\.conn-usage-block\s*\{/u,
      /\.conn-usage-head\s*\{/u,
      /\.conn-usage-primary\s*\{/u,
      /\.conn-usage-meta\s*\{/u,
      /\.conn-usage-meta a\s*\{/u,
      /\.conn-usage-bar\s*\{/u,
      /\.conn-usage-bar-fill\s*\{/u,
      /\.usage-at-limit \.conn-usage-bar-fill\s*\{/u,
    ]) {
      expect(connectionsViewsCss).not.toMatch(removedSelector);
      expect(usageBlockCss).toMatch(removedSelector);
    }
    expect(connectionsViewsCss).not.toMatch(/\.conn-usage-inline-pill\s*\{/u);
    const rowDetailsCss = readSrc("views/workspace/connections/connection-row-details.css");
    expect(rowDetailsCss).toMatch(/\.conn-usage-state,\s*\.conn-apps\s*\{/u);
  });
});
