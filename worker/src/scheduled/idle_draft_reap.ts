/**
 * Bounded scheduled auto-reap for untouched unapplied draft Capsules.
 *
 * A Capsule created during an install flow that never had an `apply`,
 * `destroy`, or `restore` run started (`status === "pending"`,
 * `!currentStateVersionId`, `currentStateGeneration === 0`, `!runtimeSafety`)
 * and has been idle for more than 24 hours is automatically abandoned via the
 * existing `abandonUnappliedCapsule` flow so abandoned wizard drafts do not
 * linger forever in the ledger or clutter UI lists.
 *
 * Any Capsule that has EVER started an `apply` / `destroy` / `restore` run or
 * carries durable runtime safety evidence is NEVER touched (both the store
 * query and `abandonUnappliedCapsule` independently enforce this fence).
 */

import type { Capsule } from "takosumi-contract/capsules";

/** Idle age threshold before an untouched unapplied draft Capsule is reaped (24h). */
export const IDLE_DRAFT_REAP_AGE_MS = 24 * 60 * 60 * 1000;

/** Bounded maximum number of idle draft Capsules scanned per cron tick. */
export const IDLE_DRAFT_REAP_LIMIT = 20;

/** Reason recorded on the `capsule.abandoned` Activity event. */
export const IDLE_DRAFT_REAP_REASON = "idle_draft_auto_reap";

export interface IdleDraftReapOperations {
  /** Lists up to `limit` untouched unapplied drafts older than `cutoffIso`. */
  listIdleDraftCapsulesForReap(
    cutoffIso: string,
    limit: number,
  ): Promise<readonly Capsule[]>;
  /** Existing canonical no-state abandonment path (enforces runtimeSafety & CAS). */
  abandonUnappliedCapsule(
    capsuleId: string,
    reason: string,
    options?: { readonly idleReapCutoffMs?: number },
  ): Promise<unknown>;
}

export interface IdleDraftReapOptions {
  /** Injectable clock (default `Date.now`). */
  readonly now?: () => number;
  /** Maximum drafts scanned per tick (default {@link IDLE_DRAFT_REAP_LIMIT}). */
  readonly limit?: number;
  /** Idle age threshold in ms (default {@link IDLE_DRAFT_REAP_AGE_MS}). */
  readonly maxIdleAgeMs?: number;
}

export interface IdleDraftReapResult {
  readonly scanned: number;
  readonly abandoned: number;
  readonly skipped: number;
}

export async function reapIdleDraftCapsules(
  operations: IdleDraftReapOperations,
  options: IdleDraftReapOptions = {},
): Promise<IdleDraftReapResult> {
  const limit =
    options.limit === undefined
      ? IDLE_DRAFT_REAP_LIMIT
      : Number.isFinite(options.limit) && options.limit > 0
        ? Math.floor(options.limit)
        : 0;
  if (limit === 0) return { scanned: 0, abandoned: 0, skipped: 0 };
  const maxIdleAgeMs =
    options.maxIdleAgeMs !== undefined &&
    Number.isFinite(options.maxIdleAgeMs) &&
    options.maxIdleAgeMs >= 0
      ? options.maxIdleAgeMs
      : IDLE_DRAFT_REAP_AGE_MS;
  const nowMs = (options.now ?? Date.now)();
  const cutoffMs = nowMs - maxIdleAgeMs;
  const cutoffIso = new Date(cutoffMs).toISOString();
  const candidates = await operations.listIdleDraftCapsulesForReap(
    cutoffIso,
    limit,
  );
  let abandoned = 0;
  let skipped = 0;
  for (const capsule of candidates) {
    // Defense in depth: re-verify candidate invariants before calling abandon.
    if (
      capsule.status !== "pending" ||
      capsule.currentStateVersionId !== undefined ||
      (capsule.currentStateGeneration ?? 0) > 0 ||
      capsule.updatedAt >= cutoffIso
    ) {
      skipped += 1;
      continue;
    }
    try {
      await operations.abandonUnappliedCapsule(
        capsule.id,
        IDLE_DRAFT_REAP_REASON,
        { idleReapCutoffMs: cutoffMs },
      );
      abandoned += 1;
    } catch {
      // Races with an active apply, runtimeSafety evidence, or management
      // drain are expected and leave the Capsule untouched for human review.
      skipped += 1;
    }
  }
  return {
    scanned: candidates.length,
    abandoned,
    skipped,
  };
}
