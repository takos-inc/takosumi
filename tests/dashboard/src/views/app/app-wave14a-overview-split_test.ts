/**
 * Cycle 7 Wave 14A regression tests:
 * 1. `lib/app-page.ts` splits lazy pane formatters into `lib/app-page-details.ts`
 *    with zero re-export from `app-page.ts` and keeps `providerName` + Overview/Home
 *    helpers intact.
 * 2. `AppManagePage.tsx` and `app-management-reads.ts` keep cold healthy
 *    `/apps/:id` Overview free of static imports of `AppManageWorkspace`,
 *    `app-page-details`, `capsule-uninstall`, `uninstall-replacement-ready`,
 *    `connection-verification`, `app-attention-problems`, `run-errors`,
 *    `app-history-return`, `uninstall-review-hold`, and `app-pane-loading`.
 * 3. `needsWorkspaceForView` stays `false` for healthy installed and clean
 *    uninstalled Overviews, and returns `true` for every non-healthy/active state.
 * 4. Zero-dep `app-history-reset.ts` fires `forgetAppHistory` synchronously once
 *    `app-history-return.ts` is loaded.
 * 5. Reactive SolidJS handoff executes queued Overview actions once when
 *    `AppManageWorkspace` mounts, guards `!ownsPage()`, and resets failed
 *    pre-mount workspace boundaries on return to Overview while preserving
 *    already-mounted workspace drafts.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { CapsuleAppView } from "../../../../../dashboard/src/lib/control-api.ts";
import { appPrimaryAllowed } from "../../../../../dashboard/src/lib/app-access.ts";
import { appViewIncomplete } from "../../../../../dashboard/src/lib/app-page.ts";
import { runApplyRequiresRecovery, runMutationOutcomeUnknown } from "../../../../../dashboard/src/lib/run-errors.ts";
import { forgetLoadedAppHistory } from "../../../../../dashboard/src/views/app/app-history-reset.ts";
import {
  readAppHistoryReturn,
  rememberAppHistory,
} from "../../../../../dashboard/src/views/app/app-history-return.ts";

const repoRoot = resolve(import.meta.dir, "../../../../..");
const dashboardSrc = resolve(repoRoot, "dashboard/src");
const read = (rel: string) => readFileSync(resolve(dashboardSrc, rel), "utf8");

type SolidModule = typeof import("solid-js");

async function loadSolid(): Promise<SolidModule> {
  return (await import(
    resolve(repoRoot, "dashboard/node_modules/solid-js/dist/solid.js")
  )) as unknown as SolidModule;
}

/** Extracts static runtime (non-`import type`) module specifiers from TS/TSX source. */
function staticRuntimeImportSpecifiers(source: string): string[] {
  const specs: string[] = [];
  const re = /^\s*import\s+(?!type\b)(?:[\s\S]*?\s+from\s+)?["']([^"']+)["'];?/gmu;
  for (const match of source.matchAll(re)) {
    const spec = match[1];
    if (spec) specs.push(spec);
  }
  return specs;
}

