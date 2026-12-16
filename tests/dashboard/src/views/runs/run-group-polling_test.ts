/**
 * Client-mode SolidJS behavioral tests for RunGroupView:
 * - Non-overlapping >5s polling (`|| group.loading`)
 * - Initial-load Retry `busy={manualRefreshing()}` without flashing skeleton or
 *   evicting focus on background 5s polls
 * - Route `:id` transitions from an errored group to a new group show `<Skeleton>`
 *   instead of flashing the previous group's `<EmptyState>` error
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

if (Bun.env.TAKOSUMI_RUN_GROUP_POLL_TEST_CLIENT !== "1") {
  test("RunGroupView polling, Retry busy, and :id error isolation behave deterministically under Solid client reactivity", async () => {
    const child = Bun.spawn(
      [process.execPath, "test", "--conditions=browser", import.meta.path],
      {
        env: { ...process.env, TAKOSUMI_RUN_GROUP_POLL_TEST_CLIENT: "1" },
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
    expect(stderr).toContain("4 pass");
    expect(stderr).toContain("0 fail");
  });
} else {
  const { createEffect, createMemo, createResource, createRoot, createSignal, onCleanup } =
    await import(
      resolve(import.meta.dir, "../../../../../dashboard/node_modules/solid-js/dist/solid.js")
    );
  const { ControlApiError } = await import(
    "../../../../../dashboard/src/lib/control-api.ts"
  );
  const { isTerminalRunStatus } = await import(
    "../../../../../dashboard/src/lib/run-logs.ts"
  );
  const source = readFileSync(
    resolve(import.meta.dir, "../../../../../dashboard/src/views/runs/RunGroupView.tsx"),
    "utf8",
  );
  const transpile = (body: string) =>
    new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(body);

  function between(src: string, start: string, end: string): string {
    const from = src.indexOf(start);
    const to = src.indexOf(end, from);
    if (from < 0 || to < 0) {
      throw new Error(`Could not locate slice between ${JSON.stringify(start)} and ${JSON.stringify(end)}`);
    }
    return src.slice(from, to);
  }

  const coreBlock = between(
    source,
    "  const groupId = createMemo(() => params.id ?? \"\");",
    "  // Member service names (best-effort):",
  );
  const manualRefreshBlock = between(
    source,
    "  const [manualRefreshing, setManualRefreshing] = createSignal(false);",
    "\n  return (",
  );

  interface Deferred<T> {
    readonly id: string;
    readonly signal?: AbortSignal;
    readonly promise: Promise<T>;
    readonly resolve: (value: T) => void;
    readonly reject: (reason: unknown) => void;
  }

  function makeGroup(id: string, status: "running" | "succeeded") {
    return {
      runGroup: {
        id,
        workspaceId: "ws_1",
        status,
        type: "workspace_update",
        createdAt: "2026-12-15T00:00:00Z",
      },
      runs: [
        {
          id: `run_${id}_1`,
          workspaceId: "ws_1",
          capsuleId: "cap_1",
          type: "apply",
          status,
          createdBy: "sub_1",
          createdAt: "2026-12-15T00:00:00Z",
        },
      ],
    };
  }

  async function flushMicrotasks(turns = 6): Promise<void> {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve();
    }
  }

  function createHarness(initialId: string) {
    let now = 0;
    let nextTimerId = 1;
    const timers = new Map<number, { readonly at: number; readonly fn: () => void }>();
    const fakeSetTimeout = (fn: () => void, delay: number) => {
      const id = nextTimerId++;
      timers.set(id, { at: now + delay, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    };
    const fakeClearTimeout = (id: ReturnType<typeof setTimeout>) => {
      timers.delete(id as unknown as number);
    };
    const fakeDoc = Object.assign(new EventTarget(), {
      visibilityState: "visible" as "visible" | "hidden",
    });

    const requests: Deferred<ReturnType<typeof makeGroup>>[] = [];
    const getRunGroup = (id: string, opts?: { readonly signal?: AbortSignal }) => {
      let resolve!: (value: ReturnType<typeof makeGroup>) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<ReturnType<typeof makeGroup>>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      requests.push({ id, signal: opts?.signal, promise, resolve, reject });
      return promise;
    };
    const currentSessionCheck = () => () => true;

    const advance = (ms: number) => {
      const end = now + ms;
      while (true) {
        const next = [...timers.entries()].sort(([, a], [, b]) => a.at - b.at)[0];
        if (!next || next[1].at > end) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = end;
    };

    const setVisibility = (state: "visible" | "hidden") => {
      fakeDoc.visibilityState = state;
      fakeDoc.dispatchEvent(new Event("visibilitychange"));
    };

    return createRoot((dispose: () => void) => {
      const [idSignal, setIdSignal] = createSignal(initialId);
      const params = {
        get id() {
          return idSignal();
        },
      };

      const script = `
        const RUN_GROUP_POLL_MS = 5_000;
        const RUN_GROUP_POLL_MAX_MS = 30_000;
        const MAX_RUN_GROUP_ERROR_POLLS = 5;
        ${coreBlock}
        ${manualRefreshBlock}
        const viewBranch = () => {
          if (!snapshot() && group.loading && !groupError()) return "skeleton";
          if (groupError() && !snapshot()) return "empty-error";
          if (snapshot()) return "content";
          return "none";
        };
        return {
          group,
          groupError,
          snapshot,
          manualRefreshing,
          manualRefresh,
          viewBranch,
        };
      `;

      const compiled = new Function(
        "createEffect",
        "createMemo",
        "createResource",
        "createSignal",
        "onCleanup",
        "params",
        "getRunGroup",
        "currentSessionCheck",
        "ControlApiError",
        "isTerminalRunStatus",
        "document",
        "setTimeout",
        "clearTimeout",
        transpile(script),
      );

      const api = compiled(
        createEffect,
        createMemo,
        createResource,
        createSignal,
        onCleanup,
        params,
        getRunGroup,
        currentSessionCheck,
        ControlApiError,
        isTerminalRunStatus,
        fakeDoc,
        fakeSetTimeout,
        fakeClearTimeout,
      ) as {
        readonly group: { readonly loading: boolean; readonly error: unknown; readonly state: string };
        readonly groupError: () => unknown;
        readonly snapshot: () => ReturnType<typeof makeGroup> | undefined;
        readonly manualRefreshing: () => boolean;
        readonly manualRefresh: () => Promise<void>;
        readonly viewBranch: () => "skeleton" | "empty-error" | "content" | "none";
      };

      return {
        ...api,
        requests,
        timers,
        advance,
        setVisibility,
        navigateTo: (nextId: string) => setIdSignal(nextId),
        dispose,
      };
    });
  }

  test("slow >5s RunGroup responses never trigger overlapping polls or duplicate visibility refetches", async () => {
    const h = createHarness("grp_slow");
    try {
      expect(h.requests).toHaveLength(1);
      expect(h.viewBranch()).toBe("skeleton");

      h.requests[0]!.resolve(makeGroup("grp_slow", "running"));
      await flushMicrotasks();
      expect(h.viewBranch()).toBe("content");
      expect(h.timers.size).toBe(1);

      // 5s passes: starts poll #2 and leaves it pending for 20s (>5s).
      h.advance(5_000);
      expect(h.requests).toHaveLength(2);
      expect(h.group.loading).toBe(true);
      expect(h.timers.size).toBe(0);
      expect(h.manualRefreshing()).toBe(false);

      // Advancing well beyond 5s while request #2 is still in flight must not
      // fire overlapping getRunGroup calls.
      h.advance(20_000);
      expect(h.requests).toHaveLength(2);
      expect(h.timers.size).toBe(0);

      // Returning to the tab while already loading also does not overlap.
      h.setVisibility("hidden");
      h.setVisibility("visible");
      expect(h.requests).toHaveLength(2);

      // Once request #2 settles, the next 5s poll arms cleanly from settle time.
      h.requests[1]!.resolve(makeGroup("grp_slow", "running"));
      await flushMicrotasks();
      expect(h.group.loading).toBe(false);
      expect(h.timers.size).toBe(1);

      h.advance(4_999);
      expect(h.requests).toHaveLength(2);
      h.advance(1);
      expect(h.requests).toHaveLength(3);
      expect(h.manualRefreshing()).toBe(false);

      // Settling as terminal stops polling completely.
      h.requests[2]!.resolve(makeGroup("grp_slow", "succeeded"));
      await flushMicrotasks();
      expect(h.timers.size).toBe(0);
    } finally {
      h.dispose();
    }
  });

  test("initial-load Retry toggles manualRefreshing busy without unmounting EmptyState, while background polls never set busy", async () => {
    const h = createHarness("grp_retry");
    try {
      expect(h.requests).toHaveLength(1);
      h.requests[0]!.reject(new ControlApiError(503, "unavailable", "Service unavailable"));
      await flushMicrotasks();
      expect(h.viewBranch()).toBe("empty-error");
      expect(h.manualRefreshing()).toBe(false);

      // Explicit Retry click marks button busy while keeping EmptyState mounted.
      const retry1 = h.manualRefresh();
      expect(h.manualRefreshing()).toBe(true);
      expect(h.viewBranch()).toBe("empty-error");
      expect(h.requests).toHaveLength(2);

      // First retry fails again: busy clears cleanly.
      h.requests[1]!.reject(new ControlApiError(503, "unavailable", "Still unavailable"));
      await retry1;
      await flushMicrotasks();
      expect(h.manualRefreshing()).toBe(false);
      expect(h.viewBranch()).toBe("empty-error");

      // Second retry succeeds: transitions cleanly to content and clears error.
      const retry2 = h.manualRefresh();
      expect(h.manualRefreshing()).toBe(true);
      expect(h.requests).toHaveLength(3);
      h.requests[2]!.resolve(makeGroup("grp_retry", "running"));
      await retry2;
      await flushMicrotasks();
      expect(h.manualRefreshing()).toBe(false);
      expect(h.groupError()).toBeUndefined();
      expect(h.viewBranch()).toBe("content");

      // Background 5s poll never toggles manualRefreshing.
      h.advance(5_000);
      expect(h.requests).toHaveLength(4);
      expect(h.group.loading).toBe(true);
      expect(h.manualRefreshing()).toBe(false);
      h.requests[3]!.resolve(makeGroup("grp_retry", "succeeded"));
      await flushMicrotasks();
      expect(h.manualRefreshing()).toBe(false);
    } finally {
      h.dispose();
    }
  });

  test("navigating from an errored /run-groups/A to /run-groups/B shows Skeleton instead of flashing A's error", async () => {
    const h = createHarness("grp_A");
    try {
      expect(h.requests.map((r) => r.id)).toEqual(["grp_A"]);
      h.requests[0]!.reject(new ControlApiError(404, "not_found", "Not found"));
      await flushMicrotasks();
      expect(h.viewBranch()).toBe("empty-error");
      expect((h.groupError() as ControlApiError).status).toBe(404);

      // Navigate to grp_B while Solid's raw resource.error still holds A's 404.
      h.navigateTo("grp_B");
      expect(h.requests.map((r) => r.id)).toEqual(["grp_A", "grp_B"]);
      expect(h.group.loading).toBe(true);
      expect(h.group.error).toBeInstanceOf(ControlApiError);
      expect(h.groupError()).toBeUndefined();
      expect(h.viewBranch()).toBe("skeleton");

      // Navigating back to grp_A while grp_B is still in flight also shows
      // Skeleton and ignores a late rejection from grp_B.
      h.navigateTo("grp_A");
      expect(h.requests.map((r) => r.id)).toEqual(["grp_A", "grp_B", "grp_A"]);
      expect(h.groupError()).toBeUndefined();
      expect(h.viewBranch()).toBe("skeleton");

      h.requests[1]!.reject(new ControlApiError(500, "internal_error", "Stale B failure"));
      await flushMicrotasks();
      expect(h.groupError()).toBeUndefined();
      expect(h.viewBranch()).toBe("skeleton");

      // Current grp_A load settles cleanly.
      h.requests[2]!.resolve(makeGroup("grp_A", "succeeded"));
      await flushMicrotasks();
      expect(h.viewBranch()).toBe("content");
      expect(h.snapshot()?.runGroup.id).toBe("grp_A");
    } finally {
      h.dispose();
    }
  });

  test("a 403/404 refetch on a loaded RunGroup retires the snapshot, stops polling, and clears cleanly on route switch", async () => {
    const h = createHarness("grp_live");
    try {
      h.requests[0]!.resolve(makeGroup("grp_live", "running"));
      await flushMicrotasks();
      expect(h.viewBranch()).toBe("content");
      expect(h.timers.size).toBe(1);

      // Poll receives a definitive 403 refusal.
      h.advance(5_000);
      expect(h.requests).toHaveLength(2);
      h.requests[1]!.reject(new ControlApiError(403, "forbidden", "Forbidden"));
      await flushMicrotasks();
      expect(h.snapshot()).toBeUndefined();
      expect(h.viewBranch()).toBe("empty-error");
      expect(h.timers.size).toBe(0);

      // Switching to another group immediately shows Skeleton without flashing 403.
      h.navigateTo("grp_other");
      expect(h.groupError()).toBeUndefined();
      expect(h.viewBranch()).toBe("skeleton");
    } finally {
      h.dispose();
    }
  });
}
