import type { UsageEvent } from "../../../lib/control-api.ts";

/** The server supplies each rolling window. Never infer a quota from a page
 * of history, since events and quota-counted runs are different things. */
export function quotaBalance(used: number, limit: number) {
  if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(limit) || limit <= 0) {
    return undefined;
  }
  return {
    remaining: Math.max(0, limit - used),
    usedPercent: Math.min(1, used / limit) * 100,
  };
}

/** A normal run counts against every configured time window. Concurrency
 * is separate. A missing or invalid balance must not look like headroom. */
export function remainingRuns(windows: readonly { readonly balance: ReturnType<typeof quotaBalance> }[]) {
  let remaining: number | undefined;
  for (const { balance } of windows) {
    if (!balance) return undefined;
    remaining = Math.min(remaining ?? balance.remaining, balance.remaining);
  }
  return remaining;
}

export interface AppUsageGroup {
  readonly events: UsageEvent[];
  minutes?: number;
  operations?: number;
}

/** Only aggregate the rows in view. IDs stay local, and no price is inferred
 * from quantities, amounts missing a rating, or a partial page. */
export function groupLoadedUsage(events: readonly UsageEvent[]) {
  const groups = new Map<string, AppUsageGroup>();
  for (const event of events) {
    const key = event.capsuleId ?? "";
    let group = groups.get(key);
    if (!group) {
      group = { events: [] };
      groups.set(key, group);
    }
    group.events.push(event);
    if (!Number.isFinite(event.quantity) || event.quantity < 0) continue;
    if (event.kind === "runner_minute") group.minutes = (group.minutes ?? 0) + event.quantity;
    if (event.kind === "operation") group.operations = (group.operations ?? 0) + event.quantity;
  }
  return groups;
}

/** Sum only recorded, priced events in this group. The caller labels how
 * many of the loaded records contributed; never treat an unrated row as $0. */
export function usageEstimate(events: readonly UsageEvent[]) {
  let micros = 0;
  let priced = 0;
  for (const event of events) {
    if (event.ratingStatus !== "rated") continue;
    if (!Number.isSafeInteger(event.usdMicros) || event.usdMicros < 0) return undefined;
    micros += event.usdMicros;
    if (!Number.isSafeInteger(micros)) return undefined;
    priced++;
  }
  return priced ? { micros, priced } : undefined;
}
