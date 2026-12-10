import type { RunQuotaUsageSummary } from "../../../lib/control-api.ts";
import type { MessageKey } from "../../../i18n/index.ts";

export interface RunQuotaDisplayRow {
  readonly key:
    | "active"
    | "today"
    | "month"
    | "apps"
    | "connections";
  readonly labelKey: MessageKey;
  readonly ratioKey: "billing.quota.ratioRuns" | "billing.quota.ratioItems";
  readonly used: number;
  readonly limit: number;
}

/** Projects configured free-tier quota limits into ordered user-facing rows. */
export function runQuotaDisplayRows(
  quota: RunQuotaUsageSummary | undefined,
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
  return rows;
}

/** Projects configured per-run duration cap (`maxDurationMs`) in whole minutes. */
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
  return Math.max(1, Math.round(quota.maxDurationMs / 60_000));
}
