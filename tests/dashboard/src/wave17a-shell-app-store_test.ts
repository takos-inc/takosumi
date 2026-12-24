/**
 * Cycle 10 Wave 17A regression tests:
 * - C10A-01: Synchronous zero-extra-import ConfirmDialogFallback in AppShell.tsx
 * - C10A-02: Hash-only navigation dismissal in AppShell.tsx & ConfirmDialogRenderer.tsx
 * - C10A-05: OfflineRouteError & stale-asset recovery in DeferredSettings,
 *            IncomingOwnershipTransfers, and HomeTileContextMenu fallback popover
 * - C10A-06: Shared-app member connection choices loading & error recovery
 * - C10A-07: AppUninstallFlow focus recovery after focused Retry unmount
 * - C10B-01: AppPhoneSection QR grid columns on [data-phone-device]
 * - C10B-02: Cold /new?git=...&installPlan=... review coalescing & data-route-pending
 * - C10B-04..07: Forced-colors contrast fixes across forms, legal, install, store, uninstall
 * - Ranks 5, 6, 9, 10: app-url.ts direct imports, StorePage / tcs-detail /
 *                      tcs-servers-manage splits, and dead/pane CSS trims
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  fetchTcsListing,
  fetchTcsReviewsPage,
  tcsListingPageHref,
} from "../../../dashboard/src/lib/tcs-detail.ts";
import {
  addTcsServer,
  removeTcsServer,
} from "../../../dashboard/src/lib/tcs-servers-manage.ts";
import { getTcsServers } from "../../../dashboard/src/lib/tcs-servers.ts";

const repoRoot = resolve(import.meta.dir, "../../..");
const srcRoot = resolve(repoRoot, "dashboard/src");
const readSrc = (rel: string) => readFileSync(resolve(srcRoot, rel), "utf8");

const origFetch = globalThis.fetch;
const origLocalStorage = globalThis.localStorage;

afterEach(() => {
  globalThis.fetch = origFetch;
  Object.defineProperty(globalThis, "localStorage", {
    value: origLocalStorage,
    configurable: true,
    writable: true,
  });
});

describe("Wave 17A — C10A-01 & C10A-02: Unbreakable ConfirmDialogFallback & hash dismissal", () => {
  test("AppShell renders synchronous zero-extra-import ConfirmDialogFallback on lazy load failure and dismisses on hash navigation", () => {
    const appShell = readSrc("views/account/components/shell/AppShell.tsx");
    const renderer = readSrc("components/ConfirmDialogRenderer.tsx");

    // Zero extra imports: no Button, modal-dialog, or ConfirmDialogRenderer.css in AppShell.
    expect(appShell).not.toContain("ConfirmDialogRenderer.css");
    expect(appShell).not.toContain("modal-dialog.ts");
    expect(appShell).not.toMatch(/import\s*\{[^}]*\bButton\b[^}]*\}\s*from\s*"\.\.\/\.\.\/\.\.\/\.\.\/components\/ui/u);

    // ErrorBoundary renders <ConfirmDialogFallback /> instead of auto-cancelling + returning null.
    const boundaryStart = appShell.indexOf("<Show when={hasPendingConfirm()}>");
    expect(boundaryStart).toBeGreaterThan(-1);
    const boundaryBlock = appShell.slice(boundaryStart);
    expect(boundaryBlock).toContain("<ConfirmDialogFallback />");
    expect(boundaryBlock).not.toContain("cancelConfirmDialog();");
    expect(boundaryBlock).not.toContain("return null;");

    // Accessible modal attributes, destructive styling, keyboard Escape/Tab, autofocus, focus restore.
    const fallbackStart = appShell.indexOf("function ConfirmDialogFallback()");
    const fallbackEnd = appShell.indexOf("const loadingPageTitles");
    const fallbackBlock = appShell.slice(fallbackStart, fallbackEnd);
    expect(fallbackBlock).toContain('class="tg-modal-backdrop"');
    expect(fallbackBlock).toContain('class="tg-modal"');
    expect(fallbackBlock).toContain('role="alertdialog"');
    expect(fallbackBlock).toContain('aria-modal="true"');
    expect(fallbackBlock).toContain("aria-labelledby={titleId}");
    expect(fallbackBlock).toContain("aria-describedby={messageId}");
    expect(fallbackBlock).toContain('"tg-btn-danger": Boolean(state().danger)');
    expect(fallbackBlock).toContain('"tg-btn-primary": !state().danger');
    expect(fallbackBlock).toContain('event.key === "Escape"');
    expect(fallbackBlock).toContain('event.key !== "Tab"');
    expect(fallbackBlock).toContain("previousFocus?.isConnected");
    expect(fallbackBlock).toContain("previousFocus.focus({ preventScroll: true })");

    // C10A-02: hash-only navigation dismisses open confirm dialogs in both AppShell and ConfirmDialogRenderer.
    expect(appShell).toContain("() => `${location.pathname}${location.search}${location.hash}`");
    expect(renderer).toContain("() => `${route.pathname}${route.search}${route.hash}`");
  });

  test("browser reactive check: lazy ConfirmDialogRenderer chunk failure keeps confirm open in fallback and resolves true/false cleanly", async () => {
    const script = `
      import { createEffect, createRoot, ErrorBoundary, lazy, Show, Suspense } from "solid-js";
      import {
        cancelConfirmDialog,
        hasPendingConfirm,
        useConfirmDialog,
        useConfirmDialogActions,
        useConfirmDialogState,
      } from "./src/lib/confirm-dialog.ts";

      const { confirm } = useConfirmDialog();
      const state = useConfirmDialogState();
      const { handleConfirm, handleCancel } = useConfirmDialogActions();

      let shouldFail = true;
      let fallbackMounts = 0;
      let lazyMounts = 0;

      const FakeLazyDialog = lazy(async () => {
        if (shouldFail) {
          throw new Error("Failed to fetch dynamically imported module: ConfirmDialogRenderer");
        }
        return {
          default: () => {
            lazyMounts += 1;
            return null;
          },
        };
      });

      function FakeFallback() {
        fallbackMounts += 1;
        return state().isOpen ? "fallback:" + state().title : null;
      }

      function evalTree(node) {
        let current = node;
        while (typeof current === "function") current = current();
        if (Array.isArray(current)) current.forEach(evalTree);
      }

      let dispose;
      try {
        createRoot((clean) => {
          dispose = clean;
          const view = Show({
            get when() { return hasPendingConfirm(); },
            get children() {
              return ErrorBoundary({
                fallback: () => FakeFallback(),
                get children() {
                  return Suspense({
                    get children() { return FakeLazyDialog({}); },
                  });
                },
              });
            },
          });
          createEffect(() => {
            evalTree(view);
          });
        });

        // 1. Offline/stale chunk failure keeps dialog open via fallback and allows Confirm (true).
        const first = confirm({ title: "Discard changes", message: "Continue?", danger: true });
        await new Promise((r) => setTimeout(r, 20));
        if (fallbackMounts !== 1) throw new Error("expected fallback mount, got " + fallbackMounts);
        if (!hasPendingConfirm() || !state().isOpen || state().danger !== true) {
          throw new Error("expected confirm to stay open in fallback instead of silently cancelling");
        }
        handleConfirm();
        if ((await first) !== true) throw new Error("expected true from fallback Confirm");
        if (hasPendingConfirm()) throw new Error("expected closed after Confirm");

        // 2. Second failure allows Cancel (false).
        const second = confirm({ title: "Remove app", message: "Sure?" });
        await new Promise((r) => setTimeout(r, 20));
        if (fallbackMounts !== 2) throw new Error("expected second fallback mount, got " + fallbackMounts);
        handleCancel();
        if ((await second) !== false) throw new Error("expected false from fallback Cancel");

        // 3. Recovery once network/chunk succeeds mounts lazy ConfirmDialogRenderer cleanly.
        shouldFail = false;
        const third = confirm({ title: "Recovered", message: "Online again" });
        await new Promise((r) => setTimeout(r, 20));
        if (lazyMounts !== 1) throw new Error("expected lazy dialog mount on recovery, got " + lazyMounts);
        handleConfirm();
        if ((await third) !== true) throw new Error("expected true on recovered confirm");
      } finally {
        dispose?.();
        cancelConfirmDialog();
      }
    `;
    const proc = Bun.spawn(
      [process.execPath, "--conditions=browser", "-e", script],
      {
        cwd: resolve(repoRoot, "dashboard"),
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect({ code, stdout, stderr }).toEqual(expect.objectContaining({ code: 0 }));
  });
});

describe("Wave 17A — C10A-05: Offline & stale-asset recovery in DeferredSettings, IncomingOwnershipTransfers, and HomeTileContextMenu", () => {
  test("DeferredSettings classifies offline/stale-asset errors, offers Reload, disables Retry offline, and guards reopen auto-retry", () => {
    const src = readSrc("components/DeferredSettings.tsx");
    const lazyChunkError = readSrc("lib/lazy-chunk-error.ts");
    expect(src).toContain("useLazyChunkError(props.error,");
    expect(src).toContain("chunkError.isCheckingReload()");
    expect(src).toContain("onClick={chunkError.reload}");
    expect(src).toContain("disabled={offline()}");
    expect(src).toContain("if (open && !staleAsset && !offline()) props.retry();");
    expect(src).toContain('t("errorBoundary.reload")');
    expect(src).toContain('"errorBoundary.tryAgain"');
    expect(lazyChunkError).toContain("OfflineRouteError");
    expect(lazyChunkError).toContain("failedRouteModule");
    expect(lazyChunkError).toContain("isLikelyStaleAssetError");
    expect(lazyChunkError).toContain("reloadDashboard(error)");
    expect(lazyChunkError).toContain("cancelDashboardRecovery(error)");
  });

  test("IncomingOwnershipTransfers classifies offline/stale-asset errors with Reload + cancelDashboardRecovery", () => {
    const src = readSrc("views/apps/IncomingOwnershipTransfers.tsx");
    expect(src).toContain("OfflineRouteError");
    expect(src).toContain("failedRouteModule");
    expect(src).toContain("isLikelyStaleAssetError");
    expect(src).toContain("reloadDashboard(props.cause)");
    expect(src).toContain("cancelDashboardRecovery(props.cause)");
    expect(src).toContain("disabled={offline()}");
    expect(src).toContain('t("errorBoundary.reload")');
    expect(src).toContain('"errorBoundary.tryAgain"');
  });

  test("AppListView HomeTileContextMenu ErrorBoundary renders fallback popover with direct Manage app link instead of returning null", () => {
    const src = readSrc("views/apps/AppListView.tsx");
    const fallbackStart = src.indexOf("function HomeTileContextMenuFallback(");
    expect(fallbackStart).toBeGreaterThan(-1);
    const fallbackEnd = src.indexOf("function HomeAppTile(");
    expect(fallbackEnd).toBeGreaterThan(fallbackStart);
    const fallbackBlock = src.slice(fallbackStart, fallbackEnd);

    expect(fallbackBlock).toContain("OfflineRouteError");
    expect(fallbackBlock).toContain("failedRouteModule");
    expect(fallbackBlock).toContain("isLikelyStaleAssetError");
    expect(fallbackBlock).toContain("reloadDashboard(props.error)");
    expect(fallbackBlock).toContain("cancelDashboardRecovery(props.error)");
    expect(fallbackBlock).toContain("href={props.pageHref}");
    expect(fallbackBlock).toContain('position: "fixed"');
    expect(fallbackBlock).toContain("props.getTileWrap()?.getBoundingClientRect()");
    expect(fallbackBlock).toContain('document.addEventListener("keydown", handleKeyDown)');
    expect(fallbackBlock).toContain("isImeComposing(event)");
    expect(fallbackBlock).toContain("if (disposed) return;");
    expect(fallbackBlock).toContain('t("apps.menuManage")');
    expect(fallbackBlock).toContain('role="group"');
    expect(fallbackBlock).toContain("disabled={offline()}");
    expect(fallbackBlock).toContain('t("common.cancel")');

    // ErrorBoundary in HomeAppTile uses HomeTileContextMenuFallback with pageHref() (preserving #attention).
    const tileBlock = src.slice(fallbackEnd);
    expect(tileBlock).toContain("<HomeTileContextMenuFallback");
    expect(tileBlock).toContain("pageHref={pageHref()}");
    expect(tileBlock).not.toContain('console.error("[dashboard] HomeTileContextMenu load error", error);\n                closeMenu(true);\n                return null;');
  });
});

describe("Wave 17A — C10A-06 & C10A-07: Member connection choices recovery & AppUninstallFlow focus recovery", () => {
  test("AppManageWorkspace passes memberChoices loading/error state and retries refetchMemberChoices; AppSettingsSection reserves ownerConnectionsOnly for settled undefined", () => {
    const workspace = readSrc("views/app/AppManageWorkspace.tsx");
    const settings = readSrc("views/app/AppSettingsSection.tsx");

    expect(workspace).toContain('if (appRole() === "member" && memberChoices.error && !memberChoices.loading) void refetchMemberChoices();');
    expect(workspace).toContain('memberChoicesLoading={appRole() === "member" && (memberChoices.loading || (!memberChoices.error && !isSettled(memberChoices)))}');
    expect(workspace).toContain('memberChoicesFailed={appRole() === "member" && Boolean(memberChoices.error)}');

    expect(settings).toContain("readonly memberChoicesLoading?: boolean;");
    expect(settings).toContain("readonly memberChoicesFailed?: boolean;");
    expect(settings).toContain("const memberConnectionsLoading = () =>\n    Boolean(props.member) && Boolean(props.memberChoicesLoading);");
    expect(settings).toContain("const memberConnectionsFailed = () =>\n    Boolean(props.member) && Boolean(props.memberChoicesFailed) && !props.memberChoicesLoading;");
    expect(settings).toContain("const showConnectionControls = () =>\n    !connectionsFailedState() &&\n    (!ownerConnectionsLoading() || ownerConnectionsLoaded()) &&\n    !memberConnectionsLoading();");
    expect(settings).toContain('data-settings-read-error="connections"');
    expect(settings).toContain('<Show when={showConnectionControls()}>');
    expect(settings).toContain('fallback={<p class="ap-muted">{t("app.sharing.ownerConnectionsOnly")}</p>}');
  });

  test("AppUninstallFlow restores focus via rAF when a focused Retry button unmounts after recovery", () => {
    const flow = readSrc("views/app/AppUninstallFlow.tsx");
    expect(flow).toContain("let flowRef: HTMLDivElement | undefined;");
    expect(flow).toContain("let retryTriggerRef: HTMLElement | undefined;");
    expect(flow).toContain("const scheduleRetryFocusRecovery = (trigger?: HTMLElement | null) => {");
    expect(flow).toContain("requestAnimationFrame(() => {");
    expect(flow).toContain("if (disposed || trigger.isConnected) return;");
    expect(flow).toContain("if (document.activeElement !== document.body) return;");
    expect(flow).toContain('flowRef?.querySelector<HTMLElement>("[data-uninstall-heading]")');
    expect(flow).toContain('data-uninstall-heading tabindex="-1"');
    expect(flow).toContain("const retryRead = async (trigger?: HTMLButtonElement) => {");
    expect(flow).toContain("const retryTransition = (trigger?: HTMLButtonElement) => {");
    expect(flow).toContain("onClick={(event) => void retryRead(event.currentTarget)}");
    expect(flow).toContain("onClick={(event) => retryTransition(event.currentTarget)}");
  });
});

describe("Wave 17A — C10B-01 & C10B-02: Mobile QR layout & cold /new?installPlan CLS", () => {
  test("app-phone.css reverses grid-template-columns on [data-phone-device] and preserves narrow 1-column collapse", () => {
    const css = readSrc("views/app/app-phone.css");
    expect(css).toMatch(
      /\.ap-phone\[data-phone-device\]\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto;[^}]*grid-template-areas:\s*"body qr";/u,
    );
    const narrowIdx = css.indexOf("@media (max-width: 39.99rem)");
    expect(narrowIdx).toBeGreaterThan(-1);
    const narrowBlock = css.slice(narrowIdx);
    expect(narrowBlock).toMatch(
      /\.ap-phone\[data-phone-device\]\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\);/u,
    );
  });

  test("InstallAttemptRunner, InstallSheet, InstallExecution, InstallView, and install-sheet.css coalesce cold restored review without layout shift", () => {
    const runner = readSrc("views/new/InstallAttemptRunner.tsx");
    const sheet = readSrc("views/new/InstallSheet.tsx");
    const execution = readSrc("views/new/InstallExecution.tsx");
    const installView = readSrc("views/new/InstallView.tsx");
    const installSheetCss = readSrc("views/new/install-sheet.css");

    expect(runner).toContain("const restoringSavedAttempt = () => Boolean(props.attemptId() && !attempt.isFreshSession());");
    expect(runner).toContain('data-route-pending={restoringSavedAttempt() ? "" : undefined}');
    expect(runner).toContain('void import("./InstallExecution.tsx").catch(() => {});');

    expect(sheet).toContain("const INITIAL_REVIEW_COALESCE_MS = 800;");
    expect(sheet).toContain(
      "props.attempt.isFreshSession() || Boolean(props.attempt.pendingBackgroundId()) || !reviewAction(),",
    );
    expect(sheet).toContain(
      "if (!initialReviewSettled() && (!reviewAction() || Boolean(props.attempt.pendingBackgroundId()))) {",
    );
    expect(sheet).toContain("const holdInitialReview = () =>");
    expect(sheet).toContain("!Boolean(props.attempt.pendingBackgroundId())");
    expect(sheet).toContain('data-route-pending={holdInitialReview() ? "" : undefined}');
    expect(sheet).toContain('testId="install-review-initial-pending"');
    expect(sheet).toContain('data-testid="install-live-status" ref={setStatusMount} hidden={holdInitialReview()}');
    expect(sheet).toContain('id="iv-configuration-editor" hidden={holdInitialReview()}');
    expect(sheet).toContain("onInitialSettled={() => setInitialReviewSettled(true)}");
    expect(sheet).toContain('data-testid="install-details"\n        hidden={holdInitialReview()}');

    expect(execution).toContain("readonly onInitialSettled?: () => void;");
    expect(execution).toContain("const runSettled = !run.loading && (runLatest() !== undefined || run.error !== undefined);");
    expect(execution).toContain('const costPending = Boolean(reviewedPlanRunId()) && (planCost.loading || planCost.state === "unresolved");');
    expect(execution).toContain("props.onInitialSettled();");

    expect(installView).toContain('void import("./InstallExecution.tsx").catch(() => {});');
    expect(installSheetCss).toContain(".iv-sheet > [hidden] { display: none; }");
  });
});

describe("Wave 17A — C10B-04..07: Forced-colors contrast & focus accessibility", () => {
  test("C10B-04: components-app.css restores 2px Highlight focus outlines in forced-colors after :focus reset", () => {
    const css = readSrc("styles/components-app.css");
    const focusResetIdx = css.indexOf(".tg-input:focus,\n.tg-select:focus,\n.tg-textarea:focus {");
    const forcedIdx = css.lastIndexOf("@media (forced-colors: active)");
    expect(focusResetIdx).toBeGreaterThan(-1);
    expect(forcedIdx).toBeGreaterThan(focusResetIdx);
    const forcedBlock = css.slice(forcedIdx);
    for (const selector of [
      ".tg-input:focus",
      ".tg-input:focus-visible",
      ".tg-select:focus",
      ".tg-select:focus-visible",
      ".tg-textarea:focus",
      ".tg-textarea:focus-visible",
    ]) {
      expect(forcedBlock).toContain(selector);
    }
    expect(forcedBlock).toContain("outline: 2px solid Highlight;");
    expect(forcedBlock).toContain("outline-offset: 2px;");
  });

  test("C10B-05: legal.css marks active legal nav link in forced-colors with Highlight/HighlightText", () => {
    const css = readSrc("styles/legal.css");
    expect(css).toMatch(
      /@media\s*\(forced-colors:\s*active\)\s*\{[^}]*\.legal-nav-link\.active,\s*\.legal-nav-link\[aria-current="page"\]\s*\{[^}]*forced-color-adjust:\s*none;[^}]*background:\s*Highlight;[^}]*color:\s*HighlightText;[^}]*border-color:\s*Highlight;/u,
    );
  });

  test("C10B-06: install-view.css marks pressed version-mode button in forced-colors with Highlight/HighlightText", () => {
    const css = readSrc("views/new/install-view.css");
    expect(css).toMatch(
      /@media\s*\(forced-colors:\s*active\)\s*\{[^}]*\.iv-version-modes\s+\.tg-btn\[aria-pressed="true"\]\s*\{[^}]*forced-color-adjust:\s*none;[^}]*background:\s*Highlight;[^}]*color:\s*HighlightText;[^}]*border-color:\s*Highlight;/u,
    );
  });

  test("C10B-07: Store status dots, options indicator dot, and uninstall step dots stay distinct in forced-colors", () => {
    const displayCss = readSrc("views/store/StoreDisplayOptionsPanel.css");
    expect(displayCss).toMatch(
      /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*\.tcs-dot\s*\{[^}]*border:\s*1px solid CanvasText;[\s\S]*\.tcs-dot\.ok\s*\{[^}]*forced-color-adjust:\s*none;[^}]*background:\s*CanvasText;[\s\S]*\.tcs-dot\.bad\s*\{[^}]*border:\s*2px solid CanvasText;[^}]*background:\s*Canvas;/u,
    );

    const storeCss = readSrc("views/store/StoreBrowser.css");
    expect(storeCss).toMatch(
      /@media\s*\(forced-colors:\s*active\)\s*\{[^}]*\.tcs-options-dot\s*\{[^}]*forced-color-adjust:\s*none;[^}]*background:\s*Highlight;[^}]*border:\s*1px solid Highlight;/u,
    );

    const panesCss = readSrc("views/app/app-page-panes.css");
    expect(panesCss).toMatch(
      /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*\.ap-uninstall-step\s*\{[^}]*border:\s*1px solid CanvasText;[^}]*background:\s*Canvas;[\s\S]*\.ap-uninstall-step-active\s*\{[^}]*forced-color-adjust:\s*none;[^}]*background:\s*CanvasText;[^}]*border-color:\s*CanvasText;/u,
    );
  });
});

describe("Wave 17A — Ranks 5, 6, 9, 10: Module splits & CSS trims", () => {
  test("Rank 5: app/install/activity callers import app-url.ts directly instead of app-links.ts barrel", () => {
    const switchedFiles = [
      "lib/activity-links.ts",
      "views/app/AppAttentionSection.tsx",
      "views/app/AppDangerSection.tsx",
      "views/app/AppLinkedSection.tsx",
      "views/app/AppSettingsSection.tsx",
      "views/app/AppUninstallConnectionRecovery.tsx",
      "views/app/app-uninstall-actions.ts",
      "views/new/InstallAttemptRunner.tsx",
      "views/new/InstallExecution.tsx",
      "views/new/InstallSheet.tsx",
    ];
    for (const rel of switchedFiles) {
      const src = readSrc(rel);
      expect(src, `${rel} must not import app-links.ts`).not.toContain("app-links.ts");
      expect(src, `${rel} must import app-url.ts`).toContain("app-url.ts");
    }
    expect(existsSync(resolve(srcRoot, "lib/app-links.ts"))).toBe(true);
  });

  test("Rank 6: StorePage splits cleanly out of InstallView with preloadStorePage, TCS detail/server-manage splits work, and live tone CSS stays present", () => {
    const installView = readSrc("views/new/InstallView.tsx");
    const storePage = readSrc("views/new/StorePage.tsx");
    const tcsClient = readSrc("lib/tcs-client.ts");
    const tcsDetail = readSrc("lib/tcs-detail.ts");
    const listingDetails = readSrc("views/store/StoreListingDetails.tsx");
    const optionsPanel = readSrc("views/store/StoreDisplayOptionsPanel.tsx");
    const storeCss = readSrc("views/store/StoreBrowser.css");

    // StorePage split + preload export.
    expect(installView).toContain('const StorePage = lazy(routeModule(() => import("./StorePage.tsx")));');
    expect(installView).toContain("export function preloadStorePage(): Promise<unknown>");
    expect(installView).not.toMatch(/^\s*import\s+(?!type\b)[^;]*from\s*"\.\.\/store\/StoreBrowser\.tsx"/mu);
    expect(installView).not.toContain('import "./install-browse.css"');
    expect(storePage).toContain('import "./install-browse.css";');
    expect(storePage).toContain('from "../store/StoreBrowser.tsx"');

    // TCS detail & server-manage splits have acyclic imports and direct UI callers.
    expect(tcsDetail).not.toMatch(/^\s*import\s+(?!type\b)[^;]*from\s*"\.\/tcs-client\.ts"/mu);
    expect(tcsClient).toContain('from "./tcs-detail.ts"');
    expect(listingDetails).toContain('from "../../lib/tcs-detail.ts"');
    expect(optionsPanel).toContain('from "../../lib/tcs-servers-manage.ts"');
    expect(optionsPanel).not.toContain('from "../../lib/tcs-servers.ts"');

    // Live dynamically-emitted .tcs-app-tone-* monogram classes remain in StoreBrowser.css.
    for (const live of [
      ".tcs-app-tone-worker",
      ".tcs-app-tone-site",
      ".tcs-app-tone-storage",
      ".tcs-app-tone-default",
    ]) {
      expect(storeCss, `StoreBrowser.css must keep live ${live}`).toContain(live);
    }
  });

  test("Rank 6 runtime checks: tcs-detail.ts fetch/href and tcs-servers-manage.ts add/remove", async () => {
    // 1. tcsListingPageHref builds safe public URLs and rejects credentials.
    expect(tcsListingPageHref("https://store.example.test", "tako/demo", "reviews")).toBe(
      "https://store.example.test/tako/demo#reviews",
    );
    expect(tcsListingPageHref("https://user:pass@store.example.test", "tako/demo")).toBeUndefined();

    // 2. fetchTcsListing & fetchTcsReviewsPage sanitize responses cleanly.
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/tcs/v2/listings/tako/demo")) {
        return new Response(
          JSON.stringify({
            id: "tako/demo",
            source: { git: "https://github.com/example/demo.git" },
            suggestedName: "demo",
            name: { ja: "デモ", en: "Demo" },
            description: { ja: "説明", en: "Desc" },
            badge: { ja: "アプリ", en: "App" },
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-02T00:00:00Z",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/tcs/v2/listings/tako/demo/reviews")) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: "rev_1",
                stars: 5,
                author: "alice",
                text: "Great!",
                createdAt: "2026-01-03T00:00:00Z",
                updatedAt: "2026-01-03T00:00:00Z",
              },
              { id: "bad", stars: 99, author: "bob", createdAt: "x", updatedAt: "x" },
            ],
            nextCursor: "c_2",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const listing = await fetchTcsListing("https://store.example.test", "tako/demo");
    expect(listing?.id).toBe("tako/demo");
    expect(listing?.source.url).toBe("https://github.com/example/demo");

    const reviews = await fetchTcsReviewsPage("https://store.example.test", "tako/demo");
    expect(reviews?.items).toHaveLength(1);
    expect(reviews?.items[0]?.id).toBe("rev_1");
    expect(reviews?.nextCursor).toBe("c_2");

    // 3. tcs-servers-manage.ts round-trips with tcs-servers.ts getTcsServers().
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
        removeItem: (k: string) => { store.delete(k); },
        clear: () => { store.clear(); },
      },
      configurable: true,
      writable: true,
    });
    expect(addTcsServer("ftp://invalid.example.test")).toBeNull();
    expect(addTcsServer("https://Custom.Example.Test/")).toBe("https://custom.example.test");
    expect(getTcsServers().map((s) => s.base)).toContain("https://custom.example.test");
    removeTcsServer("https://custom.example.test/");
    expect(getTcsServers().map((s) => s.base)).not.toContain("https://custom.example.test");
  });

  test("Ranks 9 & 10: pane-only rules stay in app-page-panes.css, overview/uninstalled rules stay in app-page.css, and live app-views.css selectors remain", () => {
    const appPageCss = readSrc("views/app/app-page.css");
    const panesCss = readSrc("views/app/app-page-panes.css");
    const workspace = readSrc("views/app/AppManageWorkspace.tsx");
    const appViewsCss = readSrc("styles/app-views.css");

    expect(workspace).toContain('import "./app-page-panes.css";');
    for (const moved of [".ap-review {", ".ap-subsection {", ".ap-callout {"]) {
      expect(appPageCss, `app-page.css must drop ${moved}`).not.toContain(moved);
      expect(panesCss, `app-page-panes.css must own ${moved}`).toContain(moved);
    }
    // Cold Overview, uninstalled #app-gone, and sticky .ap-section-back stay in app-page.css without duplication.
    for (const kept of [
      ".ap-section-back {",
      ".ap-page:has(.ap-section-back)",
      ".ap-page .ap-section.tg-card {",
      ".ap-page .ap-section[hidden] {",
      ".ap-section {",
      ".ap-section > p {",
      ".ap-section-head {",
      ".ap-section-loading {",
      ".ap-overview-back {",
    ]) {
      expect(appPageCss, `app-page.css must keep ${kept}`).toContain(kept);
      expect(panesCss, `app-page-panes.css must not duplicate ${kept}`).not.toContain(kept);
    }

    // Live dynamically-emitted Home tile kind/info rules remain in app-views.css.
    for (const live of [
      ".av-tile-k-worker",
      ".av-tile-k-site",
      ".av-tile-k-storage",
      ".av-tile-k-default",
      ".av-tile-state-info::before",
      ".av-tile-state-info {",
    ]) {
      expect(appViewsCss, `app-views.css must keep live ${live}`).toContain(live);
    }
  });
});
