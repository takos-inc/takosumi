/**
 * Scheduled per-app sweep (Core Specification §28 `scheduled/drift.ts`; §19
 * `drift_check`; TASK-0118 stage 9.1).
 *
 * Every cron tick on which at least one opt-in flag is on, the sweep reserves
 * ONE bounded page of live Capsules (`active` or `stale`) from the store's
 * `active_capsules` cursor lane and decides for each app on its own:
 *
 * - a `stale` Capsule (Source moved past the applied revision) gets at most one
 *   reviewable update Plan per `(sourceSnapshotId, installConfigId,
 *   baseStateGeneration)` tuple when the stale auto-plan flag is on, so failed
 *   or already-succeeded plans do NOT respawn on every cron tick.
 * - an `active` Capsule gets one read-only `drift_check` when the drift flag is
 *   on, gated by a per-capsule minimum cooldown (6h + deterministic 0-20% hash
 *   jitter) and exponential failure backoff (capped at 7d).
 * - if `>= 3` consecutive sweep items fail with transient infra/capacity errors
 *   in a single cron tick, the circuit breaker short-circuits the remaining
 *   tick gracefully.
 */

import type { Run } from "takosumi-contract/runs";
import { isPlatformFaultRunErrorCode } from "../../../core/domains/deploy-control/run_quota.ts";

/** Capsules reserved per tick. One page serves both steps. */
export const CAPSULE_SWEEP_PAGE_LIMIT = 25;

/** Newest Runs read per app to find an open update Plan or drift check. */
export const CAPSULE_SWEEP_PLAN_LOOKBACK = 100;

/** Minimum cooldown between successful per-capsule drift checks (6 hours). */
export const DRIFT_CHECK_MIN_COOLDOWN_MS = 6 * 60 * 60 * 1000;

/** Maximum deterministic jitter ratio added on top of the base cooldown (20%). */
export const DRIFT_CHECK_COOLDOWN_JITTER_RATIO = 0.2;

/** Maximum exponential backoff cap for consecutively failing drift checks (7 days). */
export const DRIFT_CHECK_MAX_FAILURE_BACKOFF_MS = 7 * 24 * 60 * 60 * 1000;

/** Consecutive transient infra/capacity failures that trip the per-tick circuit breaker. */
export const CAPSULE_SWEEP_CIRCUIT_BREAKER_THRESHOLD = 3;

/** Recorded actor for a legacy stale app without an owner row. */
export const STALE_AUTO_PLAN_SYSTEM_ACTOR = "system:stale-auto-plan";

/** Recorded actor for a legacy active app without an owner row. */
export const DRIFT_CHECK_SYSTEM_ACTOR = "system:drift-check";

/** The Capsule fields the sweep reads. */
export interface CapsuleSweepCapsule {
  readonly id: string;
  readonly workspaceId: string;
  readonly status: string;
  readonly sourceId?: string;
  readonly installConfigId?: string;
  readonly currentStateGeneration?: number;
  readonly latestSourceSnapshotId?: string;
}

/** Run fields read per app during sweep deduplication and cooldown checks. */
export type CapsuleSweepRun = Pick<Run, "type" | "status"> & {
  readonly id?: string;
  readonly sourceSnapshotId?: string;
  readonly installConfigId?: string;
  readonly baseStateGeneration?: number;
  readonly errorCode?: string;
  readonly staleAutoPlan?: boolean;
  readonly createdAt?: string;
  readonly finishedAt?: string;
};

/**
 * The narrow operations the sweep needs. The platform worker adapts its
 * in-process deploy-control facade; tests pass a stub.
 */
