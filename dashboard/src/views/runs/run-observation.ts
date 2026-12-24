import {
  type Accessor,
  createEffect,
  createMemo,
  createRenderEffect,
  createSignal,
  onCleanup,
  type Resource,
} from "solid-js";
import { ControlApiError, type Run } from "../../lib/control-api-core.ts";
import { openRunStream } from "../../lib/control-api-runs-read.ts";
import { isTerminalRunStatus } from "../../lib/run-logs.ts";

type RunScope = { readonly id: string };

const FALLBACK_POLL_MS = 3_000;
const FALLBACK_POLL_MAX_MS = 30_000;
const MAX_FALLBACK_POLL_FAILURES = 5;

function isRunReadUnavailable(error: unknown): boolean {
  return (
    error instanceof ControlApiError &&
    (error.status === 401 || error.status === 403 || error.status === 404)
  );
}

function isBrowserOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

/**
 * Owns one per-scope AbortController so in-flight Run reads (`getRun`,
 * `getRunLogs`, supporting reads) abort on route swap or view unmount.
 */
export function createScopedAbortSignal<Scope extends object>(
  readScope: Accessor<Scope>,
  pageSignal?: AbortSignal,
): (scope: Scope) => AbortSignal {
  const controllers = new WeakMap<Scope, AbortController>();
  let disposed = false;
  let activeController: AbortController | undefined;
  const controllerFor = (scope: Scope): AbortController => {
    let controller = controllers.get(scope);
    if (!controller) {
      controller = new AbortController();
      controllers.set(scope, controller);
    }
    return controller;
  };
  // The initial resource starts while the page can still be suspended.
  // Own its controller synchronously so an early navigation cancels it too.
  createRenderEffect(() => {
    const scope = readScope();
    const controller = controllerFor(scope);
    activeController = controller;
    const abort = () => controller.abort();
    if (pageSignal?.aborted) abort();
    else pageSignal?.addEventListener("abort", abort, { once: true });
    onCleanup(() => {
      pageSignal?.removeEventListener("abort", abort);
      abort();
      if (activeController === controller) activeController = undefined;
    });
  });
  onCleanup(() => {
    disposed = true;
    activeController?.abort();
    activeController = undefined;
  });
  return (scope: Scope): AbortSignal => {
    if (disposed || pageSignal?.aborted || readScope() !== scope) {
      const aborted = new AbortController();
      aborted.abort();
      return aborted.signal;
    }
    return controllerFor(scope).signal;
  };
}

/**
 * Owns the Run stream and fallback polling under the view's Solid owner.
 * Supporting reads use the same page visibility with their own refresh policy.
 */
