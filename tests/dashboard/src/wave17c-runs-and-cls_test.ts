/**
 * Cycle 10 Wave 17 Track C tests:
 * - `C10A-04`: Manual Retry on `run.error` refresh failures (`observeRun`
 *   `retry` / `retryRun`, inline Retry button + focus restore) &
 *   blank "Logs" `<Card>` fix + inline error/Retry when `logs.error` fires
 *   after `logData()` resolved (empty or populated)
 * - `C10B-03`: `/runs/:id` (`waiting_approval`) cold CLS elimination via
 *   bounded initial `PolicyReasonList`/`PlanResourceList` preload +
 *   `data-route-pending`, plus `RunGroupView` `data-route-pending`
 * - `C10B-08`: `RunGroupView` compact mobile `StatusBadge` pill
 * - Rank 3: Disclosure-gated `RunDiagnosticsSection` (off closed / 0-diag
 *   runs), `control-api-runs` Read/Manage split, and lazy `app-history-return`
 * - Rank 9: Lazy `RunCompletedLaunchSection.tsx` for `succeeded` `apply` runs
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Run } from "../../../dashboard/src/lib/control-api-core.ts";
import * as controlApi from "../../../dashboard/src/lib/control-api.ts";
import * as controlApiRuns from "../../../dashboard/src/lib/control-api-runs.ts";
import * as controlApiRunsRead from "../../../dashboard/src/lib/control-api-runs-read.ts";
import * as controlApiRunsManage from "../../../dashboard/src/lib/control-api-runs-manage.ts";
import { historyReturnKey } from "../../../dashboard/src/views/app/app-history-return.ts";
import { committedStateVersionIdForApply as libCommittedStateVersionIdForApply } from "../../../dashboard/src/lib/applied-run-state-version.ts";

const srcRoot = resolve(import.meta.dir, "../../../dashboard/src");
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

if (Bun.env.TAKOSUMI_WAVE17C_CLIENT === "1") {
  const { batch, createEffect, createMemo, createRoot, createSignal, onCleanup, untrack } =
    await import(
      resolve(import.meta.dir, "../../../dashboard/node_modules/solid-js/dist/solid.js")
    );
  const { observeRun } = await import(
    "../../../dashboard/src/views/runs/run-observation.ts"
  );
  const { stateVersionReadinessAfterApply } = await import(
    "../../../dashboard/src/lib/state-version-readiness.ts"
  );
  const { ControlApiError } = await import(
    "../../../dashboard/src/lib/control-api-core.ts"
  );

  class RecordingEventSource extends EventTarget {
    onopen?: () => void;
    onerror?: () => void;
    onmessage?: (event: { data: string }) => void;
    closes = 0;
    constructor(readonly url: string) {
      super();
      connections.push(this);
    }
    close() {
      this.closes += 1;
    }
  }
  const connections: RecordingEventSource[] = [];
  const makeRun = (id: string, status: Run["status"]): Run => ({
    id,
    status,
    type: "plan",
    workspaceId: "ws_1",
    createdBy: "usr_1",
    createdAt: "2026-12-16T00:00:00.000Z",
  });

  test("C10A-04 client: observeRun exposes page visibility and retry together, resets consecutivePollFailures on retryRun(), refetches run+logs for non-terminal, run-only for terminal, and skips duplicate while loading", async () => {
    const prevES = globalThis.EventSource;
    const prevSetTimeout = globalThis.setTimeout;
    const prevClearTimeout = globalThis.clearTimeout;
    const timers = new Map<number, { readonly delay: number; readonly fn: () => void }>();
    let nextId = 1;
    globalThis.EventSource = RecordingEventSource as unknown as typeof EventSource;
    globalThis.setTimeout = ((fn: () => void, delay?: number) => {
      const id = nextId++;
      timers.set(id, { delay: delay ?? 0, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      timers.delete(id as unknown as number);
    }) as typeof clearTimeout;
    connections.length = 0;

    try {
      let currentScope = true;
      const requests: string[] = [];
      const h = createRoot((dispose) => {
        const [scope] = createSignal({ id: "run_retry_1" });
        const [row, setRow] = createSignal<Run | undefined>(makeRun("run_retry_1", "running"));
        const [error, setError] = createSignal<unknown>(undefined);
        const [loading, setLoading] = createSignal(false);
        const { pageVisible, online, retry } = observeRun({
          readScope: scope,
          readOptions: () => ({ isCurrent: () => currentScope }),
          run: {
            get error() {
              return error();
            },
            get loading() {
              return loading();
            },
          },
          runLatest: row,
          mutateRun: (value) => setRow(value),
          refetchRun: () => {
            requests.push("run");
          },
          refetchLogs: () => {
            requests.push("logs");
          },
        });
        return { pageVisible, online, retry, setRow, setError, setLoading, dispose };
      });

      try {
        expect(typeof h.pageVisible).toBe("function");
        expect(h.pageVisible()).toBe(true);
        expect(h.online()).toBe(true);
        expect(typeof h.retry).toBe("function");
        await h.retry();
        expect(requests).toEqual([]);

        // Drop SSE and hit the 5-failure backoff cap so polling stops.
        connections[0]!.onerror?.();
        for (let i = 0; i < 5; i += 1) {
          const first = timers.entries().next();
          expect(first.done).toBe(false);
          const [id, entry] = first.value!;
          timers.delete(id);
          entry.fn();
          h.setLoading(true);
          h.setError(new Error("transient"));
          h.setLoading(false);
        }
        expect(timers.size).toBe(0);

        // Manual retryRun() resets consecutivePollFailures, refetches both run and logs, and re-arms 3s poll.
        requests.length = 0;
        await h.retry();
        expect(requests).toEqual(["run", "logs"]);
        expect(timers.size).toBe(1);
        expect([...timers.values()][0]?.delay).toBe(3_000);

        // While run.loading === true, retryRun() must not issue duplicate requests.
        requests.length = 0;
        h.setLoading(true);
        await h.retry();
        expect(requests).toEqual([]);
        h.setLoading(false);

        // Terminal run: retryRun() refetches run ONLY (no logs refetch).
        h.setRow(makeRun("run_retry_1", "succeeded"));
        requests.length = 0;
        await h.retry();
        expect(requests).toEqual(["run"]);

        // A stale button must never refresh a different, retired or denied Run.
        requests.length = 0;
        currentScope = false;
        await h.retry();
        currentScope = true;
        h.setRow(makeRun("run_other", "running"));
        await h.retry();
        h.setRow(undefined);
        await h.retry();
        h.setRow(makeRun("run_retry_1", "running"));
        for (const status of [401, 403, 404]) {
          h.setError(new ControlApiError(status, "refused", "refused"));
          await h.retry();
        }
        expect(requests).toEqual([]);
      } finally {
        h.dispose();
      }
    } finally {
      connections.length = 0;
      globalThis.EventSource = prevES;
      globalThis.setTimeout = prevSetTimeout;
      globalThis.clearTimeout = prevClearTimeout;
    }
  });

  test("C10B-03 client: preloadInitialReviewChunks preloads only needed chunks, isolates failures, bails offline, and honors abort/timeout cap", async () => {
    const runView = readSrc("views/runs/RunView.tsx");
    const helperSlice = between(
      runView,
      "function hasReviewablePlanResources(",
      "const ProviderResolutionTable = lazy(",
    );

    const buildPreloader = (opts: {
      readonly online: boolean;
      readonly policyPreload: () => Promise<unknown>;
      readonly planPreload: () => Promise<unknown>;
      readonly capMs?: number;
    }) => {
      const timers = new Map<number, { readonly delay: number; readonly fn: () => void }>();
      let nextId = 1;
      const fakeSetTimeout = (fn: () => void, delay: number) => {
        const id = nextId++;
        timers.set(id, { delay, fn });
        return id as unknown as ReturnType<typeof setTimeout>;
      };
      const fakeClearTimeout = (id: ReturnType<typeof setTimeout>) => {
        timers.delete(id as unknown as number);
      };
      const preload = new Function(
        "PolicyReasonList",
        "PlanResourceList",
        "REVIEW_CHUNK_PRELOAD_CAP_MS",
        "navigator",
        "setTimeout",
        "clearTimeout",
        transpile(`${helperSlice}\nreturn preloadInitialReviewChunks;`),
      )(
        { preload: opts.policyPreload },
        { preload: opts.planPreload },
        opts.capMs ?? 2_000,
        { onLine: opts.online },
        fakeSetTimeout,
        fakeClearTimeout,
      ) as (value: Run, signal: AbortSignal) => Promise<void>;
      return { preload, timers };
    };

    const baseRun: Run = {
      id: "run_wa_1",
      workspaceId: "ws_1",
      capsuleId: "cap_1",
      type: "plan",
      status: "waiting_approval",
      createdBy: "usr_1",
      createdAt: "2026-12-16T00:00:00.000Z",
    };

    // 1. Plain run / no-op planResources: zero preload calls, zero timers.
    let policyCalls = 0;
    let planCalls = 0;
    const h1 = buildPreloader({
      online: true,
      policyPreload: async () => { policyCalls += 1; },
      planPreload: async () => { planCalls += 1; },
    });
    await h1.preload(
      {
        ...baseRun,
        policyReasons: [],
        planResources: [{ type: "aws_s3_bucket", actions: ["no-op"] }] as unknown as Run["planResources"],
      },
      new AbortController().signal,
    );
    expect([policyCalls, planCalls, h1.timers.size]).toEqual([0, 0, 0]);

    // 2. waiting_approval with both policyReasons and actionable planResources: preloads both in parallel and clears cap timer.
    const h2 = buildPreloader({
      online: true,
      policyPreload: async () => { policyCalls += 1; },
      planPreload: async () => { planCalls += 1; },
    });
    await h2.preload(
      {
        ...baseRun,
        policyReasons: [{ code: "approval_required" }] as unknown as Run["policyReasons"],
        planResources: [{ type: "aws_s3_bucket", actions: ["create"] }] as unknown as Run["planResources"],
      },
      new AbortController().signal,
    );
    expect([policyCalls, planCalls, h2.timers.size]).toEqual([1, 1, 0]);

    // 3. Offline: skips preload completely so data-route-pending is never trapped.
    let offlineCalls = 0;
    const h3 = buildPreloader({
      online: false,
      policyPreload: async () => { offlineCalls += 1; },
      planPreload: async () => { offlineCalls += 1; },
    });
    await h3.preload(
      {
        ...baseRun,
        policyReasons: [{ code: "approval_required" }] as unknown as Run["policyReasons"],
      },
      new AbortController().signal,
    );
    expect([offlineCalls, h3.timers.size]).toEqual([0, 0]);

    // 4. Chunk failure (rejected preload): settles cleanly without throwing and clears timer.
    const h4 = buildPreloader({
      online: true,
      policyPreload: async () => { throw new Error("chunk 500"); },
      planPreload: async () => {},
    });
    await expect(
      h4.preload(
        {
          ...baseRun,
          policyReasons: [{ code: "approval_required" }] as unknown as Run["policyReasons"],
          planResources: [{ type: "aws_s3_bucket", actions: ["update"] }] as unknown as Run["planResources"],
        },
        new AbortController().signal,
      ),
    ).resolves.toBeUndefined();
    expect(h4.timers.size).toBe(0);

    // 5. Hung chunk + abort: releases immediately on AbortSignal and cleans up cap timer.
    const ac = new AbortController();
    const h5 = buildPreloader({
      online: true,
      policyPreload: () => new Promise(() => {}),
      planPreload: async () => {},
    });
    const pendingAbort = h5.preload(
      {
        ...baseRun,
        policyReasons: [{ code: "approval_required" }] as unknown as Run["policyReasons"],
      },
      ac.signal,
    );
    expect(h5.timers.size).toBe(1);
    ac.abort();
    await pendingAbort;
    expect(h5.timers.size).toBe(0);

    // 6. Hung chunk + cap timer: releases when cap fires so data-route-pending never hangs.
    const h6 = buildPreloader({
      online: true,
      policyPreload: () => new Promise(() => {}),
      planPreload: async () => {},
    });
    const pendingCap = h6.preload(
      {
        ...baseRun,
        policyReasons: [{ code: "approval_required" }] as unknown as Run["policyReasons"],
      },
      new AbortController().signal,
    );
    expect(h6.timers.size).toBe(1);
    const [capId, capEntry] = h6.timers.entries().next().value!;
    expect(capEntry.delay).toBe(2_000);
    h6.timers.delete(capId);
    capEntry.fn();
    await pendingCap;
    expect(h6.timers.size).toBe(0);
  });

  test("Rank 9 client: RunCompletedLaunchSection preserves flicker-free readiness polling, refusal stop, 30s bound, and manual retry", () => {
    const launchSource = readSrc("views/runs/RunCompletedLaunchSection.tsx");
    const readinessSlice = between(
      launchSource,
      "  const [readinessRetryEpoch, setReadinessRetryEpoch] = createSignal(0);",
      "  const {\n    url: completedRunLaunchUrl,",
    );
    const pollingSlice = between(
      launchSource,
      "  const readinessReadRefused = () =>",
      "  const [reloadingLaunchSurfaces,",
    );

    let now = 2_000_000;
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

    const h = createRoot((dispose) => {
      const [runLatest] = createSignal<{
        id: string;
        type: "apply";
        status: "succeeded";
        capsuleId: string;
        workspaceId: string;
      }>({
        id: "run_apply_9",
        type: "apply",
        status: "succeeded",
        capsuleId: "cap_9",
        workspaceId: "ws_9",
      });
      const capsuleId = () => runLatest().capsuleId;
      const [capLoading, setCapLoading] = createSignal(false);
      const [capError, setCapError] = createSignal<unknown>(undefined);
      const [capValue, setCapValue] = createSignal<{
        id: string;
        workspaceId: string;
        status: string;
        currentStateGeneration: number;
        currentStateVersionId?: string;
      } | undefined>({
        id: "cap_9",
        workspaceId: "ws_9",
        status: "active",
        currentStateGeneration: 1,
        currentStateVersionId: "sv_9",
      });
      const [svLoading, setSvLoading] = createSignal(false);
      const [svError] = createSignal<unknown>(undefined);
      const [actLoading, setActLoading] = createSignal(false);
      const [actError] = createSignal<unknown>(undefined);
      const [actValue, setActValue] = createSignal<readonly Record<string, unknown>[]>([
        {
          id: "act_1",
          workspaceId: "ws_9",
          action: "release_activation.pending",
          targetType: "Capsule",
          targetId: "cap_9",
          runId: "run_apply_9",
          metadata: { applyRunId: "run_apply_9", stateVersionId: "sv_9", capsuleId: "cap_9" },
          createdAt: "2026-12-16T00:00:00.000Z",
        },
      ]);

      const refetches = { capsule: 0, stateVersions: 0, activity: 0 };
      const props = {
        runLatest,
        capsuleId,
        capsule: {
          get loading() { return capLoading(); },
          get error() { return capError(); },
        },
        capsuleLatest: () => (capError() ? undefined : untrack(capValue)),
        refetchCapsule: () => {
          refetches.capsule += 1;
          setCapLoading(true);
        },
        pageVisible: () => true,
      };
      const stateVersions = {
        get loading() { return svLoading(); },
        get error() { return svError(); },
      };
      const activity = {
        get loading() { return actLoading(); },
        get error() { return actError(); },
        get latest() { return actValue(); },
      };
      const completedRunStateVersion = () => ({
        id: "sv_9",
        capsuleId: "cap_9",
        workspaceId: "ws_9",
        createdByRunId: "run_apply_9",
        generation: 1,
      });
      const isRunReadUnavailable = (error: unknown) =>
        error instanceof ControlApiError &&
        (error.status === 401 || error.status === 403 || error.status === 404);

      const api = new Function(
        "batch",
        "createEffect",
        "createMemo",
        "createSignal",
        "onCleanup",
        "props",
        "stateVersions",
        "activity",
        "completedRunStateVersion",
        "stateVersionReadinessAfterApply",
        "isRunReadUnavailable",
        "refetchStateVersions",
        "refetchActivity",
        "setTimeout",
        "clearTimeout",
        "Date",
        transpile(`
          const RELEASE_ACTIVATION_POLL_MS = 3_000;
          const READINESS_UNAVAILABLE_WAIT_MS = 30_000;
          const READINESS_UNAVAILABLE_MAX_RETRIES = Math.floor(READINESS_UNAVAILABLE_WAIT_MS / RELEASE_ACTIVATION_POLL_MS);
          ${readinessSlice}
          ${pollingSlice}
          return { completedRunReadiness, retryCompletedRunReadiness };
        `),
      )(
        batch,
        createEffect,
        createMemo,
        createSignal,
        onCleanup,
        props,
        stateVersions,
        activity,
        completedRunStateVersion,
        stateVersionReadinessAfterApply,
        isRunReadUnavailable,
        () => { refetches.stateVersions += 1; setSvLoading(true); },
        () => { refetches.activity += 1; setActLoading(true); },
        fakeSetTimeout,
        fakeClearTimeout,
        { now: () => now },
      ) as {
        readonly completedRunReadiness: () => string;
        readonly retryCompletedRunReadiness: () => unknown;
      };

      return {
        dispose,
        refetches,
        setCapLoading,
        setCapError,
        setCapValue,
        setActLoading,
        setActValue,
        ...api,
      };
    });

    try {
      expect(h.completedRunReadiness()).toBe("activation_pending");
      expect(timers.size).toBe(1);

      // Fire tick: stays activation_pending while loading (zero flicker) then transitions to ready.
      const [tid, entry] = timers.entries().next().value!;
      timers.delete(tid);
      now += entry.delay;
      entry.fn();
      expect(h.completedRunReadiness()).toBe("activation_pending");
      expect(h.refetches).toEqual({ capsule: 1, stateVersions: 0, activity: 1 });

      batch(() => {
        h.setCapLoading(false);
        h.setActValue([
          {
            id: "act_2",
            workspaceId: "ws_9",
            action: "release_activation.succeeded",
            targetType: "Capsule",
            targetId: "cap_9",
            runId: "run_apply_9",
            metadata: { applyRunId: "run_apply_9", stateVersionId: "sv_9", capsuleId: "cap_9" },
            createdAt: "2026-12-16T00:00:05.000Z",
          },
        ]);
        h.setActLoading(false);
      });
      expect(h.completedRunReadiness()).toBe("ready");
      expect(timers.size).toBe(0);

      // Authoritative 403 refusal stops automatic polling; manual retry recovers.
      batch(() => {
        h.setCapError(new ControlApiError(403, "forbidden", "refused"));
        h.setCapLoading(false);
      });
      expect(h.completedRunReadiness()).toBe("unavailable");
      expect(timers.size).toBe(0);

      h.retryCompletedRunReadiness();
      expect(h.completedRunReadiness()).toBe("settling");
      batch(() => {
        h.setCapError(undefined);
        h.setCapLoading(false);
        h.setActLoading(false);
      });
      expect(h.completedRunReadiness()).toBe("ready");
    } finally {
      h.dispose();
    }
  });
} else {
  describe("Wave 17C — Runs UX/CLS & Perf Splits", () => {
    test("client-mode Solid behavioral checks (observeRun retryRun, preloadInitialReviewChunks, RunCompletedLaunchSection readiness)", async () => {
      const child = Bun.spawn(
        [process.execPath, "test", "--conditions=browser", import.meta.path],
        {
          env: { ...process.env, TAKOSUMI_WAVE17C_CLIENT: "1" },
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

    test("C10A-04: RunView adds inline Retry on run.error refresh failure with focus restoration, and fixes blank Logs Card + inline Retry when logs.error fires after logData() resolved", () => {
      const runView = readSrc("views/runs/RunView.tsx");
      const diagSection = readSrc("views/runs/RunDiagnosticsSection.tsx");
      const observation = readSrc("views/runs/run-observation.ts");

      // One scope owns the read guards, polling schedule, and explicit retry.
      expect(observation).toContain("readonly retry: () => Promise<void>;");
      expect(observation).toContain("setConsecutivePollFailures(0);");
      expect(observation).toContain("return { pageVisible, online, retry: retryRun };");
      expect(runView).toContain("await retryObservedRun();");

      // RunView refresh failure notice keeps t("run.refreshFailed") intact + inline ghost sm Retry button.
      const refreshNotice = between(
        runView,
        "<Show when={run.error}>",
        "<Show when={completedRunLaunchNotice() || reloadingLaunchSurfaces()}>",
      );
      expect(refreshNotice).toContain('t("run.refreshFailed")');
      expect(refreshNotice).toContain('variant="ghost"');
      expect(refreshNotice).toContain('size="sm"');
      expect(refreshNotice).toContain("busy={run.loading}");
      expect(refreshNotice).toContain("retryRefreshRun(event.currentTarget)");
      expect(refreshNotice).toContain('t("common.retry")');

      // retryRefreshRun restores focus via restoreRunActionFocus on recovery.
      const retryRefreshBlock = between(
        runView,
        "const retryRefreshRun = async",
        "const restoreLogsRetryFocus =",
      );
      expect(retryRefreshBlock).toContain("restoreRunActionFocus(trigger,");
      expect(retryRefreshBlock).toContain("() => summaryHeadingRef");

      // Blank Logs Card fix: logs.error with populated OR empty logData() renders inline alert + Retry button.
      const diagPanel = between(
        runView,
        "<Show when={showDiagnosticsPanel()}>",
        "{/* ===== expert details (folded) ===== */}",
      );
      expect(diagPanel).toContain("logs.error &&");
      expect(diagPanel).toContain("Boolean(logData()) &&");
      expect(diagPanel).toContain("retryLogs(event.currentTarget)");
      expect(diagPanel).toContain("restoreLogsRetryFocus(trigger)");

      // RunDiagnosticsSection renders logsError alert + Retry regardless of props.hasLogData.
      expect(diagSection).toContain("<Show when={props.logsError && !props.logsInitialLoading}>");
      expect(diagSection).not.toContain("<Match when={props.logsError && !props.hasLogData}>");
      expect(diagSection).toContain("onClick={(event) => props.onRetryLogs(event.currentTarget)}");
    });

    test("C10B-03 & C10B-08: RunView coordinates data-route-pending + initial review chunk preload, RunGroupView sets data-route-pending, and mobile RunGroup StatusBadge stays compact", () => {
      const runView = readSrc("views/runs/RunView.tsx");
      const runGroupView = readSrc("views/runs/RunGroupView.tsx");
      const runGroupCss = readSrc("views/runs/RunGroupView.css");

      // RunView C10B-03: data-route-pending on root wrapper + initial preload of PolicyReasonList / PlanResourceList.
      expect(runView).toContain('class="wa-run-view"');
      expect(runView).toContain('data-route-pending={initialRoutePending() ? "" : undefined}');
      expect(runView).toContain("await preloadInitialReviewChunks(value, options.signal);");
      expect(runView).toContain("PolicyReasonList.preload()");
      expect(runView).toContain("PlanResourceList.preload()");

      // RunGroupView C10B-03: data-route-pending on root wrapper while initial group loads.
      expect(runGroupView).toContain('class="wa-run-group-view"');
      expect(runGroupView).toContain(
        'data-route-pending={group.loading && !snapshot() && !groupError() ? "" : undefined}',
      );

      // RunGroupView.css C10B-08: narrow mobile status pill never stretches full width.
      const mobileBlock = runGroupCss.slice(runGroupCss.indexOf("@media (max-width: 760px)"));
      expect(mobileBlock).toMatch(
        /\.wa-run-group-row\s*>\s*\.tg-badge\s*\{[^}]*justify-self:\s*start;[^}]*width:\s*fit-content;/u,
      );
    });

    test("Rank 3: Disclosure-gated RunDiagnosticsSection, wave-a.css CLS guard & live summary variants, control-api-runs Read/Manage split, and lazy app-history-return", () => {
      const runView = readSrc("views/runs/RunView.tsx");
      const observation = readSrc("views/runs/run-observation.ts");
      const waveACss = readSrc("styles/wave-a.css");
      const runsBarrel = readSrc("lib/control-api-runs.ts");
      const runsRead = readSrc("lib/control-api-runs-read.ts");
      const runsManage = readSrc("lib/control-api-runs-manage.ts");

      // Disclosure-gated diagnostics & narrow preload effect.
      expect(runView).toContain("const [diagnosticsOpen, setDiagnosticsOpen] = createSignal(false)");
      expect(runView).not.toContain("setDiagnosticsOpen(true)");
      expect(runView).toContain("open={diagnosticsOpen()}");
      expect(runView).toContain("onToggle={(event) => setDiagnosticsOpen(event.currentTarget.open)}");
      expect(runView).toMatch(
        /const diagnosticsChunkNeeded = createMemo\(\s*\(\) => diagnosticsOpen\(\) \|\| connectionVerificationRequired\(\),?\s*\);/u,
      );
      expect(runView).toContain("onPointerEnter={preloadDiagnosticsSection}");
      expect(runView).toContain("onFocus={preloadDiagnosticsSection}");
      expect(runView).toContain("onTouchStart={preloadDiagnosticsSection}");
      expect(runView).toContain("<Show when={diagnosticsOpen()}>");
      expect(runView).toContain("embeddedInDisclosure");

      // wave-a.css keeps 21rem CLS guard AND live dynamic .av-run-summary-{action,ok,danger,error} rules.
      expect(waveACss).toMatch(/\.wa-diags-loading-open\s*\{[^}]*min-height:\s*21rem;/u);
      for (const variant of ["action", "ok", "danger", "error"]) {
        expect(waveACss).toContain(`.av-run-summary-${variant} {`);
      }

      // control-api-runs read/manage split & pure barrel identity.
      expect(staticRuntimeSpecifiers(runsRead)).not.toContain("./control-api-runs-manage.ts");
      expect(runsRead).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"takosumi-contract/mu);
      expect(runsManage).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"takosumi-contract/mu);
      expect(staticRuntimeSpecifiers(runsBarrel)).toEqual([]);
      expect(runView).toContain('from "../../lib/control-api-runs-read.ts"');
      expect(runView).not.toContain('from "../../lib/control-api-runs.ts"');
      expect(observation).toContain('from "../../lib/control-api-runs-read.ts"');
      expect(observation).not.toContain('from "../../lib/control-api-runs.ts"');

      for (const key of [
        "CAPSULE_RUN_PAGE_MAX",
        "getRun",
        "getRunCostInfo",
        "getRunLogs",
        "getRunWithOptions",
        "listPlanApplyRuns",
        "listPlanApplyRunsWithDeadline",
        "matchesReviewedApplyRun",
        "openRunStream",
      ] as const) {
        expect(controlApiRuns[key]).toBe(controlApiRunsRead[key]);
        expect(controlApi[key]).toBe(controlApiRunsRead[key]);
      }
      for (const key of [
        "approveRun",
        "cancelRun",
        "createApplyRun",
        "destroyPlanCapsule",
        "getRunGroup",
        "listCapsuleRuns",
        "listRuns",
        "planCapsule",
      ] as const) {
        expect(controlApiRuns[key]).toBe(controlApiRunsManage[key]);
        expect(controlApi[key]).toBe(controlApiRunsManage[key]);
      }

      // Lazy app-history-return with synchronous readStateKey pre-screen parity.
      expect(runView).not.toMatch(/^import\s+\{[^}]*\}\s+from\s+"\.\.\/app\/app-history-return\.ts"/mu);
      expect(runView).toContain(
        'const loadAppHistoryReturn = routeModule(() => import("../app/app-history-return.ts"));',
      );
      const readStateKeySlice = between(
        runView,
        "function readStateKey(state: unknown): string | undefined {",
        "/** Cheap pre-screen so plain `/runs/:id` visits never download `app-handoff.ts`.",
      );
      const readStateKey = new Function(
        transpile(`${readStateKeySlice}\nreturn readStateKey;`),
      )() as (state: unknown) => string | undefined;
      for (const candidate of [
        undefined,
        null,
        "str",
        {},
        { other: "x" },
        { takosumiAppHistory: "" },
        { takosumiAppHistory: 42 },
        { takosumiAppHistory: "tok_abc123" },
      ]) {
        const expected =
          historyReturnKey(candidate) === "" ? undefined : historyReturnKey(candidate);
        expect(readStateKey(candidate)).toBe(expected);
      }
    });

    test("Rank 9: RunView extracts post-apply readiness polling and AppPhoneSection into lazy RunCompletedLaunchSection mounted only for succeeded apply runs", () => {
      const runView = readSrc("views/runs/RunView.tsx");
      const launchSection = readSrc("views/runs/RunCompletedLaunchSection.tsx");

      expect(runView).toContain(
        'const RunCompletedLaunchSection = lazy(\n  routeModule(() => import("./RunCompletedLaunchSection.tsx")),\n);',
      );
      expect(runView).not.toContain('from "./run-completed-launch.ts"');
      expect(runView).not.toContain("listCapsuleActivity");
      expect(runView).not.toContain("AppPhoneSection");
      expect(runView).not.toContain("applied-run-state-version.ts");
      expect(runView).toContain('<Show when={r().status === "succeeded" && r().type === "apply"}>');
      expect(runView).toContain("<RunCompletedLaunchSection");
      expect(runView).toContain("<CompletedLaunchErrorFallback");

      expect(launchSection).toContain('from "./run-completed-launch.ts"');
      expect(launchSection).toContain('from "../../lib/state-version-readiness.ts"');
      expect(launchSection).toContain(
        'routeModule(() => import("../app/AppPhoneSection.tsx"), () => ensurePageMessages("app-phone"))',
      );
      expect(launchSection).toContain('routeModule(\n  () => import("../../lib/applied-run-state-version.ts"),\n)');

      // Behavioral parity of committedStateVersionIdForApply with applied-run-state-version.ts.
      const receiptHelperSlice = between(
        launchSection,
        "export function committedStateVersionIdForApply(",
        "function isRunReadUnavailable(",
      ).replace(/^export\s+/u, "");
      const committedStateVersionIdForApply = new Function(
        transpile(`${receiptHelperSlice}\nreturn committedStateVersionIdForApply;`),
      )() as (run: Run | undefined) => string | undefined;
      const validApply: Run = {
        id: "run_apply_1",
        workspaceId: "ws_1",
        capsuleId: "cap_1",
        type: "apply",
        status: "succeeded",
        planRunId: "run_plan_1",
        createdBy: "u_1",
        createdAt: "2026-12-16T00:00:00Z",
        executionEvidence: {
          action: "apply",
          outcome: "committed",
          runId: "run_apply_1",
          planRunId: "run_plan_1",
          commit: { stateVersionId: "sv_42" },
        } as Run["executionEvidence"],
      };
      for (const candidate of [
        undefined,
        validApply,
        { ...validApply, type: "plan" as const },
        { ...validApply, status: "running" as const },
        { ...validApply, executionEvidence: undefined },
      ]) {
        expect(committedStateVersionIdForApply(candidate)).toBe(
          libCommittedStateVersionIdForApply(candidate),
        );
      }
    });
  });
}
