import type { GitInstallPlanResponse, GitRevisionPlanResponse } from "takosumi-contract";
import { ControlApiError } from "./control-api-error.ts";
import { gitPlanProgressSignature } from "./git-plan-progress.ts";

function gitPlanTimeout(kind: "install" | "revision"): ControlApiError {
  return new ControlApiError(
    504,
    `${kind}_plan_reconcile_timeout`,
    `The ${kind} plan did not become reviewable in time. It may still be running; retry the same request to resume.`,
  );
}

/**
 * Cadence for the coordinator reconcile loop.
 *
 * Every `reconcile` round trip is a command: it claims the coordinator lease
 * and advances the state machine one step (see the install-plan reconcile
 * route). A round whose phase, request and evidence are unchanged (see
 * {@link gitPlanProgressSignature}; the claim bumps the CAS `generation` even
 * then) advanced nothing — the coordinator is waiting on work the browser
 * does not drive, such as a Source sync Run, a container-backed compatibility
 * analysis, or a Plan Run. Repeating the command at a flat 4 Hz while it waits
 * only re-pages the same durable rows, so the delay doubles from the floor up
 * to the ceiling until a round observes real progress and resets it.
 *
 * The floor is what a *progressing* coordinator waits, so removing the flat
 * delay here never slows a step that is actually advancing.
 */
export interface GitPlanPollCadence {
  /** Delay after a round that advanced the coordinator. Defaults to 250 ms. */
  readonly minDelayMs?: number;
  /** Ceiling for the stalled-round delay. Defaults to 2_000 ms. */
  readonly maxDelayMs?: number;
  /** Jitter source for the stalled-round delay; defaults to `Math.random`. */
  readonly jitter?: () => number;
  /** How the loop spends a delay. Defaults to a real timer. */
  readonly wait?: (milliseconds: number) => Promise<void>;
}

/** A started compatibility check ends on its own within ten minutes. */
export const STARTED_CHECK_FOLLOW_LIMIT_MS = 12 * 60_000;

const DEFAULT_GIT_PLAN_POLL_FLOOR_MS = 250;
const DEFAULT_GIT_PLAN_POLL_CEILING_MS = 2_000;

export interface ResolvedGitPlanPollCadence {
  readonly minDelayMs: number;
  readonly maxDelayMs: number;
  readonly jitter: () => number;
  readonly wait: (milliseconds: number) => Promise<void>;
}

/**
 * Delay before the next reconcile command.
 *
 * `stalledRounds` counts consecutive rounds that observed no coordinator
 * progress; `0` means the previous round advanced, which resets the cadence to
 * its floor. `jitter` is the full-jitter ratio for the current ceiling, so two
 * clients that are both waiting on the same slow step do not re-synchronize.
 */
export function gitPlanReconcileDelayMs(input: {
  readonly stalledRounds: number;
  readonly minDelayMs: number;
  readonly maxDelayMs: number;
  readonly jitter: number;
}): number {
  // The floor is at least 1 ms: a caller asking for no floor must still not
  // turn a stalled coordinator into a busy loop.
  const floor = Math.max(1, Math.trunc(input.minDelayMs));
  const ceiling = Math.max(floor, Math.trunc(input.maxDelayMs));
  // `stalledRounds` can only grow while a step is stuck; cap the exponent so a
  // pathological loop cannot produce an unbounded multiply.
  const growth = 2 ** Math.min(16, Math.max(0, input.stalledRounds - 1));
  const target = Math.min(ceiling, floor * growth);
  if (target <= floor) return floor;
  const ratio = Math.min(1, Math.max(0, input.jitter));
  return Math.round(floor + ratio * (target - floor));
}

