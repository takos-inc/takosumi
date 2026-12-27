/**
 * Wave 4 regression tests for InstallExecution:
 * 1. Definitive 401/403/404 Run refusals stop automatic 3s polling & visibility
 *    refetches and wait for an explicit Retry click, while Retry `busy` tracks
 *    explicit manual retry (`manualRetrying`) so background 3s polls never
 *    disable the button or evict keyboard focus.
 * 2. Switching to an Apply Run (`identifyApply`), retrying a failed install
 *    (`retryFailedInstall`), or changing `planRunId` (`executionScope`) resets
 *    `logsOpen` to `false` atomically (and binds `open={logsOpen()}` on
 *    `<details>`) so invisible 2s `/logs` polling never leaks across transitions.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

if (Bun.env.TAKOSUMI_INSTALL_EXEC_WAVE4_CLIENT !== "1") {
  const source = readFileSync(
    resolve(
      import.meta.dir,
      "../../../../../dashboard/src/views/new/InstallExecution.tsx",
    ),
    "utf8",
  );

  test("InstallExecution binds Retry busy to manualRetrying and synchronizes logs <details> open={logsOpen()}", () => {
    const failedAlert = source.slice(
      source.indexOf("<Show when={run.error && !runLatest()}>"),
      source.indexOf("<Show when={runLatest()}>"),
    );
    expect(failedAlert).toContain("busy={manualRetrying()}");
    expect(failedAlert).toContain("onClick={() => void manualRetryRun()}");
    expect(failedAlert).not.toContain("busy={run.loading}");

    const logsBlock = source.slice(
      source.indexOf("<Show when={runLatest()}>\n        {placeDetails("),
      source.indexOf("The keyed value must be the message itself"),
    );
    expect(logsBlock).toContain("open={logsOpen()}");
    expect(logsBlock).toContain(
      "if (event.currentTarget.isConnected) setLogsOpen(event.currentTarget.open);",
    );
  });

  test("InstallExecution 401/403/404 stop-polling, manual Retry busy, and logs reset behave deterministically under Solid client reactivity", async () => {
    const child = Bun.spawn(
      [process.execPath, "test", "--conditions=browser", import.meta.path],
      {
        env: { ...process.env, TAKOSUMI_INSTALL_EXEC_WAVE4_CLIENT: "1" },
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
    expect(stderr).toContain("6 pass");
    expect(stderr).toContain("0 fail");
  });
} else {
  const {
    batch,
    createEffect,
    createMemo,
    createResource,
    createRoot,
    createSignal,
    on,
    onCleanup,
  } = await import(
    resolve(import.meta.dir, "../../../../../dashboard/node_modules/solid-js/dist/solid.js")
  );
  const { ControlApiError } = await import(
    "../../../../../dashboard/src/lib/control-api.ts"
  );
  const { isPlanBillingDenial } = await import("../../../../../dashboard/src/lib/run-errors.ts");
  const { createLastGoodValue } = await import(
    "../../../../../dashboard/src/lib/resource-read.ts"
  );
  const {
    attachInstallRunLogPolling,
    installRunNeedsFallbackRead,
  } = await import(
    "../../../../../dashboard/src/views/new/install-run-polling.ts"
  );
  const source = readFileSync(
    resolve(
      import.meta.dir,
      "../../../../../dashboard/src/views/new/InstallExecution.tsx",
    ),
    "utf8",
  );
  const transpile = (body: string) =>
    new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(body);

  function between(src: string, start: string, end: string): string {
    const from = src.indexOf(start);
    const to = src.indexOf(end, from);
    if (from < 0 || to < 0) {
      throw new Error(
        `Could not locate slice between ${JSON.stringify(start)} and ${JSON.stringify(end)}`,
      );
    }
    return src.slice(from, to);
  }

  const helpersBlock = between(
    source,
    "function isApplyRun(",
    "export default function InstallExecution(",
  );
  const stateAndPollingBlock = between(
    source,
    "  let disposed = false;",
    "  const readinessKey = () => {",
  );
  const identifyApplyBlock = between(
    source,
    "  const identifyApply = (id: string, attempt: ApplyAttempt) => {",
    "  const recoverApply = async (attempt: ApplyAttempt) => {",
  );
  const scopeAndRetryBlock = between(
    source,
    "  let autoAppliedPlanId: string | undefined;",
    "  const retryReadiness = () => {",
  );

  interface RunStub {
    readonly id: string;
    readonly capsuleId: string;
    readonly workspaceId: string;
    readonly type: "plan" | "apply" | "destroy_plan" | "destroy_apply";
    readonly status: "queued" | "running" | "waiting_approval" | "succeeded" | "failed";
    readonly planRunId?: string;
    readonly errorCode?: string;
    readonly createdBy: string;
    readonly createdAt: string;
  }

  interface Deferred<T> {
    readonly id: string;
    readonly promise: Promise<T>;
    readonly resolve: (value: T) => void;
    readonly reject: (reason: unknown) => void;
  }

  function makeRun(
    id: string,
    type: RunStub["type"],
    status: RunStub["status"],
    extra: Partial<RunStub> = {},
  ): RunStub {
    return {
      id,
      capsuleId: "cap_1",
      workspaceId: "ws_1",
      type,
      status,
      createdBy: "sub_1",
      createdAt: "2026-12-15T00:00:00Z",
      ...extra,
    };
  }

  async function flushMicrotasks(turns = 8): Promise<void> {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve();
    }
  }

  function createHarness(initialPlanId = "plan_1") {
    const originalSetInterval = globalThis.setInterval;
    const originalClearInterval = globalThis.clearInterval;
    const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");

    const intervals = new Map<number, { readonly ms: number; readonly fn: () => void }>();
    let nextIntervalId = 1;
    globalThis.setInterval = ((fn: () => void, ms: number) => {
      const id = nextIntervalId++;
      intervals.set(id, { ms, fn });
      return id as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval;
    globalThis.clearInterval = ((id: unknown) => {
      intervals.delete(Number(id));
    }) as typeof clearInterval;

    const fakeDoc = Object.assign(new EventTarget(), {
      visibilityState: "visible" as "visible" | "hidden",
    });
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: fakeDoc,
    });

    const runRequests: Deferred<RunStub>[] = [];
    const logRequests: Deferred<{ readonly diagnostics: readonly unknown[]; readonly auditEvents: readonly unknown[] }>[] = [];
    let retryPlanResult = "plan_retry_2";
    let streamOpens = 0;

    const getRun = (id: string) => {
      let resolve!: (value: RunStub) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<RunStub>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      runRequests.push({ id, promise, resolve, reject });
      return promise;
    };

    const getRunLogs = (id: string) => {
      let resolve!: (value: { readonly diagnostics: readonly unknown[]; readonly auditEvents: readonly unknown[] }) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<{ readonly diagnostics: readonly unknown[]; readonly auditEvents: readonly unknown[] }>(
        (res, rej) => {
          resolve = res;
          reject = rej;
        },
      );
      logRequests.push({ id, promise, resolve, reject });
      return promise;
    };

    const openRunStream = () => {
      streamOpens += 1;
      return () => {};
    };

    const getCapsule = async (id: string) => ({ id, workspaceId: "ws_1" });
    const retryPlanForRun = async () => retryPlanResult;
    const previewRetryChange = async () => ({ kind: "initial" as const });
    class AppExecutionReviewCancelled extends Error {}
    const confirm = async () => true;
    const defaultRetryPlanApi = () => ({});
    const runApplyRequiresRecovery = () => false;
    const friendlyError = (cause: unknown) => ({ message: String(cause) });
    const t = (key: string) => key;

    const root = createRoot((dispose: () => void) => {
      const [planRunId, setPlanRunId] = createSignal(initialPlanId);
      const reviews: string[] = [];
      let readOnly = true;
      const props = {
        billingReadOnly: () => readOnly,
        onReviewAfterBilling: async (run: RunStub) => { reviews.push(run.id); },
        get planRunId() {
          return planRunId();
        },
        get initialRunId() {
          return undefined;
        },
        get capsuleId() {
          return "cap_1";
        },
        get backgroundApplyId() {
          return undefined;
        },
        get uninstallConnectionScope() {
          return undefined;
        },
        get purpose() {
          return "install" as const;
        },
        onAutoApplyDisarm: () => {},
        onApplyStarted: () => {},
      };

      const script = `
        const REVIEW_COPY = { install: {} };
        ${helpersBlock}
        ${stateAndPollingBlock}
        ${identifyApplyBlock}
        ${scopeAndRetryBlock}
        const billingReadOnly = props.billingReadOnly;
        const isInstall = () => props.purpose === "install";
        ${between(source, "  const pendingPlan = createMemo", "  const runnerReview = usePlanRunnerReview")}
        ${between(source, "  const canReviewAfterBilling =", "  const restartWithLatestSource =")}
        return {
          run,
          runId,
          runLatest,
          logsOpen,
          setLogsOpen,
          manualRetrying,
          manualRetryRun,
          applyAttempt,
          identifyApply,
          retryFailedInstall,
          planBillingDenied, reviewAfterBilling, pendingPlan,
        };
      `;

      const compiled = new Function(
        "batch",
        "createEffect",
        "createMemo",
        "createResource",
        "createSignal",
        "on",
        "onCleanup",
        "props",
        "ControlApiError",
        "createLastGoodValue",
        "attachInstallRunLogPolling",
        "installRunNeedsFallbackRead",
        "getRun",
        "getRunLogs",
        "openRunStream",
        "getCapsule",
        "previewRetryChange",
        "retryPlanForRun",
        "AppExecutionReviewCancelled",
        "confirm",
        "defaultRetryPlanApi",
        "runApplyRequiresRecovery",
        "isPlanBillingDenial",
        "friendlyError",
        "t",
        transpile(script),
      );

      const api = compiled(
        batch,
        createEffect,
        createMemo,
        createResource,
        createSignal,
        on,
        onCleanup,
        props,
        ControlApiError,
        createLastGoodValue,
        attachInstallRunLogPolling,
        installRunNeedsFallbackRead,
        getRun,
        getRunLogs,
        openRunStream,
        getCapsule,
        previewRetryChange,
        retryPlanForRun,
        AppExecutionReviewCancelled,
        confirm,
        defaultRetryPlanApi,
        runApplyRequiresRecovery,
        isPlanBillingDenial,
        friendlyError,
        t,
      ) as {
        readonly run: { readonly loading: boolean; readonly error: unknown };
        readonly runId: () => string;
        readonly runLatest: () => RunStub | undefined;
        readonly logsOpen: () => boolean;
        readonly setLogsOpen: (open: boolean) => void;
        readonly manualRetrying: () => boolean;
        readonly manualRetryRun: () => Promise<void>;
        readonly applyAttempt: (plan: RunStub) => unknown;
        readonly identifyApply: (id: string, attempt: unknown) => void;
        readonly retryFailedInstall: () => Promise<void>;
        readonly planBillingDenied: () => boolean;
        readonly reviewAfterBilling: () => Promise<void>;
        readonly pendingPlan: () => string | undefined;
      };

      return {
        ...api, reviews, enableWebReview: () => { readOnly = false; },
        setPlanRunId,
        dispose,
      };
    });

    const tickIntervals = (ms?: number) => {
      for (const entry of [...intervals.values()]) {
        if (ms === undefined || entry.ms === ms) entry.fn();
      }
    };

    const setVisibility = (state: "visible" | "hidden") => {
      fakeDoc.visibilityState = state;
      fakeDoc.dispatchEvent(new Event("visibilitychange"));
    };

    const cleanup = () => {
      root.dispose();
      globalThis.setInterval = originalSetInterval;
      globalThis.clearInterval = originalClearInterval;
      if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
      else Reflect.deleteProperty(globalThis, "document");
    };

    return {
      ...root,
      intervals,
      runRequests,
      logRequests,
      streamOpens: () => streamOpens,
      setRetryPlanResult: (nextId: string) => {
        retryPlanResult = nextId;
      },
      tickIntervals,
      setVisibility,
      cleanup,
    };
  }

  test("401, 403, and 404 refusals stop 3s polling and visibility refetches until an explicit Retry click", async () => {
    for (const status of [401, 403, 404] as const) {
      const h = createHarness(`plan_${status}`);
      try {
        expect(h.runRequests).toHaveLength(1);
        h.runRequests[0]!.reject(new ControlApiError(status, "refused", `Refused ${status}`));
        await flushMicrotasks();
        expect(h.runLatest()).toBeUndefined();
        expect(h.manualRetrying()).toBe(false);

        // Multiple 3s polling ticks must NOT refetch after 401/403/404.
        h.tickIntervals(3_000);
        h.tickIntervals(3_000);
        h.tickIntervals(3_000);
        expect(h.runRequests).toHaveLength(1);

        // Switching away and returning to the tab must NOT refetch either.
        h.setVisibility("hidden");
        h.setVisibility("visible");
        expect(h.runRequests).toHaveLength(1);

        // Explicit Retry sets manualRetrying=true, fetches once, and clears busy
        // even if the server refuses again with the same status.
        const retry1 = h.manualRetryRun();
        expect(h.manualRetrying()).toBe(true);
        expect(h.runRequests).toHaveLength(2);
        h.runRequests[1]!.reject(new ControlApiError(status, "refused", `Still refused ${status}`));
        await retry1;
        await flushMicrotasks();
        expect(h.manualRetrying()).toBe(false);

        // Polling remains stopped after the second refusal.
        h.tickIntervals(3_000);
        expect(h.runRequests).toHaveLength(2);

        // Explicit Retry succeeds and restores the Run.
        const retry2 = h.manualRetryRun();
        expect(h.manualRetrying()).toBe(true);
        expect(h.runRequests).toHaveLength(3);
        h.runRequests[2]!.resolve(makeRun(`plan_${status}`, "plan", "succeeded"));
        await retry2;
        await flushMicrotasks();
        expect(h.manualRetrying()).toBe(false);
        expect(h.runLatest()?.id).toBe(`plan_${status}`);
      } finally {
        h.cleanup();
      }
    }
  });

  test("transient 500 errors keep 3s polling alive without toggling Retry busy (preventing focus eviction)", async () => {
    const h = createHarness("plan_500");
    try {
      expect(h.runRequests).toHaveLength(1);
      h.runRequests[0]!.reject(new ControlApiError(500, "internal_error", "Internal error"));
      await flushMicrotasks();
      expect(h.runLatest()).toBeUndefined();
      expect(h.manualRetrying()).toBe(false);

      // Background 3s poll ticks DO retry transient 500s, while manualRetrying
      // stays false throughout so the Retry button never disables or loses focus.
      h.tickIntervals(3_000);
      expect(h.runRequests).toHaveLength(2);
      expect(h.run.loading).toBe(true);
      expect(h.manualRetrying()).toBe(false);

      // A second 3s tick while still in flight does not overlap.
      h.tickIntervals(3_000);
      expect(h.runRequests).toHaveLength(2);

      h.runRequests[1]!.reject(new ControlApiError(500, "internal_error", "Still 500"));
      await flushMicrotasks();
      expect(h.manualRetrying()).toBe(false);

      // Explicit Retry DOES set manualRetrying=true while in-flight.
      const retry = h.manualRetryRun();
      expect(h.manualRetrying()).toBe(true);
      expect(h.runRequests).toHaveLength(3);
      h.runRequests[2]!.resolve(makeRun("plan_500", "plan", "succeeded"));
      await retry;
      await flushMicrotasks();
      expect(h.manualRetrying()).toBe(false);
      expect(h.runLatest()?.status).toBe("succeeded");

      // Completed Run still rechecks on tab return when not refused.
      h.setVisibility("hidden");
      h.setVisibility("visible");
      expect(h.runRequests).toHaveLength(4);
    } finally {
      h.cleanup();
    }
  });

  test("identifyApply resets logsOpen atomically and stops 2s /logs polling across Plan -> Apply", async () => {
    const h = createHarness("plan_1");
    try {
      const planRun = makeRun("plan_1", "plan", "running");
      h.runRequests[0]!.resolve(planRun);
      await flushMicrotasks();

      // Open logs while Plan is active -> fetches plan_1 logs and arms 2s poll.
      h.setLogsOpen(true);
      expect(h.logsOpen()).toBe(true);
      expect(h.logRequests.map((r) => r.id)).toEqual(["plan_1"]);
      h.logRequests[0]!.resolve({ diagnostics: [], auditEvents: [] });
      await flushMicrotasks();
      expect([...h.intervals.values()].filter((i) => i.ms === 2_000)).toHaveLength(1);

      // Transition Plan to succeeded, then identifyApply -> apply_1.
      h.runRequests[0]!.resolve(planRun);
      const succeededPlan = makeRun("plan_1", "plan", "succeeded");
      h.tickIntervals(3_000);
      h.runRequests[1]!.resolve(succeededPlan);
      await flushMicrotasks();
      // Final terminal log refetch happened for plan_1 while logs were open.
      expect(h.logRequests.every((r) => r.id === "plan_1")).toBe(true);
      for (const req of h.logRequests) req.resolve({ diagnostics: [], auditEvents: [] });
      await flushMicrotasks();

      const attempt = h.applyAttempt(succeededPlan);
      h.identifyApply("apply_1", attempt);

      // logsOpen must reset to false atomically before apply_1 loads, so no
      // /logs request or 2s polling timer is created for apply_1.
      expect(h.logsOpen()).toBe(false);
      expect(h.runId()).toBe("apply_1");
      expect(h.logRequests.some((r) => r.id === "apply_1")).toBe(false);
      expect([...h.intervals.values()].filter((i) => i.ms === 2_000)).toHaveLength(0);

      // Even after apply_1 arrives as `running`, no invisible 2s /logs poll runs.
      const applyReq = h.runRequests.find((r) => r.id === "apply_1")!;
      applyReq.resolve(makeRun("apply_1", "apply", "running", { planRunId: "plan_1" }));
      await flushMicrotasks();
      expect(h.logsOpen()).toBe(false);
      expect([...h.intervals.values()].filter((i) => i.ms === 2_000)).toHaveLength(0);
      h.tickIntervals(2_000);
      expect(h.logRequests.some((r) => r.id === "apply_1")).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  test("a denied Plan cannot be retried and its billing decision retires with the Run", async () => {
    for (const errorCode of [
      "plan_billing_denied", "plan_billing_subscription_required", "plan_billing_monthly_spending_limit",
      "plan_billing_payment_method_required", "plan_billing_sales_paused",
      "plan_billing_billing_permission_required", "plan_billing_payment_required",
    ]) {
      const h = createHarness("plan_denied");
      try {
        h.runRequests[0]!.resolve(makeRun("plan_denied", "plan", "failed", { errorCode }));
        await flushMicrotasks();
        expect(h.planBillingDenied()).toBe(true);
        await h.reviewAfterBilling();
        expect(h.reviews).toEqual([]);
        h.enableWebReview();
        await h.reviewAfterBilling();
        expect(h.reviews).toEqual(["plan_denied"]);
        h.setRetryPlanResult("unexpected_retry");
        await h.retryFailedInstall();
        expect(h.runId()).toBe("plan_denied");
        expect(h.runRequests).toHaveLength(1);
        h.setPlanRunId("next_plan");
        await flushMicrotasks();
        expect(h.planBillingDenied()).toBe(false);
        await h.reviewAfterBilling();
        expect(h.reviews).toEqual(["plan_denied"]);
        h.runRequests[1]!.resolve(makeRun("next_plan", "plan", "failed", { errorCode: "plan_failed" }));
        await flushMicrotasks();
        expect(h.planBillingDenied()).toBe(false);
      } finally {
        h.cleanup();
      }
    }
  });

  test("retryFailedInstall resets logsOpen atomically so retried Plan does not poll /logs invisibly", async () => {
    const h = createHarness("plan_failed");
    try {
      const failedRun = makeRun("plan_failed", "plan", "failed");
      h.runRequests[0]!.resolve(failedRun);
      await flushMicrotasks();

      h.setLogsOpen(true);
      expect(h.logRequests.map((r) => r.id)).toEqual(["plan_failed"]);
      h.logRequests[0]!.resolve({ diagnostics: [], auditEvents: [] });
      await flushMicrotasks();

      h.setRetryPlanResult("plan_retried_2");
      await h.retryFailedInstall();
      await flushMicrotasks();

      expect(h.runId()).toBe("plan_retried_2");
      expect(h.logsOpen()).toBe(false);
      expect(h.logRequests.some((r) => r.id === "plan_retried_2")).toBe(false);

      const retriedReq = h.runRequests.find((r) => r.id === "plan_retried_2")!;
      expect(h.pendingPlan()).toBeUndefined();
      retriedReq.resolve(makeRun("plan_retried_2", "plan", "queued"));
      await flushMicrotasks();
      expect(h.pendingPlan()).toBe("workspaceId=ws_1&runnerPlanId=plan_retried_2");
      expect([...h.intervals.values()].filter((i) => i.ms === 2_000)).toHaveLength(0);
      h.tickIntervals(2_000);
      expect(h.logRequests.some((r) => r.id === "plan_retried_2")).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  test("changing planRunId (executionScope) resets logsOpen and manualRetrying and stops 2s /logs polling", async () => {
    const h = createHarness("plan_A");
    try {
      h.runRequests[0]!.resolve(makeRun("plan_A", "plan", "running"));
      await flushMicrotasks();

      h.setLogsOpen(true);
      expect(h.logRequests.map((r) => r.id)).toEqual(["plan_A"]);
      h.logRequests[0]!.resolve({ diagnostics: [], auditEvents: [] });
      await flushMicrotasks();
      expect([...h.intervals.values()].filter((i) => i.ms === 2_000)).toHaveLength(1);

      // Switch planRunId prop -> executionScope changes.
      h.setPlanRunId("plan_B");
      await flushMicrotasks();

      expect(h.runId()).toBe("plan_B");
      expect(h.logsOpen()).toBe(false);
      expect(h.manualRetrying()).toBe(false);
      expect(h.logRequests.some((r) => r.id === "plan_B")).toBe(false);
      expect([...h.intervals.values()].filter((i) => i.ms === 2_000)).toHaveLength(0);

      const planBReq = h.runRequests.find((r) => r.id === "plan_B")!;
      planBReq.resolve(makeRun("plan_B", "plan", "running"));
      await flushMicrotasks();
      expect([...h.intervals.values()].filter((i) => i.ms === 2_000)).toHaveLength(0);
      h.tickIntervals(2_000);
      expect(h.logRequests.some((r) => r.id === "plan_B")).toBe(false);
    } finally {
      h.cleanup();
    }
  });
}
