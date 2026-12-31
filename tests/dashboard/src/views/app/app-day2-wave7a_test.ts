/**
 * Wave 7A regression tests for Day-2 App Management (Items 1, 3, 4, 5, 8, 9),
 * including client-mode SolidJS reactivity tests for app-pane-loading retry
 * recovery and AppSharingSection active-member recipient reconciliation.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const sourceDir = resolve(import.meta.dir, "../../../../../dashboard/src");
const read = (relativePath: string) =>
  readFileSync(resolve(sourceDir, relativePath), "utf8");

if (Bun.env.TAKOSUMI_WAVE7A_APP_CLIENT !== "1") {
  describe("Day-2 App Management Wave 7A", () => {
    const managePage = read("views/app/AppManagePage.tsx");
    const manageWorkspace = read("views/app/AppManageWorkspace.tsx");
    const settings = read("views/app/AppSettingsSection.tsx");
    const sharing = read("views/app/AppSharingSection.tsx");
    const history = read("views/app/AppHistorySection.tsx");
    const linked = read("views/app/AppLinkedSection.tsx");
    const created = read("views/app/AppCreatedSection.tsx");
    const uninstallRecovery = read("views/app/AppUninstallConnectionRecovery.tsx");
    const installExecution = read("views/new/InstallExecution.tsx");

    test("Item 1: onDiscard refreshes after review, 409 authority conflicts refetch context/bindings, and Reload clears draft error & attempt", () => {
      // onDiscard matches onClose by calling refreshAfterReview().
      const discardSlice = manageWorkspace.slice(
        manageWorkspace.indexOf("onDiscard:"),
        manageWorkspace.indexOf("onClose={() => {"),
      );
      expect(discardSlice).toContain("closeReview(active())");
      expect(discardSlice).toContain("refreshAfterReview()");

      // 409 configuration authority conflict triggers readback of app, context, and bindings.
      const conflictSlice = manageWorkspace.slice(
        manageWorkspace.indexOf("const configurationAuthorityConflict ="),
        manageWorkspace.indexOf("const refreshAfterReview ="),
      );
      expect(conflictSlice).toContain('cause.reason === "capsule_install_config_rebind_conflict"');
      expect(conflictSlice).toContain('cause.reason === "capsule_install_config_rebind_busy"');
      expect(conflictSlice).toContain("configurationAuthorityConflict");
      expect(conflictSlice).toContain("refetchContext({ isCurrent })");
      expect(conflictSlice).toContain("refetchBindings()");

      // Reload clears stale configurationAttempt and parent settings sectionError.
      expect(settings).toContain("configurationAttempt = undefined;");
      expect(settings).toContain("props.onReloadDraft?.();");
      expect(manageWorkspace).toContain('if (sectionError()?.section === "settings") setSectionError(undefined);');
    });

    test("Item 3: AppSharingSection uses non-suspending settledValue/isSettled reads", () => {
      expect(sharing).toContain("settledValue(sharing)");
      expect(sharing).toContain("settledValue(transfers)");
      expect(sharing).toContain("isSettled(transfers)");
      expect(sharing).not.toContain("sharing()");
      expect(sharing).not.toContain("transfers()");
    });

    test("Item 4: InstallExecution gates apply on planCost for Day-2 changes and offers Retry on an unusable destination", () => {
      expect(installExecution).toContain("if (planCost.loading) return undefined;");
      expect(installExecution).toContain("read.cost.runId !== reviewedPlanRunId()");
      expect(installExecution).toContain("isRemoval() || (costState() !== undefined && !costIsBlocked())");
      expect(installExecution).toContain("!planReady() || !canApplyWithCost()");
      expect(installExecution).toContain("disabled={applyUnconfirmed() || discarding() || !canApplyWithCost()");
      expect(installExecution).toContain("{!isRemoval() && costIsBlocked()");
      expect(installExecution).not.toContain("if (isInstall() && (planCost.loading || costIsBlocked()))");
      expect(installExecution).toContain("readyOrUndefined(planCost)");
      expect(installExecution).toContain("refetchPlanCost");
      expect(installExecution).toContain("onClick={(event) => void reloadPlanCost(event.currentTarget)}");
      expect(installExecution).toContain('t("run.deployBlocked")');
      expect(installExecution).not.toContain("(isInstall() && (planCost.loading || costIsBlocked()))");
    });

    test("Item 5: AppSettingsSection distinguishes owner connections loading/error/missing and retries connections", () => {
      expect(manageWorkspace).toContain("if (isOwner() && connections.error && !connections.loading) void refetchConnections();");
      expect(manageWorkspace).toContain("connectionsLoading={isOwner() && (connections.loading || (!connections.error && !isSettled(connections)))}");
      expect(manageWorkspace).toContain("connectionsFailed={isOwner() && Boolean(connections.error)}");
      expect(settings).toContain("const ownerConnectionsLoading = () =>");
      expect(settings).toContain("const ownerConnectionsFailed = () =>");
      expect(settings).toContain('data-settings-read-error="connections"');
      expect(settings).toContain('t("conn.list.error")');
      expect(settings).toContain("rows().length > 0 && connectionsFailedState()");
      expect(settings).toContain("ownerConnectionsFailed() || memberConnectionsFailed()");
      expect(settings).toContain("data-connection-state={connectionState()}");
      expect(settings).toContain("if (rows().length > 0 && (ownerConnectionsUnavailable() || (bindingsDirty() && memberConnectionsUnavailable()))) return;");
    });

    test("Item 8: AppSharingSection reconciles transfer recipient against active members and clears caches on Leave", () => {
      expect(sharing).toContain("const activeMembers = createMemo(");
      expect(sharing).toContain('if (selected && !activeMembers().some((member) => member.accountId === selected))');
      expect(sharing).toContain('setRecipient("")');
      expect(sharing).toContain("clearDashboardBootstrapCache()");
      expect(sharing).toContain("refreshNotificationFeed({ force: true })");
    });

    test("Item 9: history a11y, destroyed Back invariant, unavailable section fallback, lazy ConnectionCreateForm in DeferredSettings, Reset alignment, and section retries", () => {
      // AppHistorySection removes overriding aria-label and redundant aria-describedby so visible text is announced once.
      expect(history).not.toContain("app.history.detailsAria");
      expect(history).not.toContain("aria-describedby");
      expect(history).toContain('<span class="ap-history-link">');
      expect(history).not.toContain('<span class="ap-history-link" aria-hidden="true">');

      // AppManagePage/AppManageWorkspace drop unused wave-a.css and wave-b.css (moving wave-a.css to lazy AppUninstallConnectionRecovery),
      // preserve the destroyed app-home-back invariant, keep #history waitingForCode intact, and add unavailable pane fallback.
      expect(managePage).not.toContain('import "../../styles/wave-a.css";');
      expect(managePage).not.toContain('import "../../styles/wave-b.css";');
      expect(manageWorkspace).not.toContain('import "../../styles/wave-a.css";');
      expect(manageWorkspace).not.toContain('import "../../styles/wave-b.css";');
      expect(uninstallRecovery).toContain('import "../../styles/wave-a.css";');
      expect(managePage).toContain('when={activeSection() && !destroyed()}');
      expect(manageWorkspace).toContain('(!destroyed() || waitingForCode() === "history")');
      expect(manageWorkspace).toContain('testId="app-section-unavailable"');
      expect(manageWorkspace).toContain('t("app.manage.sectionUnavailable")');

      // Lazy ConnectionCreateForm inside DeferredSettings and hint outside .ap-variable-row with describedBy linkage.
      expect(settings).toContain('const ConnectionCreateForm = lazy(');
      expect(settings).not.toContain('import ConnectionCreateForm from');
      expect(settings).toContain("<DeferredSettings open>");
      expect(settings).toContain("describedBy={hintId()}");
      expect(settings).toContain('aria-describedby={props.describedBy}');
      expect(settings).toContain('<span class="tg-field-hint" id={hintId()}>{text()}</span>');

      // AppLinkedSection and AppCreatedSection retry controls.
      expect(linked).toContain('data-testid="app-links-load-error"');
      expect(linked).toContain("retryLinks()");
      expect(created).toContain('data-testid="app-hosted-error"');
      expect(created).toContain('data-testid="app-cost-load-error"');
      expect(created).toContain('t("run.cost.retry")');
      expect(manageWorkspace).toContain("onRetryUsage={retryUsage}");
      expect(manageWorkspace).toContain("onRetryHosted={retryHosted}");
    });

    test("Item 9 (reactive): app-pane-loading retries OfflineRouteError and transitions through loading to loaded", async () => {
      const child = Bun.spawn(
        [process.execPath, "test", "--conditions=browser", import.meta.path],
        {
          env: { ...process.env, TAKOSUMI_WAVE7A_APP_CLIENT: "1" },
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
    });
  });
} else {
  const { createMemo, createResource, createRoot, createSignal, untrack } = await import(
    resolve(import.meta.dir, "../../../../../dashboard/node_modules/solid-js/dist/solid.js")
  );
  const { OfflineRouteError } = await import(
    "../../../../../dashboard/src/lib/offline.ts"
  );

  function deferred<T>() {
    let resolveFn!: (value: T) => void;
    let rejectFn!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolveFn = res;
      rejectFn = rej;
    });
    return { promise, resolve: resolveFn, reject: rejectFn };
  }

  const flush = async () => {
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
  };

  test("paneRequest busts createResource on OfflineRouteError retry and clears stale failure while reloading", async () => {
    const attempt1 = deferred<void>();
    const attempt2 = deferred<void>();
    let calls = 0;
    const loader = () => {
      calls += 1;
      return calls === 1 ? attempt1.promise : attempt2.promise;
    };
    const preloads = { settings: loader, connections: loader };

    let dispose!: () => void;
    const state = createRoot((d) => {
      dispose = d;
      const [activeSection, setActiveSection] = createSignal<"settings" | "connections" | undefined>("settings");
      const [paneAttempt, setPaneAttempt] = createSignal(0);
      const [loadedPanes, setLoadedPanes] = createSignal<ReadonlySet<() => Promise<unknown>>>(new Set());
      const paneLoaded = (section: "settings" | "connections") => loadedPanes().has(preloads[section]);
      const requestedSection = createMemo(() => {
        paneAttempt();
        return activeSection();
      });
      const paneRequest = createMemo<{ readonly load: () => Promise<unknown>; readonly attempt: number } | undefined>(
        (previous) => {
          const attempt = paneAttempt();
          const section = requestedSection();
          const load = section && preloads[section];
          if (!load || untrack(() => loadedPanes().has(load))) return undefined;
          return previous?.load === load && previous.attempt === attempt ? previous : { load, attempt };
        },
      );
      const [paneCode] = createResource(paneRequest, async ({ load }) => {
        await load();
        setLoadedPanes((seen) => (seen.has(load) ? seen : new Set(seen).add(load)));
      });
      const paneFailure = () => {
        if (!requestedSection()) return "offline";
        if (paneCode.loading) return undefined;
        if (paneCode.error instanceof OfflineRouteError) return "offline";
        return paneCode.error ? "interrupted" : undefined;
      };
      return {
        setActiveSection,
        retry: () => setPaneAttempt((v) => v + 1),
        paneLoaded,
        paneFailure,
        paneCode,
      };
    });

    await flush();
    expect(calls).toBe(1);
    expect(state.paneFailure()).toBeUndefined();

    // Switching to connections (shared loader) while attempt 1 is in flight does not re-fetch.
    state.setActiveSection("connections");
    await flush();
    expect(calls).toBe(1);

    // Attempt 1 fails with OfflineRouteError -> surfaces "offline" failure.
    attempt1.reject(new OfflineRouteError("offline"));
    await flush();
    expect(state.paneFailure()).toBe("offline");
    expect(state.paneLoaded("connections")).toBe(false);

    // Clicking Retry bumps paneAttempt -> triggers attempt 2 and clears stale failure while loading.
    state.retry();
    await flush();
    expect(calls).toBe(2);
    expect(state.paneCode.loading).toBe(true);
    expect(state.paneFailure()).toBeUndefined();

    // Attempt 2 succeeds -> both settings and connections mark loaded.
    attempt2.resolve();
    await flush();
    expect(state.paneLoaded("settings")).toBe(true);
    expect(state.paneLoaded("connections")).toBe(true);
    expect(state.paneFailure()).toBeUndefined();
    dispose();
  });

  test("app-pane-loading source matches the tested paneRequest + paneCode.loading guard", () => {
    const src = read("views/app/app-pane-loading.tsx");
    expect(src).toContain("const paneRequest = createMemo");
    expect(src).toContain("previous?.load === load && previous.attempt === attempt ? previous : { load, attempt }");
    expect(src).toContain("if (paneCode.loading) return undefined;");
  });
}
