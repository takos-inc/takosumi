// Optional, private Runner-side timing evidence for a trusted owner DO.
// This is transport evidence only; the caller validates the nonce and bounds
// the interval against its own dispatch window before storing any measurement.
export const RUNNER_COMPUTE_ATTEMPT_NONCE_HEADER =
  "x-takosumi-compute-attempt-nonce";
export const RUNNER_COMPUTE_RUN_ID_HEADER = "x-takosumi-compute-run-id";
export const RUNNER_COMPUTE_PHASE_HEADER = "x-takosumi-compute-phase";
export const RUNNER_COMPUTE_DURATION_MS_HEADER =
  "x-takosumi-compute-duration-ms";

export type RunnerComputePhase =
  | "plan"
  | "apply"
  | "destroy"
  | "source_sync"
  | "compatibility_check";

const ATTEMPT_NONCE = /^[0-9a-f]{64}$/u;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;
const PHASES = new Set<RunnerComputePhase>([
  "plan", "apply", "destroy", "source_sync", "compatibility_check",
]);

export function runnerComputeAttemptNonce(headers: Headers): string | undefined {
  const nonce = headers.get(RUNNER_COMPUTE_ATTEMPT_NONCE_HEADER);
  return nonce && ATTEMPT_NONCE.test(nonce) ? nonce : undefined;
}

/**
 * Construct the exact optional response receipt after a successful action.
 * `durationMs` is rounded down so millisecond quantization cannot exceed the
 * enclosing dispatch interval measured by the owner. This is not an invoice.
 */
export function runnerComputeReceiptHeaders(input: {
  readonly attemptNonce: string;
  readonly runId: string;
  readonly phase: RunnerComputePhase;
  readonly durationMs: number;
}): Headers | undefined {
  if (!ATTEMPT_NONCE.test(input.attemptNonce) || !RUN_ID.test(input.runId) ||
    !PHASES.has(input.phase) || !Number.isFinite(input.durationMs) ||
    input.durationMs < 0) return undefined;
  const durationMs = Math.floor(input.durationMs);
  if (!Number.isSafeInteger(durationMs)) return undefined;
  return new Headers({
    [RUNNER_COMPUTE_ATTEMPT_NONCE_HEADER]: input.attemptNonce,
    [RUNNER_COMPUTE_RUN_ID_HEADER]: input.runId,
    [RUNNER_COMPUTE_PHASE_HEADER]: input.phase,
    [RUNNER_COMPUTE_DURATION_MS_HEADER]: String(durationMs),
  });
}