export function resolveGitPlanPollCadence(
  cadence: GitPlanPollCadence | undefined,
): ResolvedGitPlanPollCadence {
  const minDelayMs = cadence?.minDelayMs ?? DEFAULT_GIT_PLAN_POLL_FLOOR_MS;
  const maxDelayMs = cadence?.maxDelayMs ?? DEFAULT_GIT_PLAN_POLL_CEILING_MS;
  if (!Number.isSafeInteger(minDelayMs) || minDelayMs < 0) {
    throw new TypeError("Git plan pollCadence.minDelayMs must be a non-negative integer");
  }
  if (!Number.isSafeInteger(maxDelayMs) || maxDelayMs < minDelayMs) {
    throw new TypeError(
      "Git plan pollCadence.maxDelayMs must be an integer that is at least minDelayMs",
    );
  }
  return {
    minDelayMs,
    maxDelayMs,
    jitter: cadence?.jitter ?? Math.random,
    wait:
      cadence?.wait ??
      ((milliseconds: number) =>
        new Promise<void>((resolve) => {
          setTimeout(resolve, milliseconds);
        })),
  };
}

/**
 * Drives one Git plan coordinator until it stops asking for reconciliation.
 *
 * Shared by the install and revision coordinators so both spend the same
 * bounded, progress-aware cadence instead of two copies of a flat sleep.
 */
export async function driveGitPlanReconcile<T extends GitInstallPlanResponse | GitRevisionPlanResponse>(input: {
  readonly kind: "install" | "revision";
  readonly maxReconciles: number;
  readonly checkAbort: () => void;
  readonly cadence: ResolvedGitPlanPollCadence;
  readonly initial: T;
  readonly reconcile: (response: T) => Promise<T>;
  /** Called while an already started check is followed; see withGitPlanDeadline. */
  readonly keepWaiting?: () => void;
}): Promise<T> {
  let response = input.initial;
  let observed = gitPlanProgressSignature(response);
  let stalledRounds = 0;
  for (
    let attempt = 0;
    response.nextAction === "reconcile";
    // Following a started check runs nothing new; the deadline bounds it.
    attempt += response.compatibilityCheckStarted ? 0 : 1
  ) {
    if (response.compatibilityCheckStarted) input.keepWaiting?.();
    if (attempt >= input.maxReconciles) {
      throw gitPlanTimeout(input.kind);
    }
    response = await input.reconcile(response);
    input.checkAbort();
    const nextObserved = gitPlanProgressSignature(response);
    stalledRounds = nextObserved !== observed ? 0 : stalledRounds + 1;
    observed = nextObserved;
    if (response.nextAction !== "reconcile") continue;
    await input.cadence.wait(
      gitPlanReconcileDelayMs({
        stalledRounds,
        minDelayMs: input.cadence.minDelayMs,
        maxDelayMs: input.cadence.maxDelayMs,
        jitter: input.cadence.jitter(),
      }),
    );
    input.checkAbort();
  }
  return response;
}

/** Bounds create, reconciliation, and response bodies with one shared deadline. */
export async function withGitPlanDeadline<T>(
  kind: "install" | "revision",
  timeoutMs: number = 120_000,
  /** `keepWaiting` restarts the deadline, up to the bound of a started check. */
  work: (signal: AbortSignal, keepWaiting: () => void) => Promise<T>,
): Promise<T> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("Git plan timeoutMs must be a positive integer");
  }
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const lastDeadline = Date.now() + STARTED_CHECK_FOLLOW_LIMIT_MS;
  let expire!: () => void;
  const expired = new Promise<never>((_resolve, reject) => {
    expire = () => {
      // Stop waiting, not the durable server operation. The caller must retain
      // its key and resume through the coordinator after an uncertain response.
      reject(gitPlanTimeout(kind));
      controller.abort();
    };
  });
  timeout = setTimeout(expire, timeoutMs);
  const keepWaiting = () => {
    if (controller.signal.aborted || Date.now() + timeoutMs > lastDeadline) return;
    clearTimeout(timeout);
    timeout = setTimeout(expire, timeoutMs);
  };
  try {
    return await Promise.race([work(controller.signal, keepWaiting), expired]);
  } finally {
    clearTimeout(timeout);
  }
}
