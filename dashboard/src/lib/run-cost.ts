/**
 * Run cost read and display-state mapping behind the pre-apply cost summary
 * (components/run/CostSummary.tsx).
 *
 * Product rule: an unknown cost is shown as unknown, never as free. A failed
 * cost read therefore stays its own state instead of collapsing into "nothing
 * to show". The absence of a USD estimate is distinct from a rated zero.
 * Hosts can display non-USD pricing on their own account pages. Every
 * amount here is the backend's plan-time value.
 */
import { locale } from "../i18n/index.ts";
import type { RunCostInfo } from "./control-api.ts";

/** One Run cost read. A failure is kept as `unavailable`, never as "no cost". */
export type RunCostRead =
  | { readonly status: "loaded"; readonly cost: RunCostInfo }
  | { readonly status: "unavailable"; readonly refusedRunId?: string };

/**
 * What the cost summary can honestly say about one read:
 * - `estimated`: a price policy rated the change with a positive estimate;
 * - `unrated`: this projection has no USD estimate for the run;
 * - `rated_zero`: a price policy rated the change at zero;
 * - `not_applicable`: disabled showback with no additional host evidence;
 * - `unavailable`: the cost read failed (unknown).
 * A host's `blocked` decision and its `reasons` stay on the loaded cost,
 * orthogonal to the kind.
 */
export type RunCostDisplayState =
  | {
      readonly kind: "estimated";
      readonly cost: RunCostInfo;
      readonly estimatedUsdMicros: number;
    }
  | { readonly kind: "unrated"; readonly cost: RunCostInfo }
  | { readonly kind: "rated_zero"; readonly cost: RunCostInfo }
  | { readonly kind: "not_applicable"; readonly cost: RunCostInfo }
  | { readonly kind: "unavailable"; readonly blocked?: true };

/** Reads a Run's cost without letting a failure pass as "no cost". */
export async function readRunCost(
  read: () => Promise<RunCostInfo>,
  expectedRunId: string,
  previous?: RunCostRead,
): Promise<RunCostRead> {
  // A billing trip cannot authorize a deployment. After a refusal, only a
  // fresh decision for this Plan can lift it. Do not retain stale amounts or
  // reasons on an unavailable read.
  const unavailable = (): RunCostRead => {
    const refused = previous?.status === "loaded"
      ? previous.cost.blocked && previous.cost.runId === expectedRunId
      : previous?.refusedRunId === expectedRunId;
    if (expectedRunId && refused) {
      return { status: "unavailable", refusedRunId: expectedRunId };
    }
    return { status: "unavailable" };
  };
  try {
    const cost = await read();
    // A previous Plan's decision must never arm this Plan's install.
    if (
      !cost || !expectedRunId || cost.runId !== expectedRunId ||
      typeof cost.blocked !== "boolean"
    ) {
      return unavailable();
    }
    if (!Array.isArray(cost.reasons) ||
      !cost.reasons.every((reason) => typeof reason === "string")) {
      // The refusal is authoritative even if its explanation cannot render.
      return cost.blocked
        ? { status: "loaded", cost: { ...cost, reasons: [] } }
        : unavailable();
    }
    return { status: "loaded", cost };
  } catch {
    return unavailable();
  }
}

export function runCostDisplayState(read: RunCostRead): RunCostDisplayState {
  if (read.status === "unavailable") {
    return read.refusedRunId
      ? { kind: "unavailable", blocked: true }
      : { kind: "unavailable" };
  }
  const cost = read.cost;
  // Keep the host's blocked decision even when the estimate is unusable.
  if (
    cost.ratingStatus === "unrated" ||
    !Number.isSafeInteger(cost.estimatedUsdMicros) ||
    cost.estimatedUsdMicros < 0
  ) return { kind: "unrated", cost };

  // Disabled showback only describes the USD projection. Any extra host
  // evidence needs review. Never interpret host fields or convert amounts.
  if (cost.billingMode === "disabled") {
    const extra = cost.extension;
    const empty = extra === undefined ||
      (extra !== null && typeof extra === "object" &&
        !Array.isArray(extra) && Object.keys(extra).length === 0);
    return cost.ratingStatus === "not_applicable" &&
        cost.estimatedUsdMicros === 0 && empty
      ? { kind: "not_applicable", cost }
      : { kind: "unrated", cost };
  }
  if (cost.billingMode !== "showback" || cost.ratingStatus !== "rated") {
    return { kind: "unrated", cost };
  }
  if (cost.estimatedUsdMicros > 0) {
    return {
      kind: "estimated",
      cost,
      estimatedUsdMicros: cost.estimatedUsdMicros,
    };
  }
  return { kind: "rated_zero", cost };
}

/**
 * True when the summary has something to say. Unknown costs (`unrated`,
 * `unavailable`) always do. A rated zero or plain disabled showback has
 * no line of its own and only shows a host's blocked decision.
 */
export function runCostDisplayHasContent(state: RunCostDisplayState): boolean {
  switch (state.kind) {
    case "estimated":
    case "unrated":
    case "unavailable":
      return true;
    case "rated_zero":
    case "not_applicable":
      return state.cost.blocked;
  }
}

export function formatUsdMicros(value: number): string {
  return new Intl.NumberFormat(locale() === "ja" ? "ja-JP" : "en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: value % 10_000 === 0 ? 2 : 6,
  }).format(value / 1_000_000);
}
