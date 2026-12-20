import { AsyncLocalStorage } from "node:async_hooks";
import { hrtime } from "node:process";

/** A transport observation, not evidence that a mutation committed. The host
 * owns the clock and identity. No body, credential or guest timestamp enters it. */
export type RunnerRequestObservation = Readonly<{
  runId: string;
  action: "plan" | "apply" | "destroy";
  startedAt: number;
  elapsedNs: string;
  outcome: "response" | "unknown";
}>;
export type RunnerRequestObserver = (event: RunnerRequestObservation) => void | Promise<void>;

// Scope a recorder to one dispatch. Concurrent jobs and unrelated HTTP
// requests must never share a mutable, process-wide observation callback.
const requests = new AsyncLocalStorage<() => RunnerRequestObserver>();
export function withRunnerRequestRecorder<T>(begin: () => RunnerRequestObserver, run: () => Promise<T>) {
  return requests.run(begin, run);
}

export function startRunnerRequest(
  runId: string, action: RunnerRequestObservation["action"], observe?: RunnerRequestObserver,
) {
  const record = requests.getStore()?.();
  const startedAt = Date.now();
  const start = hrtime.bigint();
  let done = false;
  return (outcome: RunnerRequestObservation["outcome"]) => {
    if (done) return;
    done = true;
    const event = Object.freeze({
      runId, action, startedAt, outcome, elapsedNs: (hrtime.bigint() - start).toString(),
    });
    record?.(event);
    if (!observe) return;
    // A broken diagnostics sink must not cause a second provider operation.
    try { void Promise.resolve(observe(event)).catch(() => {}); } catch { /* unobserved */ }
  };
}
