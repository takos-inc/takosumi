/**
 * Wave 6 regression tests for Store, Background Install, and App Install journeys
 * (Auditor E #1-#8, Auditor G #4 Store preload, Auditor F #5 detail spacing).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const sourceDir = resolve(import.meta.dir, "../../../../../dashboard/src");

function readSource(relativePath: string): string {
  return readFileSync(resolve(sourceDir, relativePath), "utf8");
}

if (Bun.env.TAKOSUMI_WAVE6_INSTALL_ROUTE_CLIENT !== "1") {
  const appInstallPage = readSource("views/new/AppInstallPage.tsx");
  const installAttemptRunner = readSource("views/new/InstallAttemptRunner.tsx");
  const installView = readSource("views/new/InstallView.tsx");
  const storePage = readSource("views/new/StorePage.tsx");
  const installSheet = readSource("views/new/InstallSheet.tsx");
  const installExecution = readSource("views/new/InstallExecution.tsx");
  const useInstallAttempt = readSource("views/new/use-install-attempt.ts");
  const installViewCss = readSource("views/new/install-view.css");

  describe("Wave 6 E#1-E#8 + G#4 + F#5 install journeys", () => {
    test("E#1: fixes Choose-from-repository deadlock, rechecks Store inventory on Install, and wires offline-guarded intent preloading", () => {
      // Capture clickedRoute inside install() and check against installPageIdentity rather than stale mount-time candidateRoute.
      expect(appInstallPage).toContain("const candidateIdentity = installPageIdentity(location.pathname, location.search);");
      expect(appInstallPage).toContain("const clickedRoute = `${location.pathname}${location.search}`;");
      expect(appInstallPage).toContain("installPageIdentity(location.pathname, location.search) !== candidateIdentity");
      expect(appInstallPage).toContain("`${location.pathname}${location.search}` !== clickedRoute");

      // A card only opens detail. Reuse the session-scoped inventory once,
      // then refresh it on the explicit Install before creating an attempt.
      expect(appInstallPage).toContain("let reuseProjectionOnce = Boolean(transferredProjection);");
      expect(appInstallPage).not.toContain("matchedDirectInstall");
      expect(appInstallPage).toContain("checkInventory ? refetchInstalledApps() : undefined");

      // Offline-guarded intent preloading for AppInstallPage (from StoreBrowser) and InstallScreen (from Install button).
      expect(installView).toContain("const preloadListing = () => {");
      expect(installView).toContain('if (typeof navigator !== "undefined" && navigator.onLine === false) return;');
      expect(installView).toContain("void AppInstallPage.preload().catch(() => {});");
      expect(installView).toContain("onPreloadListing={preloadListing}");
      expect(appInstallPage).toContain("const preloadInstallScreen = () => {");
      expect(appInstallPage).toContain("void InstallScreen.preload().catch(() => {});");
      expect(appInstallPage).toContain("onPointerEnter={preloadInstallScreen}");
      expect(appInstallPage).toContain("onFocus={preloadInstallScreen}");
      expect(appInstallPage).toContain("onTouchStart={preloadInstallScreen}");
    });

    test("E#2: preserves Back-to-Store history entry for the app page, PendingStoreApp and saved activity", () => {
      expect(installView).toContain("const key = catalogCache.historyEntryKey;");
      expect(installView).not.toContain("const key = !directInstall &&");
      expect(installView).toContain("backToStore={selection.backToStore}");
      expect(appInstallPage).toContain("state={installHistoryState(location)}");
    });

    test("E#3: retains same-scope installedApps while refreshing and keeps completing Store rows in stage 'refreshing'", () => {
      expect(storePage).toContain('installedApps.state === "refreshing" &&');
      expect(storePage).toContain('{ ...item, stage: "refreshing" }');
      expect(storePage).toContain("checkingRoute={checkingRoute}");
    });

    test("E#3 (reactive): useInstalledAppTargets retains same-scope openRoutes during background additions and clears on workspace switch", async () => {
      const child = Bun.spawn(
        [process.execPath, "test", "--conditions=browser", import.meta.path],
        {
          env: { ...process.env, TAKOSUMI_WAVE6_INSTALL_ROUTE_CLIENT: "1" },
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
      expect(stderr).toContain("2 pass");
      expect(stderr).toContain("0 fail");
    }, 10_000);

    test("E#4: exposes Manage app recovery on failed/readiness/activation_failed Apply and follows newer retry runs in PlanReview", () => {
      const readinessBlock = installExecution.slice(
        installExecution.indexOf("(readinessFailure() || readinessPaused())"),
        installExecution.indexOf("<Show when={failed()}>"),
      );
      expect(readinessBlock).toContain("isInstall() && isApplyRun(current().type)");
      expect(readinessBlock).toContain('href={appPageHref(props.capsuleId)}');

      const failedBlock = installExecution.slice(
        installExecution.indexOf("<Show when={failed()}>"),
        installExecution.indexOf("<Show when={runLatest()}>\n        {placeDetails("),
      );
      expect(failedBlock).toContain("<Show when={isInstall() && isApplyRun(current().type)}>");
      expect(failedBlock).toContain('{t("installStore.manageApp")}');

      const activationBlock = installExecution.slice(
        installExecution.indexOf('<Show when={applyUnconfirmed() || stalePlan() || readinessState() === "activation_failed"}>'),
      );
      expect(activationBlock).toContain('readinessState() === "activation_failed" && isInstall() && isApplyRun(runLatest()?.type)');
      expect(activationBlock).toContain('readinessState() === "activation_failed" ? runLatest()?.id : undefined');
      expect(activationBlock).toContain("{(id) => runDetailsButton(id())}");

      expect(installSheet).toContain("(candidate.status === \"failed\" || candidate.status === \"cancelled\" || candidate.status === \"expired\")");
      expect(installSheet).toContain("Date.parse(retryCandidate.createdAt)");
      expect(installSheet).toContain("Date.parse(candidate.createdAt)");
      expect(installSheet).toContain("Number.isFinite(retryAt) && Number.isFinite(candidateAt) && retryAt >= candidateAt");
      expect(installSheet).toContain("!isTerminalRunStatus(retryCandidate.status)");
      expect(installSheet).toContain('(retryCandidate.type === "plan" && retryCandidate.status === "succeeded")');
      expect(installSheet).toContain("initialRunId: retryCandidate.id");

      // Post-Apply retry invariants: viewing a retried plan when a prior background Apply receipt exists
      // must keep hasSeenApply true so Discard and Restart-with-latest-source are never re-exposed.
      expect(installExecution).toContain("createSignal(Boolean(props.backgroundApplyId))");
      expect(installExecution).toContain("hasSeenApplyState() || Boolean(props.backgroundApplyId)");
      expect(installExecution).toContain("if (props.backgroundApplyId || isApplyRun(runLatest()?.type)) setHasSeenApply(true);");
    });

    test("E#6: offers Edit version or connection on editable pre-input failures and preserves GitInstallPage return context", () => {
      expect(installAttemptRunner).toContain('code === "source_sync_failed"');
      expect(installAttemptRunner).toContain('code === "required_output_not_declared"');
      expect(installAttemptRunner).toContain('code.startsWith("install_module_")');
      expect(installAttemptRunner).toContain('code.startsWith("repository_install_module_")');
      expect(installAttemptRunner).toContain('t("installStore.problem.editSource")');
      expect(installAttemptRunner).toContain("if (!(await attempt.discard()) || disposed) return;");
      expect(installAttemptRunner).toContain("props.onEditSourceReady(openPrivate);");
      expect(appInstallPage).toContain("setOpenSourceFields(true)");
      expect(appInstallPage).toContain("setOpenPrivateSource(true)");
      expect(appInstallPage).toMatch(/createEffect\(on\(attemptId,\s*\(\)\s*=>\s*\{\s*setOpenSourceFields\(false\);\s*setOpenPrivateSource\(false\);\s*\},\s*\{\s*defer:\s*true\s*\}\)\);/u);
      expect(appInstallPage).toMatch(/if \(!openSourceFields\(\)\) return;\s*element\.open = true;\s*setOpenSourceFields\(false\);/u);
      expect(appInstallPage).toMatch(/if \(!openPrivateSource\(\)\) return;\s*element\.open = true;\s*setOpenPrivateSource\(false\);/u);

      // Shared .install-status-notice styles live in signed-in components-app.css (split from views.css in Wave 11B) so direct /new?... visits style it.
      const componentsAppCss = readSource("styles/components-app.css");
      const appViewsCss = readSource("styles/app-views.css");
      expect(componentsAppCss).toContain(".install-status-notice {");
      expect(componentsAppCss).toContain(".install-status-notice .tg-btn { min-height: 44px; }");
      expect(appViewsCss).not.toContain(".install-status-notice");

      const gitPage = readSource("views/new/GitInstallPage.tsx");
      expect(gitPage).toContain("novalidate");
      expect(gitPage).toContain('type="url"');
      expect(gitPage).toContain('inputmode="url"');
      expect(gitPage).toContain("gitInput?.focus()");
      expect(gitPage).toContain("providerConnectionsHrefForInstallReturn(returnPath)");
      expect(gitPage).toContain(": PROVIDER_CONNECTIONS_PATH");
    });

    test("E#7: prevents Cloudflare public-URL false settings block, focuses Custom URL input, and stabilizes completion primary CTA", () => {
      expect(useInstallAttempt).toContain("resolvingPublicUrl: awaitingAutoPublicUrl()");
      expect(installSheet).not.toContain(
        "revealWhen(el, () => standardUrl() && !suggestedUrl() && !attempt().settingsChoicesLoading())",
      );
      expect(installSheet).toContain("customUrlInput?.focus()");

      const completeBlock = installAttemptRunner.slice(
        installAttemptRunner.indexOf('data-testid="install-complete"'),
        installAttemptRunner.indexOf("function AttemptProblem("),
      );
      // Both the plain and the handoff finish page show the one wait.
      expect(completeBlock.match(/fallback=\{completionWait\(\)\}/gu)).toHaveLength(2);
      const wait = installAttemptRunner.slice(
        installAttemptRunner.indexOf("const completionWait ="),
        installAttemptRunner.indexOf("const reloadCompletionScreen ="),
      );
      expect(wait).toMatch(/<span class="iv-complete-reading" role="status">\s*<Spinner size=\{18\} decorative \/>/u);
      expect(wait).toContain('<span class="iv-complete-reading-text">');
      expect(wait).toContain('"installStore.progress.startingApp" : "installStore.progress.finalizingHuman"');
      expect(completeBlock).toContain(
        'variant={done().screen === "empty" || done().screen === "unavailable" ? "primary" : done().url ? "ghost" : "secondary"}',
      );
    });

    test("E#8 & F#5: preserves cross-locale listing fallback and vertical separation on .iv-app-summary", () => {
      const pendingStoreApp = readSource("views/new/PendingStoreApp.tsx");
      expect(appInstallPage).toContain("const localizedListingText =");
      expect(pendingStoreApp).toContain("props.listing.name.en?.trim() ||");
      expect(pendingStoreApp).toContain("props.listing.name.ja?.trim() ||");
      expect(installViewCss).toContain("margin: var(--tg-s-5) 0;");
    });
  });
} else {
  const target = new EventTarget() as EventTarget & {
    localStorage: Storage;
    history: { length: number; state: unknown; replaceState: (next: unknown) => void };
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
    state: { _depth: 0 },
    replaceState(next) { this.state = next; },
  };
  target.location = new URL("https://dashboard.test/new");
  Object.defineProperty(globalThis, "window", { configurable: true, value: target });

  const solid = await import(
    resolve(import.meta.dir, "../../../../../dashboard/node_modules/solid-js/dist/solid.js")
  );
  const { useInstalledAppTargets } = await import(
    "../../../../../dashboard/src/views/new/install-route.ts"
  );
  const { resetAppOwnershipCache } = await import(
    "../../../../../dashboard/src/lib/control-api.ts"
  );
  const { setCurrentWorkspaceId } = await import(
    "../../../../../dashboard/src/lib/workspace-state.ts"
  );

  const realFetch = globalThis.fetch;
  const settle = (ms = 20) => new Promise((done) => setTimeout(done, ms));

  function deferred() {
    let resolveResponse!: (res: Response) => void;
    const promise = new Promise<Response>((done) => { resolveResponse = done; });
    return { resolve: resolveResponse, promise };
  }

  function homeApp(capsuleId: string, url: string) {
    return {
      capsuleId,
      name: capsuleId,
      state: "installed",
      role: "owner",
      screens: [{ interfaceId: "main", title: "Main", url }],
    };
  }

  afterEach(() => {
    globalThis.fetch = realFetch;
    resetAppOwnershipCache();
    setCurrentWorkspaceId("");
  });

  test("retains same-scope openRoutes during background additions while marking only new capsuleIds checking", async () => {
    setCurrentWorkspaceId("ws-1");
    let callCount = 0;
    const secondFetch = deferred();
    globalThis.fetch = (async () => {
      callCount += 1;
      if (callCount === 1) {
        return Response.json({
          projection: "home",
          apps: [homeApp("cap-a", "https://a.example.test/")],
        });
      }
      return secondFetch.promise;
    }) as typeof fetch;

    await solid.createRoot(async (dispose: () => void) => {
      const [targets, setTargets] = solid.createSignal([
        { capsuleId: "cap-a", state: "installed" as const },
      ]);
      const routes = useInstalledAppTargets(targets, () => "principal-1", () => "account-1");
      try {
        await settle(40);
        expect(routes.checkingRoute("cap-a")).toBe(false);
        expect(routes.appUrls().get("cap-a")).toBe("https://a.example.test/");
        expect(routes.openRoutes().has("cap-a")).toBe(true);

        // Background install completes and adds cap-b; cap-a must NOT blink out while cap-b resolves.
        resetAppOwnershipCache();
        setTargets([
          { capsuleId: "cap-a", state: "installed" as const },
          { capsuleId: "cap-b", state: "installed" as const },
        ]);
        await settle(10);
        expect(routes.checkingRoutes()).toBe(true);
        expect(routes.checkingRoute("cap-a")).toBe(false);
        expect(routes.checkingRoute("cap-b")).toBe(true);
        expect(routes.openRoutes().has("cap-a")).toBe(true);
        expect(routes.appUrls().get("cap-a")).toBe("https://a.example.test/");

        secondFetch.resolve(
          Response.json({
            projection: "home",
            apps: [
              homeApp("cap-a", "https://a.example.test/"),
              homeApp("cap-b", "https://b.example.test/"),
            ],
          }),
        );
        await settle(40);
        expect(routes.checkingRoutes()).toBe(false);
        expect(routes.checkingRoute("cap-a")).toBe(false);
        expect(routes.checkingRoute("cap-b")).toBe(false);
        expect(routes.appUrls().get("cap-b")).toBe("https://b.example.test/");
      } finally {
        dispose();
      }
    });
  });

  test("clears retained openRoutes immediately when workspace scope changes", async () => {
    setCurrentWorkspaceId("ws-1");
    let callCount = 0;
    const ws2Fetch = deferred();
    globalThis.fetch = (async () => {
      callCount += 1;
      if (callCount === 1) {
        return Response.json({
          projection: "home",
          apps: [homeApp("cap-a", "https://a.example.test/")],
        });
      }
      return ws2Fetch.promise;
    }) as typeof fetch;

    await solid.createRoot(async (dispose: () => void) => {
      const [targets, setTargets] = solid.createSignal([
        { capsuleId: "cap-a", state: "installed" as const },
      ]);
      const routes = useInstalledAppTargets(targets, () => "principal-1", () => "account-1");
      try {
        await settle(40);
        expect(routes.openRoutes().has("cap-a")).toBe(true);

        // Switching workspaces must blank prior-scope launch targets immediately.
        resetAppOwnershipCache();
        setCurrentWorkspaceId("ws-2");
        setTargets([{ capsuleId: "cap-a", state: "installed" as const }]);
        await settle(10);
        expect(routes.openRoutes().size).toBe(0);
        expect(routes.checkingRoute("cap-a")).toBe(true);

        ws2Fetch.resolve(
          Response.json({
            projection: "home",
            apps: [homeApp("cap-a", "https://ws2-a.example.test/")],
          }),
        );
        await settle(40);
        expect(routes.appUrls().get("cap-a")).toBe("https://ws2-a.example.test/");
      } finally {
        dispose();
      }
    });
  });
}
