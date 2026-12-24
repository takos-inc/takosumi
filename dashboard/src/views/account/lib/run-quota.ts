import type { RunQuotaUsageSummary } from "../../../lib/control-api.ts";
import { t, type MessageKey } from "../../../i18n/index.ts";

export interface RunQuotaDisplayRow {
  readonly key:
    | "active"
    | "today"
    | "month"
    | "apps"
    | "connections"
    | "sources";
  readonly labelKey: MessageKey;
  readonly ratioKey: "billing.quota.ratioRuns" | "billing.quota.ratioItems";
  readonly used: number;
  readonly limit: number;
}

/** Projects configured free-tier quota limits into ordered user-facing rows. */
export function runQuotaDisplayRows(
  quota: RunQuotaUsageSummary | undefined,
  view: "account" | "usage" = "account",
): readonly RunQuotaDisplayRow[] {
  if (!quota) return [];
  const rows: RunQuotaDisplayRow[] = [];
  if (quota.maxPerDay !== undefined) {
    rows.push({
      key: "today",
      labelKey: "billing.quota.today",
      ratioKey: "billing.quota.ratioRuns",
      used: quota.usedToday,
      limit: quota.maxPerDay,
    });
  }
  if (quota.maxPerMonth !== undefined) {
    rows.push({
      key: "month",
      labelKey: "billing.quota.month",
      ratioKey: "billing.quota.ratioRuns",
      used: quota.usedMonth,
      limit: quota.maxPerMonth,
    });
  }
  if (quota.maxConcurrent !== undefined) {
    rows.push({
      key: "active",
      labelKey: "billing.quota.active",
      ratioKey: "billing.quota.ratioRuns",
      used: quota.active,
      limit: quota.maxConcurrent,
    });
  }
  if (quota.resources?.maxCapsules !== undefined) {
    rows.push({
      key: "apps",
      labelKey: "billing.quota.apps",
      ratioKey: "billing.quota.ratioItems",
      used: quota.resources.capsules,
      limit: quota.resources.maxCapsules,
    });
  }
  if (quota.resources?.maxConnections !== undefined) {
    rows.push({
      key: "connections",
      labelKey: "billing.quota.connections",
      ratioKey: "billing.quota.ratioItems",
      used: quota.resources.connections,
      limit: quota.resources.maxConnections,
    });
  }
  if (view === "usage" && quota.resources?.maxSources !== undefined) {
    rows.push({
      key: "sources",
      labelKey: "billing.quota.sources",
      ratioKey: "billing.quota.ratioItems",
      used: quota.resources.sources,
      limit: quota.resources.maxSources,
    });
  }
  return rows;
}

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

/** Keep the compact link to two metrics and lead with the period that
 * actually limits the next run. Prefer a full concurrency row to app counts. */
export function compactRunQuotaDisplayRows(rows: readonly RunQuotaDisplayRow[]): readonly RunQuotaDisplayRow[] {
  let period: RunQuotaDisplayRow | undefined;
  let least = Infinity;
  for (const row of rows) {
    if (row.key !== "today" && row.key !== "month") continue;
    const balance = quotaBalance(row.used, row.limit);
    if (balance && balance.remaining < least) {
      period = row;
      least = balance.remaining;
    }
  }
  const busy = rows.find(row => row.key === "active" && quotaBalance(row.used, row.limit)?.remaining === 0);
  const apps = rows.find(row => row.key === "apps");
  const priority = [period, busy, apps].filter(row => row !== undefined);
  return (priority.length ? priority : rows).slice(0, 2);
}

/** Whole minutes in the per-run limit. Smaller units are preserved by the label. */
export function runQuotaMaxDurationMinutes(
  quota: RunQuotaUsageSummary | undefined,
): number | undefined {
  if (
    quota?.maxDurationMs === undefined ||
    !Number.isFinite(quota.maxDurationMs) ||
    quota.maxDurationMs <= 0
  ) {
    return undefined;
  }
  return Math.floor(quota.maxDurationMs / 60_000);
}

export function runQuotaDurationLabel(quota: RunQuotaUsageSummary | undefined): string | undefined {
  const minutes = runQuotaMaxDurationMinutes(quota);
  if (minutes === undefined || quota?.maxDurationMs === undefined) return undefined;
  const seconds = (quota.maxDurationMs % 60_000) / 1000;
  if (seconds === 0) return t("billing.quota.durationMinutes", { minutes });
  if (minutes === 0) return t("billing.quota.durationSeconds", { seconds });
  return t("billing.quota.durationMixed", { minutes, seconds });
}
