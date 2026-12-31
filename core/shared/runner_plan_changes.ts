import { normalizePlanResourceScope } from "takosumi-contract";
import type { PlanResourceChange } from "@takosumi/internal/deploy-control-api";

/**
 * Both Runner transports forward the same value-free OpenTofu evidence.
 * A missing or partly unreadable list is unknown. An explicit [] is known
 * empty. Never infer a provider from the resource type or discard a marker
 * that prevents an unattended first installation.
 */
export function readRunnerPlanChanges(value: unknown): readonly PlanResourceChange[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const rows: PlanResourceChange[] = [];
  for (const row of value) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) return undefined;
    const { address, type, providerSource, actions, importing, moved, unverified, scope } =
      row as Record<string, unknown>;
    if (typeof address !== "string" || !address || typeof type !== "string" || !type ||
      !Array.isArray(actions) || actions.length === 0) return undefined;
    const allActions: string[] = [];
    for (const action of actions) {
      if (typeof action !== "string" || !action) return undefined;
      allActions.push(action);
    }
    const unsafe = unverified !== undefined ||
      (moved !== undefined && moved !== true) || (importing !== undefined && importing !== true) ||
      (providerSource !== undefined && (typeof providerSource !== "string" || !providerSource));
    const projectedScope = normalizePlanResourceScope(scope);
    rows.push({
      address, type, actions: allActions,
      ...(typeof providerSource === "string" && providerSource ? { providerSource } : {}),
      ...(importing === true ? { importing: true as const } : {}),
      ...(moved === true ? { moved: true as const } : {}),
      ...(unsafe ? { unverified: true as const } : {}),
      ...(projectedScope ? { scope: projectedScope } : {}),
    });
  }
  return rows;
}