export interface CapsuleSweepOperations {
  /** Reserves the next page of live (`active` or `stale`) Capsules. */
  listCapsulesForScheduledSweep(
    limit: number,
  ): Promise<readonly CapsuleSweepCapsule[]>;
  /** Current app ownership; absent for a legacy Capsule without an owner row. */
  getOwnership?(capsuleId: string): Promise<
    | {
        readonly ownerAccountId: string;
        readonly ownershipEpoch: number;
        readonly managementState: string;
      }
    | undefined
  >;
  /** Resolves the newest SourceSnapshot id for a stale Capsule's Source lane. */
  getLatestSourceSnapshotId?(
    capsule: CapsuleSweepCapsule,
  ): Promise<string | undefined>;
  /** One app's newest Runs of the given types (never a Workspace listing). */
  listCapsuleRuns(
    capsule: CapsuleSweepCapsule,
    options: { readonly types: readonly ("plan" | "drift_check")[]; readonly limit: number },
  ): Promise<readonly CapsuleSweepRun[]>;
  /**
   * `actorOwnershipEpoch` accompanies an owner actor: creation is refused if
   * the app changed owner since this sweep read it, so `createdBy` never
   * names a previous owner. The next tick reads the new owner.
   */
  createCapsulePlan(
    capsuleId: string,
    options: {
      readonly actor: string;
      readonly actorOwnershipEpoch?: number;
      readonly origin: { readonly kind: "update" };
      readonly staleAutoPlan?: true;
    },
  ): Promise<unknown>;
  createCapsuleDriftCheck(
    capsuleId: string,
    options: {
      readonly actor: string;
      readonly actorOwnershipEpoch?: number;
      readonly scheduled?: true;
    },
  ): Promise<unknown>;
  /** Activity for a created stale auto-plan (best-effort). */
  recordStaleAutoPlan?(capsule: CapsuleSweepCapsule): Promise<void>;
}

export interface CapsuleSweepOptions {
  /** `TAKOSUMI_AUTO_PLAN_STALE_CAPSULES=1`. */
  readonly autoPlanStale: boolean;
  /** `TAKOSUMI_DRIFT_CHECK_ENABLED=1`. */
  readonly driftCheck: boolean;
  /** Capsules reserved this tick (default {@link CAPSULE_SWEEP_PAGE_LIMIT}). */
  readonly limit?: number;
  /**
   * Newest plan (stale app) or drift-check (active app) Runs read per app
   * (default {@link CAPSULE_SWEEP_PLAN_LOOKBACK}).
   */
  readonly planLookback?: number;
  /** Injectable clock for cooldown/backoff evaluation (default `Date.now`). */
  readonly now?: () => number;
}

export interface CapsuleSweepResult {
  /** Capsules in the reserved page. */
  readonly scanned: number;
  /** Stale apps that got a new update Plan. */
  readonly plansCreated: number;
  /** Active apps that got a new drift check. */
  readonly driftChecksCreated: number;
  /** Present and true when >= 3 consecutive infra failures short-circuited the tick. */
  readonly circuitBroken?: true;
}

const EMPTY_RESULT: CapsuleSweepResult = {
  scanned: 0,
  plansCreated: 0,
  driftChecksCreated: 0,
};

/**
 * Deterministic per-capsule cooldown for drift checks:
 * - Normal (0 consecutive failures): 6h + deterministic 0..20% hash jitter.
 * - Failing (`k >= 1` consecutive failures): `min(7d, 6h * 2^(k - 1))` + jitter
 *   capped at 7d.
 */
export function driftCheckCooldownMs(
  capsuleId: string,
  consecutiveFailures: number,
): number {
  const jitterFactor = deterministicCapsuleJitterRatio(capsuleId);
  const baseMs =
    consecutiveFailures > 0
      ? Math.min(
          DRIFT_CHECK_MAX_FAILURE_BACKOFF_MS,
          DRIFT_CHECK_MIN_COOLDOWN_MS *
            2 ** Math.min(10, Math.max(0, consecutiveFailures - 1)),
        )
      : DRIFT_CHECK_MIN_COOLDOWN_MS;
  const jitterMs = Math.round(baseMs * DRIFT_CHECK_COOLDOWN_JITTER_RATIO * jitterFactor);
  return Math.min(DRIFT_CHECK_MAX_FAILURE_BACKOFF_MS, baseMs + jitterMs);
}

/**
 * Runs one sweep tick. With both flags off (or a non-positive limit) it
 * reserves nothing, so the cursor only moves while a step can use the page.
 */