describe("Wave 14A: AppManagePage Overview Shell Split & lib/app-page-details.ts Split", () => {
  test("lib/app-page.ts drops pane-only helpers without re-exporting app-page-details.ts and keeps Overview/Home helpers", () => {
    const appPage = read("lib/app-page.ts");
    const appPageDetails = read("lib/app-page-details.ts");

    expect(appPage).not.toMatch(/from\s+["'][^"']*app-page-details/u);
    expect(staticRuntimeImportSpecifiers(appPage).some((spec) => spec.includes("app-page-details"))).toBe(false);
    for (const kept of [
      "export function isSettled(",
      "export function settledValue",
      "export function appState(",
      "export function versionLabel(",
      "export function appStateSentence(",
      "export function appPrimaryActionLabel(",
      "export function openableScreens(",
      "export function primaryProblem(",
      "export function appInstalledRef(",
      "export function appVersionChangeBusy(",
      "export function appPrimaryStep(",
      "export function appViewIncomplete(",
      "export function providerName(",
    ]) {
      expect(appPage).toContain(kept);
    }

    for (const moved of [
      "APP_HISTORY_RUN_TYPES",
      "mergeAppHistoryPages",
      "stateVersionLabels",
      "appRunHistory",
      "groupInventoryResources",
      "resourceTypeLabel",
      "recordedInventoryResources",
      "appCostState",
      "providerRowLabels",
      "repositoryLabel",
      "reviewPurposeForRun",
    ]) {
      expect({ moved, inCore: appPage.includes(`export function ${moved}`) || appPage.includes(`export const ${moved}`) }).toEqual({
        moved,
        inCore: false,
      });
      expect({ moved, inDetails: appPageDetails.includes(moved) }).toEqual({
        moved,
        inDetails: true,
      });
    }

    // Lazy pane callers import detail helpers from lib/app-page-details.ts.
    expect(read("views/app/AppCreatedSection.tsx")).toContain('from "../../lib/app-page-details.ts"');
    expect(read("views/app/AppHistorySection.tsx")).toContain('from "../../lib/app-page-details.ts"');
    expect(read("views/app/AppVersionSection.tsx")).toContain('from "../../lib/app-page-details.ts"');
    expect(read("views/app/AppSettingsSection.tsx")).toContain('from "../../lib/app-page-details.ts"');
    expect(read("views/app/app-secondary-actions.ts")).toContain('from "../../lib/app-page-details.ts"');
    expect(read("views/app/app-history-return.ts")).toContain('from "../../lib/app-page-details.ts"');
    expect(read("views/app/AppManageWorkspace.tsx")).toContain('from "../../lib/app-page-details.ts"');
  });

  test("cold Overview shell (AppManagePage.tsx & app-management-reads.ts) has zero static imports of workspace/detail/uninstall/attention/history helpers", () => {
    const page = read("views/app/AppManagePage.tsx");
    const reads = read("views/app/app-management-reads.ts");
    const historyReset = read("views/app/app-history-reset.ts");

    const pageRuntimeImports = staticRuntimeImportSpecifiers(page);
    const readsRuntimeImports = staticRuntimeImportSpecifiers(reads);

    const bannedOnColdOverview = [
      "AppManageWorkspace",
      "app-page-details",
      "capsule-uninstall",
      "uninstall-replacement-ready",
      "connection-verification",
      "app-attention-problems",
      "run-errors",
      "app-history-return",
      "uninstall-review-hold",
      "app-pane-loading",
      "control-api-apps-read",
      "control-api-apps-manage",
      "control-api-runs",
      "control-api-connections",
      "capsule-list-reset",
      "chunk-error",
      "app-links",
    ];
    for (const banned of bannedOnColdOverview) {
      expect({
        banned,
        inPage: pageRuntimeImports.some((spec) => spec.includes(banned)),
      }).toEqual({ banned, inPage: false });
    }
    expect(readsRuntimeImports.some((spec) => spec.includes("app-history-return"))).toBe(false);
    expect(readsRuntimeImports).toContain("./app-history-reset.ts");
    expect(historyReset).not.toMatch(/^\s*import\s/mu);

    // Fix #4: app-access.ts stays free of static run-errors.ts import with 100% logic parity.
    const appAccess = read("lib/app-access.ts");
    expect(staticRuntimeImportSpecifiers(appAccess).some((spec) => spec.includes("run-errors"))).toBe(false);
    const baseView = {
      kind: "takosumi.capsule-app@v1",
      capsuleId: "cap_1",
      workspaceId: "ws_1",
      applied: true,
      state: "needs_attention",
      primaryAction: "retry",
      problems: [],
      screens: [],
      version: {},
      progress: {},
      uninstall: { mode: "scheduled", graceDays: 7, impact: { usedBy: [] } },
    } as unknown as CapsuleAppView;
    for (const errorCode of [
      undefined,
      "apply_failed",
      "plan_failed",
      "apply_output_projection_failed",
      "runner_mutation_indeterminate",
    ]) {
      const latestRun = errorCode ? { id: "r1", type: "apply", status: "failed", errorCode } : undefined;
      const problem = errorCode ? { code: "apply_failed", severity: "error", errorCode } : undefined;
      expect(
        appPrimaryAllowed("owner", { ...baseView, primaryAction: "retry", latestRun } as unknown as CapsuleAppView),
        `retry latestRun=${errorCode}`,
      ).toBe(!runApplyRequiresRecovery(latestRun));
      expect(
        appPrimaryAllowed(
          "owner",
          { ...baseView, primaryAction: "retry", problems: problem ? [problem] : [] } as unknown as CapsuleAppView,
        ),
        `retry problem=${errorCode}`,
      ).toBe(!runApplyRequiresRecovery(problem));
      expect(
        appPrimaryAllowed("owner", { ...baseView, primaryAction: "uninstall_now", latestRun } as unknown as CapsuleAppView),
        `uninstall_now latestRun=${errorCode}`,
      ).toBe(!runMutationOutcomeUnknown(latestRun));
      expect(
        appPrimaryAllowed(
          "owner",
          { ...baseView, primaryAction: "uninstall_now", problems: problem ? [problem] : [] } as unknown as CapsuleAppView,
        ),
        `uninstall_now problem=${errorCode}`,
      ).toBe(!runMutationOutcomeUnknown(problem));
    }

    // AppManageWorkspace is loaded only via lazy(routeModule(...)) with zero bare import().
    expect(page).toContain('const loadWorkspace = routeModule(() => import("./AppManageWorkspace.tsx"), loadManageMessages);');
    expect(page).toContain("const AppManageWorkspace = lazy(loadWorkspace);");
    const runtimeImportCalls = [...page.matchAll(/(?<!typeof )import\(/gu)].length;
    const routeModuleWrapped = [...page.matchAll(/routeModule\(\(\) => import\(/gu)].length;
    expect(runtimeImportCalls).toBe(routeModuleWrapped);

    // Overview keeps LazySectionError clean & separate and mounts AppManageWorkspace under ErrorBoundary+Suspense.
    expect(page).toContain('import LazySectionError from "../../components/LazySectionError.tsx";');
    expect(page).toContain("<ErrorBoundary");
    expect(page).toContain("<Suspense fallback={activeSection() ? sectionLoading(activeSection()) : undefined}>");
  });

  test("app-history-reset.ts synchronously clears remembered history entries once app-history-return.ts is loaded", () => {
    const first = { runs: [{ id: "run_1" }] } as unknown as Parameters<typeof rememberAppHistory>[1]["first"];
    const keyA = rememberAppHistory(null, {
      appId: "cap_reset_a",
      owner: "owner_a",
      runId: "run_1",
      viewTop: 40,
      first,
    });
    const keyB = rememberAppHistory(null, {
      appId: "cap_reset_b",
      owner: "owner_b",
      runId: "run_2",
      viewTop: 80,
      first,
    });
    try {
      expect(readAppHistoryReturn({ takosumiAppHistory: keyA })?.appId).toBe("cap_reset_a");
      expect(readAppHistoryReturn({ takosumiAppHistory: keyB })?.appId).toBe("cap_reset_b");
      forgetLoadedAppHistory("cap_reset_a");
      expect(readAppHistoryReturn({ takosumiAppHistory: keyA })).toBeUndefined();
      expect(readAppHistoryReturn({ takosumiAppHistory: keyB })?.appId).toBe("cap_reset_b");
    } finally {
      forgetLoadedAppHistory("cap_reset_a");
      forgetLoadedAppHistory("cap_reset_b");
    }
  });

  test("needsWorkspaceForView stays false for healthy/clean Overviews and returns true for every active/problematic state", () => {
    const page = read("views/app/AppManagePage.tsx");
    const fnStart = page.indexOf("export function needsWorkspaceForView(");
    const fnEnd = page.indexOf("\n/** True only for a genuine", fnStart);
    expect(fnStart).toBeGreaterThan(0);
    expect(fnEnd).toBeGreaterThan(fnStart);
    const transpiled = new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(
      page.slice(fnStart, fnEnd).replace("export function", "function"),
    );
    const needsWorkspaceForView = new Function(
      "locale",
      "appViewIncomplete",
      `${transpiled}; return needsWorkspaceForView;`,
    )(() => "ja", appViewIncomplete) as (view: CapsuleAppView | undefined, lang?: "ja" | "en") => boolean;

    const healthy: CapsuleAppView = {
      kind: "takosumi.capsule-app@v1",
      capsuleId: "cap_healthy",
      workspaceId: "ws_1",
      applied: true,
      state: "installed",
      primaryAction: "open",
      problems: [],
      screens: [{ interfaceId: "if_1", url: "https://app.example.test", icon: { kind: "glyph", glyph: "A" } }],
      displayName: { ja: "テスト", en: "Test" },
      version: { current: { ref: "main", commit: "a".repeat(40) } },
      progress: {},
      uninstall: { mode: "scheduled", graceDays: 7, impact: { usedBy: [] } },
    } as unknown as CapsuleAppView;

    // Healthy installed & clean uninstalled Overviews stay off AppManageWorkspace.
    expect(needsWorkspaceForView(undefined)).toBe(false);
    expect(needsWorkspaceForView(healthy)).toBe(false);
    expect(needsWorkspaceForView({ ...healthy, version: { ...healthy.version, updateAvailable: true, stale: true } })).toBe(false);
    expect(needsWorkspaceForView({ ...healthy, primaryAction: "view_resources" })).toBe(false);
    expect(needsWorkspaceForView({ ...healthy, primaryAction: "none", incomplete: ["screens"] })).toBe(false);
    expect(needsWorkspaceForView({ ...healthy, incomplete: ["display"] }, "ja")).toBe(false);
    expect(
      needsWorkspaceForView({
        ...healthy,
        applied: false,
        state: "uninstalled",
        primaryAction: "reinstall",
        screens: [],
      }),
    ).toBe(false);

    // Every non-healthy or active state activates AppManageWorkspace.
    for (const state of [
      "installing",
      "updating",
      "uninstalling",
      "uninstall_scheduled",
      "needs_attention",
      "stopped",
    ] as const) {
      expect(needsWorkspaceForView({ ...healthy, state }), state).toBe(true);
    }
    expect(needsWorkspaceForView({ ...healthy, applied: false })).toBe(true);
    expect(
      needsWorkspaceForView({
        ...healthy,
        problems: [{ code: "drift_detected", severity: "warning" }],
      }),
    ).toBe(true);
    expect(
      needsWorkspaceForView({
        ...healthy,
        uninstall: { ...healthy.uninstall, scheduled: { id: "u1", phase: "scheduled", cancellable: true } as never },
      }),
    ).toBe(true);
    expect(needsWorkspaceForView({ ...healthy, progress: { review: { runId: "r1", runType: "plan" } } })).toBe(true);
    expect(needsWorkspaceForView({ ...healthy, progress: { run: { id: "r1", type: "apply", status: "running" } as never } })).toBe(true);
    expect(needsWorkspaceForView({ ...healthy, progress: { revisionPreparing: true } })).toBe(true);
    expect(needsWorkspaceForView({ ...healthy, progress: { revisionPlanId: "rp_1" } })).toBe(true);
    expect(needsWorkspaceForView({ ...healthy, progress: { installPlanAwaitingInput: "viewer" } })).toBe(true);
    expect(needsWorkspaceForView({ ...healthy, incomplete: ["screen_problems"] })).toBe(true);
    expect(needsWorkspaceForView({ ...healthy, displayName: undefined, incomplete: ["display"] }, "ja")).toBe(true);
    expect(needsWorkspaceForView({ ...healthy, screens: [], iconUrl: undefined, incomplete: ["display"] }, "ja")).toBe(true);
    expect(
      needsWorkspaceForView({
        ...healthy,
        latestRun: { id: "r_indet", type: "apply", status: "failed", errorCode: "runner_mutation_indeterminate" } as never,
      }),
    ).toBe(true);
    for (const primaryAction of [
      "review",
      "retry",
      "retry_screen",
      "fix_connection",
      "fix_interface_link",
      "continue_install",
      "cancel_uninstall",
      "uninstall_now",
    ] as const) {
      expect(needsWorkspaceForView({ ...healthy, primaryAction }), primaryAction).toBe(true);
    }
  });

  test("Fix #1 & #5: AppManagePage validates queued Overview actions against live app/session/ownsPage and avoids Update button flicker during cold Uninstall load", async () => {
    const page = read("views/app/AppManagePage.tsx");
    expect(page).toContain('import { currentSessionCheck } from "../account/lib/session.ts";');
    expect(page).toContain("const sessionIsCurrent = currentSessionCheck();");
    expect(page).toContain("if (!ownsPage() || !pending.sessionIsCurrent() || !current) return;");
    expect(page).toContain("if (!canShowUninstallAction(current)) return;");
    expect(page).toContain("if (!updateAvailable(current)) return;");
    expect(page).toContain("if (current.capsuleId !== pending.view.capsuleId || current.primaryAction !== pending.view.primaryAction)");
    expect(page).toContain("ws.runPrimary(current);");
    expect(page).not.toContain("ws.runPrimary(pending.view);");

    // Non-blocking Fix #5: reviewBusy narrows pendingAction to update|primary and Update button disables on uninstallActionBusy.
    expect(page).toContain('pendingAction()?.kind === "update" ||');
    expect(page).toContain('pendingAction()?.kind === "primary"');
    expect(page).toContain('disabled={(reviewBusy() && !startingIn("version")) || uninstallActionBusy()}');

    const solid = await loadSolid();
    type MinimalView = {
      readonly capsuleId: string;
      readonly state: "installed" | "updating" | "uninstalling" | "uninstall_scheduled" | "uninstalled" | "needs_attention";
      readonly primaryAction: string;
      readonly uninstall: { readonly scheduled?: unknown };
      readonly updateAvailable: boolean;
      readonly latestRunId?: string;
    };
    type Action =
      | { readonly kind: "primary"; readonly view: MinimalView; readonly sessionIsCurrent: () => boolean }
      | { readonly kind: "update"; readonly sessionIsCurrent: () => boolean }
      | { readonly kind: "confirm_uninstall"; readonly sessionIsCurrent: () => boolean };

    const calls: Array<{ readonly kind: string; readonly view?: MinimalView }> = [];
    let owns = true;
    let sessionAlive = true;

    const harness = solid.createRoot((dispose) => {
      const [app, setApp] = solid.createSignal<MinimalView | undefined>({
        capsuleId: "cap_1",
        state: "installed",
        primaryAction: "retry",
        uninstall: {},
        updateAvailable: true,
        latestRunId: "run_old",
      });
      const [isOwner, setIsOwner] = solid.createSignal(true);
      const [workspace, setWorkspace] = solid.createSignal<
        | {
            readonly confirmAndUninstall: () => void;
            readonly startUpdate: () => void;
            readonly runPrimary: (view: MinimalView) => void;
          }
        | undefined
      >(undefined);
      const [pendingAction, setPendingAction] = solid.createSignal<Action | undefined>(undefined);

      const canShowUninstallAction = (current: MinimalView) =>
        current.state !== "uninstalled" &&
        isOwner() &&
        !current.uninstall.scheduled &&
        current.state !== "uninstalling" &&
        current.state !== "uninstall_scheduled";
      const updateAvailable = (current: MinimalView) =>
        current.state === "installed" && current.updateAvailable;
      const reviewBusy = () =>
        pendingAction()?.kind === "update" || pendingAction()?.kind === "primary";
      const uninstallActionBusy = () => pendingAction()?.kind === "confirm_uninstall";

      solid.createEffect(() => {
        const ws = workspace();
        const pending = pendingAction();
        if (!ws || !pending) return;
        setPendingAction(undefined);
        solid.untrack(() => {
          const current = app();
          if (!owns || !pending.sessionIsCurrent() || !current) return;
          if (pending.kind === "confirm_uninstall") {
            if (!canShowUninstallAction(current)) return;
            ws.confirmAndUninstall();
          } else if (pending.kind === "update") {
            if (!updateAvailable(current)) return;
            ws.startUpdate();
          } else if (pending.kind === "primary") {
            if (current.capsuleId !== pending.view.capsuleId || current.primaryAction !== pending.view.primaryAction) {
              return;
            }
            ws.runPrimary(current);
          }
        });
      });

      return {
        app,
        setApp,
        setIsOwner,
        setWorkspace,
        pendingAction,
        setPendingAction,
        reviewBusy,
        uninstallActionBusy,
        dispose,
      };
    });

    const fakeWs = {
      confirmAndUninstall: () => calls.push({ kind: "confirm_uninstall" }),
      startUpdate: () => calls.push({ kind: "update" }),
      runPrimary: (view: MinimalView) => calls.push({ kind: "primary", view }),
    };

    try {
      // Fix #5 check: while confirm_uninstall is queued, reviewBusy stays false (Update stays mounted) and uninstallActionBusy disables it.
      const checkSession = () => sessionAlive;
      harness.setPendingAction({ kind: "confirm_uninstall", sessionIsCurrent: checkSession });
      expect(harness.reviewBusy()).toBe(false);
      expect(harness.uninstallActionBusy()).toBe(true);

      // 1. Session invalidated before workspace mounts -> queued uninstall is dropped.
      sessionAlive = false;
      harness.setWorkspace(fakeWs);
      expect(calls).toEqual([]);
      expect(harness.pendingAction()).toBeUndefined();

      // 2. Live app transitions to uninstalling / scheduled / non-owner -> confirm_uninstall dropped.
      sessionAlive = true;
      for (const mutate of [
        () => harness.setApp({ ...harness.app()!, state: "uninstalling" }),
        () => harness.setApp({ ...harness.app()!, state: "uninstall_scheduled" }),
        () => harness.setApp({ ...harness.app()!, state: "installed", uninstall: { scheduled: { id: "u1" } } }),
        () => {
          harness.setApp({ ...harness.app()!, state: "installed", uninstall: {} });
          harness.setIsOwner(false);
        },
      ]) {
        harness.setWorkspace(undefined);
        harness.setPendingAction({ kind: "confirm_uninstall", sessionIsCurrent: () => sessionAlive });
        mutate();
        harness.setWorkspace(fakeWs);
        expect(calls).toEqual([]);
      }

      // 3. Eligible confirm_uninstall runs once.
      harness.setIsOwner(true);
      harness.setWorkspace(undefined);
      harness.setPendingAction({ kind: "confirm_uninstall", sessionIsCurrent: () => sessionAlive });
      harness.setWorkspace(fakeWs);
      expect(calls).toEqual([{ kind: "confirm_uninstall" }]);

      // 4. Stale update when updateAvailable flips false before mount -> dropped.
      harness.setWorkspace(undefined);
      harness.setPendingAction({ kind: "update", sessionIsCurrent: () => sessionAlive });
      harness.setApp({ ...harness.app()!, updateAvailable: false });
      harness.setWorkspace(fakeWs);
      expect(calls).toEqual([{ kind: "confirm_uninstall" }]);

      // 5. Primary action changed (retry -> uninstall_now) before mount -> dropped.
      const queuedView = harness.app()!;
      harness.setWorkspace(undefined);
      harness.setPendingAction({ kind: "primary", view: queuedView, sessionIsCurrent: () => sessionAlive });
      harness.setApp({ ...queuedView, primaryAction: "uninstall_now" });
      harness.setWorkspace(fakeWs);
      expect(calls).toEqual([{ kind: "confirm_uninstall" }]);

      // 6. Primary action still matches capsuleId + primaryAction -> runs with LIVE current view, not stale snapshot.
      const staleSnapshot: MinimalView = {
        capsuleId: "cap_1",
        state: "needs_attention",
        primaryAction: "retry",
        uninstall: {},
        updateAvailable: false,
        latestRunId: "run_stale",
      };
      const liveCurrent: MinimalView = { ...staleSnapshot, latestRunId: "run_fresh" };
      harness.setWorkspace(undefined);
      harness.setApp(staleSnapshot);
      harness.setPendingAction({ kind: "primary", view: staleSnapshot, sessionIsCurrent: () => sessionAlive });
      harness.setApp(liveCurrent);
      harness.setWorkspace(fakeWs);
      expect(calls).toEqual([
        { kind: "confirm_uninstall" },
        { kind: "primary", view: liveCurrent },
      ]);

      // 7. Route retired (!ownsPage) -> dropped cleanly.
      owns = false;
      harness.setWorkspace(undefined);
      harness.setApp({ ...liveCurrent, state: "installed", updateAvailable: true });
      harness.setPendingAction({ kind: "update", sessionIsCurrent: () => sessionAlive });
      harness.setWorkspace(fakeWs);
      expect(calls).toHaveLength(2);
    } finally {
      harness.dispose();
    }
  });

  test("Fix #2: uninstallScope effect in AppManageWorkspace uses { defer: true } so initial mount never cancels a queued uninstall handoff", async () => {
    const workspaceSrc = read("views/app/AppManageWorkspace.tsx");
    expect(workspaceSrc).toMatch(
      /createEffect\(\s*on\(\s*uninstallScope,\s*\(\)\s*=>\s*\{[\s\S]*?uninstallEpoch \+= 1;[\s\S]*?dangerBundleRunToken \+= 1;[\s\S]*?\},\s*\{\s*defer:\s*true\s*\}\s*\)\s*\)/u,
    );

    const solid = await loadSolid();
    let resolveDangerBundle!: () => void;
    let dangerExecutions = 0;

    const harness = solid.createRoot((dispose) => {
      const [capsuleId, setCapsuleId] = solid.createSignal("cap_1");
      const [pendingAction, setPendingAction] = solid.createSignal<"confirm_uninstall" | undefined>("confirm_uninstall");
      const [workspace, setWorkspace] = solid.createSignal<{ readonly confirmAndUninstall: () => Promise<void> } | undefined>(
        undefined,
      );
      const [mounted, setMounted] = solid.createSignal(false);

      // Parent handoff effect runs during the same batched flush as workspace mount.
      solid.createEffect(() => {
        const ws = workspace();
        const pending = pendingAction();
        if (!ws || !pending) return;
        setPendingAction(undefined);
        void ws.confirmAndUninstall();
      });

      // Child workspace mount: creates deferred uninstallScope effect and registers onReady synchronously.
      solid.createEffect(() => {
        if (!mounted()) return;
        let uninstallEpoch = 0;
        let dangerBundleRunToken = 0;
        const uninstallScope = solid.createMemo(() => JSON.stringify([capsuleId()]));
        solid.createEffect(
          solid.on(
            uninstallScope,
            () => {
              uninstallEpoch += 1;
              dangerBundleRunToken += 1;
            },
            { defer: true },
          ),
        );
        const confirmAndUninstall = async () => {
          const scope = uninstallScope();
          const epoch = uninstallEpoch;
          const token = ++dangerBundleRunToken;
          await new Promise<void>((resolve) => {
            resolveDangerBundle = resolve;
          });
          if (uninstallScope() === scope && uninstallEpoch === epoch && dangerBundleRunToken === token) {
            dangerExecutions += 1;
          }
        };
        setWorkspace({ confirmAndUninstall });
      });

      return { setCapsuleId, setMounted, setPendingAction, dispose };
    });

    try {
      // Mount workspace in a single batched flush while confirm_uninstall is queued.
      solid.batch(() => {
        harness.setMounted(true);
      });
      expect(typeof resolveDangerBundle).toBe("function");
      resolveDangerBundle();
      await Promise.resolve();
      await Promise.resolve();
      expect(dangerExecutions).toBe(1);

      // Genuine scope change while danger bundle is loading STILL bumps epoch and drops the stale uninstall.
      harness.setPendingAction("confirm_uninstall");
      const staleResolve = resolveDangerBundle;
      harness.setCapsuleId("cap_2");
      staleResolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(dangerExecutions).toBe(1);
    } finally {
      harness.dispose();
    }
  });

  test("Fix #3: clicking a management row or chooser after an offline workspace failure recovers automatically when online", async () => {
    const page = read("views/app/AppManagePage.tsx");
    expect(page).toContain("const [workspaceRetryKey, setWorkspaceRetryKey] = createSignal(1);");
    expect(page).toContain("<Show when={workspaceActivated() ? workspaceRetryKey() : undefined} keyed>");
    expect(page).toContain("section !== undefined &&");
    expect(page).toContain("section !== prev &&");
    expect(page).toContain('typeof navigator === "undefined" || navigator.onLine !== false');

    const solid = await loadSolid();
    let online = false;

    const harness = solid.createRoot((dispose) => {
      const [activeSection, setActiveSection] = solid.createSignal<string | undefined>(undefined);
      const [workspaceActivated, setWorkspaceActivated] = solid.createSignal(false);
      const [workspaceLoadFailed, setWorkspaceLoadFailed] = solid.createSignal(false);
      const [workspaceRetryKey, setWorkspaceRetryKey] = solid.createSignal(1);
      const [workspace, setWorkspace] = solid.createSignal<{ readonly ok: true } | undefined>(undefined);
      const [pendingAction, setPendingAction] = solid.createSignal<string | undefined>(undefined);

      solid.createEffect(() => {
        if (workspaceActivated()) return;
        if (activeSection() !== undefined) setWorkspaceActivated(true);
      });
      solid.createEffect(
        solid.on(activeSection, (section, prev) => {
          if (!workspaceLoadFailed() || workspace()) return;
          if (!section && prev !== undefined && !pendingAction()) {
            setWorkspaceLoadFailed(false);
            setWorkspaceActivated(false);
            return;
          }
          if (section !== undefined && section !== prev && online) {
            setWorkspaceLoadFailed(false);
            setWorkspaceRetryKey((key) => key + 1);
            setWorkspaceActivated(true);
          }
        }),
      );

      return {
        setActiveSection,
        workspaceActivated,
        setWorkspaceActivated,
        workspaceLoadFailed,
        setWorkspaceLoadFailed,
        workspaceRetryKey,
        setWorkspace,
        dispose,
      };
    });

    try {
      // 1. Offline Overview Uninstall fails -> workspaceActivated=true, workspaceLoadFailed=true, activeSection=undefined.
      harness.setWorkspaceActivated(true);
      harness.setWorkspaceLoadFailed(true);
      expect(harness.workspaceRetryKey()).toBe(1);

      // Still offline: clicking #settings does NOT clear the offline error or bump retry key.
      online = false;
      harness.setActiveSection("settings");
      expect(harness.workspaceLoadFailed()).toBe(true);
      expect(harness.workspaceRetryKey()).toBe(1);

      // Reconnected: clicking #history recovers automatically via retry key increment.
      online = true;
      harness.setActiveSection("history");
      expect(harness.workspaceLoadFailed()).toBe(false);
      expect(harness.workspaceActivated()).toBe(true);
      expect(harness.workspaceRetryKey()).toBe(2);

      // 2. Failed offline directly on Overview, then reconnect and click #settings (undefined -> "settings").
      harness.setActiveSection(undefined);
      harness.setWorkspaceActivated(true);
      harness.setWorkspaceLoadFailed(true);
      online = true;
      harness.setActiveSection("settings");
      expect(harness.workspaceLoadFailed()).toBe(false);
      expect(harness.workspaceActivated()).toBe(true);
      expect(harness.workspaceRetryKey()).toBe(3);

      // 3. Failed on #settings, reconnect, click #phone chooser ("settings" -> "phone").
      harness.setWorkspaceLoadFailed(true);
      harness.setActiveSection("phone");
      expect(harness.workspaceLoadFailed()).toBe(false);
      expect(harness.workspaceActivated()).toBe(true);
      expect(harness.workspaceRetryKey()).toBe(4);

      // 4. Returning to Overview after a failed section clears workspaceActivated so next open starts fresh.
      harness.setWorkspaceLoadFailed(true);
      harness.setActiveSection(undefined);
      expect(harness.workspaceLoadFailed()).toBe(false);
      expect(harness.workspaceActivated()).toBe(false);
      expect(harness.workspaceRetryKey()).toBe(4);

      // 5. After workspace mounts, switching sections / returning to Overview NEVER remounts workspace.
      harness.setActiveSection("settings");
      harness.setWorkspace({ ok: true });
      harness.setActiveSection("history");
      harness.setActiveSection(undefined);
      expect(harness.workspaceActivated()).toBe(true);
      expect(harness.workspaceRetryKey()).toBe(4);
    } finally {
      harness.dispose();
    }
  });

  test("built AppManagePage and AppPage chunks (when present) have zero transitive static imports of all 9 deferred chunks", () => {
    const assetsDir = resolve(repoRoot, "dashboard/dist/assets");
    if (!existsSync(assetsDir)) return;
    const files = readdirSync(assetsDir);
    const transpiler = new Bun.Transpiler({ loader: "js" });

    const walkStaticImportGraph = (entry: string): string[] => {
      const visited = new Set<string>();
      const queue = [entry];
      while (queue.length > 0) {
        const current = queue.shift()!;
        if (visited.has(current)) continue;
        visited.add(current);
        const src = readFileSync(resolve(assetsDir, current), "utf8");
        for (const imp of transpiler.scanImports(src)) {
          if (imp.kind === "import-statement" && imp.path.startsWith("./") && imp.path.endsWith(".js")) {
            const target = basename(imp.path);
            if (!visited.has(target)) queue.push(target);
          }
        }
      }
      return [...visited].sort();
    };

    const bannedChunks = [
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

    for (const pattern of [/^AppManagePage-[\w-]+\.js$/u, /^AppPage-[\w-]+\.js$/u]) {
      const entry = files.find((name) => pattern.test(name));
      expect(entry).toBeDefined();
      if (!entry) continue;
      const transitiveGraph = walkStaticImportGraph(entry);
      expect(transitiveGraph.length).toBeGreaterThan(1);

      for (const deferred of bannedChunks) {
        expect({
          entry,
          deferred,
          importedTransitively: transitiveGraph.some((chunk) => chunk.startsWith(deferred)),
        }).toEqual({ entry, deferred, importedTransitively: false });
      }
    }

    // LazySectionError chunk stays separate from uninstall-review-hold.
    const lazyErrChunk = files.find((name) => /^LazySectionError-[\w-]+\.js$/u.test(name));
    expect(lazyErrChunk).toBeDefined();
    if (lazyErrChunk) {
      const lazyErrSrc = readFileSync(resolve(assetsDir, lazyErrChunk), "utf8");
      expect(lazyErrSrc).not.toContain("takosumi.uninstall-review-hold:");
    }
  });
});
