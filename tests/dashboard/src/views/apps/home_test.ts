import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../../../../../dashboard/src");
const router = readFileSync(resolve(root, "index.tsx"), "utf8");
const appList = readFileSync(resolve(root, "views/apps/AppListView.tsx"), "utf8");
const appViewsCss = readFileSync(resolve(root, "styles/app-views.css"), "utf8");

describe("Home", () => {
  test("Home is the all-apps list: /apps and /workloads redirect there; an app's page is /apps/:id", () => {
    expect(router).not.toContain("WorkloadListView");
    expect(router).toContain('path="/" component={AppListView}');
    expect(router).toContain('path="/apps" component={() => <Navigate href="/" />}');
    expect(router).toContain('path="/workloads" component={() => <Navigate href="/" />}');
    expect(router).toContain('path="/apps/:id" component={AppPage}');
    expect(router).toContain('path="/workloads/:id" component={RedirectLegacyAppPage}');
    expect(router).toContain('path="/workloads/:id/:tab" component={RedirectLegacyAppPage}');
  });

  test("tile context menu stays above topbar/mobile tabs and clamps against topbar bottom", () => {
    const menuCss = appViewsCss.slice(
      appViewsCss.indexOf(".av-tile-context-menu {"),
      appViewsCss.indexOf(".av-tile-context-action {"),
    );
    expect(menuCss).toContain("z-index: var(--tg-z-popover);");
    expect(menuCss).not.toContain("z-index: 20;");
    expect(menuCss).toContain("max-height: calc(100dvh - 16px);");
    expect(menuCss).toContain("overflow-y: auto;");

    const openMenuBlock = appList.slice(
      appList.indexOf("const openContextMenu ="),
      appList.indexOf("const closeContextMenu ="),
    );
    expect(openMenuBlock).toContain("listViewport(tileFace)");
    expect(openMenuBlock).toContain('document.querySelector<HTMLElement>(".topbar")');
    expect(openMenuBlock).toContain("computeTileContextMenuPosition(");

    const layoutEffectBlock = appList.slice(
      appList.indexOf("const closeOnLayoutChange ="),
      appList.indexOf("document.addEventListener(\"pointerdown\", closeOutside);"),
    );
    expect(layoutEffectBlock).toContain('event.type === "scroll"');
    expect(layoutEffectBlock).toContain("event.target instanceof Node");
    expect(layoutEffectBlock).toContain("contextMenu?.contains(event.target)");
    expect(appList).toContain('"max-height": contextMenuPosition() ? `${contextMenuPosition()!.maxHeight}px` : undefined');
  });

  test("Manage mode keeps Done visible and enabled even when search returns 0 apps or opening /?manage=1 empty", () => {
    const showSearchBlock = appList.slice(
      appList.indexOf("const showSearch ="),
      appList.indexOf("let searchInput:"),
    );
    expect(showSearchBlock).toContain("if (managing() ||");

    const toggleStart = appList.indexOf('data-testid="home-manage-toggle"');
    const toggleBlock = appList.slice(toggleStart - 220, toggleStart + 220);
    expect(toggleBlock).toContain("disabled={!managing() && !apps().length}");
    expect(toggleBlock).not.toContain("disabled={!apps().length}");
  });

  test("HomeInstallTile uses alert state for failed installs, warn for review, and renders static attention badge when not spinning", () => {
    const installTile = readFileSync(resolve(root, "views/apps/HomeInstallTile.tsx"), "utf8");
    expect(installTile).toContain('"av-tile-state-warn": isReview()');
    expect(installTile).toContain('"av-tile-state-alert": isFailed()');
    expect(installTile).toContain('class="av-install-attention" data-stage={stage()} aria-hidden="true"');
    expect(installTile).toContain("<AlertTriangle size={12} />");
    expect(installTile).toContain("<AlertCircle size={12} />");
  });

  test("Home completion toast only allows off-page fallback for verified completions and preserves uninstall toast and route transition", () => {
    expect(appList).not.toContain("list-return-cache");
    expect(appList).toContain('data-testid="home-uninstall-toast"');
    expect(appList).toContain("update.verifiedCompleted === true");
    expect(appList).toContain("entry.verified === true && Boolean(entry.fallbackName)");
    expect(router).not.toContain("prefetchDefaultStoreCatalog");
    expect(router).toContain("void InstallView.preload().catch(() => {});");
  });

  test("tile context menu closes on Tab without preventDefault and binds menu ARIA exclusively on the menu button", () => {
    const keyDownStart = appList.indexOf('<span class="av-tile-wrap"');
    const tileStart = appList.indexOf('<a\n          class="av-tile"');
    const menuBtnStart = appList.indexOf('data-testid="home-app-menu-btn"');
    const keyDownBlock = appList.slice(keyDownStart, tileStart);
    const tileAnchorBlock = appList.slice(tileStart, menuBtnStart);
    const menuButtonBlock = appList.slice(menuBtnStart - 160, menuBtnStart + 320);

    // Tab closes the open menu without preventDefault so Shift+Tab never orphans it.
    expect(keyDownBlock).toContain('if (event.key === "Tab") {');
    const tabBlock = keyDownBlock.slice(
      keyDownBlock.indexOf('if (event.key === "Tab") {'),
      keyDownBlock.indexOf("const items ="),
    );
    expect(tabBlock).toContain("closeContextMenu()");
    expect(tabBlock).not.toContain("preventDefault()");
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
});
