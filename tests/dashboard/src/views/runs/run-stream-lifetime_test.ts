import { expect, test } from "bun:test";
import { resolve } from "node:path";
import type { Run } from "../../../../../dashboard/src/lib/control-api.ts";

if (Bun.env.TAKOSUMI_RUN_STREAM_TEST_CLIENT !== "1") {
  test("Run detail observes Run status over SSE and visibility-aware polling", async () => {
    const child = Bun.spawn(
      [process.execPath, "test", "--conditions=browser", import.meta.path],
      {
        env: { ...process.env, TAKOSUMI_RUN_STREAM_TEST_CLIENT: "1" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 4_000,
        killSignal: "SIGKILL",
      },
    );
    const [code, stderr] = await Promise.all([
      child.exited, new Response(child.stderr).text(),
    ]);
    expect({ code, stderr }).toMatchObject({ code: 0 });
    expect(stderr).toContain("5 pass");
  });
} else {
  const { createMemo, createRoot, createSignal, onCleanup } = await import(
    resolve(import.meta.dir, "../../../../../dashboard/node_modules/solid-js/dist/solid.js")
  );
  const { observeRun } = await import("../../../../../dashboard/src/views/runs/run-observation.ts");
  const { attachInstallRunLogPolling } = await import(
    "../../../../../dashboard/src/views/new/install-run-polling.ts"
  );

  class RecordingEventSource extends EventTarget {
    onopen?: () => void;
    onerror?: () => void;
    onmessage?: (event: { data: string }) => void;
    closes = 0;
    constructor(readonly url: string, readonly options: { withCredentials: boolean }) {
      super();
      connections.push(this);
    }
    close() { this.closes++; }
    run(row: Pick<Run, "id" | "status">) {
      this.onmessage?.({ data: JSON.stringify({ run: row }) });
    }
  }
  const connections: RecordingEventSource[] = [];
  const run = (id: string, status: Run["status"]): Run => ({
    id, status, type: "plan", workspaceId: "fixture", createdBy: "fixture", createdAt: "0",
  });

  function withRunDetail(check: (fixture: ReturnType<typeof makeFixture>) => void) {
    const previous = globalThis.EventSource;
    globalThis.EventSource = RecordingEventSource as unknown as typeof EventSource;
    connections.length = 0;
    const fixture = makeFixture();
    try {
      check(fixture);
    } finally {
      fixture.dispose();
      connections.length = 0;
      globalThis.EventSource = previous;
    }
  }

  function makeFixture() {
    return createRoot((dispose: () => void) => {
      const [runId, navigate] = createSignal("historical");
      const [row, publish] = createSignal<ReturnType<typeof run>>();
      const scope = createMemo(() => ({ id: runId() }));
      const latest = () => row()?.id === runId() ? row() : undefined;
      const requests: string[] = [];
      const [error, setError] = createSignal<unknown>();
      const [loading, setLoading] = createSignal(false);
      let logRefreshes = 0;
      let disposed = false;
      let sessionEpoch = 0;
      onCleanup(() => { disposed = true; });
      const { pageVisible } = observeRun({
        readScope: scope,
        readOptions: (owner) => {
          const epoch = sessionEpoch;
          return { isCurrent: () => !disposed && scope() === owner && sessionEpoch === epoch };
        },
        run: {
          get error() { return error(); },
          get loading() { return loading(); },
        },
        runLatest: latest,
        mutateRun: (value) => publish(value),
        refetchRun: () => { requests.push("run"); },
        refetchLogs: () => { requests.push("logs"); logRefreshes++; },
      });
      return {
        pageVisible, dispose, latest, navigate, publish, setError, setLoading, requests,
        retireSession: () => { sessionEpoch++; },
        logRefreshes: () => logRefreshes,
      };
    });
  }

  test("a historical Run never opens SSE before or after its initial GET", () => {
    withRunDetail(({ publish, logRefreshes }) => {
      const beforeRead = connections.length;
      publish(run("historical", "succeeded"));
      expect([beforeRead, connections.length]).toEqual([0, 0]);
      expect(logRefreshes()).toBe(0);
    });
  });

  test("one active stream survives Run updates and stops on terminal GET, SSE, or navigation", () => {
    withRunDetail(({ latest, navigate, publish, logRefreshes }) => {
      publish(run("historical", "queued"));
      expect(connections.map(({ url }) => url)).toEqual(["/api/v1/runs/historical/stream"]);
      const first = connections[0]!;
      expect(first.options.withCredentials).toBe(true);
      first.onopen?.();
      first.run(run("historical", "running"));
      expect(latest()?.status).toBe("running");
      expect(connections).toHaveLength(1);
      expect(logRefreshes()).toBe(1);

      first.onerror?.();
      publish(run("historical", "succeeded"));
      expect(first.closes).toBe(1);
      first.onopen?.();

      navigate("next");
      expect(connections).toHaveLength(1);
      publish(run("next", "running"));
      const second = connections[1]!;
      second.onopen?.();
      second.run(run("next", "succeeded"));
      expect(second.closes).toBe(1);
      expect(logRefreshes()).toBe(2);
      expect(latest()?.status).toBe("succeeded");

      navigate("leaving");
      publish(run("leaving", "running"));
      const leaving = connections[2]!;
      navigate("replacement");
      publish(run("replacement", "running"));
      const replacement = connections[3]!;
      replacement.onopen?.();
      leaving.onerror?.();
      leaving.run(run("leaving", "failed"));
      expect(leaving.closes).toBe(1);
      expect(latest()?.id).toBe("replacement");
      expect(logRefreshes()).toBe(2);
    });
  });

  test("a retired session cannot publish a stream callback on the same route", () => {
    withRunDetail(({ latest, publish, requests, retireSession }) => {
      publish(run("historical", "running"));
      const stream = connections[0]!;
      retireSession();
      stream.onopen?.();
      stream.run(run("historical", "succeeded"));
      expect(latest()?.status).toBe("running");
      expect(requests).toEqual([]);
    });
  });

  test("fallback rechecks the current Run and logs on the same visibility, failure and timer edges", () => {
    const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const document = Object.assign(new EventTarget(), { visibilityState: "hidden" });
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    const timers = new Map<number, { at: number; callback: () => void }>();
    let now = 0;
    let timerId = 0;
    const advance = (delay: number) => {
      const end = now + delay;
      while (true) {
        const next = [...timers].sort(([, a], [, b]) => a.at - b.at)[0];
        if (!next || next[1].at > end) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].callback();
      }
      now = end;
    };
    const visibility = (state: "visible" | "hidden") => {
      document.visibilityState = state;
      document.dispatchEvent(new Event("visibilitychange"));
    };
    Object.defineProperty(globalThis, "document", { configurable: true, value: document });
    globalThis.setTimeout = ((callback: () => void, delay: number) => {
      const id = ++timerId;
      timers.set(id, { at: now + delay, callback });
      return id;
    }) as unknown as typeof globalThis.setTimeout;
    globalThis.clearTimeout = ((id: number) => { timers.delete(id); }) as typeof globalThis.clearTimeout;
    try {
      withRunDetail(({ pageVisible, dispose, publish, setError, setLoading, requests }) => {
        const takeRequests = () => requests.splice(0);
        publish(run("historical", "running"));
        // SSE pauses while hidden so background tabs do not hold open idle streams.
        expect(pageVisible()).toBe(false);
        expect(connections).toHaveLength(0);
        advance(3_000);
        expect(takeRequests()).toEqual([]);

        visibility("visible");
        visibility("visible");
        expect(pageVisible()).toBe(true);
        expect(connections).toHaveLength(1);
        const stream = connections[0]!;
        expect(stream.closes).toBe(0);
        expect(takeRequests()).toEqual(["run", "logs"]);

        // Hiding the tab closes the active SSE stream and returning reopens it;
        // if a Run read is already in flight on return, skip duplicate refetch.
        setLoading(true);
        visibility("hidden");
        expect(stream.closes).toBe(1);
        visibility("visible");
        expect(connections).toHaveLength(2);
        const reopened = connections[1]!;
        expect(takeRequests()).toEqual([]);

        advance(6_000);
        expect(takeRequests()).toEqual([]);
        setLoading(false);
        advance(2_999);
        expect(takeRequests()).toEqual([]);
        advance(1);
        expect(takeRequests()).toEqual(["run", "logs"]);

        setLoading(true);
        setError(new Error("fixture read failed"));
        setLoading(false);
        reopened.onopen?.();
        advance(3_000);
        expect(takeRequests()).toEqual([]);
        reopened.onerror?.();
        advance(3_000);
        expect(takeRequests()).toEqual(["run", "logs"]);

        reopened.run(run("other", "succeeded"));
        expect(takeRequests()).toEqual([]);
        reopened.run(run("historical", "succeeded"));
        expect(takeRequests()).toEqual(["run", "logs"]);
        expect(reopened.closes).toBe(1);

        visibility("hidden");
        visibility("visible");
        advance(3_000);
        expect(takeRequests()).toEqual(["run"]);

        dispose();
        visibility("hidden");
        visibility("visible");
        advance(3_000);
        expect(takeRequests()).toEqual([]);
        expect(timers.size).toBe(0);
      });
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      globalThis.clearTimeout = originalClearTimeout;
      if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
      else Reflect.deleteProperty(globalThis, "document");
    }
  });

  test("[P0-2] attachInstallRunLogPolling triggers at most one final refetch on terminal status and gates active ticks on visibility", () => {
    const originalSetInterval = globalThis.setInterval;
    const originalClearInterval = globalThis.clearInterval;
    const intervals = new Map<number, () => void>();
    let nextIntervalId = 1;
    globalThis.setInterval = ((fn: () => void) => {
      const id = nextIntervalId++;
      intervals.set(id, fn);
      return id as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    globalThis.clearInterval = ((id: unknown) => {
      intervals.delete(Number(id));
    }) as typeof clearInterval;

    try {
      let visible = true;
      let refetchCount = 0;
      const ctrl = createRoot((dispose) => {
        const [runId, setRunId] = createSignal("plan_1");
        const [status, setStatus] = createSignal<Run["status"] | undefined>("running");
        const [logsOpen, setLogsOpen] = createSignal(true);
        const [loading, setLoading] = createSignal(false);

        attachInstallRunLogPolling({
          runId,
          status,
          logsOpen,
          isLoading: loading,
          isVisible: () => visible,
          refetchLogs: () => {
            refetchCount += 1;
            // Simulate Solid createResource loading true -> false round-trip!
            setLoading(true);
            setLoading(false);
          },
        });
        return { setRunId, setStatus, setLogsOpen, setLoading, dispose };
      });
      try {
        // Active interval fires when visible, skips when hidden.
        expect(intervals.size).toBe(1);
        for (const tick of intervals.values()) tick();
        expect(refetchCount).toBe(1);
        visible = false;
        for (const tick of intervals.values()) tick();
        expect(refetchCount).toBe(1);
        visible = true;

        // Transition to terminal triggers EXACTLY 1 final refetch and clears interval —
        // even though refetchLogs flips loading true -> false synchronously (no infinite loop!).
        ctrl.setStatus("succeeded");
        expect(intervals.size).toBe(0);
        expect(refetchCount).toBe(2);

        // Subsequent loading flips or redundant status writes must NOT trigger additional refetches.
        ctrl.setLoading(true);
        ctrl.setLoading(false);
        ctrl.setLoading(true);
        ctrl.setLoading(false);
        expect(refetchCount).toBe(2);

        // Opening fresh on a new already-terminal run (whether initial load is in-flight
        // or already settled, or status transitions undefined -> succeeded) must NEVER fire
        // a duplicate refetch beyond createResource's initial read.
        ctrl.setLogsOpen(false);
        ctrl.setRunId("plan_2");
        ctrl.setStatus(undefined);
        ctrl.setLoading(false);
        ctrl.setLogsOpen(true);
        expect(intervals.size).toBe(0);
        expect(refetchCount).toBe(2);
        ctrl.setStatus("failed");
        expect(refetchCount).toBe(2);
        ctrl.setLoading(true);
        ctrl.setLoading(false);
        expect(refetchCount).toBe(2);
      } finally {
        ctrl.dispose();
        expect(intervals.size).toBe(0);
      }
    } finally {
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
    }
  });
}
