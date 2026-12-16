import { createEffect, onCleanup, untrack } from "solid-js";
import type { Run } from "../../lib/control-api-core.ts";

const TERMINAL = new Set<Run["status"]>([
  "succeeded",
  "failed",
  "cancelled",
  "expired",
]);

/**
 * SSE is a latency optimization, not completion authority. A stream can open
 * successfully and still lose a later terminal frame, so every non-terminal
 * install Run keeps the bounded fallback read active.
 */
export function installRunNeedsFallbackRead(run: Run | undefined): boolean {
  return !run || !TERMINAL.has(run.status);
}

/**
 * Polls active Run logs at a visibility-gated interval while the log disclosure
 * is open, and performs at most one final refetch per `(runId, terminalStatus)`
 * transition without subscribing to `isLoading` (preventing infinite loops).
 */
export function attachInstallRunLogPolling(options: {
  readonly runId: () => string;
  readonly status: () => Run["status"] | undefined;
  readonly logsOpen: () => boolean;
  readonly isLoading: () => boolean;
  readonly refetchLogs: () => unknown;
  readonly intervalMs?: number;
  readonly isVisible?: () => boolean;
}): void {
  const intervalMs = options.intervalMs ?? 2_000;
  const isVisible =
    options.isVisible ??
    (() =>
      typeof document === "undefined" ||
      document.visibilityState === "visible");
  let observedNonTerminalRunId: string | undefined;
  let lastTerminalLogFetchKey: string | undefined;

  createEffect(() => {
    const id = options.runId();
    const status = options.status();
    if (!options.logsOpen()) {
      observedNonTerminalRunId = undefined;
      lastTerminalLogFetchKey = undefined;
      return;
    }
    if (!status) {
      // Wait for Run status to resolve; createResource already handles the initial read.
      return;
    }
    if (TERMINAL.has(status)) {
      const terminalKey = `${id}:${status}`;
      const transitionedFromActive = observedNonTerminalRunId === id;
      observedNonTerminalRunId = undefined;
      if (transitionedFromActive && lastTerminalLogFetchKey !== terminalKey) {
        lastTerminalLogFetchKey = terminalKey;
        void options.refetchLogs();
      }
      return;
    }
    observedNonTerminalRunId = id;
    lastTerminalLogFetchKey = undefined;
    const timer = setInterval(() => {
      if (isVisible() && !untrack(options.isLoading)) {
        void options.refetchLogs();
      }
    }, intervalMs);
    onCleanup(() => clearInterval(timer));
  });
}
