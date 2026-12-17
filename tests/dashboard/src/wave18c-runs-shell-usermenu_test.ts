/**
 * Cycle 11 Wave 18 Track 18C regression tests:
 * - `C11A-06`: `UserMenu` Try-again focus retention/handoff & `UserMenuPopover`
 *   modifier-key new-tab `restoreFocus = true`
 * - `C11B-04`: `UserMenuPopover.css` forced-colors `aria-current="page"` contrast
 * - `C11B-05`: `wave-b.css` `:focus-visible` outlines on `.wb-disclosure > summary`
 *   and `.wb-inline-details > summary` (including forced-colors)
 * - `C11B-02`: `RunView.tsx` `initialRoutePending` / `data-route-pending` stays
 *   held across initial cold `run` + secondary reads (`logs`, `capsule`,
 *   `siblingRuns`, `cost`, `providerConnectionsForRun`, auto-opened diagnostics),
 *   never traps `run.error`, and never re-hides the footer on live polling
 * - Auditor C Rank 4 & Rank 8: `RunView.tsx` uses `control-api-connections-read.ts`,
 *   dynamic `uninstall-review-hold.ts` on `destroy_plan` only (with synchronous
 *   sessionStorage fail-closed parity), and lazy `RunApprovalPanel.tsx` preloaded
 *   inside `preloadInitialReviewChunks` without pulling `run-decision-actions.ts`
 * - Auditor C Rank 5: `ConfirmDialogFallback` (`AppShell.tsx` + `components-app.css`)
 *   and `HomeTileContextMenuFallback` (`AppListView.tsx` + `app-views.css`) CSS slimming
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Run } from "../../../dashboard/src/lib/control-api-core.ts";
import { canCancelRun } from "../../../dashboard/src/lib/run-cancel.ts";
import { isDeployApprovalCandidate, isReviewRun } from "../../../dashboard/src/lib/run-approval.ts";
import { isTerminalRunStatus } from "../../../dashboard/src/lib/run-logs.ts";
import { holdUninstallReview } from "../../../dashboard/src/lib/uninstall-review-hold.ts";

const repoRoot = resolve(import.meta.dir, "../../..");
const srcRoot = resolve(repoRoot, "dashboard/src");
const readSrc = (rel: string) => readFileSync(resolve(srcRoot, rel), "utf8");
const transpile = (code: string) =>
  new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(code);

function staticRuntimeSpecifiers(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(
    /^\s*import\s+(?!type\b)(?:[^"'\n]*?\s+from\s+)?["']([^"']+)["']/gmu,
  )) {
    found.push(match[1]!);
  }
  return found;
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

if (Bun.env.TAKOSUMI_WAVE18C_CLIENT === "1") {
  const { batch, createEffect, createMemo, createRoot, createSignal, onCleanup } =
    await import(
      resolve(repoRoot, "dashboard/node_modules/solid-js/dist/solid.js")
    );

  test("C11B-02 client: RunView initialRoutePending holds through cold run + logs + capsule + auto-opened diagnostics, clears on run.error, and never re-hides on polling", async () => {
    const runView = readSrc("views/runs/RunView.tsx");
    const pendingSlice = between(
      runView,
      "  const [initialViewSettled, setInitialViewSettled] = createSignal(false);",
      "  function CompletedLaunchErrorFallback(",
    );

    const timers = new Map<number, { readonly delay: number; readonly fn: () => void }>();
    let nextTimerId = 1;
    const fakeSetTimeout = (fn: () => void, delay?: number) => {
      const id = nextTimerId++;
      timers.set(id, { delay: delay ?? 0, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    };
    const fakeClearTimeout = (id: ReturnType<typeof setTimeout>) => {
      timers.delete(id as unknown as number);
    };

    function createHarness() {
      let resolveDiagPreload: (() => void) | undefined;
      let diagPreloadPromise: Promise<void> | undefined;
      let diagPreloadCalls = 0;

      return createRoot((dispose: () => void) => {
        const [runLoading, setRunLoading] = createSignal(true);
        const [runState, setRunState] = createSignal<string>("pending");
        const [runError, setRunError] = createSignal<unknown>(undefined);
        const [runLatest, setRunLatest] = createSignal<Run | undefined>(undefined);

        const [logsLoading, setLogsLoading] = createSignal(true);
        const [logsState, setLogsState] = createSignal<string>("pending");
        const [logsError, setLogsError] = createSignal<unknown>(undefined);
        const [logData, setLogData] = createSignal<{ diagnostics: readonly unknown[] } | undefined>(undefined);

        const [capLoading, setCapLoading] = createSignal(false);
        const [capState, setCapState] = createSignal<string>("unresolved");
        const [capError, setCapError] = createSignal<unknown>(undefined);
        const [capsuleLatest, setCapsuleLatest] = createSignal<{ id: string } | undefined>(undefined);

        const [sibLoading, setSibLoading] = createSignal(false);
        const [sibState, setSibState] = createSignal<string>("unresolved");
        const [sibError, setSibError] = createSignal<unknown>(undefined);

        const [costScopeVal, setCostScopeVal] = createSignal<unknown>(undefined);
        const [costLoading, setCostLoading] = createSignal(false);
        const [costState, setCostState] = createSignal<string>("unresolved");
        const [costError, setCostError] = createSignal<unknown>(undefined);
        const [costRead, setCostRead] = createSignal<unknown>(undefined);

        const [provLoading, setProvLoading] = createSignal(false);
        const [provError, setProvError] = createSignal<unknown>(undefined);

        const [diagnosticsOpen, setDiagnosticsOpen] = createSignal(false);
        const [connVerifReq, setConnVerifReq] = createSignal(false);
        const [offline, setOffline] = createSignal(false);

        const run = {
          get loading() { return runLoading(); },
          get state() { return runState(); },
          get error() { return runError(); },
        };
        const logs = {
          get loading() { return logsLoading(); },
          get state() { return logsState(); },
          get error() { return logsError(); },
        };
        const capsule = {
          get loading() { return capLoading(); },
          get state() { return capState(); },
          get error() { return capError(); },
        };
        const siblingRuns = {
          get loading() { return sibLoading(); },
          get state() { return sibState(); },
          get error() { return sibError(); },
        };
        const cost = {
          get loading() { return costLoading(); },
          get state() { return costState(); },
          get error() { return costError(); },
        };
        const providerConnectionsForRun = {
          get loading() { return provLoading(); },
          get error() { return provError(); },
        };

        const api = new Function(
          "createEffect",
          "createMemo",
          "createSignal",
          "onCleanup",
          "run",
          "runLatest",
          "logs",
          "logData",
          "diagnosticRows",
          "capsule",
          "capsuleLatest",
          "siblingRuns",
          "isDeployApprovalCandidate",
          "costScope",
          "costRead",
          "cost",
          "providerConnectionIdsFromResolutions",
          "providerConnectionsForRun",
          "diagnosticsOpen",
          "connectionVerificationRequired",
          "offline",
          "preloadOnline",
          "RunDiagnosticsSection",
          "REVIEW_CHUNK_PRELOAD_CAP_MS",
          "REVIEW_STATE_READ_TIMEOUT_MS",
          "setTimeout",
          "clearTimeout",
          "navigator",
          transpile(`
            let disposed = false;
            onCleanup(() => { disposed = true; });
            ${pendingSlice}
            return { initialRoutePending, initialViewSettled, initialSecondaryPending };
          `),
        )(
          createEffect,
          createMemo,
          createSignal,
          onCleanup,
          run,
          runLatest,
          logs,
          logData,
          () => logData()?.diagnostics ?? [],
          capsule,
          capsuleLatest,
          siblingRuns,
          isDeployApprovalCandidate,
          costScopeVal,
          costRead,
          cost,
          (res: readonly { connectionId?: string }[] | undefined) =>
            (res ?? []).map((r) => r.connectionId).filter(Boolean),
          providerConnectionsForRun,
          diagnosticsOpen,
          connVerifReq,
          offline,
          (load: () => Promise<unknown>) => { void load().catch(() => {}); },
          {
            preload: () => {
              diagPreloadCalls += 1;
              if (!diagPreloadPromise) {
                diagPreloadPromise = new Promise<void>((res) => {
                  resolveDiagPreload = res;
                });
              }
              return diagPreloadPromise;
            },
          },
          2_000,
          5_000,
          fakeSetTimeout,
          fakeClearTimeout,
          { onLine: true },
        ) as {
          readonly initialRoutePending: () => boolean;
          readonly initialViewSettled: () => boolean;
          readonly initialSecondaryPending: () => boolean;
        };

        return {
          dispose,
          ...api,
          setRunLoading,
          setRunState,
          setRunError,
          setRunLatest,
          setLogsLoading,
          setLogsState,
          setLogsError,
          setLogData,
          setCapLoading,
          setCapState,
          setCapError,
          setCapsuleLatest,
          setSibLoading,
          setSibState,
          setSibError,
          setCostScopeVal,
          setCostLoading,
          setCostState,
          setCostError,
          setCostRead,
          setProvLoading,
          setProvError,
          setDiagnosticsOpen,
          setConnVerifReq,
          setOffline,
          diagPreloadCalls: () => diagPreloadCalls,
          resolveDiagPreload: () => resolveDiagPreload?.(),
        };
      });
    }

    // Scenario 1: Cold /runs/run_audit_running with running diagnostics.
    const h1 = createHarness();
    try {
      expect(h1.initialRoutePending()).toBe(true);

      // Run resolves, while logs & capsule are still loading -> MUST stay pending!
      batch(() => {
        h1.setRunLatest({
          id: "run_audit_running",
          workspaceId: "ws_1",
          capsuleId: "cap_1",
          type: "plan",
          status: "running",
          createdBy: "u_1",
          createdAt: "2026-12-17T00:00:00Z",
        });
        h1.setRunLoading(false);
        h1.setRunState("ready");
        h1.setCapLoading(true);
        h1.setCapState("pending");
      });
      expect(h1.initialRoutePending()).toBe(true);

      // Capsule resolves, logs still loading -> MUST stay pending!
      batch(() => {
        h1.setCapsuleLatest({ id: "cap_1" });
        h1.setCapLoading(false);
        h1.setCapState("ready");
      });
      expect(h1.initialRoutePending()).toBe(true);

      // Logs resolve with running diagnostics -> auto-opens diagnostics, holds while RunDiagnosticsSection chunk loads!
      batch(() => {
        h1.setLogData({ diagnostics: [{ severity: "info", message: "Planning..." }] });
        h1.setLogsLoading(false);
        h1.setLogsState("ready");
      });
      expect(h1.diagPreloadCalls()).toBeGreaterThanOrEqual(1);
      expect(h1.initialRoutePending()).toBe(true);

      // RunDiagnosticsSection chunk settles -> initialViewSettled latches true, initialRoutePending clears!
      h1.resolveDiagPreload();
      await Promise.resolve();
      await Promise.resolve();
      expect(h1.initialViewSettled()).toBe(true);
      expect(h1.initialRoutePending()).toBe(false);

      // Live 3s poll flips run.loading and logs.loading back to true -> MUST NOT re-hide footer!
      batch(() => {
        h1.setRunLoading(true);
        h1.setLogsLoading(true);
      });
      expect(h1.initialRoutePending()).toBe(false);
    } finally {
      h1.dispose();
    }
  });

  test("C11B-02 client: RunView initialRoutePending clears immediately on run.error and on logs/capsule error without trapping data-route-pending", () => {
    const runView = readSrc("views/runs/RunView.tsx");
    const pendingSlice = between(
      runView,
      "  const [initialViewSettled, setInitialViewSettled] = createSignal(false);",
      "  function CompletedLaunchErrorFallback(",
    );

    const runErrorHarness = createRoot((dispose: () => void) => {
      const [runLoading, setRunLoading] = createSignal(true);
      const [runError, setRunError] = createSignal<unknown>(undefined);
      const [runLatest, setRunLatest] = createSignal<Run | undefined>(undefined);
      const [logsLoading, setLogsLoading] = createSignal(true);
      const [logsError, setLogsError] = createSignal<unknown>(undefined);
      const [logData, setLogData] = createSignal<{ diagnostics: readonly unknown[] } | undefined>(undefined);

      const api = new Function(
        "createEffect",
        "createMemo",
        "createSignal",
        "onCleanup",
        "run",
        "runLatest",
        "logs",
        "logData",
        "diagnosticRows",
        "capsule",
        "capsuleLatest",
        "siblingRuns",
        "isDeployApprovalCandidate",
        "costScope",
        "costRead",
        "cost",
        "providerConnectionIdsFromResolutions",
        "providerConnectionsForRun",
        "diagnosticsOpen",
        "connectionVerificationRequired",
        "offline",
        "preloadOnline",
        "RunDiagnosticsSection",
        "REVIEW_CHUNK_PRELOAD_CAP_MS",
        "REVIEW_STATE_READ_TIMEOUT_MS",
        transpile(`
          let disposed = false;
          onCleanup(() => { disposed = true; });
          ${pendingSlice}
          return { initialRoutePending, initialViewSettled };
        `),
      )(
        createEffect,
        createMemo,
        createSignal,
        onCleanup,
        {
          get loading() { return runLoading(); },
          get state() { return runError() ? "errored" : runLoading() ? "pending" : "ready"; },
          get error() { return runError(); },
        },
        runLatest,
        {
          get loading() { return logsLoading(); },
          get state() { return logsError() ? "errored" : logsLoading() ? "pending" : "ready"; },
          get error() { return logsError(); },
        },
        logData,
        () => logData()?.diagnostics ?? [],
        { loading: false, state: "ready", error: undefined },
        () => undefined,
        { loading: false, state: "unresolved", error: undefined },
        isDeployApprovalCandidate,
        () => undefined,
        () => undefined,
        { loading: false, state: "unresolved", error: undefined },
        () => [],
        { loading: false, error: undefined },
        () => false,
        () => false,
        () => false,
        () => {},
        { preload: () => Promise.resolve() },
        2_000,
        5_000,
      ) as {
        readonly initialRoutePending: () => boolean;
        readonly initialViewSettled: () => boolean;
      };
      return { dispose, ...api, setRunLoading, setRunError, setRunLatest, setLogsLoading, setLogsError, setLogData };
    });

    try {
      expect(runErrorHarness.initialRoutePending()).toBe(true);
      batch(() => {
        runErrorHarness.setRunError(new Error("404 not found"));
        runErrorHarness.setRunLoading(false);
      });
      expect(runErrorHarness.initialRoutePending()).toBe(false);
      expect(runErrorHarness.initialViewSettled()).toBe(true);
    } finally {
      runErrorHarness.dispose();
    }

    // Running run with empty logs + failed logs: settles cleanly without waiting for RunDiagnosticsSection.
    const logsFailHarness = createRoot((dispose: () => void) => {
      const [logsLoading, setLogsLoading] = createSignal(true);
      const [logsError, setLogsError] = createSignal<unknown>(undefined);
      const runObj: Run = {
        id: "run_running_logs_err",
        workspaceId: "ws_1",
        type: "plan",
        status: "running",
        createdBy: "u_1",
        createdAt: "2026-12-17T00:00:00Z",
      };
      const api = new Function(
        "createEffect",
        "createMemo",
        "createSignal",
        "onCleanup",
        "run",
        "runLatest",
        "logs",
        "logData",
        "diagnosticRows",
        "capsule",
        "capsuleLatest",
        "siblingRuns",
        "isDeployApprovalCandidate",
        "costScope",
        "costRead",
        "cost",
        "providerConnectionIdsFromResolutions",
        "providerConnectionsForRun",
        "diagnosticsOpen",
        "connectionVerificationRequired",
        "offline",
        "preloadOnline",
        "RunDiagnosticsSection",
        "REVIEW_CHUNK_PRELOAD_CAP_MS",
        "REVIEW_STATE_READ_TIMEOUT_MS",
        transpile(`
          let disposed = false;
          onCleanup(() => { disposed = true; });
          ${pendingSlice}
          return { initialRoutePending, initialViewSettled };
        `),
      )(
        createEffect,
        createMemo,
        createSignal,
        onCleanup,
        { loading: false, state: "ready", error: undefined },
        () => runObj,
        {
          get loading() { return logsLoading(); },
          get state() { return logsError() ? "errored" : logsLoading() ? "pending" : "ready"; },
          get error() { return logsError(); },
        },
        () => undefined,
        () => [],
        { loading: false, state: "ready", error: undefined },
        () => undefined,
        { loading: false, state: "unresolved", error: undefined },
        isDeployApprovalCandidate,
        () => undefined,
        () => undefined,
        { loading: false, state: "unresolved", error: undefined },
        () => [],
        { loading: false, error: undefined },
        () => false,
        () => false,
        () => false,
        () => {},
        { preload: () => Promise.resolve() },
        2_000,
        5_000,
      ) as {
        readonly initialRoutePending: () => boolean;
        readonly initialViewSettled: () => boolean;
      };
      return { dispose, ...api, setLogsLoading, setLogsError };
    });

    try {
      expect(logsFailHarness.initialRoutePending()).toBe(true);
      batch(() => {
        logsFailHarness.setLogsError(new Error("503"));
        logsFailHarness.setLogsLoading(false);
      });
      expect(logsFailHarness.initialRoutePending()).toBe(false);
      expect(logsFailHarness.initialViewSettled()).toBe(true);
    } finally {
      logsFailHarness.dispose();
    }
  });

  test("C11B-02 client: polling/SSE runLatest updates never reset 5s/2s cap timers and siblingRuns stays non-suspending", () => {
    const runView = readSrc("views/runs/RunView.tsx");
    const pendingSlice = between(
      runView,
      "  const [initialViewSettled, setInitialViewSettled] = createSignal(false);",
      "  function CompletedLaunchErrorFallback(",
    );

    function createTimedHarness(options: {
      readonly stallDiagnosticsPreload?: boolean;
      readonly throwOnSiblingLatest?: boolean;
    } = {}) {
      let now = 0;
      let nextTimerId = 1;
      const activeTimers = new Map<
        number,
        { readonly delay: number; readonly dueAt: number; readonly fn: () => void }
      >();
      const scheduledByDelay = new Map<number, number>();
      const clearedByDelay = new Map<number, number>();

      const fakeSetTimeout = (fn: () => void, delay = 0) => {
        const id = nextTimerId++;
        activeTimers.set(id, { delay, dueAt: now + delay, fn });
        scheduledByDelay.set(delay, (scheduledByDelay.get(delay) ?? 0) + 1);
        return id as unknown as ReturnType<typeof setTimeout>;
      };
      const fakeClearTimeout = (id: ReturnType<typeof setTimeout>) => {
        const entry = activeTimers.get(id as unknown as number);
        if (!entry) return;
        activeTimers.delete(id as unknown as number);
        clearedByDelay.set(entry.delay, (clearedByDelay.get(entry.delay) ?? 0) + 1);
      };
      const advanceBy = (ms: number) => {
        const target = now + ms;
        while (true) {
          let nextId: number | undefined;
          let nextDue = Infinity;
          for (const [id, entry] of activeTimers) {
            if (entry.dueAt <= target && entry.dueAt < nextDue) {
              nextDue = entry.dueAt;
              nextId = id;
            }
          }
          if (nextId === undefined) break;
          const entry = activeTimers.get(nextId)!;
          activeTimers.delete(nextId);
          now = entry.dueAt;
          entry.fn();
        }
        now = target;
      };

      const stalledPromise = new Promise<void>(() => {});
      const root = createRoot((dispose: () => void) => {
        const [runLoading, setRunLoading] = createSignal(false);
        const [runState, setRunState] = createSignal<string>("ready");
        const [runError, setRunError] = createSignal<unknown>(undefined);
        const [runLatest, setRunLatest] = createSignal<Run | undefined>(undefined);

        const [logsLoading, setLogsLoading] = createSignal(true);
        const [logsState, setLogsState] = createSignal<string>("pending");
        const [logsError, setLogsError] = createSignal<unknown>(undefined);
        const [logData, setLogData] = createSignal<
          { diagnostics: readonly unknown[] } | undefined
        >(undefined);

        const [capLoading, setCapLoading] = createSignal(false);
        const [capState, setCapState] = createSignal<string>("ready");
        const [capError, setCapError] = createSignal<unknown>(undefined);
        const [capsuleLatest, setCapsuleLatest] = createSignal<{ id: string } | undefined>({
          id: "cap_1",
        });

        const [sibLoading, setSibLoading] = createSignal(false);
        const [sibState, setSibState] = createSignal<string>("unresolved");
        const [sibError, setSibError] = createSignal<unknown>(undefined);

        const [diagnosticsOpen, setDiagnosticsOpen] = createSignal(false);
        const [connVerifReq, setConnVerifReq] = createSignal(false);
        const [offline, setOffline] = createSignal(false);

        const siblingRuns = {
          get loading() { return sibLoading(); },
          get state() { return sibState(); },
          get error() { return sibError(); },
          get latest() {
            if (options.throwOnSiblingLatest) {
              throw new Error("initialSecondaryPending must not read siblingRuns.latest");
            }
            return undefined;
          },
        };

        const api = new Function(
          "createEffect",
          "createMemo",
          "createSignal",
          "onCleanup",
          "run",
          "runLatest",
          "logs",
          "logData",
          "diagnosticRows",
          "capsule",
          "capsuleLatest",
          "siblingRuns",
          "isDeployApprovalCandidate",
          "costScope",
          "costRead",
          "cost",
          "providerConnectionIdsFromResolutions",
          "providerConnectionsForRun",
          "diagnosticsOpen",
          "connectionVerificationRequired",
          "offline",
          "preloadOnline",
          "RunDiagnosticsSection",
          "REVIEW_CHUNK_PRELOAD_CAP_MS",
          "REVIEW_STATE_READ_TIMEOUT_MS",
          "setTimeout",
          "clearTimeout",
          "navigator",
          transpile(`
            let disposed = false;
            onCleanup(() => { disposed = true; });
            ${pendingSlice}
            return {
              initialRoutePending,
              initialViewSettled,
              initialSecondaryPending,
              diagnosticsChunkNeeded,
              diagnosticsChunkCapExpired,
            };
          `),
        )(
          createEffect,
          createMemo,
          createSignal,
          onCleanup,
          {
            get loading() { return runLoading(); },
            get state() { return runState(); },
            get error() { return runError(); },
          },
          runLatest,
          {
            get loading() { return logsLoading(); },
            get state() { return logsState(); },
            get error() { return logsError(); },
          },
          logData,
          () => logData()?.diagnostics ?? [],
          {
            get loading() { return capLoading(); },
            get state() { return capState(); },
            get error() { return capError(); },
          },
          capsuleLatest,
          siblingRuns,
          isDeployApprovalCandidate,
          () => undefined,
          () => undefined,
          { loading: false, state: "unresolved", error: undefined },
          () => [],
          { loading: false, error: undefined },
          diagnosticsOpen,
          connVerifReq,
          offline,
          () => {},
          {
            preload: () =>
              options.stallDiagnosticsPreload ? stalledPromise : Promise.resolve(),
          },
          2_000,
          5_000,
          fakeSetTimeout,
          fakeClearTimeout,
          { onLine: true },
        ) as {
          readonly initialRoutePending: () => boolean;
          readonly initialViewSettled: () => boolean;
          readonly initialSecondaryPending: () => boolean;
          readonly diagnosticsChunkNeeded: () => boolean;
          readonly diagnosticsChunkCapExpired: () => boolean;
        };

        return {
          dispose,
          ...api,
          setRunLoading,
          setRunState,
          setRunError,
          setRunLatest,
          setLogsLoading,
          setLogsState,
          setLogsError,
          setLogData,
          setCapLoading,
          setCapState,
          setCapError,
          setCapsuleLatest,
          setSibLoading,
          setSibState,
          setSibError,
          setDiagnosticsOpen,
          setConnVerifReq,
          setOffline,
          advanceBy,
          scheduledCount: (delay: number) => scheduledByDelay.get(delay) ?? 0,
          clearedCount: (delay: number) => clearedByDelay.get(delay) ?? 0,
        };
      });

      return root;
    }

    const baseRunningRun: Run = {
      id: "run_poll_cap",
      workspaceId: "ws_1",
      capsuleId: "cap_1",
      type: "plan",
      status: "running",
      createdBy: "u_1",
      createdAt: "2026-12-17T00:00:00Z",
    };

    // 1. 5s REVIEW_STATE_READ_TIMEOUT_MS safety timer MUST NOT be reset by <3s polling / SSE runLatest object refreshes while logs stall.
    const h5s = createTimedHarness();
    try {
      h5s.setRunLatest({ ...baseRunningRun });
      expect(h5s.initialRoutePending()).toBe(true);
      expect(h5s.initialViewSettled()).toBe(false);
      expect(h5s.scheduledCount(5_000)).toBe(1);
      expect(h5s.clearedCount(5_000)).toBe(0);

      // Push fresh Run object references at t=2_000ms and t=4_000ms (simulating 2s-3s polling / SSE).
      h5s.advanceBy(2_000);
      batch(() => {
        h5s.setRunLoading(true);
      });
      batch(() => {
        h5s.setRunLatest({ ...baseRunningRun });
        h5s.setRunLoading(false);
      });
      expect(h5s.initialViewSettled()).toBe(false);
      expect(h5s.scheduledCount(5_000)).toBe(1);
      expect(h5s.clearedCount(5_000)).toBe(0);

      h5s.advanceBy(2_000);
      h5s.setRunLatest({ ...baseRunningRun, status: "running" });
      expect(h5s.initialViewSettled()).toBe(false);
      expect(h5s.scheduledCount(5_000)).toBe(1);
      expect(h5s.clearedCount(5_000)).toBe(0);

      // Original 5_000ms deadline arrives -> initialViewSettled fires cleanly!
      h5s.advanceBy(1_000);
      expect(h5s.initialViewSettled()).toBe(true);
      expect(h5s.initialRoutePending()).toBe(false);
    } finally {
      h5s.dispose();
    }

    // 2. 2s REVIEW_CHUNK_PRELOAD_CAP_MS cap timer MUST NOT be reset by fresh runLatest / logData updates or diagnosticsOpen flipping once already needed.
    const h2s = createTimedHarness({ stallDiagnosticsPreload: true });
    try {
      batch(() => {
        h2s.setRunLatest({ ...baseRunningRun });
        h2s.setLogData({ diagnostics: [{ severity: "info", message: "Planning..." }] });
        h2s.setLogsLoading(false);
        h2s.setLogsState("ready");
      });
      expect(h2s.diagnosticsChunkNeeded()).toBe(true);
      expect(h2s.diagnosticsChunkCapExpired()).toBe(false);
      expect(h2s.initialSecondaryPending()).toBe(true);
      expect(h2s.initialRoutePending()).toBe(true);
      expect(h2s.scheduledCount(2_000)).toBe(1);
      expect(h2s.clearedCount(2_000)).toBe(0);

      // At t=1_000ms: polling pushes fresh runLatest + logData, and auto-open flips diagnosticsOpen true.
      h2s.advanceBy(1_000);
      batch(() => {
        h2s.setRunLatest({ ...baseRunningRun });
        h2s.setLogData({ diagnostics: [{ severity: "info", message: "Still planning..." }] });
        h2s.setDiagnosticsOpen(true);
      });
      expect(h2s.diagnosticsChunkCapExpired()).toBe(false);
      expect(h2s.scheduledCount(2_000)).toBe(1);
      expect(h2s.clearedCount(2_000)).toBe(0);

      // At t=2_000ms: original 2_000ms cap fires cleanly and releases initialRoutePending!
      h2s.advanceBy(1_000);
      expect(h2s.diagnosticsChunkCapExpired()).toBe(true);
      expect(h2s.initialSecondaryPending()).toBe(false);
      expect(h2s.initialViewSettled()).toBe(true);
      expect(h2s.initialRoutePending()).toBe(false);
    } finally {
      h2s.dispose();
    }

    // 3. initialSecondaryPending checks siblingRuns.loading / siblingRuns.state === "unresolved" without touching siblingRuns.latest (100% non-suspending).
    const hSib = createTimedHarness({ throwOnSiblingLatest: true });
    try {
      batch(() => {
        hSib.setRunLatest({
          ...baseRunningRun,
          id: "run_plan_succeeded",
          type: "plan",
          status: "succeeded",
          policyStatus: "pass",
        });
        hSib.setLogData({ diagnostics: [] });
        hSib.setLogsLoading(false);
        hSib.setLogsState("ready");
      });
      expect(hSib.initialSecondaryPending()).toBe(true);
      expect(hSib.initialRoutePending()).toBe(true);

      batch(() => {
        hSib.setSibLoading(true);
        hSib.setSibState("pending");
      });
      expect(hSib.initialSecondaryPending()).toBe(true);
      expect(hSib.initialRoutePending()).toBe(true);

      batch(() => {
        hSib.setSibLoading(false);
        hSib.setSibState("ready");
      });
      expect(hSib.initialSecondaryPending()).toBe(false);
      expect(hSib.initialViewSettled()).toBe(true);
      expect(hSib.initialRoutePending()).toBe(false);
    } finally {
      hSib.dispose();
    }
  });
} else {
  describe("Wave 18C — Runs CLS/Focus/Perf Split, UserMenu Focus & Forced-Colors, Shell/Home Fallback Slimming", () => {
    test("C11B-02 client behavioral checks: RunView initialRoutePending holds through cold secondary reads, preserves cap timers across polling, and never traps run.error", async () => {
      const child = Bun.spawn(
        [process.execPath, "test", "--conditions=browser", import.meta.path],
        {
          env: { ...process.env, TAKOSUMI_WAVE18C_CLIENT: "1" },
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
      expect(stderr).toContain("3 pass");
      expect(stderr).toContain("0 fail");
    });

    test("C11A-06: UserMenu preserves focus on Try again -> popover mount and UserMenuPopover restores focus on modified new-tab clicks", async () => {
      const userMenu = readSrc("views/account/components/auth/UserMenu.tsx");
      const popover = readSrc("views/account/components/auth/UserMenuPopover.tsx");

      // 1. UserMenu Try again focus handoff wiring.
      expect(userMenu).toContain("let retryFocusPending = false;");
      expect(userMenu).toContain("const hadFocus =");
      expect(userMenu).toContain("containerRef?.contains(document.activeElement)");
      expect(userMenu).toContain("triggerRef?.focus({ preventScroll: true });");
      expect(userMenu).toContain("reset={() => retryPopover(reset)}");
      expect(userMenu).toContain("onMount={handlePopoverMount}");
      expect(userMenu).toContain("onMount={handleErrorMount}");
      expect(userMenu).toContain("document.getElementById(menuId)");
      expect(userMenu).toContain("firstInteractive.focus({ preventScroll: true })");

      // 2. Behavioral verification of retryPopover + handlePopoverMount + closeMenu.
      const focusLog: string[] = [];
      let activeEl: unknown = null;
      const triggerEl = {
        isConnected: true,
        focus: () => {
          activeEl = triggerEl;
          focusLog.push("trigger");
        },
      };
      const firstLinkEl = {
        isConnected: true,
        focus: () => {
          activeEl = firstLinkEl;
          focusLog.push("first-link");
        },
      };
      const tryAgainBtn = { id: "try-again" };
      const outsideEl = { id: "outside" };
      const containerEl = {
        contains: (node: unknown) =>
          node === triggerEl || node === tryAgainBtn || node === firstLinkEl,
      };
      const fakeDoc = {
        body: { id: "body" },
        documentElement: { id: "html" },
        get activeElement() {
          return activeEl;
        },
        getElementById: (id: string) =>
          id === "menu_1"
            ? {
                querySelector: () => firstLinkEl,
              }
            : null,
      };

      const menuSlice = between(
        userMenu,
        "  const closeMenu = (restoreFocus = false) => {",
        "  const toggleMenu = () => {",
      );
      let isOpen = true;
      let resetCalls = 0;
      const harness = new Function(
        "document",
        "open",
        "setOpen",
        "menuId",
        "containerRef",
        "triggerRef",
        transpile(`
          let retryFocusPending = false;
          let disposed = false;
          ${menuSlice}
          return { closeMenu, retryPopover, handlePopoverMount, handleErrorMount };
        `),
      )(
        fakeDoc,
        () => isOpen,
        (next: boolean) => { isOpen = next; },
        "menu_1",
        containerEl,
        triggerEl,
      ) as {
        readonly closeMenu: (restoreFocus?: boolean) => void;
        readonly retryPopover: (reset: () => void) => void;
        readonly handlePopoverMount: () => void;
        readonly handleErrorMount: () => void;
      };

      // Activate Try again while focused -> moves focus to triggerRef immediately, then to first interactive item on popover mount.
      activeEl = tryAgainBtn;
      harness.retryPopover(() => { resetCalls += 1; });
      expect(resetCalls).toBe(1);
      expect(focusLog).toEqual(["trigger"]);
      expect(activeEl).toBe(triggerEl);

      harness.handlePopoverMount();
      await Promise.resolve();
      expect(focusLog).toEqual(["trigger", "first-link"]);
      expect(activeEl).toBe(firstLinkEl);

      // If focus moved outside the menu before mount, handlePopoverMount must not steal focus.
      focusLog.length = 0;
      activeEl = tryAgainBtn;
      harness.retryPopover(() => {});
      expect(focusLog).toEqual(["trigger"]);
      activeEl = outsideEl;
      harness.handlePopoverMount();
      await Promise.resolve();
      expect(focusLog).toEqual(["trigger"]);
      expect(activeEl).toBe(outsideEl);

      // If retry fails again, handleErrorMount clears retryFocusPending while focus stays on triggerRef.
      focusLog.length = 0;
      activeEl = tryAgainBtn;
      harness.retryPopover(() => {});
      harness.handleErrorMount();
      harness.handlePopoverMount();
      await Promise.resolve();
      expect(focusLog).toEqual(["trigger"]);

      // 3. UserMenuPopover modifier-key check on Notifications and Account links.
      expect(popover).toContain("readonly onMount?: () => void;");
      expect(popover).toContain("props.onMount?.();");
      expect(popover).toContain("event.metaKey || event.ctrlKey || event.shiftKey || event.altKey");
      expect(popover).toMatch(
        /location\.pathname === "\/notifications" \|\| opensNewTab\(event\)/u,
      );
      expect(popover).toMatch(
        /location\.pathname === "\/account" \|\| opensNewTab\(event\)/u,
      );
    });

    test("C11A-06: UserMenu onDocClick ignores detached inside-container targets via composedPath() and closes on true outside clicks", async () => {
      const userMenu = readSrc("views/account/components/auth/UserMenu.tsx");

      expect(userMenu).toContain(
        'typeof e.composedPath === "function" && e.composedPath().includes(containerRef)',
      );

      const focusLog: string[] = [];
      let activeEl: unknown = null;
      let isOpen = true;
      let tryAgainAttached = true;

      const triggerEl = {
        id: "trigger",
        isConnected: true,
        focus: () => {
          activeEl = triggerEl;
          focusLog.push("trigger");
        },
      };
      const firstLinkEl = {
        id: "first-link",
        isConnected: true,
        focus: () => {
          activeEl = firstLinkEl;
          focusLog.push("first-link");
        },
      };
      const tryAgainBtn = { id: "try-again" };
      const outsideEl = { id: "outside" };
      const containerEl = {
        id: "container",
        contains: (node: unknown) =>
          node === triggerEl ||
          node === firstLinkEl ||
          (tryAgainAttached && node === tryAgainBtn),
      };

      const docListeners = new Map<string, Set<(event: unknown) => void>>();
      const cleanups: Array<() => void> = [];
      const fakeDoc = {
        body: { id: "body" },
        documentElement: { id: "html" },
        get activeElement() {
          return activeEl;
        },
        getElementById: (id: string) =>
          id === "menu_1"
            ? {
                querySelector: () => firstLinkEl,
              }
            : null,
        addEventListener: (type: string, fn: (event: unknown) => void) => {
          let set = docListeners.get(type);
          if (!set) {
            set = new Set();
            docListeners.set(type, set);
          }
          set.add(fn);
        },
        removeEventListener: (type: string, fn: (event: unknown) => void) => {
          docListeners.get(type)?.delete(fn);
        },
      };

      const menuLifecycleSlice = between(
        userMenu,
        "  const closeMenu = (restoreFocus = false) => {",
        "  return (\n    <div",
      );

      const harness = new Function(
        "document",
        "onMount",
        "onCleanup",
        "isImeComposing",
        "open",
        "setOpen",
        "signingOut",
        "menuId",
        "containerRef",
        "triggerRef",
        transpile(`
          let retryFocusPending = false;
          let disposed = false;
          ${menuLifecycleSlice}
          return { closeMenu, retryPopover, handlePopoverMount, handleErrorMount };
        `),
      )(
        fakeDoc,
        (fn: () => void) => fn(),
        (fn: () => void) => {
          cleanups.push(fn);
        },
        () => false,
        () => isOpen,
        (next: boolean) => {
          isOpen = next;
        },
        () => false,
        "menu_1",
        containerEl,
        triggerEl,
      ) as {
        readonly closeMenu: (restoreFocus?: boolean) => void;
        readonly retryPopover: (reset: () => void) => void;
        readonly handlePopoverMount: () => void;
        readonly handleErrorMount: () => void;
      };

      const clickListeners = [...(docListeners.get("click") ?? [])];
      expect(clickListeners.length).toBe(1);
      const onDocClick = clickListeners[0]!;

      try {
        // 1. Inside-container click whose target ("Try again") detaches during
        // its click handler before the same event reaches document: composedPath()
        // still includes containerEl, so onDocClick MUST keep the menu open and
        // preserve retryFocusPending for popover mount handoff.
        activeEl = tryAgainBtn;
        const retryPath = [tryAgainBtn, containerEl, fakeDoc];
        harness.retryPopover(() => {
          tryAgainAttached = false;
        });
        expect(containerEl.contains(tryAgainBtn)).toBe(false);
        expect(isOpen).toBe(true);
        expect(activeEl).toBe(triggerEl);

        onDocClick({
          target: tryAgainBtn,
          composedPath: () => retryPath,
        });
        expect(isOpen).toBe(true);
        expect(activeEl).toBe(triggerEl);

        harness.handlePopoverMount();
        await Promise.resolve();
        expect(isOpen).toBe(true);
        expect(focusLog).toEqual(["trigger", "first-link"]);
        expect(activeEl).toBe(firstLinkEl);

        // 2. Fallback contains() check when composedPath is absent on an inside click.
        onDocClick({ target: triggerEl });
        expect(isOpen).toBe(true);

        // 3. True outside click (neither composedPath() nor contains()) closes the
        // menu and restores focus to triggerRef when focus was inside.
        focusLog.length = 0;
        activeEl = firstLinkEl;
        onDocClick({
          target: outsideEl,
          composedPath: () => [outsideEl, fakeDoc],
        });
        expect(isOpen).toBe(false);
        expect(focusLog).toEqual(["trigger"]);
        expect(activeEl).toBe(triggerEl);

        // 4. True outside click when focus is already outside closes the menu
        // without stealing focus back to triggerRef.
        isOpen = true;
        focusLog.length = 0;
        activeEl = outsideEl;
        onDocClick({
          target: outsideEl,
          composedPath: () => [outsideEl, fakeDoc],
        });
        expect(isOpen).toBe(false);
        expect(focusLog).toEqual([]);
        expect(activeEl).toBe(outsideEl);
      } finally {
        for (const fn of cleanups) fn();
      }
      expect(docListeners.get("click")?.size ?? 0).toBe(0);
      expect(docListeners.get("keydown")?.size ?? 0).toBe(0);
    });

    test("C11B-04: UserMenuPopover.css renders aria-current=page distinctly in forced-colors with focus ring and high-contrast icon/badge", () => {
      const css = readSrc("views/account/components/auth/UserMenuPopover.css");
      const forcedIdx = css.indexOf("@media (forced-colors: active)");
      expect(forcedIdx).toBeGreaterThan(-1);
      const forcedBlock = css.slice(forcedIdx);

      expect(forcedBlock).toMatch(
        /\.user-menu-item\[aria-current="page"\][^{]*\{[^}]*forced-color-adjust:\s*none;[^}]*background:\s*Highlight;[^}]*color:\s*HighlightText;[^}]*font-weight:\s*600;/u,
      );
      expect(forcedBlock).toMatch(
        /\.user-menu-item\[aria-current="page"\]\s+svg\s*\{[^}]*color:\s*HighlightText;/u,
      );
      expect(forcedBlock).toMatch(
        /\.user-menu-item\[aria-current="page"\]:focus-visible\s*\{[^}]*outline:\s*2px solid Highlight;[^}]*outline-offset:\s*2px;/u,
      );
      expect(forcedBlock).toContain(".user-menu-item[aria-current=\"page\"] .user-menu-count");
    });

    test("C11B-05: wave-b.css adds :focus-visible outline and forced-colors Highlight outline on .wb-disclosure > summary and .wb-inline-details > summary", () => {
      const waveBCss = readSrc("styles/wave-b.css");
      const tokensCss = readSrc("styles/tokens.css");

      expect(waveBCss).toMatch(
        /\.wb-disclosure > summary:focus-visible,\s*\.wb-inline-details > summary:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--tg-accent\);[^}]*outline-offset:\s*2px;[^}]*border-radius:\s*var\(--tg-r-sm\);/u,
      );
      expect(waveBCss).toMatch(
        /@media \(forced-colors:\s*active\)\s*\{[^}]*\.wb-disclosure > summary:focus-visible,\s*\.wb-inline-details > summary:focus-visible\s*\{[^}]*outline-color:\s*Highlight;/u,
      );
      for (const match of waveBCss.matchAll(/var\((--tg-[a-z0-9-]+)\)/gu)) {
        expect(tokensCss, `missing token ${match[1]}`).toContain(`${match[1]}:`);
      }
    });

    test("Rank 4 & Rank 8: RunView switches to control-api-connections-read.ts, dynamically loads uninstall-review-hold only on destroy_plan (with sessionStorage parity), and splits lazy RunApprovalPanel without pulling run-decision-actions", async () => {
      const runView = readSrc("views/runs/RunView.tsx");
      const approvalPanel = readSrc("views/runs/RunApprovalPanel.tsx");

      // Rank 4: control-api-connections-read.ts instead of full control-api-connections.ts.
      expect(runView).toContain('import("../../lib/control-api-connections-read.ts")');
      expect(runView).not.toContain('control-api-connections.ts"');

      // Rank 8a: dynamic uninstall-review-hold.ts via routeModule, ZERO static runtime import.
      expect(staticRuntimeSpecifiers(runView)).not.toContain("../../lib/uninstall-review-hold.ts");
      expect(runView).toContain('import("../../lib/uninstall-review-hold.ts")');
      expect(runView).toContain('if (r?.type !== "destroy_plan") return undefined;');

      // Verify synchronous fail-closed sessionStorage fallback parity with holdUninstallReview().
      const holdHelperSlice = between(
        runView,
        "function hasStoredUninstallReviewHold(",
        "function needsInitialApprovalPanel(",
      );
      const storage = new Map<string, string>();
      const prevWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: {
          sessionStorage: {
            getItem: (k: string) => storage.get(k) ?? null,
            setItem: (k: string, v: string) => { storage.set(k, v); },
            removeItem: (k: string) => { storage.delete(k); },
          },
        },
      });
      try {
        const hasStoredUninstallReviewHold = new Function(
          transpile(`${holdHelperSlice}\nreturn hasStoredUninstallReviewHold;`),
        )() as (scope: readonly [string, string, string, string, string]) => boolean;

        const scope = ["sub_1", "acc_1", "ws_1", "cap_1", "plan_destroy_1"] as const;
        expect(hasStoredUninstallReviewHold(scope)).toBe(false);
        const hold = holdUninstallReview(scope);
        try {
          expect(hasStoredUninstallReviewHold(scope)).toBe(true);
        } finally {
          hold.release();
        }
        expect(hasStoredUninstallReviewHold(scope)).toBe(false);
      } finally {
        if (prevWindow) Object.defineProperty(globalThis, "window", prevWindow);
        else Reflect.deleteProperty(globalThis, "window");
      }

      // Rank 8b: RunApprovalPanel lazy split via routeModule, zero run-decision-actions import inside RunApprovalPanel!
      expect(runView).toContain(
        'const RunApprovalPanel = lazy(\n  routeModule(() => import("./RunApprovalPanel.tsx")),\n);',
      );
      expect(runView).toContain("<RunApprovalPanel");
      const panelStaticDeps = staticRuntimeSpecifiers(approvalPanel);
      for (const banned of [
        "./run-decision-actions.ts",
        "../../lib/control-api-runs-manage.ts",
        "../../lib/control-api-runs.ts",
        "../../lib/error-copy.ts",
        "../../lib/uninstall-review-hold.ts",
      ]) {
        expect(panelStaticDeps).not.toContain(banned);
        expect(approvalPanel).not.toContain(banned);
      }
      expect(approvalPanel).toContain("onPointerEnter={props.preloadDecisionActions}");
      expect(approvalPanel).toContain("onPointerEnter={props.preloadRetryActions}");

      // Hardening: runId reset clears diagnosticsChunkSettled too, and RunApprovalPanel
      // gates focus restoration on props.ownsApply(attempt) instead of a panel-local disposed flag
      // so focus still restores when an action hides RunApprovalPanel while RunView stays mounted.
      const runIdResetSlice = between(
        runView,
        "// Reset per-run UI state when the same component navigates to another Run.",
        "// Only the states the run API's cancel route actually accepts:",
      );
      expect(runIdResetSlice).toContain("setInitialViewSettled(false);");
      expect(runIdResetSlice).toContain("setDiagnosticsChunkSettled(false);");
      expect(runIdResetSlice).toContain("setDiagnosticsChunkCapExpired(false);");
      expect(approvalPanel).not.toContain("let disposed = false;");
      expect(approvalPanel.match(/if \(props\.ownsApply\(attempt\)\) \{\s*props\.restoreRunActionFocus\(/gu)?.length).toBe(3);

      // Behavioral verification of preloadInitialReviewChunks with RunApprovalPanel & uninstall-review-hold bound.
      const needsSlice = between(
        runView,
        "function needsInitialApprovalPanel(run: Run): boolean {",
        "/** Cheap pre-screen so plain `/runs/:id` visits never download `app-history-return.ts`.",
      );
      const preloadSlice = between(
        runView,
        "function hasReviewablePlanResources(",
        "const ProviderResolutionTable = lazy(",
      );
      const accessIssueSlice = between(
        runView,
        "function accessIssueFromErrorCode(",
        "function accessIssueForRun(",
      );

      const counts = { policy: 0, plan: 0, approval: 0, uninstallHold: 0 };
      const preload = new Function(
        "PolicyReasonList",
        "PlanResourceList",
        "RunApprovalPanel",
        "ensureUninstallReviewHoldModule",
        "canCancelRun",
        "isDeployApprovalCandidate",
        "isReviewRun",
        "isTerminalRunStatus",
        "REVIEW_CHUNK_PRELOAD_CAP_MS",
        "navigator",
        transpile(`
          ${accessIssueSlice}
          ${needsSlice}
          ${preloadSlice}
          return preloadInitialReviewChunks;
        `),
      )(
        { preload: async () => { counts.policy += 1; } },
        { preload: async () => { counts.plan += 1; } },
        { preload: async () => { counts.approval += 1; } },
        async () => { counts.uninstallHold += 1; },
        canCancelRun,
        isDeployApprovalCandidate,
        isReviewRun,
        isTerminalRunStatus,
        2_000,
        { onLine: true },
      ) as (value: Run, signal: AbortSignal) => Promise<void>;

      const base: Run = {
        id: "run_1",
        workspaceId: "ws_1",
        capsuleId: "cap_1",
        type: "plan",
        status: "running",
        createdBy: "u_1",
        createdAt: "2026-12-17T00:00:00Z",
      };

      // 1. Cold running plan: ZERO approval panel, ZERO uninstall-review-hold.
      await preload(base, new AbortController().signal);
      expect(counts).toEqual({ policy: 0, plan: 0, approval: 0, uninstallHold: 0 });

      // 2. Cold succeeded apply: ZERO approval panel, ZERO uninstall-review-hold.
      await preload({ ...base, type: "apply", status: "succeeded" }, new AbortController().signal);
      expect(counts).toEqual({ policy: 0, plan: 0, approval: 0, uninstallHold: 0 });

      // 3. Cold waiting_approval plan with policyReasons + planResources: preloads policy + plan + approval, ZERO uninstallHold.
      await preload(
        {
          ...base,
          status: "waiting_approval",
          policyReasons: [{ code: "approval_required" }] as unknown as Run["policyReasons"],
          planResources: [{ type: "aws_s3_bucket", actions: ["create"] }] as unknown as Run["planResources"],
        },
        new AbortController().signal,
      );
      expect(counts).toEqual({ policy: 1, plan: 1, approval: 1, uninstallHold: 0 });

      // 4. Cold destroy_plan waiting_approval: preloads approval AND uninstallHold!
      await preload(
        { ...base, type: "destroy_plan", status: "waiting_approval" },
        new AbortController().signal,
      );
      expect(counts).toEqual({ policy: 1, plan: 1, approval: 2, uninstallHold: 1 });

      // 5. Cold failed plan: preloads approval (for retry CTAs), ZERO extra uninstallHold.
      await preload({ ...base, status: "failed" }, new AbortController().signal);
      expect(counts).toEqual({ policy: 1, plan: 1, approval: 3, uninstallHold: 1 });
    });

    test("Rank 5: ConfirmDialogFallback & HomeTileContextMenuFallback move static inline styles into components-app.css and app-views.css without breaking ConfirmDialogRenderer.css isolation", () => {
      const appShell = readSrc("views/account/components/shell/AppShell.tsx");
      const componentsAppCss = readSrc("styles/components-app.css");
      const appListView = readSrc("views/apps/AppListView.tsx");
      const appViewsCss = readSrc("styles/app-views.css");
      const tokensCss = readSrc("styles/tokens.css");

      // ConfirmDialogFallback: zero inline style={{...}} objects, uses shared .tg-modal* classes.
      const confirmFallback = between(
        appShell,
        "function ConfirmDialogFallback()",
        "const loadingPageTitles",
      );
      expect(confirmFallback).not.toContain("style={{");
      expect(confirmFallback).toContain('class="tg-modal-backdrop"');
      expect(confirmFallback).toContain('class="tg-modal"');
      expect(confirmFallback).toContain('class="tg-modal-title"');
      expect(confirmFallback).toContain('class="tg-modal-message"');
      expect(confirmFallback).toContain('class="tg-modal-actions"');

      // components-app.css owns .tg-modal* classes and keeps zero .tg-confirm-* rules.
      expect(componentsAppCss).not.toContain(".tg-confirm-");
      for (const selector of [
        ".tg-modal-backdrop {",
        ".tg-modal {",
        ".tg-modal-title {",
        ".tg-modal-message {",
        ".tg-modal-actions {",
      ]) {
        expect(componentsAppCss).toContain(selector);
      }

      // HomeTileContextMenuFallback: keeps only dynamic fixed coordinates inline; static rules live in app-views.css.
      const tileFallback = between(
        appListView,
        "function HomeTileContextMenuFallback(",
        "function HomeAppTile(",
      );
      expect(tileFallback).toContain('position: "fixed"');
      expect(tileFallback).toContain('class="av-tile-context-fallback"');
      expect(tileFallback).toContain('class="av-tile-context-fallback-message"');
      expect(tileFallback).toContain('class="av-tile-context-fallback-actions"');
      expect(tileFallback).not.toContain('"box-shadow":');
      expect(tileFallback).not.toContain('"border-radius":');
      expect(tileFallback).not.toContain('"min-width":');
      expect(tileFallback).not.toContain('"font-size":');

      for (const selector of [
        ".av-tile-context-fallback {",
        ".av-tile-context-fallback-message {",
        ".av-tile-context-fallback-actions {",
      ]) {
        expect(appViewsCss).toContain(selector);
      }

      // Every --tg-* token used in the new CSS blocks exists in tokens.css.
      const modalCssBlock = componentsAppCss.slice(
        componentsAppCss.indexOf(".tg-modal-backdrop {"),
      );
      const tileFallbackCssBlock = appViewsCss.slice(
        appViewsCss.indexOf(".av-tile-context-fallback {"),
      );
      for (const block of [modalCssBlock, tileFallbackCssBlock]) {
        for (const match of block.matchAll(/var\((--tg-[a-z0-9-]+)(?:,[^)]+)?\)/gu)) {
          expect(tokensCss, `missing token ${match[1]}`).toContain(`${match[1]}:`);
        }
      }
    });
  });
}
