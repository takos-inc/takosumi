/**
 * Cycle 9 Wave 16 Track C tests:
 * - Runs Flows (`C9X-12`..`C9X-14`) & Perf Rank 2 (`state-version-readiness.ts`,
 *   `wave-a.css` split, lazy `run-decision-actions.ts`)
 * - Shell Lazy `UserMenuPopover` (Rank 3) & Forced-Colors / Focus (`C9Y-04`,
 *   `C9Y-05` base, `C9Y-06`, `C9Y-09`)
 * - Hosted `/sign-in` Lazy `StandaloneSignInMethods` & `NotFoundView` (Rank 7a)
 * - `startup.css` Trim & Micro-Chunk Consolidation (Rank 8)
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ControlApiError,
  type Run,
} from "../../../dashboard/src/lib/control-api-core.ts";
import { stateVersionReadinessAfterApply } from "../../../dashboard/src/lib/state-version-readiness.ts";
import { stateVersionReadinessAfterApply as capsulesUiReadiness } from "../../../dashboard/src/lib/capsules-ui.ts";
import { en } from "../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../dashboard/src/i18n/ja.ts";

const srcRoot = resolve(import.meta.dir, "../../../dashboard/src");
const viteConfigPath = resolve(import.meta.dir, "../../../dashboard/vite.config.ts");
const readSrc = (rel: string) => readFileSync(resolve(srcRoot, rel), "utf8");

function staticRuntimeSpecifiers(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(
    /^\s*import\s+(?!type\b)(?:[^"'\n]*?\s+from\s+)?["']([^"']+)["']/gmu,
  )) {
    found.push(match[1]!);
  }
  return found;
}

if (Bun.env.TAKOSUMI_WAVE16C_CLIENT === "1") {
  const { createMemo, createRoot, createSignal, onCleanup } = await import(
    resolve(import.meta.dir, "../../../dashboard/node_modules/solid-js/dist/solid.js")
  );
  const { createScopedAbortSignal, observeRun } = await import(
    "../../../dashboard/src/views/runs/run-observation.ts"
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
    close() {
      this.closes++;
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

  function withBrowserEnv(
    check: (ctx: {
      readonly setOnline: (online: boolean) => void;
      readonly setHidden: (hidden: boolean) => void;
      readonly dispatchWindow: (type: string) => void;
      readonly dispatchDocument: (type: string) => void;
      readonly timers: Map<number, { readonly delay: number; readonly fn: () => void }>;
      readonly flushNextTimer: () => number | undefined;
    }) => void,
  ) {
    const prevES = globalThis.EventSource;
    const prevWindow = globalThis.window;
    const prevDocument = globalThis.document;
    const prevNavigator = globalThis.navigator;
    const prevSetTimeout = globalThis.setTimeout;
    const prevClearTimeout = globalThis.clearTimeout;

    let online = true;
    let hidden = false;
    const windowTarget = new EventTarget();
    const documentTarget = new EventTarget();
    const timers = new Map<number, { readonly delay: number; readonly fn: () => void }>();
    let nextTimerId = 1;

    Object.defineProperty(documentTarget, "visibilityState", {
      configurable: true,
      get: () => (hidden ? "hidden" : "visible"),
    });
    Object.defineProperty(documentTarget, "hidden", {
      configurable: true,
      get: () => hidden,
    });
    const fakeNavigator = {};
    Object.defineProperty(fakeNavigator, "onLine", {
      configurable: true,
      get: () => online,
    });

    globalThis.EventSource = RecordingEventSource as unknown as typeof EventSource;
    globalThis.window = windowTarget as unknown as Window & typeof globalThis;
    globalThis.document = documentTarget as unknown as Document;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: fakeNavigator,
    });
    globalThis.setTimeout = ((fn: () => void, delay?: number) => {
      const id = nextTimerId++;
      timers.set(id, { delay: delay ?? 0, fn });
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      timers.delete(id as unknown as number);
    }) as typeof clearTimeout;
    connections.length = 0;

    try {
      check({
        setOnline: (value) => {
          online = value;
        },
        setHidden: (value) => {
          hidden = value;
        },
        dispatchWindow: (type) => {
          windowTarget.dispatchEvent(new Event(type));
        },
        dispatchDocument: (type) => {
          documentTarget.dispatchEvent(new Event(type));
        },
        timers,
        flushNextTimer: () => {
          const first = timers.entries().next();
          if (first.done) return undefined;
          const [id, entry] = first.value;
          timers.delete(id);
          entry.fn();
          return entry.delay;
        },
      });
    } finally {
      connections.length = 0;
      globalThis.EventSource = prevES;
      globalThis.window = prevWindow;
      globalThis.document = prevDocument;
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: prevNavigator,
      });
      globalThis.setTimeout = prevSetTimeout;
      globalThis.clearTimeout = prevClearTimeout;
    }
  }

  test("Run reads are cancelled on both a scope swap and an early page exit", () => {
    const page = new AbortController();
    const fixture = createRoot((dispose) => {
      const [scope, select] = createSignal({ id: "first" });
      const signal = createScopedAbortSignal(scope, page.signal);
      return { dispose, signal, scope, select };
    });
    try {
      const prior = fixture.scope();
      const first = fixture.signal(prior);
      expect(first.aborted).toBe(false);
      fixture.select({ id: "second" });
      expect(first.aborted).toBe(true);
      expect(fixture.signal(prior).aborted).toBe(true);
      const second = fixture.signal(fixture.scope());
      expect(second.aborted).toBe(false);
      page.abort();
      expect(second.aborted).toBe(true);
      expect(fixture.signal(fixture.scope()).aborted).toBe(true);
    } finally {
      fixture.dispose();
    }
  });

  test("C9X-12: observeRun gates polling and visibility on navigator.onLine, backs off exponentially up to 5 failures, stops on 401/403/404, and resets on online/visibility return", () => {
    withBrowserEnv((env) => {
      const fixture = createRoot((dispose) => {
        const [runId] = createSignal("run_1");
        const [row, setRow] = createSignal<Run | undefined>(makeRun("run_1", "running"));
        const [error, setError] = createSignal<unknown>(undefined);
        const [loading, setLoading] = createSignal(false);
        const requests: string[] = [];
        const scope = createMemo(() => ({ id: runId() }));
        let disposed = false;
        onCleanup(() => {
          disposed = true;
        });

        const { retry } = observeRun({
          readScope: scope,
          readOptions: (owner) => ({ isCurrent: () => !disposed && scope() === owner }),
          run: {
            get error() {
              return error();
            },
            get loading() {
              return loading();
            },
          },
          runLatest: () => row(),
          mutateRun: (value) => setRow(value),
          refetchRun: () => {
            requests.push("run");
          },
          refetchLogs: () => {
            requests.push("logs");
          },
        });
        return { dispose, setError, setLoading, requests, retry };
      });

      try {
        // SSE connects initially, then falls back to polling on error.
        expect(connections.length).toBe(1);
        connections[0]!.onerror?.();

        // Consecutive poll failures keep the first transient retry at 3s, then apply bounded
        // exponential backoff: 3s, 3s, 6s, 12s, 24s, then cap at 5 failures.
        const observedDelays: number[] = [];
        for (let attempt = 0; attempt < 5; attempt++) {
          const delay = env.flushNextTimer();
          expect(delay).toBeDefined();
          observedDelays.push(delay!);
          // Simulate failed refetch cycle: loading true -> false with error set.
          fixture.setLoading(true);
          fixture.setError(new Error("transient network error"));
          fixture.setLoading(false);
        }
        expect(observedDelays).toEqual([3_000, 3_000, 6_000, 12_000, 24_000]);
        // After 5 consecutive failures, fallback polling stops completely.
        expect(env.timers.size).toBe(0);

        // A deliberate retry restarts the bounded polling cycle without
        // a tab change or a recovered event stream.
        const stoppedAt = fixture.requests.length;
        fixture.retry();
        expect(fixture.requests.slice(stoppedAt)).toEqual(["run", "logs"]);
        fixture.setLoading(true);
        fixture.retry();
        expect(fixture.requests.length).toBe(stoppedAt + 2);
        fixture.setError(new Error("still unavailable"));
        fixture.setLoading(false);
        expect(env.flushNextTimer()).toBe(3_000);

        // Going offline suppresses visibility return refetch and does not start timers.
        env.setOnline(false);
        env.dispatchWindow("offline");
        env.setHidden(true);
        env.dispatchDocument("visibilitychange");
        const requestsBeforeOfflineReturn = fixture.requests.length;
        fixture.retry();
        env.setHidden(false);
        env.dispatchDocument("visibilitychange");
        expect(fixture.requests.length).toBe(requestsBeforeOfflineReturn);
        expect(env.timers.size).toBe(0);

        // Coming back online resets the consecutive failure counter and triggers a fresh read + 3s baseline.
        fixture.setError(undefined);
        env.setOnline(true);
        env.dispatchWindow("online");
        expect(fixture.requests.length).toBeGreaterThan(requestsBeforeOfflineReturn);
        // After online, SSE reopens; drop it to verify backoff reset to 3_000ms.
        connections[connections.length - 1]!.onerror?.();
        expect(env.flushNextTimer()).toBe(3_000);

        // Two failures reach the 6s backoff step; visibility return while online resets back to 3s.
        for (let i = 0; i < 2; i++) {
          fixture.setLoading(true);
          fixture.setError(new Error("transient network error"));
          fixture.setLoading(false);
          if (i === 0) expect(env.flushNextTimer()).toBe(3_000);
        }
        expect([...env.timers.values()][0]?.delay).toBe(6_000);
        fixture.setError(undefined);
        env.setHidden(true);
        env.dispatchDocument("visibilitychange");
        const requestsBeforeOnlineReturn = fixture.requests.length;
        env.setHidden(false);
        env.dispatchDocument("visibilitychange");
        expect(fixture.requests.length).toBeGreaterThan(requestsBeforeOnlineReturn);
        connections[connections.length - 1]!.onerror?.();
        expect(env.flushNextTimer()).toBe(3_000);

        // Authoritative 403/404 immediately stops polling without waiting for 5 failures.
        fixture.setLoading(true);
        fixture.setError(new ControlApiError(403, "forbidden", "forbidden"));
        fixture.setLoading(false);
        expect(env.timers.size).toBe(0);
        const refusedAt = fixture.requests.length;
        for (const status of [401, 403, 404]) {
          fixture.setError(new ControlApiError(status, "refused", "refused"));
          fixture.retry();
          expect(fixture.requests.length).toBe(refusedAt);
        }
      } finally {
        fixture.dispose();
      }
    });
  });
} else {
  describe("Wave 16C — Runs Flows (C9X-12..14) & Perf Rank 2", () => {
    test("C9X-12 client behavioral check: observeRun offline gating, exponential backoff, cap, 403 stop, and online/visibility reset", async () => {
      const child = Bun.spawn(
        [process.execPath, "test", "--conditions=browser", import.meta.path],
        {
          env: { ...process.env, TAKOSUMI_WAVE16C_CLIENT: "1" },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 5_000,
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

    test("C9X-12 & C9X-13 & C9X-14: RunView gates readiness polling on navigator.onLine, resets logPollFailures, shows visible copy failure, restores focus on unmount, and falls back stopGoBack to /apps", () => {
      const runView = readSrc("views/runs/RunView.tsx");
      const approvalPanel = readSrc("views/runs/RunApprovalPanel.tsx");
      const completedLaunchSection = readSrc("views/runs/RunCompletedLaunchSection.tsx");
      const diagCss = readSrc("views/runs/RunDiagnosticsSection.css");

      // C9X-12: readiness polling gated on navigator.onLine !== false & logPollFailures reset on online/visibility return.
      expect(runView).toContain("navigator.onLine === false");
      expect(completedLaunchSection).toContain("navigator.onLine === false");
      expect(completedLaunchSection).toContain('window.addEventListener("online", onReadinessOnline)');
      expect(completedLaunchSection).toContain('window.addEventListener("offline", onReadinessOffline)');
      expect(runView).toContain('window.addEventListener("online", onOnline)');
      expect(runView).toContain("if (wasHidden && !hidden) setLogPollFailures(0);");

      // C9X-13: DiagnosticPre visible copy-failure feedback aligned with polite live region.
      const diagPreBlock = runView.slice(
        runView.indexOf("function DiagnosticPre("),
        runView.indexOf("function RunErrorCard("),
      );
      expect(diagPreBlock).toContain('<Show when={copyState() === "failed"}>');
      expect(diagPreBlock).toContain('class="wa-pre-copy-error"');
      expect(diagPreBlock).toContain('t("app.phone.copyFailed")');
      expect(diagPreBlock).toContain('role="status" aria-live="polite"');
      expect(diagCss).toContain(".wa-pre-copy-error");
      expect(en["app.phone.copyFailed"].length).toBeGreaterThan(0);
      expect(ja["app.phone.copyFailed"].length).toBeGreaterThan(0);

      // C9X-14: focus restoration helper wired on Approve, Cancel, summary Retry, and cost Retry.
      expect(runView).toContain("const restoreRunActionFocus = (");
      expect(runView).toContain('document.getElementById("main")');
      expect((runView + approvalPanel).match(/restoreRunActionFocus\(/gu)?.length).toBeGreaterThanOrEqual(4);
      expect(runView).toContain("ref={summaryHeadingRef}");
      expect(approvalPanel).toContain("props.actionRefs.deploy = el");
      expect(approvalPanel).toContain("props.actionRefs.destructiveConfirm = el");
      expect(approvalPanel).toContain("props.actionRefs.retryPlan = el");

      // C9X-14: stopGoBack falls back to navigate("/apps") when both groupReturnPath and capsuleId are absent.
      const stopGoBackIdx = approvalPanel.indexOf('t("run.stopGoBack")');
      const stopGoBackStart = approvalPanel.lastIndexOf("onClick={() => {", stopGoBackIdx);
      const stopGoBackEnd = approvalPanel.lastIndexOf("}}", stopGoBackIdx);
      const stopGoBackBody = approvalPanel.slice(stopGoBackStart + "onClick={() => {".length, stopGoBackEnd);
      const navigated: unknown[][] = [];
      let confirmCleared = false;
      const fn = new Function("props", stopGoBackBody);
      fn({
        setNeedsConfirm: (v: boolean) => {
          confirmCleared = v === false;
        },
        groupReturnPath: () => undefined,
        capsuleId: () => null,
        verifiedAppHistoryReturnKey: () => undefined,
        appReturnHref: (id: string) => `/apps/${id}`,
        navigate: (...args: unknown[]) => navigated.push(args),
      });
      expect(confirmCleared).toBe(true);
      expect(navigated).toEqual([["/apps"]]);
    });

    test("Rank 2a: state-version-readiness.ts has zero runtime imports, preserves readiness semantics, and decouples RunView from capsules-ui/app-identity", () => {
      const readinessSource = readSrc("lib/state-version-readiness.ts");
      const runView = readSrc("views/runs/RunView.tsx");
      const completedLaunch = readSrc("views/runs/run-completed-launch.ts");

      expect(staticRuntimeSpecifiers(readinessSource)).toEqual([]);
      expect(capsulesUiReadiness).toBe(stateVersionReadinessAfterApply);
      expect(runView).toContain('from "../../lib/state-version-readiness.ts"');
      expect(runView).not.toContain("capsules-ui.ts");
      expect(runView).not.toContain("app-identity");
      expect(completedLaunch).not.toContain("capsules-ui.ts");

      // Behavioral verification of settling / ready / activation_pending / activation_failed states.
      const sv = { id: "sv_2", capsuleId: "cap_1", createdByRunId: "run_2" };
      expect(stateVersionReadinessAfterApply(undefined, [])).toBe("settling");
      expect(stateVersionReadinessAfterApply(sv, [])).toBe("ready");
      expect(
        stateVersionReadinessAfterApply(sv, [
          {
            id: "act_1",
            workspaceId: "ws_1",
            action: "release_activation.pending",
            targetType: "capsule",
            targetId: "cap_1",
            runId: "run_2",
            metadata: { stateVersionId: "sv_2" },
            createdAt: "2026-12-16T00:00:00.000Z",
          },
        ]),
      ).toBe("activation_pending");
      expect(
        stateVersionReadinessAfterApply(sv, [
          {
            id: "act_2",
            workspaceId: "ws_1",
            action: "release_activation.failed",
            targetType: "capsule",
            targetId: "cap_1",
            runId: "run_2",
            metadata: { stateVersionId: "sv_2" },
            createdAt: "2026-12-16T00:00:01.000Z",
          },
        ]),
      ).toBe("activation_failed");
    });

    test("Rank 2b: wave-a.css splits per-component CSS into 5 files while keeping CLS guard .wa-diags-loading-open and core rules", () => {
      const waveACss = readSrc("styles/wave-a.css");
      const runGroupCss = readSrc("views/runs/RunGroupView.css");
      const planListCss = readSrc("components/run/PlanResourceList.css");
      const diagCss = readSrc("views/runs/RunDiagnosticsSection.css");
      const costCss = readSrc("components/run/CostSummary.css");
      const expertCss = readSrc("views/runs/RunExpertDetails.css");

      // Core wave-a.css keeps CLS fix (C8A2-01) and shared run summary/page rules.
      expect(waveACss).toMatch(/\.wa-diags-loading-open\s*\{[^}]*min-height:\s*21rem;/u);
      expect(waveACss).toContain(".av-run-summary-line:lang(ja)");
      expect(waveACss).toContain(".tg-page-actions .tg-btn.wa-page-back");
      expect(waveACss).toContain(".wa-pre {");

      // Split CSS files own their selectors and wave-a.css drops them.
      expect(waveACss).not.toContain(".wa-run-group-service");
      expect(runGroupCss).toContain(".wa-run-group-service");
      expect(readSrc("views/runs/RunGroupView.tsx")).toContain('import "./RunGroupView.css";');

      expect(waveACss).not.toContain(".wa-plan-resources");
      expect(planListCss).toContain(".wa-plan-resources");
      expect(readSrc("components/run/PlanResourceList.tsx")).toContain('import "./PlanResourceList.css";');

      expect(waveACss).not.toContain(".wa-diags {");
      expect(diagCss).toContain(".wa-diags {");
      expect(readSrc("views/runs/RunDiagnosticsSection.tsx")).toContain('import "./RunDiagnosticsSection.css";');

      expect(waveACss).not.toContain(".wa-cost-blocked");
      expect(costCss).toContain(".wa-cost-blocked");
      expect(readSrc("components/run/CostSummary.tsx")).toContain('import "./CostSummary.css";');

      expect(waveACss).not.toContain(".wa-provider-resolution-list");
      expect(expertCss).toContain(".wa-provider-resolution-list");
      expect(readSrc("views/runs/RunExpertDetails.tsx")).toContain('import "./RunExpertDetails.css";');
    });

    test("Rank 2c: RunView lazy-loads run-decision-actions.ts via routeModule with eager initialPlanRetryReport, synchronous reset bridges, intent-only preloads, in-flight error upgrade, and cross-run epoch fencing", async () => {
      const runView = readSrc("views/runs/RunView.tsx");
      const approvalPanel = readSrc("views/runs/RunApprovalPanel.tsx");
      const decisionActions = readSrc("views/runs/run-decision-actions.ts");
      const installConfigList = readSrc("lib/install-config-list.ts");

      expect(runView).toContain(
        'const loadRunDecisionActions = routeModule(() => import("./run-decision-actions.ts"), loadErrorCopyMessages);',
      );
      expect(runView).not.toContain("loadInstallConfigList");
      expect(runView).not.toContain('from "../../lib/install-config-list.ts"');
      expect(runView).not.toContain('from "../../lib/capsule-list.ts"');
      expect(runView).not.toContain('from "../../lib/error-copy.ts"');
      // initial-plan-retry.ts stays eager (zero runtime deps) so Retry plan renders immediately and offline.
      expect(runView).toContain('import { initialPlanRetryReport, needsInstallRetryContext } from "../../lib/initial-plan-retry.ts";');
      expect(staticRuntimeSpecifiers(readSrc("lib/initial-plan-retry.ts"))).toEqual([]);
      expect(runView).toContain("initialPlanRetryReport(r, capsuleLatest())");
      // Cache invalidation uses zero-dep reset bridges consolidated in control-api-core
      // so terminal runs never fetch run-decision-actions or install-config-list chunks.
      expect(runView).toContain('import { clearLoadedCapsuleListCache } from "../../lib/capsule-list-reset.ts";');
      expect(runView).toContain('import { clearLoadedInstallConfigListCache } from "../../lib/install-config-list-reset.ts";');
      expect(staticRuntimeSpecifiers(readSrc("lib/install-config-list-reset.ts"))).toEqual([]);
      expect(installConfigList).toContain("registerInstallConfigListCacheClear(clearInstallConfigListCache);");
      const clearCachesBlock = runView.slice(
        runView.indexOf("const clearWorkspaceProjectionCaches ="),
        runView.indexOf("createEffect(() => {\n    const r = runLatest();\n    const titleKey ="),
      );
      expect(clearCachesBlock).toContain("clearLoadedCapsuleListCache(workspaceId);");
      expect(clearCachesBlock).toContain("clearLoadedInstallConfigListCache(workspaceId);");
      expect(clearCachesBlock).not.toContain("loadRunDecisionActions");
      expect(clearCachesBlock).not.toContain("loadInstallConfigList");

      expect(runView).not.toContain('from "../account/lib/action.tsx"');
      expect(runView).toContain('from "../../lib/error-copy-core.ts"');
      expect(runView).toContain("preloadDecisionActions");
      expect(approvalPanel).toContain("onPointerEnter={props.preloadDecisionActions}");
      expect(approvalPanel).toContain("onFocus={props.preloadDecisionActions}");
      expect(approvalPanel).toContain("onTouchStart={props.preloadDecisionActions}");
      // No eager createEffect fetching run-decision-actions on cold running/failed/plan loads.
      const effectsTail = runView.slice(
        runView.indexOf("const diagnosticsChunkNeeded = createMemo("),
        runView.indexOf("return installConsole();"),
      );
      expect(effectsTail).toContain("const diagnosticsChunkNeeded = createMemo(");
      expect(effectsTail).toContain("RunDiagnosticsSection.preload");
      expect(effectsTail).not.toContain("ensureDecisionActions");

      // Behavioral verification: clearLoadedInstallConfigListCache is a safe no-op before
      // install-config-list.ts loads and clears its cache once loaded (without fetching chunks).
      const resetMod = await import("../../../dashboard/src/lib/install-config-list-reset.ts");
      const seenCleared: Array<string | undefined> = [];
      const unregisterProbe = resetMod.registerInstallConfigListCacheClear((ws) => {
        seenCleared.push(ws);
      });
      try {
        resetMod.clearLoadedInstallConfigListCache("ws_before_load");
        expect(seenCleared).toEqual(["ws_before_load"]);
      } finally {
        unregisterProbe();
      }
      const installConfigMod = await import("../../../dashboard/src/lib/install-config-list.ts");
      const realFetch = globalThis.fetch;
      const fetchedUrls: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        fetchedUrls.push(String(input));
        return Response.json({ installConfigs: [] });
      }) as typeof fetch;
      try {
        installConfigMod.clearInstallConfigListCache();
        await installConfigMod.listInstallConfigsCached("ws_a");
        await installConfigMod.listInstallConfigsCached("ws_b");
        expect(fetchedUrls).toEqual([
          "/api/v1/capsule-configs?workspaceId=ws_a",
          "/api/v1/capsule-configs?workspaceId=ws_b",
        ]);
        // Clearing ws_a via the reset bridge invalidates ws_a while preserving ws_b.
        resetMod.clearLoadedInstallConfigListCache("ws_a");
        await installConfigMod.listInstallConfigsCached("ws_b");
        expect(fetchedUrls.length).toBe(2);
        await installConfigMod.listInstallConfigsCached("ws_a");
        expect(fetchedUrls.length).toBe(3);
      } finally {
        installConfigMod.clearInstallConfigListCache();
        globalThis.fetch = realFetch;
      }

      // Blocking #1: clicking while preload is in-flight upgrades surfaceDecisionLoadError,
      // and preloadRetryActions routes through ensureDecisionActions without a duplicate load.
      expect(runView).toContain("let surfaceDecisionLoadError = false;");
      expect(runView).toContain("surfaceDecisionLoadError = true;");
      expect(runView).toContain("const shouldSurface = surfaceDecisionLoadError;");
      const preloadRetryBlock = runView.slice(
        runView.indexOf("const preloadRetryActions = () => {"),
        runView.indexOf("const diagnosticsChunkNeeded = createMemo("),
      );
      expect(preloadRetryBlock).toContain("ensureDecisionActions({ surfaceError: false })");
      expect(preloadRetryBlock).toContain("actions?.preloadRetryActions()");
      expect(preloadRetryBlock).not.toContain("loadRunDecisionActions()");

      // Blocking #2: runDecisionAction fences cross-run / session / routing transitions across await.
      const runDecisionBlock = runView.slice(
        runView.indexOf("const runDecisionAction = async"),
        runView.indexOf("const approve = {"),
      );
      expect(runDecisionBlock).toContain("const epoch = runEpoch;");
      expect(runDecisionBlock).toContain("const isCurrentSession = currentSessionCheck();");
      expect(runDecisionBlock).toContain("epoch === runEpoch && loadingDecisionAction() === key");
      expect(runDecisionBlock).toContain("epoch !== runEpoch");
      expect(runDecisionBlock).toContain("!isCurrentSession()");
      expect(runDecisionBlock).toContain("isRouting()");

      // Behavioral verification of Blocking #1 (preload -> click upgrade -> rejection surfaces error)
      // and Blocking #2 (runEpoch change mid-load aborts invoke and preserves new run's busy state).
      const transpile = (code: string) =>
        new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(code);
      const loaderSlice = runView.slice(
        runView.indexOf("  const ensureDecisionActions = (options?: {"),
        runView.indexOf("  const approve = {"),
      );
      const buildHarness = (loader: () => Promise<unknown>) => {
        let actionsValue: unknown;
        let loadError: string | null = null;
        let loadingAction: string | undefined;
        let routing = false;
        let sessionCurrent = true;
        const script = `
          let disposed = false;
          let runEpoch = 1;
          let decisionActionsPromise = undefined;
          let surfaceDecisionLoadError = false;
          const owner = undefined;
          ${loaderSlice}
          return {
            ensureDecisionActions,
            runDecisionAction,
            bumpEpoch: () => {
              runEpoch += 1;
              surfaceDecisionLoadError = false;
              setDecisionLoadError(null);
              setLoadingDecisionAction(undefined);
            },
            setRouting: (v) => { routing = v; },
            retireSession: () => { sessionCurrent = false; },
            getError: () => getLoadError(),
            getLoading: () => loadingDecisionAction(),
            setLoading: (k) => setLoadingDecisionAction(k),
          };
        `;
        return new Function(
          "decisionActions",
          "setDecisionActions",
          "setDecisionLoadError",
          "getLoadError",
          "loadingDecisionAction",
          "setLoadingDecisionAction",
          "loadRunDecisionActions",
          "currentSessionCheck",
          "chunkLoadErrorMessage",
          "t",
          "props",
          "runId",
          "runLatest",
          "run",
          "mutateRun",
          "refetchRun",
          "refetchLogs",
          "readOptions",
          "isRouting",
          "ownsApply",
          "guardRunDispatch",
          "leavingReview",
          "canApproveCurrentRun",
          "heldUninstallApp",
          "reviewState",
          "canApplyWithCost",
          "stalePlan",
          "requiresDestructiveConfirmation",
          "setNeedsConfirm",
          "setStalePlanId",
          "finishApply",
          "confirm",
          "clearWorkspaceProjectionCaches",
          "hasHandoffSearch",
          "appHandoffModule",
          "ensureAppHandoffModule",
          "appHandoff",
          "withAppHistoryOrigin",
          "navigate",
          "runWithOwner",
          transpile(script),
        )(
          () => actionsValue,
          (v: unknown) => { actionsValue = v; },
          (e: string | null) => { loadError = e; },
          () => loadError,
          () => loadingAction,
          (k: string | undefined) => { loadingAction = k; },
          loader,
          () => () => sessionCurrent,
          (cause: unknown) => (cause instanceof Error ? cause.message : undefined),
          (key: string) => key,
          { session: {} },
          () => "run_1",
          () => undefined,
          { error: undefined, loading: false },
          () => {},
          () => {},
          () => {},
          () => ({ isCurrent: () => true }),
          () => routing,
          () => true,
          () => {},
          new Error("leaving"),
          () => true,
          () => undefined,
          () => "ready",
          () => true,
          () => false,
          () => false,
          () => {},
          () => {},
          async () => {},
          async () => true,
          () => {},
          () => false,
          () => undefined,
          async () => undefined,
          () => undefined,
          (p: string) => p,
          () => {},
          (_o: unknown, fn: () => unknown) => fn(),
        );
      };

      // Case A: silent preload starts, user clicks while in-flight, chunk rejects -> error MUST surface!
      let rejectPreload!: (err: unknown) => void;
      const h1 = buildHarness(
        () => new Promise((_resolve, reject) => { rejectPreload = reject; }),
      );
      const preloadP = h1.ensureDecisionActions({ surfaceError: false });
      let invoked1 = false;
      const clickP = h1.runDecisionAction("deploy", async () => { invoked1 = true; });
      expect(h1.getLoading()).toBe("deploy");
      rejectPreload(new Error("chunk load failed"));
      await Promise.all([preloadP, clickP]);
      expect(invoked1).toBe(false);
      expect(h1.getError()).toBe("chunk load failed");
      expect(h1.getLoading()).toBeUndefined();

      // Case B: runEpoch advances mid-load -> stale invoke is aborted and new run's busy key is preserved!
      let resolveLoad!: (mod: unknown) => void;
      const h2 = buildHarness(
        () => new Promise((resolve) => { resolveLoad = resolve; }),
      );
      let invoked2 = false;
      const staleClick = h2.runDecisionAction("approve", async () => { invoked2 = true; });
      expect(h2.getLoading()).toBe("approve");
      h2.bumpEpoch();
      h2.setLoading("deploy");
      resolveLoad({ createRunDecisionActions: () => ({ ok: true }) });
      await staleClick;
      expect(invoked2).toBe(false);
      expect(h2.getLoading()).toBe("deploy");

      // All 6 mutation helpers live in run-decision-actions.ts with full friendlyError.
      expect(decisionActions).toContain('import { friendlyError } from "../../lib/error-copy.ts";');
      expect(decisionActions.match(/\bcreateAction\(/gu)?.length).toBe(6);
      expect(decisionActions.match(/\}, \{ friendlyError \}\);/gu)?.length).toBe(6);
    });
  });

  describe("Wave 16C — Shell Lazy UserMenuPopover (Rank 3) & Forced-Colors / Focus (C9Y-04/05/06/09)", () => {
    test("Rank 3: UserMenu lazy-loads UserMenuPopover via routeModule, preloads on online intent, wraps in ErrorBoundary + Suspense, and splits UserMenuPopover.css", () => {
      const userMenu = readSrc("views/account/components/auth/UserMenu.tsx");
      const popover = readSrc("views/account/components/auth/UserMenuPopover.tsx");
      const popoverCss = readSrc("views/account/components/auth/UserMenuPopover.css");
      const shellCss = readSrc("styles/shell.css");

      expect(userMenu).toContain('routeModule(() => import("./UserMenuPopover.tsx"))');
      expect(userMenu).toContain("onPointerEnter={preloadPopover}");
      expect(userMenu).toContain("onFocus={preloadPopover}");
      expect(userMenu).toContain("onTouchStart={preloadPopover}");
      expect(userMenu).toContain("navigator.onLine === false");
      expect(userMenu).toContain("<ErrorBoundary");
      expect(userMenu).toContain("<Suspense");
      expect(userMenu).toContain("triggerRef?.focus()");
      expect(userMenu).toContain("onClose={() => closeMenu(true)}");
      expect(userMenu).not.toContain("HelpCircle");
      expect(userMenu).not.toContain("LogOut");
      expect(userMenu).not.toContain("Bell");
      expect(userMenu).not.toContain("UserCircle2");
      expect(userMenu).not.toContain("notifications.ts");
      expect(userMenu).not.toContain("session.ts");

      expect(popover).toContain('import "./UserMenuPopover.css";');
      expect(popover).toContain("peekSession");
      expect(popover).not.toContain("readSession");
      expect(popover).toContain("onSessionChange");
      expect(popover).toContain("HelpCircle");
      expect(popover).toContain("LogOut");
      expect(popoverCss).toContain(".user-menu-pop {");
      expect(popoverCss).toContain(".user-menu-item {");
      expect(popoverCss).toContain(".user-menu-lang {");
      expect(shellCss).not.toContain(".user-menu-pop {");
      expect(shellCss).not.toContain(".user-menu-item {");
      expect(shellCss).toContain(".topbar-user {");
      expect(shellCss).toContain(".user-menu-count {");
      expect(shellCss).toContain(".user-menu-fallback {");
    });

    test("Rank 3: peekSession reads cached session side-effect-free without triggering fetch even past CACHE_TTL_MS", async () => {
      const { clearSession, peekSession, refreshSession } = await import(
        "../../../dashboard/src/views/account/lib/session.ts"
      );
      const realFetch = globalThis.fetch;
      const realNow = Date.now;
      let now = 1_700_000_000_000;
      const reads: string[] = [];

      Date.now = () => now;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input);
        if (init?.method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        reads.push(path);
        if (path === "/api/v1/dashboard/bootstrap?includeWorkspaces=false") {
          return Response.json({
            session: {
              subject: "usr_peek",
              displayName: "Ada",
              email: "ada@example.test",
              expiresAt: now + 60_000,
            },
          });
        }
        throw new Error(`unexpected fetch: ${path}`);
      }) as typeof fetch;

      try {
        clearSession();
        reads.length = 0;

        // Uninitialized cache: returns null without firing fetch.
        expect(peekSession()).toBeNull();
        expect(reads).toEqual([]);

        // Populated cache: returns session; still fires no fetch when stale past 30s CACHE_TTL_MS.
        await refreshSession();
        expect(reads).toEqual(["/api/v1/dashboard/bootstrap?includeWorkspaces=false"]);
        expect(peekSession()).toMatchObject({
          subject: "usr_peek",
          displayName: "Ada",
          email: "ada@example.test",
        });

        now += 31_000;
        expect(peekSession()).toMatchObject({
          subject: "usr_peek",
          displayName: "Ada",
          email: "ada@example.test",
        });
        expect(reads).toEqual(["/api/v1/dashboard/bootstrap?includeWorkspaces=false"]);

        // Expired session returns null without firing fetch.
        now += 30_000;
        expect(peekSession()).toBeNull();
        expect(reads).toEqual(["/api/v1/dashboard/bootstrap?includeWorkspaces=false"]);
      } finally {
        clearSession();
        Date.now = realNow;
        globalThis.fetch = realFetch;
      }
    });

    test("C9Y-04, C9Y-05 base, C9Y-06, C9Y-09: forced-colors active indicators, badge dot, divider, count border, and unclipped mobile-tab focus ring", () => {
      const shellCss = readSrc("styles/shell.css");
      const popoverCss = readSrc("views/account/components/auth/UserMenuPopover.css");
      const signInCss = readSrc("styles/sign-in.css");
      const componentsAppCss = readSrc("styles/components-app.css");

      // C9Y-09: count badge border & forced-colors-safe divider.
      expect(shellCss).toMatch(/\.user-menu-count\s*\{[^}]*border:\s*1px solid transparent;/u);
      expect(popoverCss).toMatch(
        /\.user-menu-divider\s*\{[^}]*height:\s*0;[^}]*border-top:\s*1px solid var\(--tg-line\);[^}]*background:\s*none;/u,
      );

      // C9Y-06: mobile-tab focus ring inset so viewport edges never clip it.
      expect(shellCss).toMatch(
        /\.mobile-tab:focus-visible\s*\{[^}]*outline-offset:\s*-3px;[^}]*border-radius:\s*var\(--tg-r-sm\);/u,
      );

      // C9Y-04: forced-colors active indicators in shell (single deduped block), UserMenuPopover, and sign-in.
      expect(shellCss.match(/@media \(forced-colors:\s*active\)/gu)?.length).toBe(1);
      expect(shellCss).toMatch(
        /@media \(forced-colors:\s*active\)\s*\{[\s\S]*\.sidebar-link\[aria-current="page"\]\s*\{[^}]*border-bottom:\s*3px solid Highlight;/u,
      );
      expect(shellCss).toMatch(
        /@media \(forced-colors:\s*active\)\s*\{[\s\S]*\.mobile-tab\[aria-current="page"\]\s*\{[^}]*border-top:\s*3px solid Highlight;/u,
      );
      expect(popoverCss).toMatch(
        /@media \(forced-colors:\s*active\)\s*\{[\s\S]*\.user-menu-lang-btn\.active\s*\{[^}]*background:\s*Highlight;[^}]*color:\s*HighlightText;[^}]*forced-color-adjust:\s*none;/u,
      );
      expect(signInCss).toMatch(
        /@media \(forced-colors:\s*active\)\s*\{[\s\S]*\.auth-theme-btn\.active\s*\{[^}]*background:\s*Highlight;[^}]*color:\s*HighlightText;[^}]*forced-color-adjust:\s*none;/u,
      );

      // C9Y-05 base: forced-colors visible badge dot and preserved padding.
      expect(componentsAppCss).toMatch(
        /@media \(forced-colors:\s*active\)\s*\{[\s\S]*\.tg-badge:not\(\.tg-badge-muted\)::before\s*\{[^}]*border:\s*3\.5px solid CanvasText;/u,
      );
      expect(componentsAppCss).toMatch(
        /@media \(forced-colors:\s*active\)\s*\{[\s\S]*\.tg-badge:not\(\.tg-badge-muted\)\s*\{[^}]*padding-inline:/u,
      );
    });
  });

  describe("Wave 16C — Hosted /sign-in Lazy StandaloneSignInMethods & NotFoundView Slimming (Rank 7a)", () => {
    test("SignInView keeps Hosted OIDC eager and isolates standalone OAuth/Passkey/PasswordSignIn behind lazy StandaloneSignInMethods", () => {
      const signInView = readSrc("views/auth/SignInView.tsx");
      const standalone = readSrc("views/auth/StandaloneSignInMethods.tsx");

      expect(signInView).toContain("const StandaloneSignInMethods = lazy(");
      expect(signInView).toContain('routeModule(() => import("./StandaloneSignInMethods.tsx"))');
      expect(signInView).toContain("<Show when={sharedAuth()}>");
      expect(signInView).toContain("<Show when={providersLoaded() && !sharedAuth() && hasStandaloneMethods()}>");
      expect(signInView).not.toContain("ArrowRight");
      expect(signInView).not.toContain("KeyRound");
      expect(signInView).not.toContain("PasswordSignInLoadError");
      expect(signInView).not.toContain("passkey-sign-in.ts");
      expect(signInView).not.toContain("PasswordSignIn.tsx");
      expect(signInView).not.toContain("../account/lib/auth.ts");
      expect(signInView).not.toContain("../account/lib/session.ts");

      expect(standalone).toContain("ArrowRight");
      expect(standalone).toContain("KeyRound");
      expect(standalone).toContain("function PasswordSignInLoadError(");
    });

    test("NotFoundView uses native <A class='tg-btn tg-btn-primary'> and inline SVG compass with zero controls/lucide/safe-link imports", () => {
      const notFound = readSrc("views/NotFoundView.tsx");
      const runtimeImports = staticRuntimeSpecifiers(notFound);

      expect(notFound).toContain('<A class="tg-btn tg-btn-primary" href="/">');
      expect(notFound).toContain("<svg");
      expect(notFound).toContain('aria-hidden="true"');
      expect(runtimeImports.some((s) => s.includes("components/ui"))).toBe(false);
      expect(runtimeImports.some((s) => s.includes("lucide-solid"))).toBe(false);
      expect(runtimeImports.some((s) => s.includes("safe-link"))).toBe(false);
    });
  });

  describe("Wave 16C — startup.css Safe Trim & Micro-Chunk Consolidation (Rank 8)", () => {
    test("dead CSS rules are removed and route-specific startup CSS moves to sign-in, shell, and components-app", () => {
      const authPanelCss = readSrc("styles/auth-panel.css");
      const baseCss = readSrc("styles/base.css");
      const signInCss = readSrc("styles/sign-in.css");
      const shellCss = readSrc("styles/shell.css");
      const componentsAppCss = readSrc("styles/components-app.css");

      // Dead rules removed.
      expect(authPanelCss).not.toContain(".sign-in-preview-note");
      expect(baseCss).not.toContain(".grad-text");

      // Moved rules.
      expect(authPanelCss).not.toContain(".auth-flow {");
      expect(authPanelCss).not.toContain(".sign-in-btn {");
      expect(signInCss).toContain(".auth-flow {");
      expect(signInCss).toContain(".sign-in-btn {");

      expect(authPanelCss).not.toContain(".auth-loading {");
      expect(baseCss).not.toContain(".skip-link {");
      expect(shellCss).toContain(".auth-loading {");
      expect(shellCss).toContain(".skip-link {");

      expect(baseCss).not.toContain("@keyframes tg-skel");
      expect(componentsAppCss).toContain("@keyframes tg-skel");
    });

    test("vite.config.ts consolidates micro-chunks cleanly without coupling /sign-in or /install to shell-tools or control-api-core, and isolates error-copy", () => {
      const viteConfig = readFileSync(viteConfigPath, "utf8");
      const chunkGroup = (name: string): string => {
        const match = viteConfig.match(new RegExp(`name:\\s*"${name}"[^}]*\\}`, "u"));
        expect(match, `chunk group ${name} must exist`).not.toBeNull();
        return match![0];
      };

      // ime, app-handoff-constants, and api-surface co-located in startup
      // (NOT shell-tools or control-api-core, so public /sign-in & /install never pull signed-in chunks).
      const startupChunk = chunkGroup("startup");
      expect(startupChunk).toContain("ime");
      expect(startupChunk).toContain("app-handoff-constants");
      expect(startupChunk).not.toContain("api-surface");
      const sessionChunk = chunkGroup("session");
      expect(sessionChunk).toContain("api-surface");
      const shellToolsChunk = chunkGroup("shell-tools");
      expect(shellToolsChunk).not.toContain("ime");
      expect(shellToolsChunk).not.toContain("app-handoff-constants");
      expect(shellToolsChunk).not.toContain("api-surface");

      // capsule-list-reset, install-config-list-reset, app-history-reset, and safe-app-icon
      // co-located in control-api-core (keeping api-surface out of control-api-core and
      // safe-app-icon out of app-identity).
      const controlApiCoreChunk = chunkGroup("control-api-core");
      expect(controlApiCoreChunk).toContain("capsule-list-reset");
      expect(controlApiCoreChunk).toContain("install-config-list-reset");
      expect(controlApiCoreChunk).toContain("app-history-reset");
      expect(controlApiCoreChunk).toContain("safe-app-icon");
      expect(controlApiCoreChunk).not.toContain("api-surface");

      // error-copy isolated; state-version-readiness side-effect free; app-identity stays free of safe-app-icon.
      const appIdentityChunk = chunkGroup("app-identity");
      expect(appIdentityChunk).not.toContain("safe-app-icon");
      expect(viteConfig).toContain('name: "error-copy"');
      expect(viteConfig).toContain("state-version-readiness");

      // Safety invariant: startup recovery / boundary modules are NEVER lazy-loaded.
      const indexSource = readSrc("index.tsx");
      expect(indexSource).not.toMatch(/import\([^)]*chunk-reload\.ts/u);
      expect(indexSource).not.toMatch(/import\([^)]*ErrorBoundary\.tsx/u);
      expect(indexSource).not.toMatch(/import\([^)]*StartupStatus\.tsx/u);
      expect(indexSource).not.toMatch(/import\([^)]*RouteErrorBoundary\.tsx/u);
    });
  });
}
