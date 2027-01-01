/**
 * Cycle 7 Wave 13A hardening regression tests — Flows, Focus, Polling, Race & A11y.
 *
 * Verifies both client-mode Solid reactivity (scoped abort signals, hidden-tab
 * SSE pause/reopen, abortable boundedRead sleep, localized opaque errors) and
 * structural contracts across all 8 Wave 13A hardening groups.
 */
import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

if (Bun.env.TAKOSUMI_WAVE13A_CLIENT !== "1") {
  const srcRoot = resolve(import.meta.dir, "../../../../../dashboard/src");
  const read = (rel: string) => readFileSync(resolve(srcRoot, rel), "utf8");

  describe("Cycle 7 Wave 13A — Flows, Focus, Polling, Race & A11y Hardening", () => {
    test("client-mode Solid reactive behaviors (createScopedAbortSignal, observeRun visibility/SSE, abortable sleep, opaque errors, history refreshRetrying, backgroundRetrying)", async () => {
      const child = Bun.spawn(
        [process.execPath, "test", "--conditions=browser", import.meta.path],
        {
          env: { ...process.env, TAKOSUMI_WAVE13A_CLIENT: "1" },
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

    test("Group 1: AppSharingSection confirms before busy, uses scoped busyAction, restores focus, wires lifetime.signal, and guards IME", () => {
      const src = read("views/app/AppSharingSection.tsx");

      // confirmChange runs BEFORE setBusyAction inside the shared action() helper.
      const actionStart = src.indexOf("const action = async (");
      expect(actionStart).toBeGreaterThan(0);
      const actionBody = src.slice(actionStart, actionStart + 1200);
      const confirmIdx = actionBody.indexOf("confirmChange(");
      const busyIdx = actionBody.indexOf("setBusyAction(key)");
      expect(confirmIdx).toBeGreaterThan(0);
      expect(busyIdx).toBeGreaterThan(confirmIdx);

      // Scoped busyAction replaces native self-disable.
      expect(src).toContain("type SharingBusyAction =");
      expect(src).toContain('busy={busyAction() === "invite"}');
      expect(src).toContain("disabled={isSiblingBusy(");
      expect(src).not.toContain("disabled={busy()}");

      // Destructive focus restoration helper targets next row / select / #sharing-title.
      expect(src).toContain("const restoreFocusIfLost =");
      expect(src).toContain('#sharing [data-sharing-remove]');
      expect(src).toContain('#sharing select[name="transfer-recipient"]');
      expect(src).toContain('document.getElementById("sharing-title")');

      // All 3 Retry buttons carry type="button" and busy.
      expect(src).toContain('type="button" variant="secondary" busy={sharing.loading}');
      expect(src).toContain('type="button" variant="secondary" onClick={() => retry()()} busy={props.connectionsLoading}');
      expect(src).toContain('type="button" variant="secondary" busy={transfers.loading}');
      expect(src.match(/type="button"/gu)?.length).toBeGreaterThanOrEqual(7);

      // lifetime.signal wired for initial/manual reads.
      expect(src).toContain("typeof refetching === \"object\" ? refetching : { signal: lifetime.signal }");
      expect(src).toContain("const signal = requestScope?.signal ?? lifetime.signal;");

      // IME Enter guard on invite & transfer forms.
      expect(src).toContain("const guardImeSubmit =");
      expect(src).toContain("isImeComposing(event)");
      expect(src.match(/onKeyDown=\{guardImeSubmit\}/gu)?.length).toBe(2);

      // Non-empty members list guard & persistent polite live region.
      expect(src).toContain("<Show when={group().members.length > 0}>");
      expect(src).toContain('<p role="status" aria-live="polite" class={notice() ? undefined : "sr-only"}>');
    });

    test("Group 2: AppHistorySection removes Show-more self-disable, restores focus when exhausted, keeps Retry mounted, and updates timestamps reactively", () => {
      const src = read("views/app/AppHistorySection.tsx");

      expect(src).not.toContain("disabled={props.moreBusy}");
      expect(src).toContain("busy={props.moreBusy}");
      expect(src).toContain('document.getElementById("history-title")');
      expect(src).toContain("const parsedTimestamp = () => Date.parse(event.at);");
      expect(src).toContain("clock().format(timestamp)");
      expect(src).toContain("busy={props.loading || refreshRetrying()}");
      expect(src).toContain("<Show when={!props.loading || showErrorRow()} fallback={<Skeleton");
    });

    test("Group 3: AppSettingsSection avoids focus eviction on submit, keeps Retry mounted, and restores focus on connect/Escape/remove-var", () => {
      const src = read("views/app/AppSettingsSection.tsx");

      expect(src).toContain("disabled={(props.reviewBusy && !props.starting)");
      expect(src).not.toContain("disabled={Boolean(props.reviewBusy || props.starting)}");
      expect(src).toContain('aria-busy={props.starting ? "true" : undefined}');
      expect(src).toContain("if (composingVariables().size > 0 || props.starting) return;");
      expect(src).toContain("const focusConnectionRow =");
      expect(src).toContain("const isRemoval = otherIndex >= 0;");
      expect(src).toContain('document.getElementById("settings-title")');
      expect(src).toContain('event.key === "Escape" && !event.defaultPrevented && !isImeComposing(event)');
      expect(src).toContain("const [retryingReads, setRetryingReads] = createSignal(false);");
      expect(src).toContain("const [retryingUnconfirmed, setRetryingUnconfirmed] = createSignal(false);");
    });

    test("Group 4: AppUninstallFlow imports app-page-panes.css once and renders Retry inside Logs on logs.error", () => {
      const src = read("views/app/AppUninstallFlow.tsx");

      expect(src.match(/import "\.\/app-page-panes\.css";/gu)).toHaveLength(1);
      expect(src).toContain("busy={logs.loading}");
      expect(src).toContain("onClick={() => void refetchLogs()}");
    });

    test("Group 5: Runs view/observation/API harden deadlines, mutual exclusion, focus, heading levels, and RunGroup retirement", () => {
      const api = read("lib/control-api-runs-read.ts") + "\n" + read("lib/control-api-runs-manage.ts");
      const obs = read("views/runs/run-observation.ts");
      const diag = read("views/runs/RunDiagnosticsSection.tsx");
      const expert = read("views/runs/RunExpertDetails.tsx");
      const runView = read("views/runs/RunView.tsx");
      const approvalPanel = read("views/runs/RunApprovalPanel.tsx");
      const runGroup = read("views/runs/RunGroupView.tsx");

      // API deadlines & signal support.
      expect(api).toMatch(/Pick<\s*RequestOpts,\s*"signal" \| "cache" \| "isCurrent" \| "reuseRecentSharedAuthProbe"\s*>/u);
      expect(api).toContain('withControlDeadline("Run logs read", options');
      expect(api).toContain('withControlDeadline("Run group read", options');

      // Observation: visibility gates SSE, !run.loading on return, scoped AbortSignal export.
      expect(obs).toContain("export function createScopedAbortSignal");
      expect(obs).toContain("if (!returned || !current || run.loading) return;");
      expect(obs).toContain("if (!pageVisible()) return undefined;");
      expect(obs).toContain("onSseActive?: (active: boolean) => void;");

      // The user controls technical details. New log rows, polling and failure
      // transitions cannot reopen a panel the user already closed.
      expect(diag).toContain('<details class="wb-disclosure">');
      expect(diag).not.toContain(".open = true");
      expect(runView).toContain("setDiagnosticsOpen(event.currentTarget.open)");
      expect(runView).not.toContain("setDiagnosticsOpen(true)");
      expect(diag).not.toContain('open={props.runStatus === "running" || props.runStatus === "failed"}');

      // RunExpertDetails heading level h2 (no h1 -> h4 skip).
      expect(expert).not.toContain("<h4>");
      expect(expert).toContain('<h2');

      // RunView & RunApprovalPanel hardening invariants.
      for (const source of [runView, approvalPanel]) {
        expect(source).not.toContain("disabled={deploy.busy() || !canApplyWithCost()}");
        expect(source).not.toContain("disabled={deploy.busy() || checkingApply() || recheckApply.busy()}");
        expect(source).not.toContain("disabled={props.deploy.busy() || !props.canApplyWithCost()}");
        expect(source).not.toContain("disabled={props.deploy.busy() || props.checkingApply() || props.recheckApply.busy()}");
      }
      expect(approvalPanel).toContain("busy={props.checkingApply() || props.recheckApply.busy()}");
      expect(approvalPanel).toContain("disabled={props.cancel.busy()}");
      expect(approvalPanel).toContain("disabled={props.approve.busy()}");
      expect(approvalPanel).toContain("disabled={props.retryPlan.busy()}");
      expect(approvalPanel).toContain("disabled={props.restartFailedInitialPlan.busy()}");
      expect(runView).toContain("Boolean(r.capsuleId) &&");
      expect(runView).toContain("settledOrUndefined(capsule)");
      expect(runView).not.toContain("untrack(() => latestOrUndefined(capsule))");
      expect(runView).toContain("busy={run.loading}");
      expect(runView).toContain("busy={reloadingLaunchSurfaces()}");
      expect(runView).toContain("busy={Boolean(retryingSummary())}");
      expect(approvalPanel).toContain("busy={props.costLoading()}");
      expect(runView).toContain("busy={providerConnectionsForRun.loading}");
      expect(runView).toContain('createSignal<"idle" | "copied" | "failed">("idle")');
      expect(runView).toContain('if (!current || current.status !== "running" || !pageVisible() || !sseActive()) return;');
      expect(runView).toContain("MAX_LIVE_LOGS_POLL_FAILURES");

      // RunGroupView hardening invariants.
      expect(runGroup).toContain("currentSessionCheck()");
      expect(runGroup).toContain("signal: controller.signal");
      expect(runGroup).toContain("MAX_RUN_GROUP_ERROR_POLLS");
      expect(runGroup).toContain("navigator.onLine === false");
      expect(runGroup.indexOf('<p class="sr-only" role="status" aria-live="polite">')).toBeLessThan(
        runGroup.indexOf("\n      <Switch>"),
      );
      expect(runGroup).toContain("when={readRetired()}");
      expect(runGroup).toContain('readDenied() ? "run.accessDeniedTitle" : "run.notFoundTitle"');
    });

    test("Group 6 & 7: Notifications and UserMenu harden opaque errors, announcements, focus, and signing-out guards", () => {
      const notifLib = read("lib/notifications.ts");
      const notifView = read("views/notifications/NotificationsView.tsx");
      const userMenu = read("views/account/components/auth/UserMenu.tsx");
      const userMenuPopover = read("views/account/components/auth/UserMenuPopover.tsx");

      expect(notifLib).toContain('"notification_projection_unavailable"');
      expect(notifView).toContain("<Show when={acknowledgedNotice() && failureCount() === 0}>");
      expect(notifView).toContain("!button.isConnected");
      expect(notifView).toContain('document.getElementById("main")?.focus()');

      expect(userMenuPopover).not.toContain("disabled={props.signingOut}");
      expect(userMenuPopover).toContain('aria-disabled={props.signingOut ? "true" : undefined}');
      expect(userMenuPopover).toContain('aria-busy={props.signingOut ? "true" : undefined}');
      expect(userMenu).toContain("e.preventDefault();");
      expect(userMenu).toContain("e.stopPropagation();");
      expect(userMenu).toContain("if (signingOut()) return;");
      expect(userMenuPopover).toContain('location.pathname === "/account" ||');
      expect(userMenuPopover).toContain('location.pathname.startsWith("/account/")');
      expect(userMenuPopover).toMatch(
        /props\.closeMenu\(\s*location\.pathname === "\/notifications" \|\| opensNewTab\(event\),?\s*\)/u,
      );
      expect(userMenuPopover).toMatch(
        /props\.closeMenu\(\s*location\.pathname === "\/account" \|\| opensNewTab\(event\),?\s*\)/u,
      );
      expect(userMenuPopover).toContain("props.closeMenu(true)");
      expect(userMenuPopover).toContain('if (localeLoadState() === "loading") return;');
    });

    test("Group 8: InstallExecution, InstallSheet, InstallAttemptRunner, use-install-attempt, and GitInstallPage harden polling, mutual exclusion, focus, and IME", () => {
      const exec = read("views/new/InstallExecution.tsx");
      const sheet = read("views/new/InstallSheet.tsx");
      const runner = read("views/new/InstallAttemptRunner.tsx");
      const attempt = read("views/new/use-install-attempt.ts");
      const gitPage = read("views/new/GitInstallPage.tsx");

      // InstallExecution.
      expect(exec).toContain("function sleepWithSignal(");
      expect(exec).toContain("function waitForVisible(");
      expect(exec).toContain("!isDocumentVisible()");
      expect(exec).toContain("MAX_CONSECUTIVE_POLL_FAILURES");
      expect(exec).toContain("if (discarding() || applying() || restarting() || approving()) return;");
      expect(exec).toContain("disabled={applying() || restarting() || approving()}");
      expect(exec).toContain("runFailureHint(current().errorCode, logLatest()?.logs.diagnostics)");
      expect(exec).toContain("<Show when={logs.error && !logLatest()}>");
      expect(exec).toContain("<Show when={logs.error && logLatest()}>");
      expect(exec).toContain("busy={logs.loading}");
      expect(exec).toContain("busy={readiness.loading}");

      // InstallSheet (including critical single-Close contract).
      expect(sheet).toContain('props.attempt.mutating() !== "continue"');
      expect(sheet).toContain("busy={attempt().settingsChoicesLoading()}");
      expect(sheet).toContain("busy={props.attempt.backgroundRetrying()}");
      expect(sheet).toContain('busy={applyingProposedName() || props.attempt.mutating() === "answer"}');
      expect(sheet).toContain('disabled={busy() && props.attempt.mutating() !== "answer" && !applyingProposedName()}');
      expect(sheet).toContain('busy={props.attempt.mutating() === "replan"}');
      expect(sheet).not.toContain("onCancel=");

      // InstallAttemptRunner & use-install-attempt.
      expect(runner).toContain("busy={reloadingCompletionScreen()}");
      expect(runner.match(/<span class="iv-complete-reading" role="status">/gu)).toHaveLength(1);
      expect(runner.match(/<span class="iv-complete-reading" role="status">\s*<Spinner size=\{18\} decorative \/>/gu)).toHaveLength(1);
      expect(runner.match(/fallback=\{completionWait\(\)\}/gu)).toHaveLength(2);
      expect(runner).not.toContain('class="iv-complete-reading-text" aria-hidden');
      expect(runner).toContain('t("common.details")');
      expect(attempt).toContain('"discard_response_unconfirmed"');
      expect(attempt).toContain("backgroundRetrying,");

      // GitInstallPage IME Enter guard.
      expect(gitPage).toContain("isImeComposing(event)");
    });
  });
} else {
  const dashboardDir = resolve(import.meta.dir, "../../../../../dashboard");
  const { batch, createEffect, createMemo, createRoot, createSignal, on, onCleanup, untrack } = await import(
    resolve(dashboardDir, "node_modules/solid-js/dist/solid.js")
  );
  const { createStore, reconcile } = await import(
    resolve(dashboardDir, "node_modules/solid-js/store/dist/store.js")
  );
  const apiPath = resolve(dashboardDir, "src/lib/control-api.ts");
  const realApi = await import(apiPath);
  let getGitInstallPlanImpl:
    | ((...args: Parameters<typeof realApi.getGitInstallPlan>) => ReturnType<typeof realApi.getGitInstallPlan>)
    | undefined;
  mock.module(apiPath, () => ({
    ...realApi,
    getGitInstallPlan: (...args: Parameters<typeof realApi.getGitInstallPlan>) => {
      if (!getGitInstallPlanImpl) throw new Error("unexpected getGitInstallPlan call");
      return getGitInstallPlanImpl(...args);
    },
    appOwnershipAvailable: async () => false,
    legacyInstallWorkspaceId: async (workspaceId?: string) => workspaceId,
  }));
  const { appRunHistory } = await import(
    "../../../../../dashboard/src/lib/app-page-details.ts"
  );
  const { createScopedAbortSignal, observeRun } = await import(
    "../../../../../dashboard/src/views/runs/run-observation.ts"
  );
  const { ControlApiError } = await import(
    "../../../../../dashboard/src/lib/control-api-core.ts"
  );
  const { SharedAuthSessionPreflightError } = await import(
    "../../../../../dashboard/src/lib/shared-auth-session-preflight.ts"
  );
  const { friendlyError, fetchFailedMessage } = await import(
    "../../../../../dashboard/src/lib/error-copy.ts"
  );
  const { setCurrentWorkspaceId } = await import(
    "../../../../../dashboard/src/lib/workspace-state.ts"
  );
  const { installErrorMessage, useInstallAttempt } = await import(
    "../../../../../dashboard/src/views/new/use-install-attempt.ts"
  );
  const { locale, setLocale, t } = await import(
    "../../../../../dashboard/src/i18n/index.ts"
  );
  setCurrentWorkspaceId("ws_alpha");
  const execSrc = readFileSync(
    resolve(import.meta.dir, "../../../../../dashboard/src/views/new/InstallExecution.tsx"),
    "utf8",
  );
  const boundedReadSlice =
    execSrc.slice(
      execSrc.indexOf("function isAbortError("),
      execSrc.indexOf("const defaultReadinessReaders"),
    ) +
    "\n" +
    execSrc
      .slice(
        execSrc.indexOf("export async function boundedRead<T>("),
        execSrc.indexOf("/** Read post-apply lifecycle evidence"),
      )
      .replace(/export\s+/gu, "");
  const boundedRead = new Function(
    "READINESS_READ_ATTEMPTS",
    "READINESS_RETRY_DELAY_MS",
    "ControlApiError",
    "SharedAuthSessionPreflightError",
    new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(
      `${boundedReadSlice}\nreturn boundedRead;`,
    ),
  )(3, 1_000, ControlApiError, SharedAuthSessionPreflightError) as <T>(
    read: () => Promise<T>,
    options?: { attempts?: number; delayMs?: number; signal?: AbortSignal },
  ) => Promise<T>;

  test("createScopedAbortSignal aborts signals on scope change, disposal, and stale scope queries", () => {
    // A Run can close during its very first pending request, before a
    // suspended page has flushed user effects.
    const early = createRoot((dispose) => {
      const first = { id: "pending" };
      const signalFor = createScopedAbortSignal(() => first);
      const signal = signalFor(first);
      expect(signal.aborted).toBe(false);
      expect(signalFor(first)).toBe(signal);
      dispose();
      return signal;
    });
    expect(early.aborted).toBe(true);

    const res = createRoot((dispose) => {
      const [scope, setScope] = createSignal<{ readonly id: string }>({ id: "run_1" });
      const signalFor = createScopedAbortSignal(scope);
      return { scope, setScope, signalFor, dispose };
    });

    try {
      const s1 = res.scope();
      const sig1 = res.signalFor(s1);
      expect(sig1.aborted).toBe(false);

      const s2 = { id: "run_2" };
      res.setScope(s2);
      expect(sig1.aborted).toBe(true);
      expect(res.signalFor(s1).aborted).toBe(true);

      const sig2 = res.signalFor(s2);
      expect(sig2.aborted).toBe(false);

      res.dispose();
      expect(sig2.aborted).toBe(true);
    } finally {
      res.dispose();
    }
  });

  test("observeRun reports onSseActive, pauses SSE while hidden, and skips visibility refetch while run.loading", () => {
    class MockEventSource extends EventTarget {
      onopen?: () => void;
      onerror?: () => void;
      onmessage?: (event: { data: string }) => void;
      closes = 0;
      constructor(readonly url: string) {
        super();
        opened.push(this);
      }
      close() {
        this.closes += 1;
      }
    }
    const opened: MockEventSource[] = [];
    const origES = globalThis.EventSource;
    const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const fakeDoc = Object.assign(new EventTarget(), { visibilityState: "visible" });
    globalThis.EventSource = MockEventSource as unknown as typeof EventSource;
    Object.defineProperty(globalThis, "document", { configurable: true, value: fakeDoc });

    try {
      const sseStates: boolean[] = [];
      const calls: string[] = [];
      const res = createRoot((dispose) => {
        const [scope] = createSignal({ id: "run_live" });
        const [loading, setLoading] = createSignal(false);

        observeRun({
          readScope: scope,
          readOptions: () => ({ isCurrent: () => true }),
          run: {
            get error() { return undefined; },
            get loading() { return loading(); },
          },
          runLatest: () => ({
            id: "run_live",
            status: "running",
            type: "apply",
            workspaceId: "ws_1",
            createdBy: "u_1",
            createdAt: "2026-12-16T00:00:00Z",
          }),
          mutateRun: () => {},
          refetchRun: () => { calls.push("run"); },
          refetchLogs: () => { calls.push("logs"); },
          onSseActive: (active) => { sseStates.push(active); },
        });

        return { setLoading, dispose };
      });

      try {
        expect(opened).toHaveLength(1);
        opened[0]!.onopen?.();
        expect(sseStates.at(-1)).toBe(true);

        // Hide tab -> closes SSE and flips onSseActive(false).
        fakeDoc.visibilityState = "hidden";
        fakeDoc.dispatchEvent(new Event("visibilitychange"));
        expect(opened[0]!.closes).toBe(1);
        expect(sseStates.at(-1)).toBe(false);

        // Return while run.loading === true -> reopens SSE, skips duplicate refetch.
        res.setLoading(true);
        fakeDoc.visibilityState = "visible";
        fakeDoc.dispatchEvent(new Event("visibilitychange"));
        expect(opened).toHaveLength(2);
        expect(calls).toEqual([]);

        res.dispose();
        expect(opened[1]!.closes).toBe(1);
      } finally {
        res.dispose();
      }
    } finally {
      globalThis.EventSource = origES;
      if (origDoc) Object.defineProperty(globalThis, "document", origDoc);
      else Reflect.deleteProperty(globalThis, "document");
    }
  });

  test("boundedRead clears pending sleep timeout immediately when AbortSignal aborts", async () => {
    const controller = new AbortController();
    let attempts = 0;
    const started = Date.now();
    const pending = boundedRead(
      async () => {
        attempts += 1;
        throw new Error("transient");
      },
      { attempts: 3, delayMs: 30_000, signal: controller.signal },
    );

    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(attempts).toBe(1);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test("opaque 502 fallback ControlApiErrors localize cleanly in JA without leaking raw English strings", () => {
    const prev = locale();
    try {
      setLocale("ja");
      const notifErr = new ControlApiError(
        502,
        "notification_projection_unavailable",
        "Dashboard notification projection is unavailable",
        undefined,
        true,
      );
      expect(friendlyError(notifErr, t).message).not.toContain("Dashboard notification projection");
      expect(fetchFailedMessage(notifErr, t)).not.toContain("Dashboard notification projection");

      const discardErr = new ControlApiError(
        502,
        "discard_response_unconfirmed",
        "Discard response did not confirm the saved attempt",
        undefined,
        true,
      );
      expect(installErrorMessage(discardErr)).not.toContain("Discard response did not confirm");
    } finally {
      setLocale(prev);
    }
  });

  test("AppHistorySection reloadHistory keeps refreshRetrying and showErrorRow true across synchronous refreshFailed clear, then resets on failure or new runs", async () => {
    const historySrc = readFileSync(
      resolve(dashboardDir, "src/views/app/AppHistorySection.tsx"),
      "utf8",
    );
    const start = historySrc.indexOf("  let disposed = false;");
    const end = historySrc.indexOf("\n  // Several operations often share a relative date");
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const controllerCode = new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(
      `${historySrc.slice(start, end)}\nreturn { refreshRetrying, reloadHistory, showErrorRow };`,
    );
    const buildHistoryController = new Function(
      "props",
      "batch",
      "createEffect",
      "createMemo",
      "createSignal",
      "on",
      "onCleanup",
      "untrack",
      "createStore",
      "reconcile",
      "appRunHistory",
      controllerCode,
    );

    const makeRun = (id: string) => ({
      id,
      status: "succeeded",
      type: "apply",
      workspaceId: "ws_alpha",
      createdBy: "sub_me",
      createdAt: "2026-12-16T00:00:00Z",
    });

    const runsA = [makeRun("run_1")];
    const runsB = [makeRun("run_2"), makeRun("run_1")];
    let reloadCalls = 0;

    const harness = createRoot((dispose) => {
      const [runs, setRuns] = createSignal(runsA);
      const [loading, setLoading] = createSignal(false);
      const [failed, setFailed] = createSignal(false);
      const [refreshFailed, setRefreshFailed] = createSignal(true);
      const [hasMore] = createSignal(false);
      const [moreBusy] = createSignal(false);

      const props = {
        get runs() { return runs(); },
        stateVersions: [],
        snapshots: [],
        get loading() { return loading(); },
        get failed() { return failed(); },
        get refreshFailed() { return refreshFailed(); },
        onReload: () => {
          reloadCalls += 1;
          // Simulates parent retryHistory() clearing refreshFailed synchronously while
          // loading stays false because previously authorized rows remain visible.
          setRefreshFailed(false);
        },
        get hasMore() { return hasMore(); },
        get moreBusy() { return moreBusy(); },
        onMore: () => {},
        onOpenRun: () => {},
      };

      const ctrl = buildHistoryController(
        props,
        batch,
        createEffect,
        createMemo,
        createSignal,
        on,
        onCleanup,
        untrack,
        createStore,
        reconcile,
        appRunHistory,
      ) as {
        readonly refreshRetrying: () => boolean;
        readonly reloadHistory: () => void;
        readonly showErrorRow: () => boolean;
      };

      return { ctrl, setRuns, setLoading, setFailed, setRefreshFailed, dispose };
    });

    try {
      expect(harness.ctrl.refreshRetrying()).toBe(false);
      expect(harness.ctrl.showErrorRow()).toBe(true);

      // Click Retry while refreshFailed is true -> onReload synchronously flips refreshFailed: true -> false.
      harness.ctrl.reloadHistory();
      expect(reloadCalls).toBe(1);
      expect(harness.ctrl.refreshRetrying()).toBe(true);
      expect(harness.ctrl.showErrorRow()).toBe(true);

      // Duplicate click while retrying is ignored, and microtask fallback does not clear it.
      harness.ctrl.reloadHistory();
      expect(reloadCalls).toBe(1);
      await Promise.resolve();
      expect(harness.ctrl.refreshRetrying()).toBe(true);
      expect(harness.ctrl.showErrorRow()).toBe(true);

      // Case 1: retry fails again (refreshFailed flips false -> true) -> clears refreshRetrying, keeps row mounted.
      harness.setRefreshFailed(true);
      expect(harness.ctrl.refreshRetrying()).toBe(false);
      expect(harness.ctrl.showErrorRow()).toBe(true);

      // Case 2: retry again, then succeed with a new runs array -> clears refreshRetrying and unmounts error row.
      harness.ctrl.reloadHistory();
      expect(reloadCalls).toBe(2);
      expect(harness.ctrl.refreshRetrying()).toBe(true);
      expect(harness.ctrl.showErrorRow()).toBe(true);

      harness.setRuns(runsB);
      expect(harness.ctrl.refreshRetrying()).toBe(false);
      expect(harness.ctrl.showErrorRow()).toBe(false);
    } finally {
      harness.dispose();
    }
  });

  test("useInstallAttempt retryBackgroundRead keeps backgroundRetrying true across onCleanup, blocks concurrent retries, and clears on settle or pendingBackgroundId clear", async () => {
    const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
    const fakeDoc = Object.assign(new EventTarget(), { hidden: false, visibilityState: "visible" });
    Object.defineProperty(globalThis, "document", { configurable: true, value: fakeDoc });

    const bgId = "gip_wave13a_bg_01";
    const bgReceipt = (
      generation: number,
      backgroundInstall: { readonly stage: "preparing" } | { readonly stage: "installing"; readonly applyRunId: string },
    ) => ({
      installPlan: {
        id: bgId,
        workspaceId: "ws_alpha",
        createdBy: "sub_me",
        operation: "install" as const,
        mode: "attempt" as const,
        requestDigest: "sha256:bg",
        source: { name: "office", url: "https://github.com/example/office.git", ref: "HEAD", path: "." },
        capsule: { name: "office", environment: "production" },
        options: {},
        phase: "reviewable" as const,
        capsuleId: "cap_bg_1",
        planRunId: "run_plan_bg_1",
        generation,
        createdAt: "2026-12-16T00:00:00.000Z",
        updatedAt: "2026-12-16T00:00:00.000Z",
      },
      backgroundInstall,
      nextAction: "review_run" as const,
      userAction: { kind: "review_run" as const, capsuleId: "cap_bg_1", planRunId: "run_plan_bg_1" },
      links: { self: `/api/v1/install-plans/${bgId}` },
    });

    type PlanPromise = ReturnType<typeof realApi.getGitInstallPlan>;
    type PlanValue = Awaited<PlanPromise>;
    const deferred = () => {
      let resolve!: (value: PlanValue) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<PlanValue>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const until = async (predicate: () => boolean, label: string) => {
      for (let i = 0; i < 200; i += 1) {
        if (predicate()) return;
        await new Promise((done) => setTimeout(done, 2));
      }
      throw new Error(`timed out waiting for ${label}`);
    };

    try {
      const recordedSignals: Array<AbortSignal | undefined> = [];
      let callCount = 0;
      const queue: Array<() => PlanPromise> = [
        // 1. Initial attempt load enters background preparing state.
        async () => bgReceipt(1, { stage: "preparing" }) as unknown as PlanValue,
        // 2. First visibility poll fails -> sets backgroundReadFailed(true).
        async () => { throw new Error("network stall"); },
      ];

      getGitInstallPlanImpl = (_id, opts) => {
        callCount += 1;
        recordedSignals.push(opts?.signal);
        const next = queue.shift();
        if (!next) throw new Error(`unexpected getGitInstallPlan call #${callCount}`);
        return next();
      };

      const harness = createRoot((dispose) => {
        const [attemptId, setAttemptId] = createSignal<string | undefined>(bgId);
        const attempt = useInstallAttempt({
          principalId: "sub_me",
          accountId: "ws_alpha",
          attemptId,
          onStarted: (id) => setAttemptId(id),
          onLeft: () => setAttemptId(undefined),
        });
        let retryingTransitions = 0;
        createEffect(
          on(attempt.backgroundRetrying, () => {
            retryingTransitions += 1;
          }, { defer: true }),
        );
        return { attempt, setAttemptId, getRetryingTransitions: () => retryingTransitions, dispose };
      });

      try {
        await until(() => harness.attempt.pendingBackgroundId() === bgId, "pendingBackgroundId");
        expect(harness.attempt.backgroundReadFailed()).toBe(false);
        expect(harness.attempt.backgroundRetrying()).toBe(false);

        // Trigger immediate background read via visibilitychange -> rejects and marks failed.
        fakeDoc.dispatchEvent(new Event("visibilitychange"));
        await until(() => harness.attempt.backgroundReadFailed(), "backgroundReadFailed");
        expect(harness.attempt.backgroundRetrying()).toBe(false);
        expect(callCount).toBe(2);

        // Manual retry #1: stays backgroundRetrying() === true even after previous effect's onCleanup runs.
        const retry1 = deferred();
        queue.push(() => retry1.promise);
        harness.attempt.retryBackgroundRead();
        expect(harness.attempt.backgroundRetrying()).toBe(true);
        expect(harness.attempt.backgroundReadFailed()).toBe(true);
        expect(callCount).toBe(3);

        // Duplicate concurrent click must be blocked without aborting retry #1 or firing another read.
        const retry1Signal = recordedSignals.at(-1);
        expect(retry1Signal?.aborted).toBe(false);
        harness.attempt.retryBackgroundRead();
        expect(callCount).toBe(3);
        expect(retry1Signal?.aborted).toBe(false);
        expect(harness.attempt.backgroundRetrying()).toBe(true);

        // Retry #1 settles with failure -> clears backgroundRetrying cleanly while keeping backgroundReadFailed.
        retry1.reject(new Error("still unreachable"));
        await until(() => !harness.attempt.backgroundRetrying(), "retry1 settle");
        expect(harness.attempt.backgroundReadFailed()).toBe(true);
        expect(harness.attempt.backgroundRetrying()).toBe(false);

        // Manual retry #2: in-flight when pendingBackgroundId clears via attempt leaving -> aborts and clears cleanly.
        const retry2 = deferred();
        queue.push(() => retry2.promise);
        harness.attempt.retryBackgroundRead();
        expect(harness.attempt.backgroundRetrying()).toBe(true);
        expect(callCount).toBe(4);
        const retry2Signal = recordedSignals.at(-1);
        expect(retry2Signal?.aborted).toBe(false);

        // Clearing pendingBackgroundId mid-retry aborts in-flight fetch and clears backgroundRetrying.
        harness.setAttemptId(undefined);
        expect(harness.attempt.pendingBackgroundId()).toBeUndefined();
        expect(retry2Signal?.aborted).toBe(true);
        expect(harness.attempt.backgroundRetrying()).toBe(false);
        expect(harness.attempt.backgroundReadFailed()).toBe(false);

        // Calling retryBackgroundRead when pendingBackgroundId is undefined is a true no-op.
        const transitionsBeforeNoop = harness.getRetryingTransitions();
        harness.attempt.retryBackgroundRead();
        expect(harness.attempt.backgroundRetrying()).toBe(false);
        expect(harness.getRetryingTransitions()).toBe(transitionsBeforeNoop);
        expect(callCount).toBe(4);

        // Reload and verify manual retry settling to a non-preparing stage clears both flags cleanly.
        queue.push(
          async () => bgReceipt(2, { stage: "preparing" }) as unknown as PlanValue,
          async () => { throw new Error("transient failure"); },
        );
        harness.setAttemptId(bgId);
        await until(() => harness.attempt.pendingBackgroundId() === bgId, "reloaded pendingBackgroundId");
        fakeDoc.dispatchEvent(new Event("visibilitychange"));
        await until(() => harness.attempt.backgroundReadFailed(), "reloaded backgroundReadFailed");

        const retry3 = deferred();
        queue.push(() => retry3.promise);
        harness.attempt.retryBackgroundRead();
        expect(harness.attempt.backgroundRetrying()).toBe(true);
        expect(callCount).toBe(7);

        retry3.resolve(bgReceipt(3, { stage: "installing", applyRunId: "run_apply_bg_1" }) as unknown as PlanValue);
        await until(() => harness.attempt.pendingBackgroundId() === undefined, "installing clears pendingBackgroundId");
        expect(harness.attempt.backgroundRetrying()).toBe(false);
        expect(harness.attempt.backgroundReadFailed()).toBe(false);
      } finally {
        harness.dispose();
      }
    } finally {
      getGitInstallPlanImpl = undefined;
      if (origDoc) Object.defineProperty(globalThis, "document", origDoc);
      else Reflect.deleteProperty(globalThis, "document");
    }
  });
}