export function observeRun<Scope extends RunScope>({
  readScope,
  readOptions,
  run,
  runLatest,
  mutateRun,
  refetchRun,
  refetchLogs,
  onSseActive,
}: {
  readonly readScope: Accessor<Scope>;
  readonly readOptions: (scope: Scope) => { readonly isCurrent: () => boolean };
  readonly run: Pick<Resource<Run>, "error" | "loading">;
  readonly runLatest: Accessor<Run | undefined>;
  readonly mutateRun: (run: Run) => unknown;
  readonly refetchRun: () => unknown;
  readonly refetchLogs: () => unknown;
  readonly onSseActive?: (active: boolean) => void;
}): {
  readonly pageVisible: Accessor<boolean>;
  readonly online: Accessor<boolean>;
  readonly retry: () => Promise<void>;
} {
  // Visibility gates both the SSE connection and the fallback poll: pause on a
  // hidden tab, reopen SSE and recheck state/access when the user returns.
  const [pageVisible, setPageVisible] = createSignal(
    typeof document === "undefined" || document.visibilityState !== "hidden",
  );
  const [online, setOnline] = createSignal(isBrowserOnline());
  const [consecutivePollFailures, setConsecutivePollFailures] = createSignal(0);

  let trackedScope: Scope | undefined;
  let wasLoading = false;
  createEffect(() => {
    const scope = readScope();
    if (trackedScope !== scope) {
      trackedScope = scope;
      wasLoading = false;
      setConsecutivePollFailures(0);
    }
    const loading = run.loading;
    const error = run.error;
    if (loading) {
      wasLoading = true;
      return;
    }
    if (!wasLoading) return;
    wasLoading = false;
    if (error) {
      setConsecutivePollFailures((count) => count + 1);
    } else {
      setConsecutivePollFailures(0);
    }
  });

  if (typeof document !== "undefined") {
    const onVisibility = () => {
      const visible = document.visibilityState !== "hidden";
      const returned = visible && !pageVisible();
      setPageVisible(visible);
      setOnline(isBrowserOnline());
      if (returned) setConsecutivePollFailures(0);
      const current = runLatest();
      if (!returned || !current || run.loading) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      if (isRunReadUnavailable(run.error)) return;
      // Returning to an open tab also rechecks access to a completed Run.
      void refetchRun();
      if (!isTerminalRunStatus(current.status)) void refetchLogs();
    };
    document.addEventListener("visibilitychange", onVisibility);
    onCleanup(() =>
      document.removeEventListener("visibilitychange", onVisibility),
    );
  }

  // Primary: subscribe after the first read establishes a current, live Run
  // while the tab is visible. Closing on hide and reopening on return avoids
  // holding open idle EventSources in background tabs.
  // The 3s poll below stays as a fallback for when the stream can't connect.
  const [sseActive, setSseActive] = createSignal(false);
  const updateSseActive = (active: boolean) => {
    setSseActive(active);
    onSseActive?.(active);
  };

  if (typeof window !== "undefined") {
    const onOnline = () => {
      setOnline(true);
      setConsecutivePollFailures(0);
      const current = runLatest();
      if (
        !pageVisible() ||
        !current ||
        run.loading ||
        isRunReadUnavailable(run.error)
      ) {
        return;
      }
      if (!isTerminalRunStatus(current.status) && !sseActive()) {
        void refetchRun();
        void refetchLogs();
      }
    };
    const onOffline = () => {
      setOnline(false);
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    onCleanup(() => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    });
  }

  const activeRunStreamScope = createMemo(() => {
    if (!pageVisible()) return undefined;
    if (!online()) return undefined;
    const current = runLatest();
    return current && !isTerminalRunStatus(current.status) ? readScope() : undefined;
  });
  createEffect(() => {
    const scope = activeRunStreamScope();
    if (!scope) {
      updateSseActive(false);
      return;
    }
    const { isCurrent } = readOptions(scope);
    let closed = false;
    const stopStream = () => {
      if (closed) return;
      closed = true;
      updateSseActive(false);
      close();
    };
    const close = openRunStream(scope.id, {
      onOpen: () => {
        if (!closed && isCurrent()) {
          setConsecutivePollFailures(0);
          updateSseActive(true);
        }
      },
      onRun: (r) => {
        if (closed || !isCurrent() || r.id !== scope.id) return;
        setConsecutivePollFailures(0);
        mutateRun(r);
        // `mutate` does not clear a failed read's error, and the last-good
        // accessor ignores the value while it stands: re-read once so the
        // pushed status shows instead of freezing until the run ends.
        if (run.error) void refetchRun();
        void refetchLogs();
        if (isTerminalRunStatus(r.status)) stopStream();
      },
      onError: () => {
        if (!closed && isCurrent()) updateSseActive(false);
      },
    });
    onCleanup(stopStream);
  });

  // Fallback poll while the run is non-terminal and the SSE stream is not
  // driving updates. Considerate: pauses offline or on a hidden tab (and
  // refetches on return), yields to SSE when live, backs off exponentially
  // across transient errors, and stops on definitive 401/403/404 refusals.
  createEffect(() => {
    const current = runLatest();
    if (!current || isTerminalRunStatus(current.status)) return;
    if (!pageVisible() || sseActive()) return;
    if (!online() || (typeof navigator !== "undefined" && navigator.onLine === false)) return;
    if (isRunReadUnavailable(run.error)) return;
    // Tracks the load state, so every settled read re-arms the next poll. A
    // failed read leaves `runLatest()` on the same last-good object, which
    // alone would never re-run this effect and polling would silently stop.
    if (run.loading) return;
    const failures = consecutivePollFailures();
    if (failures >= MAX_FALLBACK_POLL_FAILURES) return;
    const delay = Math.min(
      FALLBACK_POLL_MS * 2 ** Math.max(0, failures - 1),
      FALLBACK_POLL_MAX_MS,
    );
    const timer = setTimeout(() => {
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      if (isRunReadUnavailable(run.error)) return;
      void refetchRun();
      void refetchLogs();
    }, delay);
    onCleanup(() => clearTimeout(timer));
  });

  // A transient failure can leave the last Run on screen after fallback
  // polling has stopped. Retry only reads; it never repeats a Run action.
  const retryRun = async (): Promise<void> => {
    const scope = readScope();
    const current = runLatest();
    if (
      !current || current.id !== scope.id || !run.error || run.loading ||
      !pageVisible() || !online() || !isBrowserOnline() ||
      isRunReadUnavailable(run.error) || !readOptions(scope).isCurrent()
    ) return;
    setConsecutivePollFailures(0);
    const pending: unknown[] = [refetchRun()];
    if (!isTerminalRunStatus(current.status)) {
      pending.push(refetchLogs());
    }
    await Promise.allSettled(pending);
  };

  return { pageVisible, online, retry: retryRun };
}
