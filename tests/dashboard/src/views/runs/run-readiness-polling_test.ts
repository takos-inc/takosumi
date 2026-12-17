/**
 * Client-mode SolidJS behavioral tests for RunView's post-apply readiness
 * state machine, bounded unavailable polling, manual retry, reactive
 * appHandoff, and return-context preservation across Run transitions.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

if (Bun.env.TAKOSUMI_RUN_READINESS_TEST_CLIENT !== "1") {
  test("RunView post-apply readiness polling and return context behave deterministically under Solid client reactivity", async () => {
    const child = Bun.spawn(
      [process.execPath, "test", "--conditions=browser", import.meta.path],
      {
        env: { ...process.env, TAKOSUMI_RUN_READINESS_TEST_CLIENT: "1" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 6_000,
        killSignal: "SIGKILL",
      },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ code, stdout, stderr }).toMatchObject({ code: 0 });
    expect(stderr).toContain("8 pass");
  });
} else {
  const { batch, createEffect, createMemo, createRoot, createSignal, on, onCleanup, untrack } = await import(
    resolve(import.meta.dir, "../../../../../dashboard/node_modules/solid-js/dist/solid.js")
  );
  const { stateVersionReadinessAfterApply } = await import(
    "../../../../../dashboard/src/lib/capsules-ui.ts"
  );
  const { ControlApiError } = await import(
    "../../../../../dashboard/src/lib/control-api.ts"
  );
  const appHandoffMod = await import(
    "../../../../../dashboard/src/lib/app-handoff.ts"
  );
  const { appPageHref } = await import(
    "../../../../../dashboard/src/lib/app-url.ts"
  );
  const { runGroupReturnHref } = await import(
    "../../../../../dashboard/src/lib/run-group-links.ts"
  );

  const runViewSource = readFileSync(
    resolve(import.meta.dir, "../../../../../dashboard/src/views/runs/RunView.tsx"),
    "utf8",
  );
  const completedLaunchSectionSource = readFileSync(
    resolve(import.meta.dir, "../../../../../dashboard/src/views/runs/RunCompletedLaunchSection.tsx"),
    "utf8",
  );
  const approvalPanelSource = readFileSync(
    resolve(import.meta.dir, "../../../../../dashboard/src/views/runs/RunApprovalPanel.tsx"),
    "utf8",
  );
  const phoneSectionSource = readFileSync(
    resolve(import.meta.dir, "../../../../../dashboard/src/views/app/AppPhoneSection.tsx"),
    "utf8",
  );
  const transpile = (body: string) =>
    new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(body);

  function between(source: string, start: string, end: string): string {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from);
    if (from < 0 || to < 0) {
      throw new Error(`Could not locate slice between ${JSON.stringify(start)} and ${JSON.stringify(end)}`);
    }
    return source.slice(from, to);
  }

  interface MockResource<T> {
    readonly state: "unresolved" | "pending" | "ready" | "refreshing" | "errored";
    readonly loading: boolean;
    readonly error: unknown;
    readonly latest: T | undefined;
    readonly setLoading: (value: boolean) => void;
    readonly setError: (err: unknown) => void;
    readonly setValue: (val: T | undefined) => void;
  }

  function makeResource<T>(initial?: T): MockResource<T> {
    const [loading, setLoading] = createSignal(true);
    const [error, setError] = createSignal<unknown>(undefined);
    const [value, setValue] = createSignal<T | undefined>(initial);
    const [everResolved, setEverResolved] = createSignal(initial !== undefined);
    return {
      get state() {
        if (loading()) return everResolved() ? "refreshing" : "pending";
        if (error() !== undefined) return "errored";
        return everResolved() ? "ready" : "unresolved";
      },
      get loading() {
        return loading();
      },
      get error() {
        return error();
      },
      get latest() {
        return value();
      },
      setLoading,
      setError,
      setValue: (val) => {
        batch(() => {
          setError(undefined);
          setValue(() => val);
          if (val !== undefined) setEverResolved(true);
          setLoading(false);
        });
      },
    };
  }

  const readinessBlock = between(
    completedLaunchSectionSource,
    "  const [readinessRetryEpoch, setReadinessRetryEpoch] = createSignal(0);",
    "  const {\n    url: completedRunLaunchUrl,",
  );
  const pollingBlock = between(
    completedLaunchSectionSource,
    "  const readinessReadRefused = () =>",
    "  const [reloadingLaunchSurfaces, setReloadingLaunchSurfaces] = createSignal(false);",
  );
  const hasHandoffSearchHelper = between(
    runViewSource,
    "function hasAppHandoffSearchParams(search: string): boolean {",
    "function hasReviewablePlanResources(",
  );
  const returnContextBlock = between(
    runViewSource,
    "  const [appHandoffModule, setAppHandoffModule] = createSignal<",
    "  const readScope = createMemo(() => ({ id: runId() }));",
  );
  const groupOriginBlock = between(
    runViewSource,
    "  const groupReturnPath = () => runGroupReturnHref(runLatest(), routeLocation.search);",
    "  const [logs, { refetch: refetchLogs }] = createResource<",
  );
  const applyRunHrefBlock = between(
    runViewSource,
    "  const applyRunHref = (id: string): string => {",
    "  const linkedApplyHref = (plan: Run): string | undefined => {",
  );
  const finishApplyBlock = between(
    runViewSource,
    "  const finishApply = async (applyRun: Run, attempt: ApplyAttempt) => {",
    "  const { confirm } = useConfirmDialog();",
  );
  const stopGoBackBlock = between(
    approvalPanelSource,
    "          <Button\n            variant=\"secondary\"\n            type=\"button\"\n            disabled={props.deploy.busy()}\n            onClick={() => {",
    "            }}\n          >\n            {t(\"run.stopGoBack\")}",
  );
  const stopGoBackBody = stopGoBackBlock.slice(stopGoBackBlock.indexOf("onClick={() => {") + "onClick={() => {".length);
  const verifiedHistoryBlock = between(
    runViewSource,
    "  const verifiedAppHistoryReturnKey = (appId: string): string | undefined => {",
    "  const returnToHistory = (event: MouseEvent, appId: string) => {",
  );
  const phoneResetBlock = between(
    phoneSectionSource,
    "  const screenIdentity = createMemo(() =>",
    "  const settle = (next: ShareOutcome) => {",
  );

  function createReadinessHarness() {
    let now = 1_000_000;
    let nextTimerId = 1;
    const timers = new Map<number, { readonly delay: number; readonly fn: () => void }>();
    const fakeSetTimeout = (fn: () => void, delay: number) => {
      const id = nextTimerId++;
      timers.set(id, { delay, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    };
    const fakeClearTimeout = (id: ReturnType<typeof setTimeout>) => {
      timers.delete(id as unknown as number);
    };
    const fakeDate = { now: () => now };

    return createRoot((dispose: () => void) => {
      const [runLatest, setRunLatest] = createSignal<{
        id: string;
        type: "apply" | "plan";
        status: "succeeded" | "running";
        capsuleId: string;
        workspaceId: string;
      } | undefined>({
        id: "run_apply_1",
        type: "apply",
        status: "succeeded",
        capsuleId: "cap_1",
        workspaceId: "ws_1",
      });
      const capsuleId = createMemo(() => runLatest()?.capsuleId ?? null);
      const [pageVisible, setPageVisible] = createSignal(true);
      const capsule = makeResource<{
        id: string;
        workspaceId: string;
        status: string;
        currentStateGeneration: number;
        currentStateVersionId?: string;
      }>();
      const stateVersions = makeResource<{
        id: string;
        capsuleId: string;
        workspaceId: string;
        createdByRunId: string;
        generation: number;
      }>();
      const activity = makeResource<readonly {
        id: string;
        workspaceId: string;
        action: string;
        targetType: string;
        targetId: string;
        runId?: string;
        metadata: Record<string, unknown>;
        createdAt: string;
      }[]>();

      const capsuleLatest = () => {
        const state = capsule.state;
        return state === "ready" || (state === "refreshing" && !capsule.error)
          ? untrack(() => capsule.latest)
          : undefined;
      };
      const completedRunStateVersion = () =>
        stateVersions.state === "ready" ? untrack(() => stateVersions.latest) : undefined;

      const refetches = { capsule: 0, stateVersions: 0, activity: 0 };
      const refetchCapsule = () => {
        refetches.capsule += 1;
        capsule.setLoading(true);
      };
      const refetchStateVersions = () => {
        refetches.stateVersions += 1;
        stateVersions.setLoading(true);
      };
      const refetchActivity = () => {
        refetches.activity += 1;
        activity.setLoading(true);
      };

      const isRunReadUnavailable = (error: unknown) =>
        error instanceof ControlApiError &&
        (error.status === 401 || error.status === 403 || error.status === 404);

      const script = `
        const RELEASE_ACTIVATION_POLL_MS = 3_000;
        const READINESS_UNAVAILABLE_WAIT_MS = 30_000;
        const READINESS_UNAVAILABLE_MAX_RETRIES = Math.floor(READINESS_UNAVAILABLE_WAIT_MS / RELEASE_ACTIVATION_POLL_MS);
        ${readinessBlock}
        ${pollingBlock}
        return {
          completedRunReadiness,
          retryCompletedRunReadiness,
          resetForRunSwap: () => {
            unavailablePollStartedAt = undefined;
            unavailablePollAttempts = 0;
            setReadinessRetryEpoch(0);
          },
        };
      `;

      const api = new Function(
        "batch",
        "createEffect",
        "createMemo",
        "createSignal",
        "onCleanup",
        "props",
        "completedRunStateVersion",
        "stateVersions",
        "activity",
        "stateVersionReadinessAfterApply",
        "isRunReadUnavailable",
        "refetchStateVersions",
        "refetchActivity",
        "setTimeout",
        "clearTimeout",
        "Date",
        transpile(script),
      )(
        batch,
        createEffect,
        createMemo,
        createSignal,
        onCleanup,
        {
          runLatest,
          capsule,
          capsuleLatest,
          capsuleId,
          pageVisible,
          refetchCapsule,
        },
        completedRunStateVersion,
        stateVersions,
        activity,
        stateVersionReadinessAfterApply,
        isRunReadUnavailable,
        refetchStateVersions,
        refetchActivity,
        fakeSetTimeout,
        fakeClearTimeout,
        fakeDate,
      ) as {
        completedRunReadiness: () => string;
        retryCompletedRunReadiness: () => void;
        resetForRunSwap: () => void;
      };

      const transitions: string[] = [];
      createEffect(() => {
        transitions.push(api.completedRunReadiness());
      });

      const fireTimer = () => {
        const first = timers.entries().next().value as
          | [number, { readonly delay: number; readonly fn: () => void }]
          | undefined;
        if (!first) return false;
        const [id, entry] = first;
        timers.delete(id);
        now += entry.delay;
        entry.fn();
        return true;
      };

      return {
        dispose,
        capsule,
        stateVersions,
        activity,
        refetches,
        transitions,
        timers,
        fireTimer,
        setRunLatest,
        setPageVisible,
        ...api,
      };
    });
  }

  const sv1 = {
    id: "sv_1",
    capsuleId: "cap_1",
    workspaceId: "ws_1",
    createdByRunId: "run_apply_1",
    generation: 1,
  };
  const capGen1 = {
    id: "cap_1",
    workspaceId: "ws_1",
    status: "active",
    currentStateGeneration: 1,
    currentStateVersionId: "sv_1",
  };
  const pendingEvent = [
    {
      id: "act_1",
      workspaceId: "ws_1",
      action: "release_activation.pending",
      targetType: "Capsule",
      targetId: "cap_1",
      runId: "run_apply_1",
      metadata: { applyRunId: "run_apply_1", stateVersionId: "sv_1", capsuleId: "cap_1" },
      createdAt: "2026-12-15T00:00:00.000Z",
    },
  ] as const;
  const succeededEvent = [
    ...pendingEvent,
    {
      id: "act_2",
      workspaceId: "ws_1",
      action: "release_activation.succeeded",
      targetType: "Capsule",
      targetId: "cap_1",
      runId: "run_apply_1",
      metadata: { applyRunId: "run_apply_1", stateVersionId: "sv_1", capsuleId: "cap_1" },
      createdAt: "2026-12-15T00:00:09.000Z",
    },
  ] as const;

  test("activation_pending does not flicker back to settling on 3s background polls and keeps re-arming until ready", () => {
    const h = createReadinessHarness();
    try {
      expect(h.completedRunReadiness()).toBe("settling");
      batch(() => {
        h.capsule.setValue(capGen1);
        h.stateVersions.setValue(sv1);
        h.activity.setValue(pendingEvent);
      });
      expect(h.completedRunReadiness()).toBe("activation_pending");
      expect(h.transitions).toEqual(["settling", "activation_pending"]);
      expect(h.timers.size).toBe(1);

      // Tick 1: background refetch starts (loading = true) then resolves still pending.
      expect(h.fireTimer()).toBe(true);
      expect(h.refetches).toEqual({ capsule: 1, stateVersions: 0, activity: 1 });
      expect(h.capsule.loading).toBe(true);
      expect(h.activity.loading).toBe(true);
      // Must NOT flip back to "settling" while refetching!
      expect(h.completedRunReadiness()).toBe("activation_pending");
      expect(h.transitions).toEqual(["settling", "activation_pending"]);

      // Capsule resolves first while activity is still loading: still no flicker.
      h.capsule.setValue(capGen1);
      expect(h.completedRunReadiness()).toBe("activation_pending");
      // Activity resolves still pending: polling must re-arm!
      h.activity.setValue(pendingEvent);
      expect(h.completedRunReadiness()).toBe("activation_pending");
      expect(h.transitions).toEqual(["settling", "activation_pending"]);
      expect(h.timers.size).toBe(1);

      // Tick 2: resolves to release_activation.succeeded -> ready, polling stops.
      expect(h.fireTimer()).toBe(true);
      expect(h.refetches).toEqual({ capsule: 2, stateVersions: 0, activity: 2 });
      expect(h.completedRunReadiness()).toBe("activation_pending");
      batch(() => {
        h.capsule.setValue(capGen1);
        h.activity.setValue(succeededEvent);
      });
      expect(h.completedRunReadiness()).toBe("ready");
      expect(h.transitions).toEqual(["settling", "activation_pending", "ready"]);
      expect(h.timers.size).toBe(0);
    } finally {
      h.dispose();
    }
  });

  test("authoritative 401/403/404 refusals stop automatic polling immediately while manual retry still recovers", () => {
    for (const status of [401, 403, 404] as const) {
      const h = createReadinessHarness();
      try {
        batch(() => {
          h.capsule.setError(new ControlApiError(status, "forbidden", "refused"));
          h.capsule.setLoading(false);
          h.stateVersions.setValue(sv1);
          h.activity.setValue(succeededEvent);
        });
        expect(h.completedRunReadiness()).toBe("unavailable");
        // Zero automatic retries on authoritative refusal.
        expect(h.timers.size).toBe(0);

        // User clicks manual Retry -> shows settling while checking, then ready.
        h.retryCompletedRunReadiness();
        expect(h.refetches).toEqual({ capsule: 1, stateVersions: 0, activity: 1 });
        expect(h.completedRunReadiness()).toBe("settling");
        batch(() => {
          h.capsule.setValue(capGen1);
          h.activity.setValue(succeededEvent);
        });
        expect(h.completedRunReadiness()).toBe("ready");
        expect(h.timers.size).toBe(0);
      } finally {
        h.dispose();
      }
    }
  });

  test("transient 503 unavailable polling stays flicker-free, stops after the 30s bound, and manual retry restarts cleanly", () => {
    const h = createReadinessHarness();
    try {
      batch(() => {
        h.capsule.setError(new ControlApiError(503, "unavailable", "unavailable"));
        h.capsule.setLoading(false);
        h.stateVersions.setValue(sv1);
        h.activity.setValue(succeededEvent);
      });
      expect(h.completedRunReadiness()).toBe("unavailable");
      expect(h.transitions).toEqual(["settling", "unavailable"]);

      for (let attempt = 1; attempt <= 10; attempt += 1) {
        expect(h.timers.size).toBe(1);
        expect(h.fireTimer()).toBe(true);
        // Must stay "unavailable" while automatic retry is in flight.
        expect(h.completedRunReadiness()).toBe("unavailable");
        batch(() => {
          h.capsule.setError(new ControlApiError(503, "unavailable", "unavailable"));
          h.capsule.setLoading(false);
          h.activity.setValue(succeededEvent);
        });
      }

      // After 10 attempts / 30s, automatic polling stops completely.
      expect(h.refetches.capsule).toBe(10);
      expect(h.timers.size).toBe(0);
      expect(h.transitions).toEqual(["settling", "unavailable"]);

      // Manual retry resets the window, shows settling while checking, and recovers.
      h.retryCompletedRunReadiness();
      expect(h.refetches.capsule).toBe(11);
      expect(h.completedRunReadiness()).toBe("settling");
      batch(() => {
        h.capsule.setValue(capGen1);
        h.activity.setValue(succeededEvent);
      });
      expect(h.completedRunReadiness()).toBe("ready");
      expect(h.timers.size).toBe(0);
    } finally {
      h.dispose();
    }
  });

  test("swapping to another Run resets settled readiness so the new Run starts at settling", () => {
    const h = createReadinessHarness();
    try {
      batch(() => {
        h.capsule.setValue(capGen1);
        h.stateVersions.setValue(sv1);
        h.activity.setValue(pendingEvent);
      });
      expect(h.completedRunReadiness()).toBe("activation_pending");

      batch(() => {
        h.resetForRunSwap();
        h.setRunLatest({
          id: "run_apply_2",
          type: "apply",
          status: "succeeded",
          capsuleId: "cap_1",
          workspaceId: "ws_1",
        });
        h.capsule.setLoading(true);
      });
      expect(h.completedRunReadiness()).toBe("settling");
    } finally {
      h.dispose();
    }
  });

  test("appHandoff updates reactively across route search changes and applyRunHref preserves only verified RunGroup params", async () => {
    let disposeRoot: (() => void) | undefined;
    try {
      let handoffModuleLoads = 0;
      const api = createRoot((dispose: () => void) => {
        disposeRoot = dispose;
        const [search, setSearch] = createSignal("?from=run-group&group=rg_1");
        const [runLatest, setRunLatest] = createSignal<{ id: string; runGroupId?: string } | undefined>({
          id: "plan_1",
          runGroupId: "rg_1",
        });
        const routeLocation = {
          get search() {
            return search();
          },
        };
        const script = `
          let disposed = false;
          let cachedAppHandoffModule = undefined;
          ${hasHandoffSearchHelper}
          ${returnContextBlock}
          ${groupOriginBlock}
          ${applyRunHrefBlock}
          return { appHandoff, groupReturnPath, applyRunHref };
        `;
        const built = new Function(
          "batch",
          "createEffect",
          "createMemo",
          "createSignal",
          "currentSessionCheck",
          "loadAppHandoffModule",
          "offline",
          "appPageHref",
          "runGroupReturnHref",
          "routeLocation",
          "runLatest",
          "t",
          transpile(script),
        )(
          batch,
          createEffect,
          createMemo,
          createSignal,
          () => () => true,
          async () => {
            handoffModuleLoads += 1;
            return appHandoffMod;
          },
          () => false,
          appPageHref,
          runGroupReturnHref,
          routeLocation,
          runLatest,
          (k: string) => k,
        ) as {
          appHandoff: () => unknown;
          groupReturnPath: () => string | undefined;
          applyRunHref: (id: string) => string;
        };
        return { ...built, setSearch, setRunLatest };
      });

      // Verified RunGroup Plan -> Apply preserves from=run-group&group=rg_1 without loading app-handoff.
      expect(api.groupReturnPath()).toBe("/run-groups/rg_1");
      expect(api.applyRunHref("apply_1")).toBe("/runs/apply_1?from=run-group&group=rg_1");
      expect(handoffModuleLoads).toBe(0);

      // Spoofed/mismatched group is NOT forwarded.
      api.setRunLatest({ id: "plan_1", runGroupId: "rg_other" });
      expect(api.groupReturnPath()).toBeUndefined();
      expect(api.applyRunHref("apply_1")).toBe("/runs/apply_1");
      expect(handoffModuleLoads).toBe(0);

      // Reactive appHandoff loads app-handoff lazily when handoff query params arrive.
      expect(api.appHandoff()).toBeUndefined();
      api.setSearch("?product=notes-app&return_uri=notesapp%3A%2F%2Fconnect");
      await Promise.resolve();
      await Promise.resolve();
      expect(handoffModuleLoads).toBe(1);
      expect(api.appHandoff()).toEqual({
        product: "notes-app",
        returnUri: "notesapp://connect",
      });
      const handoffHref = api.applyRunHref("apply_2");
      expect(handoffHref).toContain("/runs/apply_2?");
      expect(handoffHref).toContain("product=notes-app");

      // Navigating to a plain run clears appHandoff reactively without reloading.
      api.setSearch("");
      expect(api.appHandoff()).toBeUndefined();
      expect(api.applyRunHref("apply_3")).toBe("/runs/apply_3");
      expect(handoffModuleLoads).toBe(1);
    } finally {
      disposeRoot?.();
    }
  });

  test("destructive stopGoBack prefers verified RunGroup return, then App History with history state, else App page", () => {
    const harness = createRoot((dispose: () => void) => {
      const [search, setSearch] = createSignal("?from=run-group&group=rg_1");
      const [state, setState] = createSignal<unknown>(undefined);
      const [runLatest, setRunLatest] = createSignal<{ id: string; capsuleId: string; runGroupId?: string }>({
        id: "plan_1",
        capsuleId: "cap_1",
        runGroupId: "rg_1",
      });
      const capsuleId = () => runLatest().capsuleId;
      const routeLocation = {
        get search() {
          return search();
        },
        get state() {
          return state();
        },
      };
      const navigated: Array<{ readonly path: string; readonly opts: unknown }> = [];
      let needsConfirm = true;
      const script = `
        let disposed = false;
        let cachedAppHandoffModule = undefined;
        ${hasHandoffSearchHelper}
        ${returnContextBlock}
        ${verifiedHistoryBlock}
        ${groupOriginBlock}
        const props = {
          setNeedsConfirm,
          groupReturnPath,
          capsuleId,
          verifiedAppHistoryReturnKey,
          appReturnHref,
          navigate,
        };
        return () => {
          ${stopGoBackBody}
        };
      `;
      const stopGoBack = new Function(
        "batch",
        "createEffect",
        "createMemo",
        "createSignal",
        "currentSessionCheck",
        "loadAppHandoffModule",
        "offline",
        "appPageHref",
        "runGroupReturnHref",
        "routeLocation",
        "runLatest",
        "capsuleId",
        "historyReturnKey",
        "readAppHistoryReturn",
        "setNeedsConfirm",
        "navigate",
        "t",
        transpile(script),
      )(
        batch,
        createEffect,
        createMemo,
        createSignal,
        () => () => true,
        async () => appHandoffMod,
        () => false,
        appPageHref,
        runGroupReturnHref,
        routeLocation,
        runLatest,
        capsuleId,
        (s: unknown) => (s && typeof s === "object" && "takosumiAppHistory" in s ? (s as { takosumiAppHistory: string }).takosumiAppHistory : undefined),
        (s: unknown) =>
          s && typeof s === "object" && "takosumiAppHistory" in s
            ? { appId: "cap_1", runId: "plan_1" }
            : undefined,
        (v: boolean) => {
          needsConfirm = v;
        },
        (path: string, opts?: unknown) => {
          navigated.push({ path, opts });
        },
        (k: string) => k,
      ) as () => void;

      return {
        dispose,
        setSearch,
        setState,
        setRunLatest,
        stopGoBack,
        navigated,
        needsConfirm: () => needsConfirm,
      };
    });
    try {
      // 1. Verified RunGroup origin -> /run-groups/rg_1
      harness.stopGoBack();
      expect(harness.needsConfirm()).toBe(false);
      expect(harness.navigated).toEqual([{ path: "/run-groups/rg_1", opts: undefined }]);

      // 2. App History origin with verified history token -> /apps/cap_1#history + state
      harness.navigated.length = 0;
      harness.setSearch("?from=app-history");
      harness.setState({ takosumiAppHistory: "hist-token-1" });
      harness.stopGoBack();
      expect(harness.navigated).toEqual([
        { path: "/apps/cap_1#history", opts: { state: { takosumiAppHistory: "hist-token-1" }, scroll: false } },
      ]);

      // 3. Plain app origin -> /apps/cap_1
      harness.navigated.length = 0;
      harness.setSearch("");
      harness.setState(undefined);
      harness.stopGoBack();
      expect(harness.navigated).toEqual([{ path: "/apps/cap_1", opts: undefined }]);
    } finally {
      harness.dispose();
    }
  });

  test("AppPhoneSection resets screen-local signals on screen switch without clobbering same-screen re-renders", () => {
    const h = createRoot((dispose: () => void) => {
      const [url, setUrl] = createSignal("https://app.example/screen-1");
      const [identity, setIdentity] = createSignal<{ capsuleId: string; interfaceId: string }>({
        capsuleId: "cap_1",
        interfaceId: "if_1",
      });
      const props = {
        get url() {
          return url();
        },
        get identity() {
          return identity();
        },
      };
      const [remember, setRemember] = createSignal(false);
      const [confirming, setConfirming] = createSignal(false);
      const [rememberFailed, setRememberFailed] = createSignal(false);
      const [outcome, setOutcome] = createSignal<string | undefined>(undefined);
      let cleared = 0;

      const script = `
        let clearTimer = 123;
        let screenEpoch = 0;
        ${phoneResetBlock}
        return { screenEpoch: () => screenEpoch };
      `;
      const api = new Function(
        "batch",
        "createEffect",
        "createMemo",
        "on",
        "props",
        "setRemember",
        "setConfirming",
        "setRememberFailed",
        "setOutcome",
        "clearTimeout",
        transpile(script),
      )(
        batch,
        createEffect,
        createMemo,
        on,
        props,
        setRemember,
        setConfirming,
        setRememberFailed,
        setOutcome,
        () => {
          cleared += 1;
        },
      ) as { screenEpoch: () => number };

      return {
        dispose,
        setUrl,
        setIdentity,
        remember,
        setRemember,
        confirming,
        setConfirming,
        rememberFailed,
        setRememberFailed,
        outcome,
        setOutcome,
        cleared: () => cleared,
        screenEpoch: api.screenEpoch,
      };
    });
    try {
      // User interacts with screen 1.
      h.setRemember(true);
      h.setConfirming(true);
      h.setRememberFailed(true);
      h.setOutcome("copied");

      // Fresh identity object for the SAME screen must NOT reset state.
      h.setIdentity({ capsuleId: "cap_1", interfaceId: "if_1" });
      expect([h.remember(), h.confirming(), h.rememberFailed(), h.outcome(), h.cleared()]).toEqual([
        true,
        true,
        true,
        "copied",
        0,
      ]);

      // Switching to screen 2 resets all 4 signals and cancels the copy timer.
      batch(() => {
        h.setUrl("https://app.example/screen-2");
        h.setIdentity({ capsuleId: "cap_1", interfaceId: "if_2" });
      });
      expect([h.remember(), h.confirming(), h.rememberFailed(), h.outcome(), h.cleared(), h.screenEpoch()]).toEqual([
        false,
        false,
        false,
        undefined,
        1,
        1,
      ]);
    } finally {
      h.dispose();
    }
  });

  test("appHandoffPending suppresses AppPhoneSection while loading, offline->online recovers, and finishApply preserves handoff params", async () => {
    const handoffQuery =
      "?product=notes-app&return_uri=notesapp%3A%2F%2Fconnect&handoff_nonce=nonce_0123456789abcdef";

    function createHandoffHarness(options: {
      readonly initialSearch: string;
      readonly initialOffline?: boolean;
      readonly loadImpl: () => Promise<typeof appHandoffMod>;
    }) {
      return createRoot((dispose: () => void) => {
        const [search, setSearch] = createSignal(options.initialSearch);
        const [offline, setOffline] = createSignal(options.initialOffline ?? false);
        const [runLatest] = createSignal<{ id: string; runGroupId?: string } | undefined>({
          id: "plan_1",
        });
        let routing = false;
        let owns = true;
        const navigated: string[] = [];
        const routeLocation = {
          get search() {
            return search();
          },
        };
        const script = `
          let disposed = false;
          let cachedAppHandoffModule = undefined;
          ${hasHandoffSearchHelper}
          ${returnContextBlock}
          ${groupOriginBlock}
          ${applyRunHrefBlock}
          ${finishApplyBlock}
          return {
            appHandoff,
            appHandoffModule,
            appHandoffLoadFailed,
            appHandoffPending,
            ensureAppHandoffModule,
            applyRunHref,
            finishApply,
          };
        `;
        const built = new Function(
          "batch",
          "createEffect",
          "createMemo",
          "createSignal",
          "currentSessionCheck",
          "loadAppHandoffModule",
          "offline",
          "appPageHref",
          "runGroupReturnHref",
          "routeLocation",
          "runLatest",
          "ownsApply",
          "applyRecovery",
          "setNeedsConfirm",
          "setApplied",
          "clearWorkspaceProjectionCaches",
          "isRouting",
          "navigate",
          "refetchRun",
          "refetchLogs",
          "t",
          transpile(script),
        )(
          batch,
          createEffect,
          createMemo,
          createSignal,
          () => () => true,
          options.loadImpl,
          offline,
          appPageHref,
          runGroupReturnHref,
          routeLocation,
          runLatest,
          () => owns,
          { clearUnconfirmed: () => {} },
          () => {},
          () => {},
          () => {},
          () => routing,
          (path: string) => {
            navigated.push(path);
          },
          async () => {},
          async () => {},
          (k: string) => k,
        ) as {
          appHandoff: () => unknown;
          appHandoffModule: () => typeof appHandoffMod | undefined;
          appHandoffLoadFailed: () => boolean;
          appHandoffPending: () => boolean;
          ensureAppHandoffModule: () => Promise<typeof appHandoffMod | undefined>;
          applyRunHref: (id: string) => string;
          finishApply: (
            applyRun: { id: string },
            attempt: { plan: { id: string; workspaceId: string }; epoch: number },
          ) => Promise<void>;
        };
        const phoneShownHistory: boolean[] = [];
        createEffect(() => {
          phoneShownHistory.push(!built.appHandoffPending() && !built.appHandoff());
        });
        return {
          dispose,
          setSearch,
          setOffline,
          setRouting: (v: boolean) => {
            routing = v;
          },
          setOwns: (v: boolean) => {
            owns = v;
          },
          navigated,
          phoneShownHistory,
          ...built,
        };
      });
    }

    // 1. Deferred cold load: appHandoffPending holds AppPhoneSection off (never flashes true)
    //    AND finishApply awaits the deduped promise so product/return_uri/handoff_nonce survive.
    let resolveDeferred!: (mod: typeof appHandoffMod) => void;
    let loadCalls = 0;
    const h1 = createHandoffHarness({
      initialSearch: handoffQuery,
      loadImpl: () => {
        loadCalls += 1;
        return new Promise((resolve) => {
          resolveDeferred = resolve;
        });
      },
    });
    try {
      expect(loadCalls).toBe(1);
      expect(h1.appHandoffPending()).toBe(true);
      expect(h1.phoneShownHistory).toEqual([false]);

      const finishPromise = h1.finishApply(
        { id: "apply_42" },
        { plan: { id: "plan_1", workspaceId: "ws_1" }, epoch: 0 },
      );
      // Deduped — finishApply must reuse the in-flight load instead of starting a second one.
      expect(loadCalls).toBe(1);
      expect(h1.navigated).toEqual([]);

      resolveDeferred(appHandoffMod);
      await finishPromise;
      expect(h1.appHandoffPending()).toBe(false);
      expect(h1.appHandoff()).toEqual({
        product: "notes-app",
        returnUri: "notesapp://connect",
        handoffNonce: "nonce_0123456789abcdef",
      });
      // AppPhoneSection condition must NEVER have flashed true across mount -> resolve.
      expect(h1.phoneShownHistory.every((shown) => shown === false)).toBe(true);
      expect(h1.navigated).toHaveLength(1);
      expect(h1.navigated[0]).toContain("/runs/apply_42?");
      expect(h1.navigated[0]).toContain("product=notes-app");
      expect(h1.navigated[0]).toContain("return_uri=notesapp%3A%2F%2Fconnect");
      expect(h1.navigated[0]).toContain("handoff_nonce=nonce_0123456789abcdef");
    } finally {
      h1.dispose();
    }

    // 2. Post-await fence: if routing starts while finishApply awaits ensureAppHandoffModule,
    //    finishApply must NOT call navigate().
    let resolveFenced!: (mod: typeof appHandoffMod) => void;
    const h2 = createHandoffHarness({
      initialSearch: handoffQuery,
      loadImpl: () =>
        new Promise((resolve) => {
          resolveFenced = resolve;
        }),
    });
    try {
      const finishPromise = h2.finishApply(
        { id: "apply_99" },
        { plan: { id: "plan_1", workspaceId: "ws_1" }, epoch: 0 },
      );
      h2.setRouting(true);
      resolveFenced(appHandoffMod);
      await finishPromise;
      expect(h2.navigated).toEqual([]);
    } finally {
      h2.dispose();
    }

    // 3. Offline mount + transient failure recovery: skips fetch while offline, marks failed
    //    on transient error, and automatically recovers once offline -> online fires.
    let recoveryAttempts = 0;
    const h3 = createHandoffHarness({
      initialSearch: handoffQuery,
      initialOffline: true,
      loadImpl: async () => {
        recoveryAttempts += 1;
        if (recoveryAttempts === 1) throw new Error("transient network error");
        return appHandoffMod;
      },
    });
    try {
      expect(recoveryAttempts).toBe(0);
      expect(h3.appHandoffPending()).toBe(true);

      // Come online -> first attempt fails transiently -> loadFailed becomes true.
      h3.setOffline(false);
      await Promise.resolve();
      await Promise.resolve();
      expect(recoveryAttempts).toBe(1);
      expect(h3.appHandoffLoadFailed()).toBe(true);
      expect(h3.appHandoffPending()).toBe(false);
      expect(h3.appHandoff()).toBeUndefined();

      // Offline -> online transition retries automatically and recovers!
      h3.setOffline(true);
      h3.setOffline(false);
      await Promise.resolve();
      await Promise.resolve();
      expect(recoveryAttempts).toBe(2);
      expect(h3.appHandoffLoadFailed()).toBe(false);
      expect(h3.appHandoff()).toEqual({
        product: "notes-app",
        returnUri: "notesapp://connect",
        handoffNonce: "nonce_0123456789abcdef",
      });
    } finally {
      h3.dispose();
    }
  });
}
