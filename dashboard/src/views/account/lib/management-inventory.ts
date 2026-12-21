import type { RunQuotaUsageSummary } from "../../../lib/control-api-core.ts";

/** Current inventory only. Usage events are a partial history, never a storage gauge. */
export function managementInventory(quota: RunQuotaUsageSummary | undefined) {
  const resources = quota?.resources;
  if (!resources) return [];
  const rows = [
    { label: "billing.quota.apps", count: resources.capsules, limit: resources.maxCapsules },
    { label: "billing.quota.connections", count: resources.connections, limit: resources.maxConnections },
    { label: "billing.quota.sources", count: resources.sources, limit: resources.maxSources },
  ] as const;
  // Capped resources already show their counts alongside the actual limits.
  return rows.filter(row => row.limit === undefined && Number.isSafeInteger(row.count) && row.count >= 0);
}
