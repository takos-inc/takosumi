import type { UsageEvent } from "../../../lib/control-api.ts";

/** A time is a server estimate for the full rolling window, never a local
 * calculation from the history. Do not display malformed or partial values. */
export function rollingSlotTime(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:00\.000Z$/u.test(value)) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? ms : undefined;
}

/** Dates of the displayed records, not a billing period. The account reader
 * confirms timestamp order, so extending a long history needs only its two
 * endpoints. An unknown date must not turn into a misleading range. */
export function usageDateRange(
  rows: readonly Pick<UsageEvent, "createdAt">[],
  language: string,
  now = new Date(),
): string | undefined {
  if (!rows.length || !Intl.DateTimeFormat.prototype.formatRange) return undefined;
  const from = rows[rows.length - 1]!.createdAt;
  const to = rows[0]!.createdAt;
  if (typeof from !== "string" || typeof to !== "string") return undefined;
  const oldest = new Date(from);
  const newest = new Date(to);
  if (!Number.isFinite(oldest.getTime()) || !Number.isFinite(newest.getTime()) || oldest > newest) return undefined;
  const sameYear = oldest.getFullYear() === now.getFullYear() && newest.getFullYear() === now.getFullYear();
  return new Intl.DateTimeFormat(language, {
    ...(sameYear ? {} : { year: "numeric" }),
    month: language === "ja-JP" ? "numeric" : "short",
    day: "numeric",
  }).formatRange(oldest, newest);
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
