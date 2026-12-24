/**
 * Wave 8B regression tests for splitting AppInstallPage into a lightweight
 * Store Detail Shell and lazy InstallAttemptRunner chunk, narrowing
 * control-api domain imports across views/new, and isolating chunk/offline
 * failures behind a local ErrorBoundary without wiping out the Store detail.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "../../../../..");
const dashboardSrc = resolve(root, "dashboard/src");
const readNew = (file: string) => readFileSync(resolve(dashboardSrc, "views/new", file), "utf8");

if (Bun.env.TAKOSUMI_WAVE8B_RUNNER_CLIENT !== "1") {
  const appInstallPage = readNew("AppInstallPage.tsx");
  const installAttemptRunner = readNew("InstallAttemptRunner.tsx");
  const installRunner = readNew("install-runner.ts");
  const installView = readNew("InstallView.tsx");
  const storePage = readNew("StorePage.tsx");
  const installSheet = readNew("InstallSheet.tsx");
  const installExecution = readNew("InstallExecution.tsx");
  const installRunPolling = readNew("install-run-polling.ts");
  const installStartReceipt = readNew("install-start-receipt.ts");

  describe("Wave 8B AppInstallPage shell vs lazy InstallAttemptRunner", () => {
    test("keeps AppInstallPage free of attempt controller, completion, and heavy control-api static imports", () => {
      for (const forbidden of [
        "./use-install-attempt.ts",
        "./install-attempt.ts",
        "./install-start-receipt.ts",
        "./install-input-return.ts",
        "../../lib/ui-surface-interfaces.ts",
        "../../lib/capsule-list.ts",
        "../app/AppPhoneSection.tsx",
        "../../lib/control-api.ts",
        "../../lib/control-api-install.ts",
        "../../lib/control-api-runs.ts",
      ]) {
        expect(appInstallPage, `AppInstallPage must not import ${forbidden}`).not.toContain(forbidden);
      }
      // Private Git connections are dynamically imported only after opening the disclosure.
      expect(appInstallPage).not.toMatch(/^import\b[^;\n]*control-api-connections(?:-read)?\.ts/mu);
      expect(appInstallPage).toContain('import("../../lib/control-api-connections-read.ts")');
      expect(appInstallPage).not.toContain('import("../../lib/control-api-connections.ts")');
      expect(appInstallPage).toContain('import("../../lib/provider-connections.ts")');

      // InstallView and StorePage also avoid pulling sha2/control-api-install via install-start-receipt,
      // and co-locate clearLegacyStoreInstallReceipts in install-route.ts to avoid a micro-chunk.
      expect(storePage).toContain("clearLegacyStoreInstallReceipts");
      expect(storePage).toContain('from "./install-route.ts"');
      expect(installView).not.toContain('from "./install-start-receipt.ts"');
      expect(storePage).not.toContain('from "./install-start-receipt.ts"');
      expect(installView).not.toContain("../../lib/control-api.ts");
      expect(storePage).not.toContain("../../lib/control-api.ts");
    });

    test("narrows control-api domain imports across InstallSheet, InstallExecution, polling, and receipts", () => {
      for (const [name, source] of [
        ["InstallSheet.tsx", installSheet],
        ["InstallExecution.tsx", installExecution],
        ["install-run-polling.ts", installRunPolling],
        ["install-start-receipt.ts", installStartReceipt],
      ] as const) {
        expect(source, `${name} must not import broad control-api.ts barrel`).not.toContain(
          'from "../../lib/control-api.ts"',
        );
      }
      expect(installSheet).toContain('from "../../lib/control-api-app-view.ts"');
      expect(installSheet).toContain('from "../../lib/control-api-connections.ts"');
      expect(installSheet).toContain('from "../../lib/control-api-runs.ts"');
      expect(installExecution).toContain('from "../../lib/control-api-core.ts"');
      expect(installExecution).toContain('from "../../lib/control-api-apps.ts"');
      expect(installExecution).toContain('from "../../lib/control-api-runs.ts"');
      expect(installRunPolling).toContain('from "../../lib/control-api-core.ts"');
      expect(installStartReceipt).toContain('from "../../lib/control-api-install.ts"');
    });

    test("wires lazy routeModule InstallAttemptRunner, online-guarded intent preload, and local ErrorBoundary recovery", () => {
      expect(installRunner).toContain("lazy(routeModule(");
      expect(installRunner).toContain('import("./InstallAttemptRunner.tsx")');

      // Online-guarded preloading on Install CTA intent and InstallView 1-tap / reopen entry.
      expect(appInstallPage).toContain("void InstallAttemptRunner.preload().catch(() => {});");
      expect(appInstallPage).toContain("void InstallScreen.preload().catch(() => {});");
      expect(installView).toContain('import("./install-runner.ts").then(({ InstallAttemptRunner }) => InstallAttemptRunner.preload())');
      expect(installView).toContain('import("./install-screen.ts").then(({ InstallScreen }) => InstallScreen.preload())');

      // Local ErrorBoundary + Suspense around lazy InstallAttemptRunner keeps Store detail intact on failure.
      expect(appInstallPage).toContain("<ErrorBoundary fallback={runnerErrorFallback}>");
      expect(appInstallPage).toContain("<Suspense fallback={preparing()}>");
      expect(appInstallPage).toContain("<InstallAttemptRunner");
      expect(appInstallPage).toContain('data-testid="install-runner-load-error"');
      expect(appInstallPage).toContain('role="alert"');
      expect(appInstallPage).toContain("|| (runnerLoadError() && !attemptId())");

      // runnerErrorFallback follows the repo's reactive offline vs stale-asset recovery contract.
      const fallbackBlock = appInstallPage.slice(
        appInstallPage.indexOf("const runnerErrorFallback ="),
        appInstallPage.indexOf("// A source on its own fits beneath the name."),
      );
      expect(fallbackBlock).toContain("error instanceof OfflineRouteError");
      expect(fallbackBlock).toContain("failedRouteModule(error)");
      expect(fallbackBlock).toContain("isLikelyStaleAssetError(error)");
      expect(fallbackBlock).toContain("if (!unrequested && !staleAsset) throw error;");
      expect(fallbackBlock).toContain('console.error("[dashboard] Install runner error", error)');
      expect(fallbackBlock).toContain("createOfflineState()");
      expect(fallbackBlock).toContain("cancelDashboardRecovery(error)");
      expect(fallbackBlock).toContain("reloadForStaleAsset(error)");
      expect(fallbackBlock).toContain("reloadDashboard(error)");
      expect(fallbackBlock).toContain("checkingDashboardAsset(error)");
      expect(fallbackBlock).toContain('t("errorBoundary.reload")');
      expect(fallbackBlock).toContain('t("errorBoundary.tryAgain")');
      expect(fallbackBlock).toContain('"errorBoundary.routeReconnected"');
      expect(fallbackBlock).toContain('"errorBoundary.routeInterrupted"');
      expect(fallbackBlock).toContain("<Show when={!staleAsset}>");
      expect(fallbackBlock).toContain("if (id) retry();");

      // Blocking #3: never initialize or force runnerActive from attemptId alone, and clear when idle.
      expect(appInstallPage).toContain("const [runnerActive, setRunnerActive] = createSignal(false);");
      expect(appInstallPage).not.toContain("createSignal(Boolean(installAttemptId(location.search)))");
      expect(appInstallPage).not.toContain("if (attemptId()) setRunnerActive(true);");
      expect(appInstallPage).toContain("if (!attemptId() && !pendingStart() && !runner()) setRunnerActive(false);");
      expect(appInstallPage).toContain(
        "const showRunner = () => runnerActive() || Boolean(attemptId()) || Boolean(runner());",
      );

      // Blocking #4: capture install start snapshot, invalidate stale pendingStart, and prevent dual render.
      expect(appInstallPage).toContain("const startWorkspaceId = currentWorkspaceId();");
      expect(appInstallPage).toContain("const startRef = ref().trim();");
      expect(appInstallPage).toContain("const startSourceAuthId = selected?.id;");
      expect(appInstallPage).toContain("currentWorkspaceId() === startWorkspaceId");
      expect(appInstallPage).toContain("!submitted()");
      expect(appInstallPage).toContain("!activityUnavailable()");
      expect(appInstallPage).toContain("ref().trim() === startRef");
      expect(appInstallPage).toContain("pending.options.isCurrent?.() === false");
      expect(appInstallPage).toContain("[ref, () => selectedSourceAuth()?.id, choosingStoreConfiguration, currentWorkspaceId]");
      expect(appInstallPage).toContain('stage() === "candidate" && pendingStart() === undefined &&');

      // Polish #1 & #2: atomic batch for pendingStart+runnerActive and single preparing <Match>.
      expect(appInstallPage).toMatch(/batch\(\(\) => \{\s*setPendingStart\(\{ candidate, options: startOptions \}\);\s*setRunnerActive\(true\);\s*\}\);/u);
      expect(installAttemptRunner).toContain(
        '<Match when={stage() === "starting" || stage() === "loading" || (stage() === "candidate" && props.pendingStart() !== undefined)}>',
      );

      // Active runner owns useInstallAttempt, completion screen, isolated AppPhoneSection boundary, and AttemptProblem.
      expect(installAttemptRunner).toContain("useInstallAttempt(");
      expect(installAttemptRunner).toContain("listAuthorizedUiSurfaces(");
      expect(installAttemptRunner).toContain('import("../app/AppPhoneSection.tsx")');
      expect(installAttemptRunner).toContain("function AttemptProblem(");
      const phoneBlock = installAttemptRunner.slice(
        installAttemptRunner.indexOf('data-testid="installed-phone-options"'),
        installAttemptRunner.indexOf("</details>", installAttemptRunner.indexOf('data-testid="installed-phone-options"')),
      );
      expect(phoneBlock).toContain("<ErrorBoundary fallback=");
      expect(phoneBlock).toContain("<PhoneSectionLoadError error={error} retry={retry} isDisposed={() => disposed} />");
      expect(phoneBlock).toContain("<AppPhoneSection url={url()} appName={props.title()} />");
      expect(installAttemptRunner).toContain('data-testid="installed-phone-load-error"');
      expect(installAttemptRunner.indexOf('data-testid="installed-phone-options"')).toBeGreaterThan(
        installAttemptRunner.indexOf('data-testid="install-complete"'),
      );
    });

    test("install-labels.ts and install-legacy-receipts.ts keep exact re-export parity", async () => {
      const labels = await import("../../../../../dashboard/src/views/new/install-labels.ts");
      const attempt = await import("../../../../../dashboard/src/views/new/install-attempt.ts");
      const legacy = await import("../../../../../dashboard/src/views/new/install-legacy-receipts.ts");
      const receipt = await import("../../../../../dashboard/src/views/new/install-start-receipt.ts");

      expect(attempt.repositoryLabel).toBe(labels.repositoryLabel);
      expect(attempt.versionLabel).toBe(labels.versionLabel);
      expect(attempt.versionSummaryLabel).toBe(labels.versionSummaryLabel);
      expect(receipt.clearLegacyStoreInstallReceipts).toBe(legacy.clearLegacyStoreInstallReceipts);
      expect(labels.repositoryLabel("https://github.com/example/app.git")).toBe("github.com/example/app");
      expect(labels.versionLabel("0123456789abcdef0123456789abcdef01234567")).toBe("0123456");
      expect(labels.versionLabel("HEAD")).toBeUndefined();
    });

    test("lazy runner handoff consumes pendingStart once, survives offline Retry, and resets cleanly on Cancel", async () => {
      const child = Bun.spawn(
        [process.execPath, "test", "--conditions=browser", import.meta.path],
        {
          env: { ...process.env, TAKOSUMI_WAVE8B_RUNNER_CLIENT: "1" },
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
      expect(stderr).toContain("7 pass");
      expect(stderr).toContain("0 fail");
    }, 10_000);
  });
} else {
  // Minimal browser event/storage globals for testing real offline + chunk-reload modules.
  const storageMap = new Map<string, string>();
  const reloadCalls: string[] = [];
  const winTarget = new EventTarget() as EventTarget & {
    navigator: { onLine: boolean };
    location: { href: string; origin: string; reload: () => void };
    sessionStorage: Storage;
    setTimeout: typeof setTimeout;
    clearTimeout: typeof clearTimeout;
  };
  let onlineFlag = true;
  const mockNavigator = {
    get onLine() {
      return onlineFlag;
    },
    set onLine(value: boolean) {
      onlineFlag = value;
    },
  };
  winTarget.navigator = mockNavigator;
  winTarget.location = {
    href: "https://app.takosumi.test/new?git=https%3A%2F%2Fgithub.com%2Fexample%2Fapp.git",
    origin: "https://app.takosumi.test",
    reload() {
      reloadCalls.push(this.href);
    },
  };
  winTarget.sessionStorage = {
    get length() { return storageMap.size; },
    clear() { storageMap.clear(); },
    getItem(key: string) { return storageMap.get(key) ?? null; },
    key(index: number) { return [...storageMap.keys()][index] ?? null; },
    removeItem(key: string) { storageMap.delete(key); },
    setItem(key: string, value: string) { storageMap.set(key, value); },
  };
  winTarget.setTimeout = setTimeout;
  winTarget.clearTimeout = clearTimeout;
  const docTarget = new EventTarget();
  Object.defineProperty(globalThis, "window", { configurable: true, value: winTarget });
  Object.defineProperty(globalThis, "document", { configurable: true, value: docTarget });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: mockNavigator });
  Object.defineProperty(globalThis, "location", { configurable: true, value: winTarget.location });

  const solid = await import(
    resolve(root, "dashboard/node_modules/solid-js/dist/solid.js")
  );
  const { createOfflineState, OfflineRouteError } = await import(
    "../../../../../dashboard/src/lib/offline.ts"
  );
  const {
    isLikelyStaleAssetError,
    reloadDashboard,
    reloadForStaleAsset,
  } = await import(
    "../../../../../dashboard/src/lib/chunk-reload.ts"
  );
  const { failedRouteModule } = await import(
    "../../../../../dashboard/src/lib/route-module.ts"
  );

  interface Candidate {
    readonly url: string;
    readonly ref: string;
    readonly authConnectionId?: string;
  }
  interface StartReq {
    readonly candidate: Candidate;
    readonly options: { readonly isCurrent: () => boolean };
  }
  interface Handle {
    readonly stage: () => string;
    readonly start: (candidate: Candidate, options: { readonly isCurrent: () => boolean }) => void;
  }

  function createShellBridge(initialAttemptId?: string) {
    let disposed = false;
    const [sessionValid, setSessionValid] = solid.createSignal(true);
    const [workspaceId, setWorkspaceId] = solid.createSignal("ws_1");
    const [ref, setRef] = solid.createSignal("");
    const [sourceChoiceId, setSourceChoiceId] = solid.createSignal<string | undefined>(undefined);
    const [choosing, setChoosing] = solid.createSignal(false);
    const [submitted, setSubmitted] = solid.createSignal(false);
    const [activityUnavailable, setActivityUnavailable] = solid.createSignal(false);
    const [attemptId, setAttemptId] = solid.createSignal<string | undefined>(initialAttemptId);
    const [runner, setRunner] = solid.createSignal<Handle | undefined>(undefined);
    const [runnerActive, setRunnerActive] = solid.createSignal(false);
    const [runnerLoadError, setRunnerLoadError] = solid.createSignal(false);
    const [pendingStart, setPendingStart] = solid.createSignal<StartReq | undefined>(undefined);

    const runnerCleanups: (() => void)[] = [];
    solid.onCleanup(() => {
      disposed = true;
      for (const stop of runnerCleanups) stop();
      runnerCleanups.length = 0;
    });

    // Blocking #3: never force runnerActive from attemptId; clear when idle.
    solid.createEffect(() => {
      if (!attemptId() && !pendingStart() && !runner()) setRunnerActive(false);
    });

    const showRunner = () => runnerActive() || Boolean(attemptId()) || Boolean(runner());
    const stage = () => runner()?.stage() ?? (attemptId() ? "loading" : "candidate");
    const selectedSourceAuth = () => (stage() === "candidate" ? sourceChoiceId() : undefined);
    const startingDirect = () =>
      stage() === "starting" || (stage() === "candidate" && pendingStart() !== undefined);
    const showStoreDetails = () =>
      (stage() === "candidate" && !startingDirect()) || (runnerLoadError() && !attemptId());
    const showCandidateActivity = () =>
      !runnerLoadError() &&
      stage() === "candidate" &&
      pendingStart() === undefined &&
      (submitted() || activityUnavailable());

    // Simulate ErrorBoundary onCleanup when <Show when={showRunner()}> unmounts.
    solid.createEffect(() => {
      if (!showRunner()) setRunnerLoadError(false);
    });

    const clearPendingRunnerStart = () => {
      solid.batch(() => {
        setPendingStart(undefined);
        if (!attemptId() && !runner()) setRunnerActive(false);
      });
    };

    // Blocking #4: invalidate stale pendingStart / runnerLoadError on concurrent changes or edits.
    solid.createEffect(() => {
      const pending = pendingStart();
      if (!pending) return;
      if (attemptId() || submitted() || activityUnavailable() || pending.options.isCurrent() === false) {
        clearPendingRunnerStart();
      }
    });
    solid.createEffect(solid.on(
      [ref, selectedSourceAuth, choosing, workspaceId],
      () => {
        if (!pendingStart() && !runnerLoadError()) return;
        clearPendingRunnerStart();
      },
      { defer: true },
    ));

    let shellPreparingMounts = 0;
    solid.createEffect(() => {
      if (!showRunner() && startingDirect()) shellPreparingMounts += 1;
    });

    const triggerStart = (url: string) => {
      if (pendingStart() !== undefined) return;
      const startWorkspaceId = workspaceId();
      const startRef = ref().trim();
      const startSourceAuthId = selectedSourceAuth();
      const startChoosing = choosing();
      const candidate: Candidate = {
        url,
        ref: ref(),
        ...(startSourceAuthId ? { authConnectionId: startSourceAuthId } : {}),
      };
      const startOptions = {
        isCurrent: () =>
          !disposed &&
          sessionValid() &&
          workspaceId() === startWorkspaceId &&
          !submitted() &&
          !activityUnavailable() &&
          choosing() === startChoosing &&
          ref().trim() === startRef &&
          (stage() === "candidate" ? selectedSourceAuth() : startSourceAuthId ? sourceChoiceId() : undefined) ===
            startSourceAuthId,
      };
      const live = runner();
      if (live) {
        live.start(candidate, startOptions);
        return startOptions;
      }
      solid.batch(() => {
        setPendingStart({ candidate, options: startOptions });
        setRunnerActive(true);
      });
      return startOptions;
    };

    const mountRunner = (initialStage = "candidate") => {
      const [runnerStage, setRunnerStage] = solid.createSignal(initialStage);
      let runnerDisposed = false;
      const starts: Candidate[] = [];
      const handle: Handle = {
        stage: runnerStage,
        start(candidate, options) {
          if (!options.isCurrent()) return;
          starts.push(candidate);
          setRunnerStage("starting");
        },
      };
      let disposeRunner: (() => void) | undefined;
      solid.createRoot((dispose: () => void) => {
        disposeRunner = dispose;
        runnerCleanups.push(dispose);
        solid.onMount(() => {
          setRunner(handle);
        });
        solid.onCleanup(() => {
          runnerDisposed = true;
          if (runner() === handle) setRunner(undefined);
        });
        solid.createEffect(() => {
          const pending = pendingStart();
          if (!pending) return;
          solid.batch(() => {
            setRunner(handle);
            setPendingStart((current: StartReq | undefined) => (current === pending ? undefined : current));
            handle.start(pending.candidate, pending.options);
          });
        });
      });
      solid.createRoot((disposeWatch: () => void) => {
        runnerCleanups.push(disposeWatch);
        solid.createEffect(() => {
          if (!showRunner()) disposeRunner?.();
        });
      });
      return {
        starts,
        setRunnerStage,
        isDisposed: () => runnerDisposed,
        unmount: () => disposeRunner?.(),
      };
    };

    return {
      attemptId,
      setAttemptId,
      setSessionValid,
      workspaceId,
      setWorkspaceId,
      ref,
      setRef,
      sourceChoiceId,
      setSourceChoiceId,
      choosing,
      setChoosing,
      submitted,
      setSubmitted,
      activityUnavailable,
      setActivityUnavailable,
      showRunner,
      stage,
      startingDirect,
      showStoreDetails,
      showCandidateActivity,
      runnerActive,
      runnerLoadError,
      setRunnerLoadError,
      pendingStart,
      setPendingStart,
      setRunnerActive,
      getShellPreparingMounts: () => shellPreparingMounts,
      triggerStart,
      mountRunner,
    };
  }

  test("stays idle on Store browse and consumes pendingStart strictly once on Install click without double-mounting preparing", async () => {
    await solid.createRoot(async (dispose: () => void) => {
      try {
        const shell = createShellBridge();
        expect(shell.showRunner()).toBe(false);
        expect(shell.stage()).toBe("candidate");
        expect(shell.showStoreDetails()).toBe(true);

        // Rapid double click before chunk finishes loading arms exactly one start in a single batch.
        shell.triggerStart("https://github.com/example/app.git");
        shell.triggerStart("https://github.com/example/app.git");
        expect(shell.showRunner()).toBe(true);
        expect(shell.startingDirect()).toBe(true);
        expect(shell.showStoreDetails()).toBe(false);
        expect(shell.getShellPreparingMounts()).toBe(0);

        const mounted = shell.mountRunner();
        await Promise.resolve();
        expect(mounted.starts).toEqual([{ url: "https://github.com/example/app.git", ref: "" }]);
        expect(shell.pendingStart()).toBeUndefined();
        expect(shell.stage()).toBe("starting");
        expect(shell.startingDirect()).toBe(true);

        // If start later fails back to candidate, a retry invokes the live runner directly.
        mounted.setRunnerStage("candidate");
        expect(shell.showStoreDetails()).toBe(true);
        shell.triggerStart("https://github.com/example/app.git");
        expect(mounted.starts).toHaveLength(2);
        expect(shell.stage()).toBe("starting");
      } finally {
        dispose();
      }
    });
  });

  test("preserves Store details on chunk load error and completes pendingStart on Retry", async () => {
    await solid.createRoot(async (dispose: () => void) => {
      try {
        const shell = createShellBridge();
        shell.triggerStart("https://github.com/example/app.git");
        // Chunk load fails offline -> ErrorBoundary sets runnerLoadError(true).
        shell.setRunnerLoadError(true);
        expect(shell.showStoreDetails()).toBe(true);
        expect(shell.pendingStart()?.candidate).toEqual({
          url: "https://github.com/example/app.git",
          ref: "",
        });

        // User clicks Retry once online -> ErrorBoundary clears error and mounts runner.
        shell.setRunnerLoadError(false);
        const mounted = shell.mountRunner();
        await Promise.resolve();
        expect(mounted.starts).toEqual([{ url: "https://github.com/example/app.git", ref: "" }]);
        expect(shell.stage()).toBe("starting");
      } finally {
        dispose();
      }
    });
  });

  test("Cancel clears pendingStart and runnerActive while deep-linked attemptId mounts immediately in loading stage", () => {
    solid.createRoot((dispose: () => void) => {
      try {
        const shell = createShellBridge();
        shell.triggerStart("https://github.com/example/app.git");
        shell.setRunnerLoadError(true);
        solid.batch(() => {
          shell.setPendingStart(undefined);
          shell.setRunnerActive(false);
          shell.setRunnerLoadError(false);
        });
        expect(shell.showRunner()).toBe(false);
        expect(shell.stage()).toBe("candidate");
        expect(shell.showStoreDetails()).toBe(true);

        const deepLink = createShellBridge("gip_0123456789abcdef");
        expect(deepLink.runnerActive()).toBe(false);
        expect(deepLink.showRunner()).toBe(true);
        expect(deepLink.stage()).toBe("loading");
        expect(deepLink.showStoreDetails()).toBe(false);
      } finally {
        dispose();
      }
    });
  });

  test("navigating Back from failed ?installPlan= clears showRunner() and runnerLoadError cleanly", async () => {
    await solid.createRoot(async (dispose: () => void) => {
      try {
        // Deep-linked ?installPlan= fails to load its chunk -> runnerLoadError active.
        const shell = createShellBridge("gip_0123456789abcdef");
        let retries = 0;
        solid.createEffect(solid.on(shell.attemptId, (id: string | undefined) => {
          if (id) retries += 1;
        }, { defer: true }));
        await Promise.resolve();

        shell.setRunnerLoadError(true);
        expect(shell.runnerActive()).toBe(false);
        expect(shell.showRunner()).toBe(true);
        expect(shell.runnerLoadError()).toBe(true);

        // Pressing Browser Back removes ?installPlan= -> unmounts runner without retrying or trapping.
        shell.setAttemptId(undefined);
        expect(shell.showRunner()).toBe(false);
        expect(shell.runnerLoadError()).toBe(false);
        expect(shell.stage()).toBe("candidate");
        expect(shell.showStoreDetails()).toBe(true);
        expect(retries).toBe(0);

        // Even if runnerActive had been armed earlier and the runner later crashed on ?installPlan=,
        // Back to candidate clears runnerActive once attemptId, pendingStart, and runner are all empty.
        shell.triggerStart("https://github.com/example/app.git");
        const mounted = shell.mountRunner();
        await Promise.resolve();
        shell.setAttemptId("gip_abcdef0123456789");
        mounted.unmount();
        shell.setRunnerLoadError(true);
        expect(shell.showRunner()).toBe(true);

        shell.setAttemptId(undefined);
        expect(shell.runnerActive()).toBe(false);
        expect(shell.showRunner()).toBe(false);
        expect(shell.runnerLoadError()).toBe(false);
      } finally {
        dispose();
      }
    });
  });

  test("deep-linked runner() stays mounted on discard/edit while crashed or unmounted Back clears showRunner()", async () => {
    await solid.createRoot(async (dispose: () => void) => {
      try {
        // Deep-linked ?installPlan= mounts cleanly (runner() defined, runnerActive() still false).
        const deepShell = createShellBridge("gip_0123456789abcdef");
        const mounted = deepShell.mountRunner("failed");
        await Promise.resolve();
        expect(deepShell.runnerActive()).toBe(false);
        expect(deepShell.showRunner()).toBe(true);
        expect(deepShell.stage()).toBe("failed");

        // Clicking "Edit version or connection" discards the attempt (stripping ?installPlan=).
        // Because runner() is defined, showRunner() stays true so onEditSourceReady(openPrivate) fires.
        const editSourceReadyCalls: boolean[] = [];
        const onEditSource = async (problemCode: string) => {
          const openPrivate = problemCode === "source_sync_failed";
          solid.batch(() => {
            deepShell.setAttemptId(undefined);
            mounted.setRunnerStage("candidate");
          });
          await Promise.resolve();
          if (mounted.isDisposed()) return;
          editSourceReadyCalls.push(openPrivate);
        };
        await onEditSource("source_sync_failed");

        expect(deepShell.attemptId()).toBeUndefined();
        expect(deepShell.runnerActive()).toBe(false);
        expect(deepShell.showRunner()).toBe(true);
        expect(mounted.isDisposed()).toBe(false);
        expect(editSourceReadyCalls).toEqual([true]);
        expect(deepShell.stage()).toBe("candidate");
        expect(deepShell.showStoreDetails()).toBe(true);

        // Subsequent Install reuses the mounted runner directly.
        deepShell.triggerStart("https://github.com/example/private.git");
        expect(mounted.starts).toEqual([{ url: "https://github.com/example/private.git", ref: "" }]);
        expect(deepShell.stage()).toBe("starting");

        // Contrast: a deep-linked runner that crashes/unmounts (runner() === undefined) still unmounts on Back.
        const crashedShell = createShellBridge("gip_fedcba9876543210");
        const crashedMounted = crashedShell.mountRunner("failed");
        expect(crashedShell.showRunner()).toBe(true);
        crashedMounted.unmount();
        crashedShell.setRunnerLoadError(true);
        expect(crashedShell.runnerActive()).toBe(false);
        expect(crashedShell.showRunner()).toBe(true);

        crashedShell.setAttemptId(undefined);
        expect(crashedShell.showRunner()).toBe(false);
        expect(crashedShell.runnerLoadError()).toBe(false);
        expect(crashedShell.stage()).toBe("candidate");
        expect(crashedShell.showStoreDetails()).toBe(true);
      } finally {
        dispose();
      }
    });
  });

  test("workspace switch, submitted(), activityUnavailable(), and edits invalidate stale pendingStart while private Git start survives starting stage", async () => {
    await solid.createRoot(async (dispose: () => void) => {
      try {
        const wsShell = createShellBridge();
        const subShell = createShellBridge();
        const unavailShell = createShellBridge();
        const editShell = createShellBridge();
        const privShell = createShellBridge();
        await Promise.resolve();

        // 1. Workspace switch invalidates pendingStart and exits runnerLoadError.
        const wsOpts = wsShell.triggerStart("https://github.com/example/app.git")!;
        wsShell.setRunnerLoadError(true);
        expect(wsOpts.isCurrent()).toBe(true);
        wsShell.setWorkspaceId("ws_2");
        expect(wsOpts.isCurrent()).toBe(false);
        expect(wsShell.pendingStart()).toBeUndefined();
        expect(wsShell.showRunner()).toBe(false);
        expect(wsShell.runnerLoadError()).toBe(false);

        // 2. Concurrent submitted() invalidates pendingStart and prevents dual rendering.
        const subOpts = subShell.triggerStart("https://github.com/example/app.git")!;
        expect(subShell.showRunner()).toBe(true);
        expect(subShell.showCandidateActivity()).toBe(false);
        subShell.setSubmitted(true);
        expect(subOpts.isCurrent()).toBe(false);
        expect(subShell.pendingStart()).toBeUndefined();
        expect(subShell.showRunner()).toBe(false);
        expect(subShell.showCandidateActivity()).toBe(true);

        // 3. activityUnavailable() invalidates pendingStart.
        const unavailOpts = unavailShell.triggerStart("https://github.com/example/app.git")!;
        unavailShell.setActivityUnavailable(true);
        expect(unavailOpts.isCurrent()).toBe(false);
        expect(unavailShell.pendingStart()).toBeUndefined();
        expect(unavailShell.showRunner()).toBe(false);
        expect(unavailShell.showCandidateActivity()).toBe(true);

        // 4. Ref edit, auth change, or store configuration toggle during runnerLoadError exits cleanly to Install CTA.
        const refOpts = editShell.triggerStart("https://github.com/example/app.git")!;
        editShell.setRunnerLoadError(true);
        editShell.setRef("v2.0.0");
        expect(refOpts.isCurrent()).toBe(false);
        expect(editShell.pendingStart()).toBeUndefined();
        expect(editShell.showRunner()).toBe(false);
        expect(editShell.runnerLoadError()).toBe(false);

        const authOpts = editShell.triggerStart("https://github.com/example/app.git")!;
        editShell.setRunnerLoadError(true);
        editShell.setSourceChoiceId("conn_private_1");
        expect(authOpts.isCurrent()).toBe(false);
        expect(editShell.pendingStart()).toBeUndefined();
        expect(editShell.showRunner()).toBe(false);

        const configOpts = editShell.triggerStart("https://github.com/example/app.git")!;
        editShell.setRunnerLoadError(true);
        editShell.setChoosing(true);
        expect(configOpts.isCurrent()).toBe(false);
        expect(editShell.pendingStart()).toBeUndefined();
        expect(editShell.showRunner()).toBe(false);

        // 5. Private Git install with selectedSourceAuth stays current after stage transitions to "starting".
        privShell.setSourceChoiceId("conn_private_1");
        const privOpts = privShell.triggerStart("https://github.com/example/private.git")!;
        expect(privOpts.isCurrent()).toBe(true);
        const mounted = privShell.mountRunner();
        await Promise.resolve();
        expect(mounted.starts).toEqual([
          { url: "https://github.com/example/private.git", ref: "", authConnectionId: "conn_private_1" },
        ]);
        expect(privShell.stage()).toBe("starting");
        expect(privOpts.isCurrent()).toBe(true);
      } finally {
        dispose();
      }
    });
  });

  test("distinguishes reactive OfflineRouteError from stale-asset chunk errors and enforces single-shot reloadForStaleAsset", () => {
    solid.createRoot((dispose: () => void) => {
      try {
        storageMap.clear();
        reloadCalls.length = 0;

        // OfflineRouteError: createOfflineState reacts immediately to online/offline events.
        mockNavigator.onLine = false;
        const offline = createOfflineState();
        const offlineErr = new OfflineRouteError();
        const offlineUnrequested = offlineErr instanceof OfflineRouteError;
        const offlineStale = !offlineUnrequested &&
          (Boolean(failedRouteModule(offlineErr)) || isLikelyStaleAssetError(offlineErr));
        expect(offlineUnrequested).toBe(true);
        expect(offlineStale).toBe(false);
        expect(offline()).toBe(true);
        expect(reloadForStaleAsset(offlineErr)).toBe(false);

        mockNavigator.onLine = true;
        winTarget.dispatchEvent(new Event("online"));
        expect(offline()).toBe(false);

        // Stale-asset dynamic import error online: triggers single-shot reloadForStaleAsset, then requires explicit Reload.
        const staleErr = new TypeError(
          "Failed to fetch dynamically imported module: https://app.takosumi.test/assets/InstallAttemptRunner-abc12345.js",
        );
        const staleUnrequested = staleErr instanceof OfflineRouteError;
        const staleAsset = !staleUnrequested &&
          (Boolean(failedRouteModule(staleErr)) || isLikelyStaleAssetError(staleErr));
        expect(staleUnrequested).toBe(false);
        expect(staleAsset).toBe(true);

        expect(reloadForStaleAsset(staleErr)).toBe(true);
        expect(reloadCalls).toHaveLength(1);
        // Second automatic attempt within cooldown must NOT loop.
        expect(reloadForStaleAsset(staleErr)).toBe(false);
        expect(reloadCalls).toHaveLength(1);
        // Explicit Reload button calls reloadDashboard(error) directly.
        reloadDashboard(staleErr);
        expect(reloadCalls).toHaveLength(2);
      } finally {
        mockNavigator.onLine = true;
        dispose();
      }
    });
  });
}