export async function sweepCapsules(
  operations: CapsuleSweepOperations,
  options: CapsuleSweepOptions,
): Promise<CapsuleSweepResult> {
  if (!options.autoPlanStale && !options.driftCheck) return EMPTY_RESULT;
  const limit = options.limit === undefined
    ? CAPSULE_SWEEP_PAGE_LIMIT
    : Number.isFinite(options.limit) && options.limit > 0
      ? Math.floor(options.limit)
      : 0;
  // A non-positive page reserves nothing.
  if (limit === 0) return EMPTY_RESULT;
  const planLookback = positiveInteger(
    options.planLookback,
    CAPSULE_SWEEP_PLAN_LOOKBACK,
  );
  const nowMs = (options.now ?? Date.now)();
  const capsules = await operations.listCapsulesForScheduledSweep(limit);
  let plansCreated = 0;
  let driftChecksCreated = 0;
  let consecutiveInfraFailures = 0;
  let circuitBroken = false;
  for (const capsule of capsules) {
    const step = capsule.status === "stale" && options.autoPlanStale
      ? "auto_plan"
      : capsule.status === "active" && options.driftCheck
        ? "drift_check"
        : undefined;
    if (!step) continue;
    try {
      const ownership = await operations.getOwnership?.(capsule.id);
      // An app being transferred, drained or retired takes no system work.
      if (ownership && ownership.managementState !== "active") continue;
      const owner = ownership && ownership.ownerAccountId.trim()
        ? {
            actor: ownership.ownerAccountId,
            actorOwnershipEpoch: ownership.ownershipEpoch,
          }
        : undefined;
      if (step === "auto_plan") {
        const runs = await operations.listCapsuleRuns(capsule, {
          types: ["plan"],
          limit: planLookback,
        });
        if (runs.some(isPendingPlan)) continue;
        const targetSnapshotId =
          capsule.latestSourceSnapshotId ??
          (await operations.getLatestSourceSnapshotId?.(capsule));
        if (
          hasExistingPlanForTuple(runs, {
            sourceSnapshotId: targetSnapshotId,
            installConfigId: capsule.installConfigId,
            baseStateGeneration: capsule.currentStateGeneration,
          })
        ) {
          continue;
        }
        await operations.createCapsulePlan(capsule.id, {
          ...(owner ?? { actor: STALE_AUTO_PLAN_SYSTEM_ACTOR }),
          origin: { kind: "update" },
          staleAutoPlan: true,
        });
        plansCreated += 1;
        consecutiveInfraFailures = 0;
        try {
          await operations.recordStaleAutoPlan?.(capsule);
        } catch {
          console.warn("scheduled.stale_auto_plan_activity_failed");
        }
      } else {
        // One drift check at a time per app: a queued or running one already
        // answers the question.
        const runs = await operations.listCapsuleRuns(capsule, {
          types: ["drift_check"],
          limit: planLookback,
        });
        if (runs.some(isPendingDriftCheck)) continue;
        if (isDriftCheckWithinCooldown(capsule.id, runs, nowMs)) continue;
        await operations.createCapsuleDriftCheck(capsule.id, {
          ...(owner ?? { actor: DRIFT_CHECK_SYSTEM_ACTOR }),
          scheduled: true,
        });
        driftChecksCreated += 1;
        consecutiveInfraFailures = 0;
      }
    } catch (error) {
      // Best-effort: one bad app must not abort the rest of the page, unless
      // repeated transient infra/capacity errors indicate an ongoing outage.
      console.warn(
        step === "auto_plan"
          ? "scheduled.stale_auto_plan_create_failed"
          : "scheduled.drift_check_create_failed",
      );
      if (isSweepInfraFailure(error)) {
        consecutiveInfraFailures += 1;
        if (consecutiveInfraFailures >= CAPSULE_SWEEP_CIRCUIT_BREAKER_THRESHOLD) {
          circuitBroken = true;
          console.warn("scheduled.capsule_sweep_circuit_breaker_tripped", {
            consecutiveInfraFailures,
          });
          break;
        }
      } else {
        consecutiveInfraFailures = 0;
      }
    }
  }
  return {
    scanned: capsules.length,
    plansCreated,
    driftChecksCreated,
    ...(circuitBroken ? { circuitBroken: true as const } : {}),
  };
}

