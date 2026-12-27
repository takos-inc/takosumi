import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../../../../../dashboard/src");
const router = readFileSync(resolve(root, "index.tsx"), "utf8");
const appList = readFileSync(resolve(root, "views/apps/AppListView.tsx"), "utf8");
const tileMenu = readFileSync(resolve(root, "views/apps/HomeTileContextMenu.tsx"), "utf8");
const tileMenuCss = readFileSync(resolve(root, "views/apps/HomeTileContextMenu.css"), "utf8");
const appViewsCss = readFileSync(resolve(root, "styles/app-views.css"), "utf8");

describe("Home", () => {
  test("Home is the all-apps list: /apps and /workloads redirect there; an app's page is /apps/:id", () => {
    expect(router).not.toContain("WorkloadListView");
    expect(router).toContain('path="/" component={AppListView}');
    const homeAliases = router.match(/<Route\s+path=\{\[([^\]]+)\]\}\s+component=\{\(\) => <Navigate href="\/" \/>\}/u)?.[1];
    expect(homeAliases).toContain('"/apps"');
    expect(homeAliases).toContain('"/workloads"');
    expect(router).toContain('path="/apps/:id" component={AppPage}');
    const appAliases = router.match(/<Route\s+path=\{\[([^\]]+)\]\}\s+component=\{RedirectLegacyAppPage\}/u)?.[1];
    expect(appAliases).toContain('"/workloads/:id"');
    expect(appAliases).toContain('"/workloads/:id/:tab"');
  });

  test("tile context menu stays above topbar/mobile tabs and clamps against topbar bottom", () => {
    expect(appViewsCss).not.toContain(".av-tile-context-menu {");
    const menuCss = tileMenuCss.slice(
      tileMenuCss.indexOf(".av-tile-context-menu {"),
      tileMenuCss.indexOf(".av-tile-context-action {"),
    );
    expect(menuCss).toContain("z-index: var(--tg-z-popover);");
    expect(menuCss).not.toContain("z-index: 20;");
    expect(menuCss).toContain("max-height: calc(100dvh - 16px);");
    expect(menuCss).toContain("overflow-y: auto;");

    const positionBlock = tileMenu.slice(
      tileMenu.indexOf("createEffect(() => {"),
      tileMenu.indexOf("onMount(() => {"),
    );
    expect(positionBlock).toContain("listViewport(tileFace)");
    expect(positionBlock).toContain('document.querySelector<HTMLElement>(".topbar")');
    expect(positionBlock).toContain("computeTileContextMenuPosition(");

    const layoutEffectBlock = tileMenu.slice(
      tileMenu.indexOf("const closeOnLayoutChange ="),
      tileMenu.indexOf("const handleKeyDown ="),
    );
    expect(layoutEffectBlock).toContain('event.type === "scroll"');
    expect(layoutEffectBlock).toContain("event.target instanceof Node");
    expect(layoutEffectBlock).toContain("contextMenu?.contains(event.target)");
    expect(tileMenu).toContain('"max-height": contextMenuPosition() ? `${contextMenuPosition()!.maxHeight}px` : undefined');
  });

  test("Manage mode keeps Done visible and enabled even when search returns 0 apps or opening /?manage=1 empty", () => {
    const showSearchBlock = appList.slice(
      appList.indexOf("const showSearch ="),
      appList.indexOf("let searchInput:"),
    );
    expect(showSearchBlock).toContain("if (managing() ||");

    const toggleStart = appList.indexOf('data-testid="home-manage-toggle"');
    const toggleBlock = appList.slice(toggleStart - 220, toggleStart + 220);
    expect(toggleBlock).not.toContain("disabled={!managing() && !apps().length}");
    expect(appList).toContain('data-testid="home-unfinished-installs"');
    expect(appList).toContain("onFindUnfinished={managing() ? undefined : findRecoveries}");
    expect(appList).not.toContain("draftRecoveries");
    expect(appList).not.toContain("apps.incompleteInstalls");
    expect(appList).not.toContain("apps.checkingInstalls");
    expect(appList).not.toContain("HomeInstallTile");
  });

  test("HomeInstallTile uses alert state for failed installs, warn for review, and renders static attention badge when not spinning", () => {
    const installTile = readFileSync(resolve(root, "views/apps/HomeInstallTile.tsx"), "utf8");
    expect(installTile).toContain('"av-tile-state-warn": isReview()');
    expect(installTile).toContain('"av-tile-state-alert": isFailed()');
    expect(installTile).toContain('class="av-install-attention" data-stage={stage()} aria-hidden="true"');
    expect(installTile).toContain("<AlertTriangle size={12} />");
    expect(installTile).toContain("<AlertCircle size={12} />");
  });

  test("Home preserves uninstall toast and route transition without late install-activity pop-ins", () => {
    expect(appList).not.toContain("list-return-cache");
    expect(appList).toContain('data-testid="home-uninstall-toast"');
    expect(appList).not.toContain("createInstallActivityFeed");
    expect(router).not.toContain("prefetchDefaultStoreCatalog");
    expect(router).toContain('<Route path="/new" component={NewRoute} preload={preloadNewRoute} />');
    expect(router).toContain("const target = location.search ? InstallDetailView : InstallView;");
  });

  test("tile context menu closes on Tab without preventDefault and binds menu ARIA exclusively on the menu button", () => {
    const keyDownStart = appList.indexOf('<span class="av-tile-wrap"');
    const tileStart = appList.indexOf('<a\n          class="av-tile"');
    const menuBtnStart = appList.indexOf('data-testid="home-app-menu-btn"');
    const keyDownBlock = appList.slice(keyDownStart, tileStart);
    const tileAnchorBlock = appList.slice(tileStart, menuBtnStart);
    const menuButtonBlock = appList.slice(menuBtnStart - 160, menuBtnStart + 320);

    // Tab closes the open menu without preventDefault so Shift+Tab never orphans it.
    const menuKeyDown = tileMenu.slice(
      tileMenu.indexOf("const handleKeyDown ="),
      tileMenu.indexOf("const tileWrap ="),
    );
    expect(menuKeyDown).toContain('if (event.key === "Tab") {');
    const tabBlock = menuKeyDown.slice(
      menuKeyDown.indexOf('if (event.key === "Tab") {'),
      menuKeyDown.indexOf("const items ="),
    );
    expect(tabBlock).toContain("props.onClose()");
    expect(tabBlock).not.toContain("preventDefault()");
    expect(menuKeyDown).toContain("props.onClose(true)");
    // Shift+F10 / ContextMenu on the tile and Escape focus restore stay intact.
    expect(keyDownBlock).toContain('event.key === "F10" && event.shiftKey');
    expect(keyDownBlock).toContain("closeContextMenu(true)");

    // Menu ARIA belongs exclusively on button.av-tile-menu-btn, never on a.av-tile.
    expect(tileAnchorBlock).not.toContain("aria-haspopup");
    expect(tileAnchorBlock).not.toContain("aria-expanded");
    expect(tileAnchorBlock).not.toContain("aria-controls");
    expect(menuButtonBlock).toContain('aria-haspopup="menu"');
    expect(menuButtonBlock).toContain("aria-expanded={contextMenuOpen()}");
    expect(menuButtonBlock).toContain("aria-controls={contextMenuOpen() ? contextMenuId : undefined}");
  });

  test("Wave 11A: Manage mode closes tile menus, supports Escape exit, keeps search clear visible on error, adds Retry busy guards, and bridges per-tile screen updates", () => {
    const homeGrid = readFileSync(resolve(root, "views/apps/HomeAppGrid.tsx"), "utf8");

    // Turning on Manage mode immediately closes any open tile context menu.
    expect(appList).toContain("if (manageMode()) setContextMenuOpen(false);");

    // Escape exits Manage mode when no input, dialog/alertdialog, user menu, or tile context menu owns Escape,
    // returning focus to the Manage toggle (or h1 fallback).
    const escapeBlock = appList.slice(
      appList.indexOf("if (!managing()) return;"),
      appList.indexOf("const loadingFirstPage ="),
    );
    expect(escapeBlock).toContain('event.key !== "Escape" || event.defaultPrevented || isImeComposing(event)');
    expect(escapeBlock).toContain("target instanceof HTMLInputElement");
    expect(escapeBlock).toContain("target instanceof HTMLTextAreaElement");
    expect(escapeBlock).toContain("target instanceof HTMLSelectElement");
    expect(escapeBlock).toContain("target.isContentEditable");
    expect(escapeBlock).toContain('target.closest(".user-menu, .user-menu-pop")');
    expect(escapeBlock).toContain('active.closest(".user-menu, .user-menu-pop")');
    expect(escapeBlock).toContain("if (!inHomeScope(target) || !inHomeScope(active)) return;");
    expect(escapeBlock).toContain('document.querySelector(\'[role="dialog"], [role="alertdialog"], dialog[open], .av-tile-context-menu, .user-menu-pop\')');
    expect(escapeBlock).toContain("setSearchParams({ manage: undefined }, { replace: true, scroll: false })");
    expect(escapeBlock).toContain("manageToggle.focus({ preventScroll: true })");

    // Search clear button stays visible whenever query() is non-empty, even during home.error.
    expect(appList).toContain("<Show when={query()}>");
    expect(appList).not.toContain("<Show when={query() && !home.error}>");

    // Home Retry buttons keep busy state and re-entry guards without unmounting mid-flight.
    expect(appList).toContain("<Match when={home.error || retryingHome()}>");
    expect(appList).toContain("busy={retryingHome() || home.loading}");
    expect(appList).toContain("if (retryingHome() || home.loading) return;");
    expect(appList).toContain("busy={retryingScreens() || retryingScreenIds().size > 0 || home.loading}");
    expect(appList).toContain("if (retryingScreens() || retryingScreenIds().size > 0 || home.loading) return;");
    expect(appList).toContain("<Show when={moreFailed() || retryingMore()}>");
    expect(appList).toContain("busy={retryingMore() || loadingMore()}");
    expect(appList).toContain("if (retryingMore() || loadingMore() || home.loading) return;");

    // Per-key signal map bridge avoids re-spreading every tile on each arriving readScreen,
    // keeps solid-js/store off cold Home, and untracks retryingScreenIds inside the sync effect.
    expect(appList).not.toContain('from "solid-js/store"');
    expect(appList).toContain("const screenDetailSignals = new Map<string, Signal<ScreenDetail | undefined>>();");
    expect(appList).toContain("const retrying = untrack(() => retryingScreenIds());");
    expect(appList).toContain("const detail = readScreenDetail(base.id);");

    // HomeAppGrid caches computed style metrics outside the scroll hot path and listens passively.
    expect(homeGrid).toContain("let cachedMetrics: GridMetrics | undefined;");
    expect(homeGrid).toContain("let metricsDirty = true;");
    expect(homeGrid).toContain("function computeMetrics(): GridMetrics | undefined");
    const measureBlock = homeGrid.slice(
      homeGrid.indexOf("function measure("),
      homeGrid.indexOf("function schedule()"),
    );
    expect(measureBlock).not.toContain("getComputedStyle");
    expect(measureBlock).toContain("grid.getBoundingClientRect().top");
    expect(homeGrid).toContain("const scrollOptions: AddEventListenerOptions = { passive: true, capture: true };");
    expect(homeGrid).toContain('document.addEventListener("scroll", schedule, scrollOptions);');
    expect(homeGrid).toContain('document.removeEventListener("scroll", schedule, scrollOptions);');
  });
});
