/**
 * Cycle 9 Wave 16 Track A regression tests:
 * - Install Lifecycle & Draft Flows (C9X-01..C9X-05)
 * - Store & Install Browse CSS Split (Auditor Z Rank 5)
 * - Day-2 App Flows (C9X-06..C9X-11)
 * - Notifications Focus & SR Feedback (C9X-17)
 * - Home Lazy HomeTileContextMenu, app-views.css Split & C9Y-01 Forced-Colors FAB (Rank 6)
 */
import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { GitInstallPlanResponse, GitInstallPlanUserAction } from "takosumi-contract";

if (Bun.env.TAKOSUMI_WAVE16A_CLIENT !== "1") {
  const srcRoot = resolve(import.meta.dir, "../../../dashboard/src");
  const read = (rel: string) => readFileSync(resolve(srcRoot, rel), "utf8");

  describe("Cycle 9 Wave 16A: Install/Day-2 Flows, Notifications, Store/Install & Home Splits", () => {
    test("client-mode Solid reactive behaviors (C9X-01, C9X-02, C9X-04, C9X-07)", async () => {
      const child = Bun.spawn(
        [process.execPath, "test", "--conditions=browser", import.meta.path],
        {
          env: { ...process.env, TAKOSUMI_WAVE16A_CLIENT: "1" },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 12_000,
          killSignal: "SIGKILL",
        },
      );
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect({ code, stdout, stderr }).toMatchObject({ code: 0 });
      expect(stderr).toContain("7 pass");
      expect(stderr).toContain("0 fail");
    });

    test("C9X-01..C9X-05: InstallSheet, use-install-attempt, AppInstallPage, and InstallExecution contracts", () => {
      const sheet = read("views/new/InstallSheet.tsx");
      const attempt = read("views/new/use-install-attempt.ts");
      const appInstall = read("views/new/AppInstallPage.tsx");
      const exec = read("views/new/InstallExecution.tsx");

      // C9X-01: Primary Install button allows in-flight "answer" (blur -> saveName), surfaces submitPending() in busy,
      // and submitInstall awaits waitForAnswerRun() + saveName() with concurrent re-entry protection.
      const planPreview = sheet.slice(
        sheet.indexOf("function PlanPreview("),
        sheet.indexOf("function PlanReview("),
      );
      expect(planPreview).toContain('busy={props.attempt.submitPending() || props.attempt.confirming() || props.attempt.mutating() === "continue"}');
      expect(planPreview).toContain('props.attempt.mutating() !== "continue"');
      expect(planPreview).toContain('props.attempt.mutating() !== "answer"');
      const submitBlock = attempt.slice(
        attempt.indexOf("const submitInstall = async"),
        attempt.indexOf("const disarmAutoApply ="),
      );
      expect(submitBlock).toContain('if (submitPending() || (mutating() && mutating() !== "answer")');
      expect(submitBlock).toContain("setSubmitPending(true);");
      expect(submitBlock).toContain("if (!(await waitForAnswerRun())) return;");
      expect(submitBlock).toContain("const nameSaved = nameEditing() ? await saveName() : true;");
      expect(submitBlock).toContain("if (!nameSaved) return;");
      expect(submitBlock).toContain("if (nameInvalid()) return;");
      expect(submitBlock).toContain("view().readyToConfirm");
      expect(attempt).toContain("const waitForAnswerRun = async (): Promise<boolean> => {");
      expect(sheet).toContain("createdConnectionNames.clear();");

      // C9X-02: Inline ConnectionCreateForm guards onCreated with isCurrent, caches adopted candidate optimistically,
      // and adoptConnection awaits answerRun before chooseConnection.
      const inlineConnect = sheet.slice(
        sheet.indexOf("const InlineConnectionForm ="),
        sheet.indexOf("const choosable =", sheet.indexOf("const InlineConnectionForm =")),
      );
      expect(inlineConnect).toContain("const isCurrent = connectionOwner(req);");
      expect(inlineConnect.indexOf("const isCurrent = connectionOwner(req);")).toBeLessThan(inlineConnect.indexOf("<ConnectionCreateForm"));
      expect(inlineConnect).toContain("existingConnections={requirement().candidates}");
      expect(inlineConnect).toMatch(/onCreated=\{async \(connection\) => \{\s*if \(!isCurrent\(\)\) return;\s*if \(connection\.displayName\) createdConnectionNames\.set/u);
      expect(sheet).toContain("rememberAdoptedCandidate(requirement, connectionId, displayName);");
      expect(inlineConnect).toContain("if (!isCurrent()) return;");
      expect(inlineConnect).toContain("await adopt(req, connection.id, isCurrent, connection.displayName)");
      expect(sheet).toContain("const [adoptedCandidates, setAdoptedCandidates] = createSignal");
      expect(sheet).toContain("const resolvedSelectedCandidate =");
      expect(sheet).toContain("!resolvedSelectedCandidate(req) || pinned.has(key)");
      const adoptBlock = attempt.slice(
        attempt.indexOf("const adoptConnection = async"),
        attempt.indexOf("/** The name the install uses now"),
      );
      expect(adoptBlock).toContain("await waitForAnswerRun();");

      // C9X-03: IME Enter guard on both #install-start-form and #install-source-ref (outside form in DOM).
      expect(appInstall).toContain('import { isImeComposing } from "../../lib/ime.ts";');
      expect(appInstall).toContain("function guardImeEnter(event: KeyboardEvent)");
      expect(appInstall).toContain("if (event.key === \"Enter\" && isImeComposing(event))");
      const formTag = appInstall.slice(
        appInstall.indexOf('id="install-start-form"'),
        appInstall.indexOf('id="install-start-form"') + 180,
      );
      expect(formTag).toContain("onKeyDown={guardImeEnter}");
      const refInput = appInstall.slice(
        appInstall.indexOf('id="install-source-ref"'),
        appInstall.indexOf('id="install-source-ref"') + 320,
      );
      expect(refInput).toContain("onKeyDown={guardImeEnter}");

      // C9X-04: Non-sensitive number variables render text + inputmode="decimal" (no browser validity.badInput).
      const fallbackInput = sheet.slice(
        sheet.indexOf("fallback={", sheet.indexOf("const VariableField =")),
        sheet.indexOf('<Match when={isCloudflarePublicUrl(variable())}>'),
      );
      expect(fallbackInput).toContain('type={variable().sensitive ? "password" : "text"}');
      expect(fallbackInput).toContain('inputmode={variable().type === "number" ? "decimal" : undefined}');
      expect(fallbackInput).not.toContain('variable().type === "number" ? "number"');

      // C9X-05: loadingRetryPlan keeps retry Plan loading card in "preparing" / accepted={false} without clearing hasSeenApply.
      expect(exec).toContain("const [loadingRetryPlan, setLoadingRetryPlan] = createSignal(false);");
      expect(exec).toContain("if (loadingRetryPlan() && (runLatest() !== undefined || run.error !== undefined))");
      const retryBlock = exec.slice(
        exec.indexOf("const retryFailedInstall = async"),
        exec.indexOf("const retryReadiness ="),
      );
      expect(retryBlock).toContain("setLoadingRetryPlan(true);");
      expect(retryBlock.indexOf("setLoadingRetryPlan(true);")).toBeLessThan(
        retryBlock.indexOf("mutate(undefined);"),
      );
      const loadingCard = exec.slice(
        exec.indexOf('testId="install-plan-loading"') - 320,
        exec.indexOf('testId="install-plan-loading"') + 40,
      );
      expect(loadingCard).toContain("!loadingRetryPlan() && (hasSeenApply() || props.initialRunId)");
      expect(loadingCard).toContain("!loadingRetryPlan() && (hasSeenApply() || !!props.initialRunId)");
    });

    test("Auditor Z Rank 5: Store & Install Browse CSS splits keep cold /new lean and standalone mode isolated", () => {
      const installView = read("views/new/InstallView.tsx");
      const pendingStoreApp = read("views/new/PendingStoreApp.tsx");
      const browseCss = read("views/new/install-browse.css");
      const appChromeCss = read("views/new/install-app-chrome.css");
      const storeBrowser = read("views/store/StoreBrowser.tsx");
      const storeCss = read("views/store/StoreBrowser.css");
      const displayOptionsCss = read("views/store/StoreDisplayOptionsPanel.css");
      const standaloneCss = read("views/store/StoreBrowserStandalone.css");

      // PendingStoreApp is lazy and preloaded on listing intent without static ArrowLeft/AppFace in InstallView.
      expect(installView).toContain('const PendingStoreApp = lazy(routeModule(() => import("./PendingStoreApp.tsx")));');
      expect(installView).toContain("void PendingStoreApp.preload().catch(() => {});");
      expect(installView).not.toContain("ArrowLeft");
      expect(installView).not.toContain("AppFace");
      expect(installView).not.toContain("appMonogramTone");
      expect(pendingStoreApp).toContain('import "./install-app-chrome.css";');

      // install-browse.css retains browse rules and drops configure/app/progress/git-example rules.
      expect(browseCss.trim().length).toBeGreaterThan(200);
      expect(browseCss).toContain(".iv-page {");
      expect(browseCss).toContain(".iv-git-link {");
      for (const moved of [
        ".iv-configure-page",
        ".iv-back-link",
        ".iv-app-surface",
        ".iv-app-icon",
        ".iv-progress-card",
        ".iv-progress-ring",
        ".iv-git-example",
      ]) {
        expect(browseCss, `install-browse.css must drop ${moved}`).not.toContain(moved);
        expect(appChromeCss, `install-app-chrome.css must own ${moved}`).toContain(moved);
      }

      // StoreBrowser.css drops options panel, active filter chips, and standalone base card rules.
      for (const movedToOptions of [
        ".tcs-options-panel",
        ".tcs-options-row",
        ".tcs-active-filters",
        ".tcs-active-chip",
        ".tcs-sort:hover",
      ]) {
        expect(storeCss, `StoreBrowser.css must drop ${movedToOptions}`).not.toContain(movedToOptions);
        expect(displayOptionsCss, `StoreDisplayOptionsPanel.css must own ${movedToOptions}`).toContain(movedToOptions);
      }
      expect(displayOptionsCss).toMatch(/@media \(pointer: coarse\), \(max-width: 640px\)\s*\{[^}]*\.tcs-active-chip/u);

      // Standalone base card rules live in StoreBrowserStandalone.css scoped away from .tcs-page-list.
      expect(storeCss).not.toContain("@keyframes tcs-skel");
      expect(storeCss).not.toContain("min-height: 204px");
      expect(storeCss).not.toMatch(/^\.tcs-grid\s*\{/mu);
      expect(storeCss).not.toMatch(/^\.tcs-card\s*\{/mu);
      expect(storeCss).not.toMatch(/^\.tcs-card-top\s*\{/mu);
      expect(storeCss).not.toMatch(/^\.tcs-card-main\s*\{/mu);
      expect(storeCss).not.toMatch(/^\.tcs-card-title\s*\{/mu);
      expect(storeCss).not.toMatch(/^\.tcs-card-cat\s*\{/mu);
      expect(storeCss).not.toMatch(/^\.tcs-card-actions\s*\{/mu);
      expect(standaloneCss).toContain(":where(.tcs-root:not(.tcs-page-list)) .tcs-grid");
      expect(standaloneCss).toContain(":where(.tcs-root:not(.tcs-page-list)) .tcs-card");
      expect(standaloneCss).toContain(":where(.tcs-root:not(.tcs-page-list)) .tcs-card-skeleton");
      expect(standaloneCss).toContain("@keyframes tcs-skel");

      // StoreBrowser preloads standalone chunk only when !props.onSelectListing and preserves synchronous STR + CLS coalescing.
      expect(storeBrowser).toContain("if (!props.onSelectListing && (typeof navigator === \"undefined\" || navigator.onLine !== false))");
      expect(storeBrowser).toContain("void StoreBrowserStandalone.preload().catch(() => {});");
      expect(storeBrowser).toContain("const STR = {");
      expect(storeBrowser).toContain("const INITIAL_BATCH_COALESCE_MS = 250;");
    });

    test("C9X-06..C9X-11: Day-2 App Settings, Re-Adoption, Version, Sharing, and Uninstall Flow hardening", () => {
      const settings = read("views/app/AppSettingsSection.tsx");
      const reAdoption = read("views/app/AppReAdoptionInputs.tsx");
      const version = read("views/app/AppVersionSection.tsx");
      const sharing = read("views/app/AppSharingSection.tsx");
      const uninstall = read("views/app/AppUninstallFlow.tsx");

      // C9X-06: Verified-only adoption, scope-guarded adoptConnection, and stable mounted controls on background refresh.
      expect(settings).toContain("const connectionRowGuard = (index: number) =>");
      expect(settings).toContain('if (connection.status === "verified") {\n                                adoptConnection(index, connection.id, connectionRowGuard(index));');
      expect(settings).toContain('if (result.status === "verified") {\n        adoptConnection(index, connectionId, isCurrent);\n        return;\n      }');
      expect(settings).toContain("const [ownerConnectionsLoaded, setOwnerConnectionsLoaded] = createSignal(false);");
      expect(settings).toContain("let loadedConnectionsScope: string | undefined;");
      expect(settings).toContain("const showConnectionControls = () =>");
      expect(settings).toContain("<Show when={showConnectionControls()}>");

      // C9X-08: ConfigVariableInput autocomplete, secret masking for JSON/number, ref + text/decimal for numbers.
      const varInput = settings.slice(settings.indexOf("function ConfigVariableInput("));
      expect(varInput).toContain('type="password"\n              autocomplete="new-password"');
      expect(varInput).toContain('<Textarea\n            ref={(element) => { inputElement = element; }}');
      expect(varInput).toContain('autocomplete="off"');
      expect(varInput).toContain('type={props.row.secret ? "password" : "text"}\n          inputmode="decimal"');
      expect(varInput).toContain('autocomplete={props.row.secret ? "new-password" : "off"}');
      expect(varInput).not.toContain('type="number"');

      // C9X-07: AppReAdoptionInputs accepts isCurrent, owns zero submission errors, and guards IME Enter.
      expect(reAdoption).toContain("readonly onReview: (create: (isCurrent: () => boolean) => Promise<string>, privateInput?: boolean) => Promise<void>;");
      expect(reAdoption).toContain("await props.onReview(async (isCurrent = () => true) => {");
      expect(reAdoption).toContain("isCurrent() && inScope(held) && readToken === submitToken");
      const submitCatch = reAdoption.slice(
        reAdoption.indexOf("} catch (cause) {", reAdoption.indexOf("const submit = async")),
        reAdoption.indexOf("} finally {", reAdoption.indexOf("const submit = async")),
      );
      expect(submitCatch).not.toContain("setError(");
      expect(reAdoption).toContain('if (event.key === "Enter" && isImeComposing(event)) event.preventDefault();');

      // C9X-09: AppVersionSection guards IME Enter on .ap-version-form.
      expect(version).toContain('import { isImeComposing } from "../../lib/ime.ts";');
      const versionForm = version.slice(
        version.indexOf('class="ap-version-form"'),
        version.indexOf('class="ap-version-form"') + 220,
      );
      expect(versionForm).toContain('if (event.key === "Enter" && isImeComposing(event)) event.preventDefault();');

      // C9X-10: AppSharingSection preserves post-accept refresh errors across member->owner flip and focuses cancel button.
      const acceptBlock = sharing.slice(
        sharing.indexOf("await acceptAppOwnershipTransfer(transfer.transferId, scope)"),
        sharing.indexOf("title: t(\"app.sharing.acceptTransfer\")"),
      );
      expect(acceptBlock).toContain("if (readScope.isCurrent()) setError(friendlyError(cause, t).message);");
      expect(acceptBlock).toContain("return false;");
      expect(sharing).toContain("data-sharing-cancel-transfer={transfer.transferId}");
      const transferStart = sharing.indexOf("await transferAppOwnership(props.capsuleId, recipientId, scope)");
      const transferBlock = sharing.slice(
        transferStart,
        sharing.indexOf('name="transfer-recipient"', transferStart),
      );
      expect(transferBlock).toContain("#sharing [data-sharing-cancel-transfer]");
      expect(transferBlock).not.toContain('#sharing select[name="transfer-recipient"]');

      // C9X-11: AppUninstallFlow indeterminate approvalUnconfirmed recheck, bounded backoff, offline/online, unblocked retryRead.
      expect(uninstall).toContain("const [approvalUnconfirmed, setApprovalUnconfirmed] = createSignal(false);");
      expect(uninstall).toContain("setApprovalUnconfirmed(true);");
      expect(uninstall).toContain("<Match when={approvalUnconfirmed()}>");
      expect(uninstall).toContain("onClick={() => void recheckApproval()}");
      expect(uninstall).toContain("const MAX_POLL_BACKOFF_TICKS = 8;");
      expect(uninstall).toContain("const MAX_CONSECUTIVE_POLL_FAILURES = 6;");
      expect(uninstall).toContain('window.addEventListener("online", onOnline)');
      expect(uninstall).toContain('navigator.onLine === false');
      const retryReadBlock = uninstall.slice(
        uninstall.indexOf("const retryRead = async"),
        uninstall.indexOf("const recheckApproval = async"),
      );
      expect(retryReadBlock).not.toContain("run.loading");
    });

    test("C9X-17: NotificationsView keeps Retry mounted on error, restores dropped focus, and announces mark-all-read", () => {
      const notif = read("views/notifications/NotificationsView.tsx");

      const switchBlock = notif.slice(notif.indexOf("<Switch>"), notif.indexOf("</Switch>"));
      expect(switchBlock.indexOf("<Match when={error()}>")).toBeGreaterThan(-1);
      expect(switchBlock.indexOf("<Match when={loading()}>")).toBeGreaterThan(-1);
      expect(switchBlock.indexOf("<Match when={error()}>")).toBeLessThan(
        switchBlock.indexOf("<Match when={loading()}>"),
      );
      expect(notif).toContain("let refreshButtonRef: HTMLButtonElement | undefined;");
      expect(notif).toContain("() => Boolean(error() || refreshError())");
      expect(notif).toContain("refreshButtonRef.focus({ preventScroll: true });");
      expect(notif).toContain('document.getElementById("main")?.focus({ preventScroll: true });');
      expect(notif).toContain("<Show when={acknowledgedNotice() && failureCount() === 0}>");
      expect(notif).not.toContain("acknowledgedNotice() &&\n                  failureCount() === 0 &&\n                  !showLiveAttentionBanner()");
    });

    test("Auditor Z Rank 6 & C9Y-01: Home lazy-loads HomeTileContextMenu, splits app-views.css, and fixes forced-colors FAB icon", () => {
      const appList = read("views/apps/AppListView.tsx");
      const tileMenu = read("views/apps/HomeTileContextMenu.tsx");
      const tileMenuCss = read("views/apps/HomeTileContextMenu.css");
      const transferList = read("views/apps/IncomingOwnershipTransfersList.tsx");
      const transferCss = read("views/apps/IncomingOwnershipTransfersList.css");
      const installTile = read("views/apps/HomeInstallTile.tsx");
      const installTileCss = read("views/apps/HomeInstallTile.css");
      const appViewsCss = read("styles/app-views.css");

      // Lazy HomeTileContextMenu + preload on menu button & tile pointerdown/focus + ErrorBoundary/Suspense.
      expect(appList).toContain('const HomeTileContextMenu = lazy(routeModule(() => import("./HomeTileContextMenu.tsx")));');
      expect(appList).toContain("onPointerEnter={preloadTileContextMenu}");
      expect(appList).toContain("onFocus={preloadTileContextMenu}");
      expect(appList).toContain("preloadTileContextMenu();");
      expect(appList).toContain("const cancelCloseFocus = () => {");
      expect(appList).toContain("cancelAnimationFrame(closeFocusFrame);");
      expect(appList).toContain('const fallback = tileLink?.isConnected ? tileLink : document.getElementById("main");');
      expect(appList).toContain("<HomeTileContextMenu");
      expect(appList).not.toContain("ExternalLink");
      expect(appList).not.toContain("Trash2");
      expect(appList).not.toContain("export function computeTileContextMenuPosition");
      expect(tileMenu).toContain('import "./HomeTileContextMenu.css";');
      expect(tileMenu).toContain("export function computeTileContextMenuPosition(");

      // app-views.css splits context menu, transfer list, and install tile styles cleanly.
      expect(transferList).toContain('import "./IncomingOwnershipTransfersList.css";');
      expect(installTile).toContain('import "./HomeInstallTile.css";');
      for (const moved of [
        ".av-tile-context-menu",
        ".av-tile-context-action",
        ".av-incoming-transfers",
        ".av-transfer-row",
        ".av-install-tile",
        ".av-install-indicator",
        ".av-install-attention",
        "@keyframes av-install-turn",
      ]) {
        expect(appViewsCss, `app-views.css must drop ${moved}`).not.toContain(moved);
      }
      expect(tileMenuCss).toContain(".av-tile-context-menu {");
      expect(transferCss).toContain(".av-incoming-transfers {");
      expect(installTileCss).toContain(".av-install-indicator {");

      // C9Y-01: Home + FAB icon remains visible in light forced-colors mode.
      expect(appViewsCss).toMatch(
        /@media \(forced-colors:\s*active\)\s*\{\s*\.av-home-browse > svg\s*\{\s*color:\s*LinkText;\s*\}\s*\}/u,
      );
    });
  });
} else {
  const root = resolve(import.meta.dir, "../../..");
  const dashboard = resolve(root, "dashboard");
  const solid = await import(resolve(dashboard, "node_modules/solid-js/dist/solid.js"));

  const apiPath = resolve(dashboard, "src/lib/control-api.ts");
  const realApi = await import(apiPath);

  const calls: Array<{ readonly name: string; readonly args: readonly unknown[] }> = [];
  let handlers: Record<string, (...args: never[]) => Promise<unknown>> = {};
  const scripted = (name: string) => async (...args: unknown[]) => {
    calls.push({ name, args });
    const handler = handlers[name];
    if (!handler) throw new Error(`unexpected control-api call: ${name}`);
    return await (handler as (...values: unknown[]) => Promise<unknown>)(...args);
  };

  mock.module(apiPath, () => ({
    ...realApi,
    getGitInstallPlan: scripted("getGitInstallPlan"),
    answerGitInstallAttempt: scripted("answerGitInstallAttempt"),
    reconcileGitInstallPlan: scripted("reconcileGitInstallPlan"),
    listConnections: async () => [],
    appOwnershipAvailable: async () => false,
    legacyInstallWorkspaceId: async (workspaceId?: string) => workspaceId,
  }));

  const { setCurrentWorkspaceId } = await import(resolve(dashboard, "src/lib/workspace-state.ts"));
  const { useInstallAttempt } = await import(resolve(dashboard, "src/views/new/use-install-attempt.ts"));
  const { continueVariables } = await import(resolve(dashboard, "src/views/new/install-attempt.ts"));
  const { ControlApiError } = await import(resolve(dashboard, "src/lib/control-api-core.ts"));
  const { buildReAdoptionInputs, buildReAdoptionModuleSecrets, prepareSecretRevisionInputs, initialReAdoptionDrafts, reAdoptionRevisionFromError } = await import(
    resolve(dashboard, "src/lib/re-adoption-inputs.ts"),
  );
  const { reAdoptionContext } = await import("../fixtures/re-adoption-context.ts");
  setCurrentWorkspaceId("ws_alpha");

  const defer = <T = void>() => {
    let resolveFn!: (value: T) => void;
    let rejectFn!: (cause: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolveFn = res;
      rejectFn = rej;
    });
    return { promise, resolve: resolveFn, reject: rejectFn };
  };

  function makePlan(
    userAction: GitInstallPlanUserAction,
    generation: number,
    phase: GitInstallPlanResponse["installPlan"]["phase"] = "awaiting_input",
  ): GitInstallPlanResponse {
    return {
      canInstallInBackground: true,
      installPlan: {
        id: "gip_wave16a_001",
        workspaceId: "ws_alpha",
        createdBy: "sub_me",
        operation: "install",
        mode: "attempt",
        requestDigest: "sha256:x",
        source: { name: "office", url: "https://github.com/example/office.git", ref: "HEAD", path: "." },
        capsule: { name: "office", environment: "production" },
        options: {},
        phase,
        generation,
        createdAt: "2026-12-16T00:00:00.000Z",
        updatedAt: "2026-12-16T00:00:00.000Z",
      },
      userAction,
    };
  }

  function readySheet(name = "office", overrides?: Partial<Extract<GitInstallPlanUserAction, { kind: "provide_inputs" }>>): Extract<GitInstallPlanUserAction, { kind: "provide_inputs" }> {
    return {
      kind: "provide_inputs",
      modulePath: ".",
      missing: [],
      name: { current: name, proposed: name, conflict: false },
      connections: [
        {
          provider: "registry.opentofu.org/example/cloud",
          moduleLocalName: "cloud",
          candidates: [{ id: "conn_1", displayName: "Primary", status: "verified" }],
          selectedConnectionId: "conn_1",
        },
      ],
      interfaces: [],
      variables: [],
      resources: [],
      ...overrides,
    };
  }

  const tick = (ms = 10) => new Promise((done) => setTimeout(done, ms));

  test("C9X-01: submitInstall awaits an in-flight saveName() answerRun and then confirms", async () => {
    calls.length = 0;
    const renameGate = defer<GitInstallPlanResponse>();
    let answerCount = 0;
    handlers = {
      getGitInstallPlan: async () => makePlan(readySheet("office"), 1),
      answerGitInstallAttempt: async (_id: string, patch: Record<string, unknown>) => {
        answerCount += 1;
        if (answerCount === 1) {
          expect(patch).toMatchObject({ capsuleName: "office-renamed" });
          return await renameGate.promise;
        }
        expect(patch).toMatchObject({ continue: true, installWhenReady: true });
        return makePlan({ kind: "wait", phase: "planning" }, 3, "planning");
      },
      reconcileGitInstallPlan: async () => makePlan({ kind: "review_run", capsuleId: "cap_1", planRunId: "run_1" }, 4, "reviewable"),
    };

    let dispose!: () => void;
    try {
      const attempt = solid.createRoot((cleanup: () => void) => {
        dispose = cleanup;
        const [attemptId] = solid.createSignal<string | undefined>("gip_wave16a_001");
        return useInstallAttempt({
          principalId: "sub_me",
          accountId: "acc_me",
          attemptId,
          onStarted: () => {},
          onLeft: () => {},
          settleMs: 5_000,
          pacing: { wait: async () => {} },
        });
      });

      await tick(25);
      expect(attempt.view().stage).toBe("provide_inputs");

      // Simulate typing a new name, blurring into saveName(), and immediately clicking Install.
      attempt.setNameDraft("office-renamed");
      const savePromise = attempt.saveName();
      expect(attempt.mutating()).toBe("answer");

      const submitPromise = attempt.submitInstall();
      renameGate.resolve(makePlan(readySheet("office-renamed"), 2));
      await Promise.all([savePromise, submitPromise]);
      await tick(20);

      const answerCalls = calls.filter((c) => c.name === "answerGitInstallAttempt");
      expect(answerCalls).toHaveLength(2);
      expect(answerCalls[0]!.args[1]).toMatchObject({ capsuleName: "office-renamed" });
      expect(answerCalls[1]!.args[1]).toMatchObject({ continue: true, installWhenReady: true });
    } finally {
      dispose?.();
    }
  });

  test("C9X-01: submitInstall aborts confirmation if awaited saveName() ends in name conflict", async () => {
    calls.length = 0;
    const renameGate = defer<GitInstallPlanResponse>();
    handlers = {
      getGitInstallPlan: async () => makePlan(readySheet("office"), 1),
      answerGitInstallAttempt: async () => await renameGate.promise,
    };

    let dispose!: () => void;
    try {
      const attempt = solid.createRoot((cleanup: () => void) => {
        dispose = cleanup;
        const [attemptId] = solid.createSignal<string | undefined>("gip_wave16a_001");
        return useInstallAttempt({
          principalId: "sub_me",
          accountId: "acc_me",
          attemptId,
          onStarted: () => {},
          onLeft: () => {},
          settleMs: 5_000,
          pacing: { wait: async () => {} },
        });
      });

      await tick(25);
      attempt.setNameDraft("taken-name");
      const savePromise = attempt.saveName();
      const submitPromise = attempt.submitInstall();
      renameGate.resolve(
        makePlan(
          readySheet("taken-name", {
            name: { current: "taken-name", proposed: "taken-name-2", conflict: true },
          }),
          2,
        ),
      );
      await Promise.all([savePromise, submitPromise]);
      await tick(20);

      expect(calls.filter((c) => c.name === "answerGitInstallAttempt")).toHaveLength(1);
    } finally {
      dispose?.();
    }
  });

  test("C9X-01: failed saveName() or failed chooseConnection() aborts submitInstall() keeping error visible, and later retry succeeds", async () => {
    calls.length = 0;
    const renameFailGate = defer<GitInstallPlanResponse>();
    const connFailGate = defer<GitInstallPlanResponse>();
    let answerCount = 0;
    const twoConnSheet = readySheet("office", {
      connections: [
        {
          provider: "registry.opentofu.org/example/cloud",
          moduleLocalName: "cloud",
          candidates: [
            { id: "conn_1", displayName: "Primary", status: "verified" },
            { id: "conn_2", displayName: "Secondary", status: "verified" },
          ],
          selectedConnectionId: "conn_1",
        },
      ],
    });
    handlers = {
      getGitInstallPlan: async () => makePlan(twoConnSheet, 1),
      answerGitInstallAttempt: async (_id: string, patch: Record<string, unknown>) => {
        answerCount += 1;
        if (answerCount === 1) {
          expect(patch).toMatchObject({ capsuleName: "office-bad" });
          return await renameFailGate.promise;
        }
        if (answerCount === 2) {
          expect(patch).toHaveProperty("providerBindings");
          return await connFailGate.promise;
        }
        expect(patch).toMatchObject({ continue: true, installWhenReady: true });
        return makePlan({ kind: "wait", phase: "planning" }, 2, "planning");
      },
      reconcileGitInstallPlan: async () => makePlan({ kind: "review_run", capsuleId: "cap_1", planRunId: "run_1" }, 3, "reviewable"),
    };

    let dispose!: () => void;
    try {
      const attempt = solid.createRoot((cleanup: () => void) => {
        dispose = cleanup;
        const [attemptId] = solid.createSignal<string | undefined>("gip_wave16a_001");
        return useInstallAttempt({
          principalId: "sub_me",
          accountId: "acc_me",
          attemptId,
          onStarted: () => {},
          onLeft: () => {},
          settleMs: 5_000,
          pacing: { wait: async () => {} },
        });
      });

      await tick(25);

      // 1. Failed saveName() aborts submitInstall() without calling confirm(true) and keeps error visible.
      attempt.setNameDraft("office-bad");
      const savePromise = attempt.saveName();
      const submitAfterRename = attempt.submitInstall();
      expect(attempt.submitPending()).toBe(true);
      renameFailGate.reject(new ControlApiError(409, "install_inputs_incomplete", "Name taken", { reason: "capsule_name_conflict" }));
      const [saveOk] = await Promise.all([savePromise, submitAfterRename]);
      expect(saveOk).toBe(false);
      expect(attempt.submitPending()).toBe(false);
      expect(attempt.error()).toBeTruthy();
      expect(calls.filter((c) => c.name === "answerGitInstallAttempt")).toHaveLength(1);

      // 2. Failed chooseConnection() aborts submitInstall() without calling confirm(true) and keeps error visible.
      attempt.setNameDraft(undefined);
      const choosePromise = attempt.chooseConnection(attempt.connectionRows()[0]!, "conn_2");
      const submitAfterChoose = attempt.submitInstall();
      expect(attempt.submitPending()).toBe(true);
      connFailGate.reject(new ControlApiError(409, "provider_binding_invalid", "Connection refused"));
      const [chooseOk] = await Promise.all([choosePromise, submitAfterChoose]);
      expect(chooseOk).toBe(false);
      expect(attempt.submitPending()).toBe(false);
      expect(attempt.error()).toBeTruthy();
      expect(calls.filter((c) => c.name === "answerGitInstallAttempt")).toHaveLength(2);

      // 3. Explicit retry with no active answerRun still succeeds and confirms.
      await attempt.submitInstall();
      await tick(20);
      const answerCalls = calls.filter((c) => c.name === "answerGitInstallAttempt");
      expect(answerCalls).toHaveLength(3);
      expect(answerCalls[2]!.args[1]).toMatchObject({ continue: true, installWhenReady: true });
    } finally {
      dispose?.();
    }
  });

  test("C9X-01: double-clicking Install during in-flight answer sets submitPending and confirms only once", async () => {
    calls.length = 0;
    const renameGate = defer<GitInstallPlanResponse>();
    let answerCount = 0;
    handlers = {
      getGitInstallPlan: async () => makePlan(readySheet("office"), 1),
      answerGitInstallAttempt: async (_id: string, patch: Record<string, unknown>) => {
        answerCount += 1;
        if (answerCount === 1) return await renameGate.promise;
        expect(patch).toMatchObject({ continue: true, installWhenReady: true });
        return makePlan({ kind: "wait", phase: "planning" }, 3, "planning");
      },
      reconcileGitInstallPlan: async () => makePlan({ kind: "review_run", capsuleId: "cap_1", planRunId: "run_1" }, 4, "reviewable"),
    };

    let dispose!: () => void;
    try {
      const attempt = solid.createRoot((cleanup: () => void) => {
        dispose = cleanup;
        const [attemptId] = solid.createSignal<string | undefined>("gip_wave16a_001");
        return useInstallAttempt({
          principalId: "sub_me",
          accountId: "acc_me",
          attemptId,
          onStarted: () => {},
          onLeft: () => {},
          settleMs: 5_000,
          pacing: { wait: async () => {} },
        });
      });

      await tick(25);
      attempt.setNameDraft("office-double-click");
      const savePromise = attempt.saveName();

      expect(attempt.submitPending()).toBe(false);
      const firstClick = attempt.submitInstall();
      expect(attempt.submitPending()).toBe(true);
      const secondClick = attempt.submitInstall();
      expect(attempt.submitPending()).toBe(true);

      renameGate.resolve(makePlan(readySheet("office-double-click"), 2));
      await Promise.all([savePromise, firstClick, secondClick]);
      await tick(20);

      expect(attempt.submitPending()).toBe(false);
      const answerCalls = calls.filter((c) => c.name === "answerGitInstallAttempt");
      expect(answerCalls).toHaveLength(2);
      expect(answerCalls[0]!.args[1]).toMatchObject({ capsuleName: "office-double-click" });
      expect(answerCalls[1]!.args[1]).toMatchObject({ continue: true, installWhenReady: true });
    } finally {
      dispose?.();
    }
  });

  test("C9X-02: adoptConnection awaits in-flight answerRun and respects isCurrent cancellation", async () => {
    calls.length = 0;
    const renameGate = defer<GitInstallPlanResponse>();
    let getCount = 0;
    let answerCount = 0;
    const offeredSheet = readySheet("office-2", {
      connections: [
        {
          provider: "registry.opentofu.org/example/cloud",
          moduleLocalName: "cloud",
          candidates: [
            { id: "conn_1", displayName: "Primary", status: "verified" },
            { id: "conn_new", displayName: "Fresh", status: "verified" },
          ],
          selectedConnectionId: "conn_1",
        },
      ],
    });
    handlers = {
      getGitInstallPlan: async () => {
        getCount += 1;
        return getCount === 1 ? makePlan(readySheet("office"), 1) : makePlan(offeredSheet, 2);
      },
      answerGitInstallAttempt: async (_id: string, patch: Record<string, unknown>) => {
        answerCount += 1;
        if (answerCount === 1) return await renameGate.promise;
        expect(patch).toHaveProperty("providerBindings");
        return makePlan(
          readySheet("office-2", {
            connections: [
              {
                ...offeredSheet.connections[0]!,
                selectedConnectionId: "conn_new",
              },
            ],
          }),
          3,
        );
      },
    };

    let dispose!: () => void;
    try {
      const attempt = solid.createRoot((cleanup: () => void) => {
        dispose = cleanup;
        const [attemptId] = solid.createSignal<string | undefined>("gip_wave16a_001");
        return useInstallAttempt({
          principalId: "sub_me",
          accountId: "acc_me",
          attemptId,
          onStarted: () => {},
          onLeft: () => {},
          settleMs: 5_000,
          pacing: { wait: async () => {} },
        });
      });

      await tick(25);
      const req = attempt.connectionRows()[0]!;
      attempt.setNameDraft("office-2");
      const savePromise = attempt.saveName();

      let currentFlag = false;
      const staleAdopt = attempt.adoptConnection(req, "conn_new", () => currentFlag);
      const liveAdopt = attempt.adoptConnection(req, "conn_new", () => true);

      renameGate.resolve(makePlan(readySheet("office-2"), 2));
      const [, staleResult, liveResult] = await Promise.all([savePromise, staleAdopt, liveAdopt]);
      expect(staleResult).toBe("unavailable");
      expect(liveResult).toBe("selected");
      expect(attempt.connectionRows()[0]!.selectedConnectionId).toBe("conn_new");
    } finally {
      dispose?.();
    }
  });

  test("C9X-04: continueVariables rejects malformed numeric strings like '1e' and '--'", () => {
    const action = readySheet("office", {
      variables: [
        {
          name: "port",
          type: "number",
          required: true,
          sensitive: false,
          userEditable: true,
        },
      ],
    });
    for (const bad of ["1e", "--", "12abc", "NaN", "Infinity"]) {
      const result = continueVariables(action, { port: { value: bad, touched: true } });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.invalid).toContain("port");
    }
    const ok = continueVariables(action, { port: { value: "8080.5", touched: true } });
    expect(ok).toEqual({ ok: true, variables: { port: 8080.5 } });
  });

  test("C9X-07: AppReAdoptionInputs honors onReview isCurrent and keeps submission errors single-owned (no red error on revision_already_current)", async () => {
    const formRaw = readFileSync(resolve(dashboard, "src/views/app/AppReAdoptionInputs.tsx"), "utf8");
    const start = formRaw.indexOf("  const [context, setContext]");
    const end = formRaw.indexOf("\n  const renderVariable =", start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const formSource = formRaw.slice(start, end);
    const transpiled = new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(formSource);

    let dispose!: () => void;
    let changedCount = 0;
    let callerCurrent = true;
    let caughtError: unknown;
    const gate = defer<string>();
    let capturedIsCurrent: (() => boolean) | undefined;
    let reviewedPrivateInput: boolean | undefined;

    const controller = solid.createRoot((cleanup: () => void) => {
      dispose = cleanup;
      const props = {
        capsuleId: "capsule_a",
        revisionPlanId: "revision_failed",
        principalId: "person_a",
        busy: false,
        onReview: async (create: (isCurrent: () => boolean) => Promise<string>, privateInput?: boolean) => {
          reviewedPrivateInput = privateInput;
          try {
            await create(() => callerCurrent);
          } catch (cause) {
            caughtError = cause;
          }
        },
        onChanged: () => { changedCount += 1; },
      };
      return new Function(
        "props",
        "createEffect",
        "createSignal",
        "on",
        "onCleanup",
        "getCapsuleInstallConfigReAdoptionContext",
        "friendlyError",
        "t",
        "buildReAdoptionInputs",
        "buildReAdoptionModuleSecrets",
        "prepareSecretRevisionInputs",
        "randomUuid",
        "initialReAdoptionDrafts",
        "createReAdoptionPlanSubmission",
        "ControlApiError",
        "reAdoptionRevisionFromError",
        `${transpiled}; return { read, submit, edit, error, completedPlanId, canReplace };`,
      )(
        props,
        solid.createEffect,
        solid.createSignal,
        solid.on,
        solid.onCleanup,
        async () => reAdoptionContext(),
        (cause: unknown) => ({ message: cause instanceof Error ? cause.message : "err" }),
        (key: string) => key,
        buildReAdoptionInputs,
        buildReAdoptionModuleSecrets,
        prepareSecretRevisionInputs,
        () => crypto.randomUUID(),
        initialReAdoptionDrafts,
        (_selection: unknown, isCurrent: () => boolean) => {
          capturedIsCurrent = isCurrent;
          return {
            adoptionAcknowledged: () => false,
            completedPlanId: () => undefined,
            submit: () => gate.promise,
          };
        },
        ControlApiError,
        reAdoptionRevisionFromError,
      );
    });

    try {
      await controller.read();
      controller.edit("release_note", { mode: "set", text: "v2-note" });
      const submitPromise = controller.submit();
      expect(capturedIsCurrent?.()).toBe(true);
      expect(reviewedPrivateInput).toBe(false);

      // Caller scope flips stale before submission finishes -> isCurrentSubmit turns false.
      callerCurrent = false;
      expect(capturedIsCurrent?.()).toBe(false);

      gate.reject(new ControlApiError(409, "revision_already_current", "Already current"));
      await submitPromise;

      // Submission error was bubbled to caller (AppManageWorkspace) with ZERO local error stamped.
      expect(caughtError).toBeInstanceOf(ControlApiError);
      expect(controller.error()).toBeUndefined();
      expect(changedCount).toBe(0);
    } finally {
      dispose?.();
    }
  });
}