function hasExistingPlanForTuple(
  runs: readonly CapsuleSweepRun[],
  target: {
    readonly sourceSnapshotId?: string;
    readonly installConfigId?: string;
    readonly baseStateGeneration?: number;
  },
): boolean {
  if (!target.sourceSnapshotId) return false;
  const matching = runs.filter((run) => {
    if (run.type !== "plan") return false;
    if (run.sourceSnapshotId !== target.sourceSnapshotId) return false;
    if (
      target.baseStateGeneration !== undefined &&
      run.baseStateGeneration !== target.baseStateGeneration
    ) {
      return false;
    }
    if (
      target.installConfigId !== undefined &&
      run.installConfigId !== target.installConfigId
    ) {
      return false;
    }
    return true;
  });
  if (matching.length === 0) return false;
  if (matching.some((run) => run.status !== "failed")) return true;
  // Allow exactly one automatic retry when the sole prior failure for this
  // tuple was a stale_auto_plan that hit a verified platform fault (whose
  // first failure notification was suppressed), then stop recreating after
  // the second failure or any non-transient failure.
  if (matching.length === 1) {
    const only = matching[0]!;
    if (
      only.staleAutoPlan !== false &&
      isPlatformFaultRunErrorCode(only.errorCode)
    ) {
      return false;
    }
  }
  return true;
}

function isDriftCheckWithinCooldown(
  capsuleId: string,
  runs: readonly CapsuleSweepRun[],
  nowMs: number,
): boolean {
  const driftRuns = runs.filter((run) => run.type === "drift_check");
  if (driftRuns.length === 0) return false;
  // Sort newest-first when timestamps are present; preserve incoming order otherwise.
  const ordered = [...driftRuns].sort((left, right) => {
    const rightMs = runTimestampMs(right) ?? -1;
    const leftMs = runTimestampMs(left) ?? -1;
    return rightMs - leftMs;
  });
  const latest = ordered[0]!;
  const latestAtMs = runTimestampMs(latest);
  if (latestAtMs === undefined) return false;
  let consecutiveFailures = 0;
  for (const run of ordered) {
    if (run.status === "failed") {
      consecutiveFailures += 1;
      continue;
    }
    if (run.status === "succeeded") {
      break;
    }
  }
  const cooldownMs = driftCheckCooldownMs(capsuleId, consecutiveFailures);
  return nowMs - latestAtMs < cooldownMs;
}

function runTimestampMs(run: CapsuleSweepRun): number | undefined {
  const raw = run.finishedAt ?? run.createdAt;
  if (!raw) return undefined;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function deterministicCapsuleJitterRatio(capsuleId: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < capsuleId.length; i += 1) {
    hash ^= capsuleId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return (hash % 10_000) / 10_000;
}

function isSweepInfraFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const details =
    typeof (error as { readonly details?: unknown }).details === "object" &&
    (error as { readonly details?: unknown }).details !== null
      ? ((error as { readonly details?: Record<string, unknown> }).details ?? {})
      : undefined;
  const reason = typeof details?.reason === "string" ? details.reason : "";
  const message = `${reason} ${error.message}`;
  return /capacity[_\s-]?exhausted|container[_\s-]?unavailable|credential[_\s-]?service[_\s-]?unavailable|runner[_\s-]?infrastructure|run_quota_concurrency_exceeded|service unavailable|temporarily unavailable|too many requests|\b(?:429|500|502|503|504)\b|timed?\s*out|econnreset|econnrefused|fetch failed|d1_error|database is locked|storage unavailable/iu.test(
    message,
  );
}

function isPendingDriftCheck(run: Pick<Run, "type" | "status">): boolean {
  return run.type === "drift_check" &&
    (run.status === "queued" || run.status === "running");
}

function isPendingPlan(run: Pick<Run, "type" | "status">): boolean {
  return run.type === "plan" &&
    (run.status === "queued" ||
      run.status === "running" ||
      run.status === "waiting_approval");
}

function positiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.floor(value);
}
