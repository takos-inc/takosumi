/**
 * Wave 18 Track 18B regression tests:
 * - C11A-01: AppManagePage preserves pendingAction across chunk error, executes on Try again,
 *            clears only on Cancel / scope change / consumption, and restores Overview focus
 * - C11A-03: ConnectionsTab clears reconnectNotice / oauthNotice & scopes removingId /
 *            preparingRemoveId on connectionListScope change; connection-row-actions guards finally
 * - C11A-07: AppSettingsSection focus restoration on draft conflict reload and read-error Retry
 * - C11A-08: Focus restoration on Retry recovery in AppSharingSection, AppManagePage, AppHistorySection
 * - C11A-09: TakosumiApiKeysCard Toast dismiss focus, create-form Escape, adjacent Revoke focus,
 *            and dedicated role="status" live region outside .wc-api-key-created
 * - C11A-10: ProfileSection install protocol handler Register focus restoration
 * - C11A-11: ConnectionsTab, ConnectionRowDetails, BillingTab Toast dismiss & Retry focus restoration
 * - C11B-02: Cold /apps/:id#hash data-route-pending coordination across AppManagePage / Workspace /
 *            Settings / Sharing (without hiding footer on Overview or tab transitions)
 * - C11B-07 & C11B-08: CommercialBillingDetails focus outline containment & desktop inline usage pill
 * - Auditor C Ranks 4, 5, 6, 8: AppManageWorkspace direct API splits, shared lazy-chunk-error.ts,
 *            AccountView.css split from settings-surface.css, parallel SignInMethodsCard preload
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { OfflineRouteError } from "../../../dashboard/src/lib/offline.ts";
import {
  isOfflineChunkError,
  isStaleAssetChunkError,
  reloadAfterStaleAsset,
} from "../../../dashboard/src/lib/lazy-chunk-error.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const DASHBOARD_SRC = resolve(REPO_ROOT, "dashboard/src");
const readSrc = (relPath: string) =>
  readFileSync(resolve(DASHBOARD_SRC, relPath), "utf8");

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/^\s*\/\/.*$/gmu, "");
}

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

describe("Wave 18B — C11A-01: AppManagePage pendingAction preservation & Overview focus recovery", () => {
  const page = readSrc("views/app/AppManagePage.tsx");

  test("preserves pendingAction across AppManageWorkspace ErrorBoundary failures, clears only on Cancel/scope/consume, and restores focus", () => {
    const boundaryBlock = between(
      page,
      "<Show when={workspaceActivated() ? workspaceRetryKey() : undefined} keyed>",
      "<Suspense fallback={activeSection() ? sectionLoading(activeSection()) : undefined}>",
    );
    // ErrorBoundary fallback must NOT clear pendingAction on chunk failure render.
    const fallbackHeader = between(boundaryBlock, "fallback={(error, retry) => {", "return (");
    expect(fallbackHeader).not.toContain("setPendingAction(undefined)");
    expect(fallbackHeader).toContain("setWorkspaceLoadFailed(true);");

    // Cancel (onClose) clears pendingAction and restores focus to triggerEl or #ap-app-title.
    const onCloseBlock = between(boundaryBlock, "onClose={", "closeLabel={t(\"common.cancel\")}");
    expect(onCloseBlock).toContain("const triggerEl = pendingAction()?.triggerEl;");
    expect(onCloseBlock).toContain("setPendingAction(undefined);");
    expect(onCloseBlock).toContain("restoreOverviewActionFocus(triggerEl);");

    // Try again records pendingOverviewRetryFocus on Overview so focus never drops to document.body.
    const retryBlock = between(boundaryBlock, "retry={() => {", "testId={");
    expect(retryBlock).toContain("if (!activeSection()) {");
    expect(retryBlock).toContain("pendingOverviewRetryFocus = { triggerEl: pendingAction()?.triggerEl };");

    // All three Overview actions capture triggerEl via explicit event.currentTarget with activeTriggerElement() fallback.
    expect(page).toContain('dispatchWorkspaceAction({ kind: "primary", view, triggerEl: triggerEl ?? activeTriggerElement() });');
    expect(page).toContain('dispatchWorkspaceAction({ kind: "update", triggerEl: triggerEl ?? activeTriggerElement() });');
    expect(page).toContain('dispatchWorkspaceAction({ kind: "confirm_uninstall", triggerEl: triggerEl ?? activeTriggerElement() });');
    expect(page).toContain("onClick={(event) => runPrimary(view(), event.currentTarget)}");
    expect(page).toContain("confirmAndUninstall(event.currentTarget);");

    // Both activeTriggerElement() and restoreOverviewActionFocus() exclude document.body and document.documentElement.
    const triggerHelperBlock = between(
      page,
      "  const activeTriggerElement = (): HTMLElement | undefined => {",
      "  let refreshRetryFocused = false;",
    );
    const activeTriggerSlice = between(
      triggerHelperBlock,
      "const activeTriggerElement =",
      "const restoreOverviewActionFocus =",
    );
    expect(activeTriggerSlice).toContain("active !== document.body");
    expect(activeTriggerSlice).toContain("active !== document.documentElement");
    const restoreFocusSlice = triggerHelperBlock.slice(
      triggerHelperBlock.indexOf("const restoreOverviewActionFocus ="),
    );
    expect(restoreFocusSlice).toContain("triggerEl !== document.body");
    expect(restoreFocusSlice).toContain("triggerEl !== document.documentElement");

    // confirm_uninstall pre-focus guard checks document.documentElement alongside document.body.
    const confirmPendingSlice = between(
      page,
      'if (pending.kind === "confirm_uninstall") {',
      '} else if (pending.kind === "update") {',
    );
    expect(confirmPendingSlice).toContain("document.activeElement === document.body");
    expect(confirmPendingSlice).toContain("document.activeElement === document.documentElement");

    // Navigating away from a failed chunk clears pendingAction & pendingOverviewRetryFocus and never strands the error banner.
    const sectionRecoveryBlock = between(
      page,
      "  // Returning to a healthy Overview after an offline/failed workspace load",
      "  createEffect(\n    on(\n      () => [capsuleId(), props.accountId, props.principalId] as const,",
    );
    expect(sectionRecoveryBlock).toContain("if (section !== prev) {");
    expect(sectionRecoveryBlock).toContain("pendingOverviewRetryFocus = undefined;");
    expect(sectionRecoveryBlock).toContain("setPendingAction(undefined);");
    expect(sectionRecoveryBlock).toContain("if (!section && prev !== undefined && !needsWorkspaceForView(app())) {");
    expect(sectionRecoveryBlock).not.toContain("&& !pendingAction()");

    // Busy states gate on !workspaceLoadFailed() so error state does not trap Overview buttons spinning.
    expect(page).toContain("!workspaceLoadFailed() &&");
    expect(page).toContain("if (!executed && onOverview && !activeSection()) {");
    expect(page).toContain("restoreOverviewActionFocus(pending.triggerEl);");
  });

  test("reactive check: queued Uninstall survives chunk failure and executes on Try again; Cancel and section navigation clear stale pendingAction without stranding errors", async () => {
    const solid = await import(
      resolve(REPO_ROOT, "dashboard/node_modules/solid-js/dist/solid.js")
    );
    const executions: string[] = [];
    const harness = solid.createRoot((dispose: () => void) => {
      const [activeSection, setActiveSection] = solid.createSignal<string | undefined>(undefined);
      const [workspace, setWorkspace] = solid.createSignal<{
        readonly confirmAndUninstall: () => Promise<void>;
        readonly startUpdate: () => void;
      } | undefined>(undefined);
      const [workspaceActivated, setWorkspaceActivated] = solid.createSignal(false);
      const [workspaceLoadFailed, setWorkspaceLoadFailed] = solid.createSignal(false);
      const [workspaceRetryKey, setWorkspaceRetryKey] = solid.createSignal(1);
      const [pendingAction, setPendingAction] = solid.createSignal<
        { readonly kind: "confirm_uninstall" | "update" } | undefined
      >(undefined);

      solid.createEffect(
        solid.on(activeSection, (section: string | undefined, prev: string | undefined) => {
          if (!workspaceLoadFailed() || workspace()) return;
          if (section !== prev) {
            setPendingAction(undefined);
          }
          if (!section && prev !== undefined) {
            setWorkspaceLoadFailed(false);
            setWorkspaceActivated(false);
            return;
          }
          if (section !== undefined && section !== prev) {
            setWorkspaceLoadFailed(false);
            setWorkspaceRetryKey((key: number) => key + 1);
            setWorkspaceActivated(true);
          }
        }),
      );

      solid.createEffect(() => {
        const ws = workspace();
        const pending = pendingAction();
        if (!ws || !pending) return;
        setPendingAction(undefined);
        if (pending.kind === "confirm_uninstall") void ws.confirmAndUninstall();
        else ws.startUpdate();
      });

      return {
        activeSection,
        setActiveSection,
        workspaceActivated,
        setWorkspaceActivated,
        workspaceLoadFailed,
        setWorkspaceLoadFailed,
        workspaceRetryKey,
        pendingAction,
        setPendingAction,
        setWorkspace,
        dispose,
      };
    });

    try {
      // 1. User clicks Uninstall on Overview -> chunk fails -> pendingAction MUST remain queued.
      harness.setWorkspaceActivated(true);
      harness.setPendingAction({ kind: "confirm_uninstall" });
      harness.setWorkspaceLoadFailed(true);
      expect(harness.pendingAction()).toEqual({ kind: "confirm_uninstall" });

      // 2. User clicks Try again (section === prev) -> chunk loads -> queued Uninstall runs once.
      harness.setWorkspaceLoadFailed(false);
      harness.setWorkspace({
        confirmAndUninstall: async () => {
          executions.push("uninstall");
        },
        startUpdate: () => {
          executions.push("update");
        },
      });
      expect(executions).toEqual(["uninstall"]);
      expect(harness.pendingAction()).toBeUndefined();

      // 3. Second failure -> user clicks Cancel -> pendingAction cleared; later mount does NOT run.
      harness.setWorkspace(undefined);
      harness.setPendingAction({ kind: "confirm_uninstall" });
      harness.setWorkspaceLoadFailed(true);
      harness.setPendingAction(undefined);
      harness.setWorkspaceLoadFailed(false);
      harness.setWorkspace({
        confirmAndUninstall: async () => {
          executions.push("unexpected-cancel");
        },
        startUpdate: () => {
          executions.push("unexpected-update");
        },
      });
      expect(executions).toEqual(["uninstall"]);

      // 4. Overview -> failed Uninstall -> navigate away to #history -> clears stale pendingAction & retries cleanly.
      harness.setWorkspace(undefined);
      harness.setWorkspaceActivated(true);
      harness.setPendingAction({ kind: "confirm_uninstall" });
      harness.setWorkspaceLoadFailed(true);
      const retryBefore = harness.workspaceRetryKey();
      harness.setActiveSection("history");
      expect(harness.pendingAction()).toBeUndefined();
      expect(harness.workspaceLoadFailed()).toBe(false);
      expect(harness.workspaceRetryKey()).toBe(retryBefore + 1);
      harness.setWorkspace({
        confirmAndUninstall: async () => {
          executions.push("unexpected-history-uninstall");
        },
        startUpdate: () => {
          executions.push("unexpected-history-update");
        },
      });
      expect(executions).toEqual(["uninstall"]);

      // 5. #version -> failed Update -> Back to Overview -> clears pendingAction AND unstrands error boundary.
      harness.setWorkspace(undefined);
      harness.setActiveSection("version");
      harness.setWorkspaceActivated(true);
      harness.setPendingAction({ kind: "update" });
      harness.setWorkspaceLoadFailed(true);
      harness.setActiveSection(undefined);
      expect(harness.pendingAction()).toBeUndefined();
      expect(harness.workspaceLoadFailed()).toBe(false);
      expect(harness.workspaceActivated()).toBe(false);
    } finally {
      harness.dispose();
    }
  });
});

describe("Wave 18B — C11A-03: ConnectionsTab scope isolation & guarded removal cleanup", () => {
  const tab = readSrc("views/workspace/tabs/ConnectionsTab.tsx");
  const actions = readSrc("views/workspace/connections/connection-row-actions.ts");

  test("clears reconnectNotice, oauthNotice, removingId, preparingRemoveId on scope change and scopes removeBusy", () => {
    const scopeEffect = between(
      tab,
      "  createEffect(\n    on(\n      connectionListScope,",
      "  const beginReconnect =",
    );
    expect(scopeEffect).toContain("setReconnectNotice(undefined);");
    expect(scopeEffect).toContain("setOauthNotice(null);");
    expect(scopeEffect).toContain("setRemovingId(null);");
    expect(scopeEffect).toContain("setPreparingRemoveId(null);");
    // Must clear notices and removal state BEFORE the early return on !reconnectController.
    expect(scopeEffect.indexOf("setReconnectNotice(undefined);")).toBeLessThan(
      scopeEffect.indexOf("if (!reconnectController) return;"),
    );
    expect(scopeEffect.indexOf("setOauthNotice(null);")).toBeLessThan(
      scopeEffect.indexOf("if (!reconnectController) return;"),
    );
    expect(scopeEffect.indexOf("setRemovingId(null);")).toBeLessThan(
      scopeEffect.indexOf("if (!reconnectController) return;"),
    );

    expect(tab).toContain("readonly scope: ConnectionListScope; readonly id: string");
    expect(tab).toContain("entry && entry.scope === connectionListScope() ? entry.id : null");
    expect(tab).toContain("const removeBusy = () => scopedRemovingId() !== null;");

    // connection-row-actions guards both preparing and removing cleanup with options.isCurrent().
    expect(actions).toContain("if (options.isCurrent() && options.getPreparingRemoveId() === connection.id) {");
    expect(actions).toMatch(/finally\s*\{\s*forgetConnectionsReturn\(\);\s*if\s*\(options\.isCurrent\(\)\)\s*\{\s*options\.setRemovingId\(null\);\s*\}\s*\}/u);
  });
});

describe("Wave 18B — C11A-07, C11A-08, C11A-09, C11A-10, C11A-11: Focus restoration & API key a11y", () => {
  const settings = readSrc("views/app/AppSettingsSection.tsx");
  const sharing = readSrc("views/app/AppSharingSection.tsx");
  const managePage = readSrc("views/app/AppManagePage.tsx");
  const history = readSrc("views/app/AppHistorySection.tsx");
  const apiKeys = readSrc("views/account/components/TakosumiApiKeysCard.tsx");
  const profile = readSrc("views/account/sections/ProfileSection.tsx");
  const connectionsTab = readSrc("views/workspace/tabs/ConnectionsTab.tsx");
  const rowDetails = readSrc("views/workspace/connections/ConnectionRowDetails.tsx");
  const billingTab = readSrc("views/workspace/tabs/BillingTab.tsx");

  test("C11A-07: AppSettingsSection restores focus on conflict reload and read-error Retry recovery", () => {
    expect(settings).toContain("const restorePaneFocusIfLost = () => {");
    expect(settings).toContain('const headingId = connectionPane() ? "connections-title" : "settings-title";');
    expect(settings).toContain("on(showSettingsReadError, (showing, wasShowing) => {");
    expect(settings).toContain("onClick={(event) => retryReads(event.currentTarget)}");
    const conflictBlock = between(
      settings,
      '<Show when={conflicts()}>',
      '<Show when={readPending() && !showSettingsReadError()}>',
    );
    expect(conflictBlock).toContain("restorePaneFocusIfLost();");
  });

  test("C11A-08: AppSharingSection, AppManagePage, and AppHistorySection restore focus on Retry recovery", () => {
    expect(sharing).toContain("const retrySharing = (button: HTMLButtonElement) => {");
    expect(sharing).toContain("let connectionsRetryFocused = false;");
    expect(sharing).toContain("const retryTransfers = (button: HTMLButtonElement) => {");
    expect(sharing).toContain("onClick={(event) => retrySharing(event.currentTarget)}");
    expect(sharing).toContain("onFocus={() => { connectionsRetryFocused = true; }}");
    expect(sharing).toContain("onClick={(event) => retryTransfers(event.currentTarget)}");
    expect(sharing).toContain('#sharing input[name="sharing-consent"]');
    expect(sharing).toContain('#sharing select[name="transfer-recipient"]');

    expect(managePage).toContain("const handleRetryInitialLoad = (button: HTMLButtonElement) => {");
    expect(managePage).toContain("onClick={(event) => handleRetryInitialLoad(event.currentTarget)}");
    expect(managePage).toContain("let refreshRetryFocused = false;");
    expect(managePage).toContain("onFocus={() => { refreshRetryFocused = true; }}");
    expect(managePage).toContain('document.getElementById("ap-app-title")?.focus({ preventScroll: true });');

    expect(history).toContain("on(showErrorRow, (showing, wasShowing) => {");
    expect(history).toContain('document.getElementById("history-title")?.focus({ preventScroll: true });');
    expect(history).toContain("onClick={(event) => reloadHistory(event.currentTarget)}");
  });

  test("C11A-09: TakosumiApiKeysCard restores Toast dismiss focus, supports create-form Escape, focuses adjacent Revoke button, and removes role=status from secret wrapper", () => {
    expect(apiKeys).toContain("const restoreDismissFocus = () => {");
    expect(apiKeys.match(/restoreDismissFocus\(\);/gu)?.length).toBe(3);

    const createFormSlice = between(
      apiKeys,
      'class="wc-api-key-create"',
      'class="acct-help"',
    );
    expect(createFormSlice).toContain('if (event.key === "Escape" && !isImeComposing(event) && !busy())');
    expect(createFormSlice).toContain("closeCreateForm();");

    expect(apiKeys).toContain("const activeKeysBefore = keyRows().filter(isApiKeyActive);");
    expect(apiKeys).toContain("data-api-key-revoke={key.id}");
    expect(apiKeys).toContain('[data-api-key-revoke]');
    expect(apiKeys).toContain("(listHeadingRef?.isConnected ? listHeadingRef : undefined)");

    // Revoke rAF callback must NOT steal focus when user already moved focus to a connected element.
    const revokeRafSlice = between(
      apiKeys,
      "      requestAnimationFrame(() => {\n        if (requests.signal.aborted || !sessionIsCurrent() || !sectionRef?.isConnected) return;",
      "      });\n    } catch (cause) {",
    );
    expect(revokeRafSlice).toContain("const active = document.activeElement;");
    expect(revokeRafSlice).toContain("active !== document.body &&");
    expect(revokeRafSlice).toContain("active !== document.documentElement &&");
    expect(revokeRafSlice).toContain("active.isConnected");
    expect(revokeRafSlice.indexOf("active.isConnected")).toBeLessThan(
      revokeRafSlice.indexOf("const target ="),
    );

    // openCreateForm resets copied state so sr-only role="status" never retains stale "Copied" text.
    const openCreateFormSlice = between(
      apiKeys,
      "  const openCreateForm = () => {",
      "  const closeCreateForm = () => {",
    );
    expect(openCreateFormSlice).toContain("setCopied(false);");

    // Raw secret wrapper must NOT have role="status"; dedicated sr-only live region announces status.
    expect(apiKeys).toContain('<div class="wc-api-key-created">');
    expect(apiKeys).not.toContain('<div class="wc-api-key-created" role="status">');
    expect(apiKeys).toContain('<p class="sr-only" role="status" aria-live="polite" data-testid="api-key-status">');
  });

  test("C11A-10: ProfileSection restores focus to installTargetRowRef when Register button unmounts", () => {
    expect(profile).toContain("let installTargetRowRef: HTMLDivElement | undefined;");
    expect(profile).toContain("ref={installTargetRowRef}");
    expect(profile).toContain('tabindex="-1"');
    expect(profile).toContain("installTargetRowRef.focus({ preventScroll: true });");
  });

  test("C11A-11: ConnectionsTab, ConnectionRowDetails, and BillingTab restore focus on Toast dismiss, Retry, and LoadError Try again", () => {
    expect(connectionsTab).toContain("const restoreConnectionsFocusIfLost = () => {");
    expect(connectionsTab.match(/restoreConnectionsFocusIfLost\(\);/gu)?.length).toBe(3);
    expect(connectionsTab).toContain("let listRetryFocused = false;");
    expect(connectionsTab).toContain("onFocus={() => { listRetryFocused = true; }}");

    const rowLoadError = connectionsTab.slice(connectionsTab.indexOf("function RowDetailsLoadError("));
    expect(rowLoadError).toContain('closest("details")');
    expect(rowLoadError).toContain('":scope > summary"');
    expect(rowLoadError).toContain("summary.focus({ preventScroll: true })");
    expect(rowLoadError).toContain("onClick={handleRetry}");

    const usageLoadError = rowDetails.slice(rowDetails.indexOf("function UsageBlockLoadError("));
    expect(usageLoadError).toContain('closest("details")');
    expect(usageLoadError).toContain('":scope > summary"');
    expect(usageLoadError).toContain("summary.focus({ preventScroll: true })");
    expect(usageLoadError).toContain("onClick={handleRetry}");

    const cloudLoadError = between(
      billingTab,
      "function CloudUsageLoadError(",
      "const MODE_KEY:",
    );
    expect(cloudLoadError).toContain("const handleRetry = (event: MouseEvent & { currentTarget: HTMLButtonElement }) => {");
    expect(cloudLoadError).toContain("onClick={handleRetry}");
    expect(cloudLoadError).toContain("#cloud-usage");

    expect(billingTab).toContain("const retryBilling = (button: HTMLButtonElement) => {");
    expect(billingTab).toContain("const retryUsageHistory = (button: HTMLButtonElement) => {");
    expect(billingTab).toContain("onClick={(event) => retryBilling(event.currentTarget)}");
    expect(billingTab).toContain("onClick={(event) => retryUsageHistory(event.currentTarget)}");
    expect(billingTab).toContain('ref={usageHeadingRef} tabindex="-1"');
    const billingWsBlock = between(
      billingTab,
      "<Show when={billingWorkspace.error}>",
      "<For each={billingContributions()}>",
    );
    expect(billingWsBlock).toContain("refetchBillingWorkspace()");
    expect(billingWsBlock).toContain("restoreBillingFocusIfLost(button");
  });
});

describe("Wave 18B — C11B-02, C11B-07, C11B-08: Cold hash CLS & narrow/desktop visual polish", () => {
  const managePage = readSrc("views/app/AppManagePage.tsx");
  const workspace = readSrc("views/app/AppManageWorkspace.tsx");
  const settings = readSrc("views/app/AppSettingsSection.tsx");
  const sharing = readSrc("views/app/AppSharingSection.tsx");
  const billingDetailsCss = readSrc("components/billing/CommercialBillingDetails.css");
  const connectionsViewsCss = readSrc("styles/connections-views.css");

  test("C11B-02: holds data-route-pending only during initial cold hash-section load, enforces strict wall-clock cap, and settles on paneFailure", async () => {
    expect(managePage).toContain("const initialHashSection = untrack(activeSection);");
    expect(managePage).toContain("const [initialSectionSettled, setInitialSectionSettled] = createSignal(");
    expect(managePage).toContain("initialHashSection === undefined");
    expect(managePage).toContain('data-route-pending={initialRoutePending() ? "" : undefined}');
    expect(managePage).toContain("initialHashSection={initialHashSection}");
    expect(managePage).toContain("onInitialSectionSettled={() => setInitialSectionSettled(true)}");
    expect(managePage).toContain("INITIAL_SECTION_SETTLE_CAP_MS");

    // Wall-clock 3s safety cap timer is scheduled once outside reactive reads so polling/app updates never reset it.
    const settleBlock = between(
      managePage,
      "  let initialSectionCapTimer: ReturnType<typeof setTimeout> | undefined;",
      "  const initialRoutePending = () =>",
    );
    const timerSetup = between(settleBlock, "if (initialHashSection !== undefined) {", "createEffect(() => {");
    expect(timerSetup).toContain("INITIAL_SECTION_SETTLE_CAP_MS");
    expect(timerSetup).toContain("onCleanup(clearInitialSectionCap);");
    const reactiveSettleEffect = settleBlock.slice(settleBlock.indexOf("createEffect(() => {"));
    expect(reactiveSettleEffect).not.toContain("setTimeout");
    expect(reactiveSettleEffect).toContain("clearInitialSectionCap();");

    // Workspace releases data-route-pending immediately when paneFailure() is set (including cold #settings/#connections online chunk failure).
    const workspaceNotLoadedSlice = between(
      workspace,
      "    if (!paneLoaded(initial)) {",
      '    if (initial === "settings" || initial === "connections") {',
    );
    expect(workspaceNotLoadedSlice).toContain("if (paneFailure()) {");
    expect(workspaceNotLoadedSlice).toContain("settleInitialSection();");
    expect(workspaceNotLoadedSlice).not.toContain('initial !== "settings" && initial !== "connections"');

    // Reactive check: online "interrupted" chunk failure on cold #settings releases immediately via paneFailure() without waiting for 3s cap.
    const solid = await import(
      resolve(REPO_ROOT, "dashboard/node_modules/solid-js/dist/solid.js")
    );
    let settledCount = 0;
    const harness = solid.createRoot((dispose: () => void) => {
      const [loaded, setLoaded] = solid.createSignal(false);
      const [failed, setFailed] = solid.createSignal(false);
      const paneLoaded = () => loaded();
      const paneFailure = () => !loaded() && failed();
      let notified = false;
      const settle = () => {
        if (notified) return;
        notified = true;
        settledCount += 1;
      };
      solid.createEffect(() => {
        if (notified) return;
        if (!paneLoaded()) {
          if (paneFailure()) settle();
          return;
        }
      });
      return { setLoaded, setFailed, dispose };
    });
    try {
      expect(settledCount).toBe(0);
      harness.setFailed(true);
      expect(settledCount).toBe(1);
    } finally {
      harness.dispose();
    }

    expect(workspace).toContain("readonly initialHashSection?: AppPageSection | undefined;");
    expect(workspace).toContain("readonly onInitialSectionSettled?: () => void;");
    expect(workspace).toContain("onInitialSettled={() => setSettingsInitialReady(true)}");
    expect(workspace).toContain("onInitialSettled={() => setSharingInitialReady(true)}");
    expect(settings).toContain("readonly onInitialSettled?: () => void;");
    expect(sharing).toContain("readonly onInitialSettled?: () => void;");
    expect(sharing).toContain("readonly roleLoading?: boolean;");
  });

  test("C11B-07: CommercialBillingDetails.css keeps table button focus rings inside overflow-x scrollport", () => {
    expect(billingDetailsCss).toMatch(
      /\.wb-billing-table \.tg-table :is\(\.tg-btn, a\):focus-visible\s*\{\s*outline-offset:\s*-2px;\s*\}/u,
    );
  });

  test("C11B-08: connections-views.css prevents premature desktop truncation of inline usage pill", () => {
    const desktopBlock = between(
      connectionsViewsCss,
      "@media (min-width: 721px)",
      "@media (max-width: 720px)",
    );
    expect(desktopBlock).toMatch(
      /\.conn-details > summary \.conn-summary-badges\s*\{[^}]*flex-wrap:\s*nowrap;[^}]*flex-shrink:\s*0;/u,
    );
    expect(desktopBlock).toMatch(
      /\.conn-usage-inline-pill\s*\{[^}]*flex-shrink:\s*0;[^}]*max-width:\s*15rem;/u,
    );
  });
});

describe("Wave 18B — Auditor C Ranks 4, 5, 6, 8: Barrel cleanup, lazy-chunk-error, AccountView.css & parallel preload", () => {
  const workspace = readSrc("views/app/AppManageWorkspace.tsx");
  const accountView = readSrc("views/account/AccountView.tsx");
  const accountViewCss = readSrc("views/account/AccountView.css");
  const settingsSurfaceCss = readSrc("styles/settings-surface.css");
  const deferredSettings = readSrc("components/DeferredSettings.tsx");
  const profile = readSrc("views/account/sections/ProfileSection.tsx");
  const billingTab = readSrc("views/workspace/tabs/BillingTab.tsx");
  const connectionsTab = readSrc("views/workspace/tabs/ConnectionsTab.tsx");
  const rowDetails = readSrc("views/workspace/connections/ConnectionRowDetails.tsx");

  test("Rank 4: AppManageWorkspace imports direct read/manage modules with zero connections/runs barrels", () => {
    expect(workspace).not.toContain('control-api-connections.ts"');
    expect(workspace).not.toContain('control-api-runs.ts"');
    expect(workspace).toContain('const loadRunsReadApi = routeModule(() => import("../../lib/control-api-runs-read.ts"));');
    expect(workspace).toContain('const loadRunsManageApi = routeModule(() => import("../../lib/control-api-runs-manage.ts"));');
    expect(workspace).toContain('const loadConnectionsReadApi = routeModule(() => import("../../lib/control-api-connections-read.ts"));');
    expect(workspace).toContain('import type { CapsuleRunPage } from "../../lib/control-api-runs-read.ts";');
  });

  test("Rank 5: lazy-chunk-error.ts classifies offline vs stale-asset errors accurately and replaces duplicated boilerplate across 5 components", () => {
    const offlineErr = new OfflineRouteError();
    const staleErr = new TypeError("Failed to fetch dynamically imported module: https://example.test/assets/Foo-12345678.js");
    const genericErr = new Error("Something unrelated");

    expect(isOfflineChunkError(offlineErr)).toBe(true);
    expect(isStaleAssetChunkError(offlineErr)).toBe(false);
    expect(isOfflineChunkError(staleErr)).toBe(false);
    expect(isStaleAssetChunkError(staleErr)).toBe(true);
    expect(isOfflineChunkError(genericErr)).toBe(false);
    expect(isStaleAssetChunkError(genericErr)).toBe(false);
    expect(typeof reloadAfterStaleAsset).toBe("function");

    // Offline guard on reloadAfterStaleAsset.
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", {
      value: { onLine: false },
      configurable: true,
      writable: true,
    });
    try {
      expect(() => reloadAfterStaleAsset(staleErr)).not.toThrow();
    } finally {
      if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
      else Reflect.deleteProperty(globalThis, "navigator");
    }

    for (const [label, src, expectedUses] of [
      ["DeferredSettings.tsx", deferredSettings, 1],
      ["ProfileSection.tsx", profile, 1],
      ["BillingTab.tsx", billingTab, 2],
      ["ConnectionsTab.tsx", connectionsTab, 1],
      ["ConnectionRowDetails.tsx", rowDetails, 1],
    ] as const) {
      expect(src, `${label} must import useLazyChunkError`).toContain("lazy-chunk-error.ts");
      expect(
        stripComments(src).match(/useLazyChunkError\(/gu)?.length,
        `${label} useLazyChunkError call count`,
      ).toBe(expectedUses);
      expect(src, `${label} should not duplicate isLikelyStaleAssetError`).not.toContain("isLikelyStaleAssetError");
    }
  });

  test("Rank 6: AccountView.css owns Account-only .acct-* rules, settings-surface.css keeps .acct-page for /connections", () => {
    expect(accountView).toContain('import "./AccountView.css";');
    expect(accountView.indexOf('import "./AccountView.css";')).toBeGreaterThan(
      accountView.indexOf('import "../../styles/settings-surface.css";'),
    );
    expect(settingsSurfaceCss).toContain(".acct-page {");
    for (const moved of [
      ".acct-section {",
      ".acct-stack {",
      ".acct-list-section {",
      ".acct-list-title {",
      ".acct-account {",
      ".acct-account .tg-settings-group > * {",
    ]) {
      expect(accountViewCss).toContain(moved);
      expect(settingsSurfaceCss).not.toContain(moved);
    }
    expect(deferredSettings).not.toContain("AccountView.css");
    expect(connectionsTab).not.toContain("AccountView.css");
  });

  test("Rank 8: AccountView preloads SignInMethodsCard in parallel with ProfileSection on 'me' while keeping ProfileSection ErrorBoundary intact", () => {
    expect(accountView).toContain(
      'const preloadSignInMethodsCard = routeModule(() => import("./components/SignInMethodsCard.tsx"));',
    );
    expect(accountView).toContain("if (!isKnownSharedAuthRoutePresent()) {");
    expect(accountView).toContain("void preloadSignInMethodsCard().catch(() => {});");
    expect(profile).toContain(
      'const SignInMethodsCard = lazy(routeModule(() => import("../components/SignInMethodsCard.tsx")));',
    );
    expect(profile).toContain("<SignInMethodsLoadError error={error} retry={retry} />");
  });

  test("CSS token validity and em-dash hygiene hold across all Wave 18B touched files", () => {
    const tokensCss = readSrc("styles/tokens.css");
    const definedTokens = new Set(
      Array.from(tokensCss.matchAll(/(--tg-[a-z0-9-]+)\s*:/gu), (m) => m[1]!),
    );
    for (const cssPath of [
      "views/account/AccountView.css",
      "styles/settings-surface.css",
      "styles/connections-views.css",
      "components/billing/CommercialBillingDetails.css",
    ]) {
      const css = readSrc(cssPath);
      for (const match of css.matchAll(/var\((--tg-[a-z0-9-]+)\)/gu)) {
        expect(definedTokens.has(match[1]!), `${cssPath}: undefined ${match[1]}`).toBe(true);
      }
    }
    for (const tsPath of [
      "lib/lazy-chunk-error.ts",
      "views/app/AppManagePage.tsx",
      "views/app/AppManageWorkspace.tsx",
      "views/app/AppSettingsSection.tsx",
      "views/app/AppSharingSection.tsx",
      "views/app/AppHistorySection.tsx",
      "views/account/AccountView.tsx",
      "views/account/sections/ProfileSection.tsx",
      "views/account/components/TakosumiApiKeysCard.tsx",
      "components/DeferredSettings.tsx",
      "views/workspace/tabs/ConnectionsTab.tsx",
      "views/workspace/connections/connection-row-actions.ts",
      "views/workspace/connections/ConnectionRowDetails.tsx",
      "views/workspace/tabs/BillingTab.tsx",
    ]) {
      expect(stripComments(readSrc(tsPath)), `${tsPath} has em-dash in code`).not.toContain(
        "\u2014",
      );
    }
  });
});
