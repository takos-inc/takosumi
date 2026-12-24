/**
 * Wave 14B regression tests for:
 * 1. Splitting draft/history helpers out of `views/new/install-route.ts` into
 *    `views/new/install-draft-history.ts` and co-locating the tiny
 *    `clearLegacyStoreInstallReceipts` helper in `install-route.ts`.
 * 2. Extracting `!props.onSelectListing` standalone grid, drawer shell, and
 *    standalone CSS out of `StoreBrowser.tsx` / `StoreBrowser.css` into lazy
 *    `StoreBrowserStandalone.tsx` / `StoreBrowserStandalone.css`, and moving
 *    panel-local `STR` entries into `StoreDisplayOptionsPanel.tsx` and
 *    `StoreFallbackDrawer.tsx`.
 * 3. Lazy-loading Home rare tiles (`HomeInstallTile.tsx` via `HomeAppGrid`'s
 *    `renderInstallation` slot when `trackedInstalls().length > 0`, and
 *    `IncomingOwnershipTransfersList.tsx` behind a sticky latch when
 *    `incoming().length > 0`) so normal cold `/` triggers zero extra requests.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../../../../..");
const dashboardSrc = resolve(root, "dashboard/src");
const readSrc = (rel: string) => readFileSync(resolve(dashboardSrc, rel), "utf8");

if (Bun.env.TAKOSUMI_WAVE14B_CLIENT !== "1") {
  describe("Wave 14B: install-route draft split & legacy receipt co-location", () => {
    const installRoute = readSrc("views/new/install-route.ts");
    const installDraftHistory = readSrc("views/new/install-draft-history.ts");
    const installLegacyReceipts = readSrc("views/new/install-legacy-receipts.ts");
    const installView = readSrc("views/new/InstallView.tsx");
    const storePage = readSrc("views/new/StorePage.tsx");
    const appInstallPage = readSrc("views/new/AppInstallPage.tsx");
    const gitInstallPage = readSrc("views/new/GitInstallPage.tsx");
    const installAttemptRunner = readSrc("views/new/InstallAttemptRunner.tsx");

    test("moves draft/history helpers into install-draft-history.ts and trims install-route.ts imports", () => {
      for (const symbol of [
        "useActivityVisit",
        "activityPresentation",
        "useInstallHistoryDraft",
        "gitDraftScope",
        "gitDraftOrigin",
        "copyGitDraft",
        "installHistoryState",
      ]) {
        expect(installDraftHistory, `install-draft-history.ts must export ${symbol}`).toContain(
          `export function ${symbol}(`,
        );
        expect(installRoute, `install-route.ts must drop ${symbol}`).not.toContain(symbol);
      }

      expect(installRoute).not.toContain('from "@solidjs/router"');
      expect(installRoute).not.toContain('from "../../lib/tab-browse.ts"');
      expect(installRoute).not.toContain('from "../../lib/random-uuid.ts"');

      // Bare Store route imports only install-route.ts; lazy subpages import draft/history helpers.
      expect(installView).not.toContain("install-draft-history.ts");
      expect(appInstallPage).toContain('from "./install-draft-history.ts"');
      expect(gitInstallPage).toContain('from "./install-draft-history.ts"');
      expect(gitInstallPage).not.toContain('from "./install-route.ts"');
      expect(installAttemptRunner).toContain('from "./install-draft-history.ts"');
      expect(installAttemptRunner).not.toContain('from "./install-route.ts"');
    });

    test("co-locates clearLegacyStoreInstallReceipts in install-route.ts while keeping install-legacy-receipts.ts zero-dep", async () => {
      expect(installRoute).not.toContain("install-legacy-receipts.ts");
      expect(installRoute).toContain("export function clearLegacyStoreInstallReceipts(");
      expect(installLegacyReceipts).not.toMatch(/^\s*import\s/mu);
      expect(storePage).toContain("clearLegacyStoreInstallReceipts");
      expect(storePage).not.toContain("install-legacy-receipts.ts");
      expect(installView).not.toContain("install-legacy-receipts.ts");
      expect(appInstallPage).toContain("clearLegacyStoreInstallReceipts");
      expect(appInstallPage).not.toContain("install-legacy-receipts.ts");

      const legacyMod = await import("../../../../../dashboard/src/views/new/install-legacy-receipts.ts");
      const receiptMod = await import("../../../../../dashboard/src/views/new/install-start-receipt.ts");
      expect(receiptMod.clearLegacyStoreInstallReceipts).toBe(legacyMod.clearLegacyStoreInstallReceipts);
    });

    test("browser reactive checks: install-draft-history, install-route parity, and sticky incoming-transfers latch", async () => {
      const child = Bun.spawn(
        [process.execPath, "test", "--conditions=browser", import.meta.path],
        {
          env: { ...process.env, TAKOSUMI_WAVE14B_CLIENT: "1" },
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
      expect(stderr).toContain("4 pass");
      expect(stderr).toContain("0 fail");
    }, 10_000);
  });

  describe("Wave 14B: StoreBrowser standalone split & panel-local STR", () => {
    const storeBrowser = readSrc("views/store/StoreBrowser.tsx");
    const storeBrowserCss = readSrc("views/store/StoreBrowser.css");
    const standalone = readSrc("views/store/StoreBrowserStandalone.tsx");
    const standaloneCss = readSrc("views/store/StoreBrowserStandalone.css");
    const displayOptions = readSrc("views/store/StoreDisplayOptionsPanel.tsx");
    const fallbackDrawer = readSrc("views/store/StoreFallbackDrawer.tsx");
    const fallbackDrawerCss = readSrc("views/store/StoreFallbackDrawer.css");
    const installView = readSrc("views/new/InstallView.tsx");

    test("extracts !props.onSelectListing grid, FallbackDrawerShell, and StoreFallbackDrawer into lazy StoreBrowserStandalone", () => {
      expect(storeBrowser).toContain(
        'const StoreBrowserStandalone = lazy(\n  routeModule(() => import("./StoreBrowserStandalone.tsx")),\n);',
      );
      expect(storeBrowser).not.toContain('import("./StoreFallbackDrawer.tsx")');
      expect(storeBrowser).not.toContain("FallbackDrawerShell");
      expect(storeBrowser).not.toContain("unknownInstalledStatus");
      expect(storeBrowser).not.toContain("installButtonWithoutActivity");
      expect(storeBrowser).not.toContain("openModalDialog");

      // Standalone is mounted ONLY inside the fallback branch of <Show when={Boolean(props.onSelectListing)}>.
      const onSelectShow = storeBrowser.slice(
        storeBrowser.indexOf("when={Boolean(props.onSelectListing)}"),
        storeBrowser.indexOf('<Show when={searchInput().trim()}>'),
      );
      expect(onSelectShow).toContain("<ErrorBoundary");
      expect(onSelectShow).toContain("<Suspense");
      expect(onSelectShow).toContain("<StoreBrowserStandalone");

      // Standalone owns its CSS, drawer shell, and lazy StoreFallbackDrawer wiring.
      expect(standalone).toContain('import "./StoreBrowserStandalone.css";');
      expect(standalone).toContain('routeModule(() => import("./StoreFallbackDrawer.tsx"))');
      expect(standalone).toContain("function FallbackDrawerShell(");
      expect(standalone).toContain("openModalDialog({");

      // Standalone-only CSS moved out of StoreBrowser.css into StoreBrowserStandalone.css.
      for (const selector of [
        ".tcs-overlay {",
        ".tcs-detail {",
        ".tcs-installed-choice {",
        ".tcs-installed-label {",
        ".tcs-installed-hint {",
        ".tcs-card-sub {",
        ".tcs-card-meta {",
        ".tcs-tag {",
      ]) {
        expect(storeBrowserCss, `StoreBrowser.css must drop ${selector}`).not.toContain(selector);
        expect(standaloneCss, `StoreBrowserStandalone.css must own ${selector}`).toContain(selector);
      }
      // Narrow-screen min-height reset excludes skeletons so StoreBrowserStandalone.css
      // loading after StoreBrowser.css cannot collapse standalone skeletons on <= 520px.
      const narrowStandalone = standaloneCss.slice(
        standaloneCss.indexOf("@media (max-width: 520px)"),
        standaloneCss.indexOf("@media (pointer: coarse)"),
      );
      expect(narrowStandalone).toContain(".tcs-card:not(.tcs-card-skeleton) {\n    min-height: 0;\n  }");
      expect(narrowStandalone).not.toMatch(/\.tcs-card\s*\{\s*min-height:\s*0;/u);

      // Touch-target rule stays intact in StoreBrowserStandalone.css regardless of load order.
      expect(standaloneCss).toMatch(
        /@media \(pointer: coarse\), \(max-width: 640px\)\s*\{\s*\.tcs-card-actions \.tcs-btn\s*\{\s*min-height:\s*44px;/u,
      );

      // Drawer CSS comment accurately points to StoreBrowserStandalone.css for shared shell rules.
      expect(fallbackDrawerCss).toContain("StoreBrowserStandalone.css");
      expect(fallbackDrawerCss).not.toContain("StoreBrowser.css");
    });

    test("moves panel-local and drawer-local STR labels into their lazy modules and keeps InstallView free of AppShell", () => {
      expect(displayOptions).toContain("const STR = {");
      expect(displayOptions).toContain("readonly locale: TcsLocale;");
      expect(displayOptions).not.toContain("StoreDisplayOptionsLabels");
      expect(storeBrowser).not.toContain("serverPlaceholder:");
      expect(storeBrowser).not.toContain("invalidServer:");
      expect(storeBrowser).not.toContain("allStores:");
      expect(storeBrowser).not.toContain("serversAdvanced:");
      expect(storeBrowser).not.toContain("tagline:");

      expect(fallbackDrawer).toContain("const STR = {");
      expect(fallbackDrawer).toContain("readonly locale: TcsLocale;");
      expect(fallbackDrawer).not.toContain("StoreFallbackDrawerLabels");
      expect(storeBrowser).not.toContain("openRepo:");
      expect(storeBrowser).not.toContain("technicalDetails:");
      expect(storeBrowser).not.toContain("installAnotherHint:");
      expect(storeBrowser).not.toContain("detailsLoadFailed:");

      // nav-layout_test contract: InstallView must never mention "AppShell".
      expect(installView).not.toContain("AppShell");
    });
  });

  describe("Wave 14B: Home lazy rare tiles (HomeInstallTile & IncomingOwnershipTransfersList)", () => {
    const appListView = readSrc("views/apps/AppListView.tsx");
    const homeAppGrid = readSrc("views/apps/HomeAppGrid.tsx");
    const transfers = readSrc("views/apps/IncomingOwnershipTransfers.tsx");
    const transfersList = readSrc("views/apps/IncomingOwnershipTransfersList.tsx");

    test("HomeAppGrid and AppListView lazy-load HomeInstallTile only when trackedInstalls().length > 0", () => {
      expect(homeAppGrid).toContain('import type { HomeInstallation } from "./HomeInstallTile.tsx";');
      expect(homeAppGrid).not.toMatch(/^import\s+HomeInstallTile\b/mu);
      expect(homeAppGrid).toContain("readonly renderInstallation:");
      expect(homeAppGrid).toContain("<Show when={props.installations.length > 0}>");

      expect(appListView).toContain('import type { HomeInstallation } from "./HomeInstallTile.tsx";');
      expect(appListView).not.toMatch(/^import\s+\{[^}]*createInstallTiles[^}]*\}\s+from\s+"\.\/HomeInstallTile\.tsx"/mu);
      expect(appListView).toContain('const loadHomeInstallTile = routeModule(() => import("./HomeInstallTile.tsx"));');
      expect(appListView).toContain("const HomeInstallTile = lazy(loadHomeInstallTile);");
      expect(appListView).toContain("const [installTileRetry, setInstallTileRetry] = createSignal(0);");
      expect(appListView).toContain("installTileRetry();");
      expect(appListView).toContain("if (trackedInstalls().length === 0 || installTileLoadStarted) return;");
      expect(appListView).toContain("setInstallTileRetry((n) => n + 1);");
      expect(appListView).toContain("<ErrorBoundary");
      expect(appListView).toContain("<Suspense fallback={<FallbackInstallTile");
      expect(appListView).toContain("<HomeInstallTile activity={activity()} position={position()} />");
      expect(appListView).not.toContain("AlertCircle");
      expect(appListView).not.toContain("AlertTriangle");
      expect(appListView).not.toContain("AppShell");

      // FallbackInstallTile preserves keyboard focus across Suspense/ErrorBoundary swaps
      // and carries stage aria-label using already-imported helpers (zero extra chunks).
      const fallbackTileBlock = appListView.slice(
        appListView.indexOf("function FallbackInstallTile("),
        appListView.indexOf("function kindClass("),
      );
      expect(fallbackTileBlock).toContain("let link: HTMLAnchorElement | undefined;");
      expect(fallbackTileBlock).toContain("ref={link}");
      expect(fallbackTileBlock).toContain("if (!link || document.activeElement !== link) return;");
      expect(fallbackTileBlock).toContain('const grid = link.closest("ul");');
      expect(fallbackTileBlock).toContain("if (!grid.isConnected || document.activeElement !== document.body) return;");
      expect(fallbackTileBlock).toContain(
        'grid.querySelector<HTMLAnchorElement>(`a.av-install-tile[href="${CSS.escape(href)}"]`)',
      );
      expect(fallbackTileBlock).toContain("replacement?.focus({ preventScroll: true });");
      expect(fallbackTileBlock).toContain(
        "aria-label={`${props.activity.label} · ${installActivityLabel(props.activity.stage, locale())}`}",
      );
    });

    test("IncomingOwnershipTransfers keeps list read eager and lazy-loads interactive accept UI only when transfers arrive", () => {
      expect(transfers).toContain('import { listIncomingOwnershipTransfers } from "../../lib/control-api-apps-transfers.ts";');
      expect(transfers).not.toContain("acceptAppOwnershipTransfer");
      expect(transfers).not.toContain("useConfirmDialog");
      expect(transfers).not.toContain("appPageHref");
      expect(transfers).toContain(
        'const loadErrorsMessages = () => ensurePageMessages("errors");',
      );
      expect(transfers).toContain(
        'const IncomingOwnershipTransfersList = lazy(\n  routeModule(() => import("./IncomingOwnershipTransfersList.tsx"), loadErrorsMessages),\n);',
      );
      expect(transfers).toContain("(loaded) => loaded || (incoming()?.length ?? 0) > 0");
      expect(transfers).toContain("<Show when={hasEverHadIncoming()}>");
      expect(transfers).toContain("<ErrorBoundary");
      expect(transfers).toContain("<Suspense");
      expect(transfers).toContain("<IncomingOwnershipTransfersList");

      expect(transfersList).toContain("acceptAppOwnershipTransfer");
      expect(transfersList).toContain("useConfirmDialog");
      expect(transfersList).toContain("appPageHref");
    });
  });
} else {
  const target = new EventTarget() as EventTarget & {
    localStorage: Storage;
    history: { length: number; state: unknown; replaceState: (next: unknown, title?: string) => void };
    location: URL;
  };
  target.localStorage = {
    length: 0,
    clear: () => undefined,
    getItem: () => null,
    key: () => null,
    removeItem: () => undefined,
    setItem: () => undefined,
  };
  target.history = {
    length: 1,
    state: { _depth: 0, takosumiInstallDraft: "draft_1" },
    replaceState(next) { this.state = next; },
  };
  target.location = new URL("https://dashboard.test/new?entry=git");
  Object.defineProperty(globalThis, "window", { configurable: true, value: target });

  const solid = (await import(
    resolve(root, "dashboard/node_modules/solid-js/dist/solid.js")
  )) as unknown as typeof import("solid-js");
  const routeMod = await import("../../../../../dashboard/src/views/new/install-route.ts");
  const legacyMod = await import("../../../../../dashboard/src/views/new/install-legacy-receipts.ts");
  const draftMod = await import("../../../../../dashboard/src/views/new/install-draft-history.ts");
  const { setCurrentWorkspaceId } = await import("../../../../../dashboard/src/lib/workspace-state.ts");

  test("install-route.ts clearLegacyStoreInstallReceipts removes legacy store-install keys identically", () => {
    const initialEntries: [string, string][] = [
      [`takosumi.store-install:${"a".repeat(64)}`, "[]"],
      [`takosumi.store-install-index:${"b".repeat(64)}`, "[]"],
      ["takosumi.currentWorkspaceId", "ws_alpha"],
    ];
    const makeStorage = () => {
      const map = new Map<string, string>(initialEntries);
      const storage = {
        get length() { return map.size; },
        key(index: number) { return [...map.keys()][index] ?? null; },
        getItem(k: string) { return map.get(k) ?? null; },
        setItem(k: string, v: string) { map.set(k, v); },
        removeItem(k: string) { map.delete(k); },
        clear() { map.clear(); },
      } as Storage;
      return { map, storage };
    };
    const routeSide = makeStorage();
    const legacySide = makeStorage();
    routeMod.clearLegacyStoreInstallReceipts(routeSide.storage);
    legacyMod.clearLegacyStoreInstallReceipts(legacySide.storage);
    expect([...routeSide.map.keys()]).toEqual(["takosumi.currentWorkspaceId"]);
    expect([...routeSide.map.keys()]).toEqual([...legacySide.map.keys()]);
  });

  test("install-draft-history.ts preserves activityPresentation, gitDraftScope, and installHistoryState", () => {
    setCurrentWorkspaceId("ws_wave14b");
    try {
      expect(draftMod.gitDraftScope({ principalId: "pr_1", accountId: "ac_1" })).toBe(
        JSON.stringify(["git", "pr_1", "ac_1", "ws_wave14b"]),
      );
    } finally {
      setCurrentWorkspaceId("");
    }

    // Owned browser location reads window.history.state; non-owned reads location.state.
    expect(
      draftMod.installHistoryState({
        pathname: "/new",
        search: "?entry=git",
        hash: "",
        state: { fallback: true },
      } as never),
    ).toEqual({ _depth: 0, takosumiInstallDraft: "draft_1" });
    expect(
      draftMod.installHistoryState({
        pathname: "/new",
        search: "?git=https://example.test/app.git",
        hash: "",
        state: { fallback: true },
      } as never),
    ).toEqual({ fallback: true });

    const visit = {
      key: "k1",
      label: "Demo",
      isCurrent: () => true,
      activity: {
        attemptId: "gip_1",
        capsuleId: "cap_1",
        workspaceId: "ws_1",
        modulePath: "app",
        href: "/new?installPlan=gip_1",
        label: "Demo",
        stage: "installing" as const,
        source: { url: "https://github.com/example/demo.git", ref: "main", path: "." },
      },
    };
    const matchingResponse = {
      invalidated: false,
      installPlan: {
        mode: "attempt",
        createdBy: "pr_1",
        workspaceId: "ws_1",
        id: "gip_1",
        capsuleId: "cap_1",
        installModulePath: "app",
        options: { modulePath: "app" },
        source: { url: "https://github.com/example/demo.git", ref: "main", path: "." },
      },
    };

    expect(
      draftMod.activityPresentation(visit as never, matchingResponse as never, "pr_1"),
    ).toBe(visit);
    expect(
      draftMod.activityPresentation(visit as never, matchingResponse as never, "pr_other"),
    ).toBeUndefined();
    expect(
      draftMod.activityPresentation(
        visit as never,
        { ...matchingResponse, invalidated: true } as never,
        "pr_1",
      ),
    ).toBeUndefined();
  });

  test("sticky incoming-transfers latch stays idle at 0 transfers and stays mounted after accepting the last transfer", () => {
    solid.createRoot((dispose) => {
      try {
        const [incoming, setIncoming] = solid.createSignal<readonly string[] | undefined>(undefined);
        const hasEverHadIncoming = solid.createMemo<boolean>(
          (loaded) => loaded || (incoming()?.length ?? 0) > 0,
          false,
        );

        // Cold Home loading and empty response keep lazy list unmounted (0 chunk requests).
        expect(hasEverHadIncoming()).toBe(false);
        setIncoming([]);
        expect(hasEverHadIncoming()).toBe(false);

        // Pending transfer arrives -> lazy interactive list mounts.
        setIncoming(["tr_1"]);
        expect(hasEverHadIncoming()).toBe(true);

        // After accepting tr_1, refetch returns [] -> list stays mounted so the accepted toast & focus restore survive.
        setIncoming([]);
        expect(hasEverHadIncoming()).toBe(true);
      } finally {
        dispose();
      }
    });
  });

  test("installTileRetry re-triggers createInstallTiles loader after offline failure without duplicate loads", async () => {
    let calls = 0;
    let shouldFail = true;
    const loader = () => {
      calls++;
      if (shouldFail) return Promise.reject(new Error("offline"));
      return Promise.resolve({
        createInstallTiles: (rows: () => readonly string[]) => solid.createMemo(() => rows().map((id) => `tile:${id}`)),
      });
    };

    let disposeRoot: (() => void) | undefined;
    let disposeInstallTiles: (() => void) | undefined;
    try {
      const state = solid.createRoot((dispose) => {
        disposeRoot = dispose;
        const [trackedInstalls, setTrackedInstalls] = solid.createSignal<readonly string[]>([]);
        const [resolvedInstallTiles, setResolvedInstallTiles] =
          solid.createSignal<() => readonly string[]>();
        const [installTileRetry, setInstallTileRetry] = solid.createSignal(0);
        let installTileLoadStarted = false;
        let disposed = false;
        solid.onCleanup(() => {
          disposed = true;
          disposeInstallTiles?.();
          disposeInstallTiles = undefined;
        });
        solid.createEffect(() => {
          installTileRetry();
          if (trackedInstalls().length === 0 || installTileLoadStarted) return;
          installTileLoadStarted = true;
          void loader()
            .then(({ createInstallTiles }) => {
              if (disposed) return;
              solid.createRoot((innerDispose) => {
                disposeInstallTiles = innerDispose;
                const tiles = createInstallTiles(trackedInstalls);
                setResolvedInstallTiles(() => tiles);
              });
            })
            .catch(() => {
              if (!disposed) installTileLoadStarted = false;
            });
        });
        return { setTrackedInstalls, resolvedInstallTiles, setInstallTileRetry };
      });

      // Cold Home with 0 tracked installs triggers 0 loads.
      expect(calls).toBe(0);
      expect(state.resolvedInstallTiles()).toBeUndefined();

      // Offline install arrives -> loader rejects and resets installTileLoadStarted.
      state.setTrackedInstalls(["gip_1"]);
      await Promise.resolve();
      await Promise.resolve();
      expect(calls).toBe(1);
      expect(state.resolvedInstallTiles()).toBeUndefined();

      // Online recovery fires onRetry (even across multiple tiles) -> single retry loads and resolves once.
      shouldFail = false;
      state.setInstallTileRetry((n) => n + 1);
      state.setInstallTileRetry((n) => n + 1);
      await Promise.resolve();
      await Promise.resolve();
      expect(calls).toBe(2);
      expect(state.resolvedInstallTiles()?.()).toEqual(["tile:gip_1"]);

      // Further retries after resolution are no-ops.
      state.setInstallTileRetry((n) => n + 1);
      await Promise.resolve();
      expect(calls).toBe(2);
    } finally {
      disposeRoot?.();
    }
  });
}
