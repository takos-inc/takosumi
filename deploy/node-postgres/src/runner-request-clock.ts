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

export function startRunnerRequest(
  runId: string, action: RunnerRequestObservation["action"], observe: RunnerRequestObserver,
) {
  const startedAt = Date.now();
  const start = hrtime.bigint();
  let done = false;
  return (outcome: RunnerRequestObservation["outcome"]) => {
    if (done) return;
    done = true;
    const event = Object.freeze({
      runId, action, startedAt, outcome, elapsedNs: (hrtime.bigint() - start).toString(),
    });
    // A broken diagnostics sink must not cause a second provider operation.
    try { void Promise.resolve(observe(event)).catch(() => {}); } catch { /* unobserved */ }
  };
}
