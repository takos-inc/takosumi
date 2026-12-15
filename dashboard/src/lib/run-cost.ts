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
import { locale, t, type MessageKey } from "../i18n/index.ts";
import type { RunCostInfo } from "./control-api.ts";

/** One Run cost read. A failure is kept as `unavailable`, never as "no cost". */
export type RunCostRead =
  | { readonly status: "loaded"; readonly cost: RunCostInfo }
  | { readonly status: "unavailable" };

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
  | { readonly kind: "unavailable" };

/** Reads a Run's cost without letting a failure pass as "no cost". */
export async function readRunCost(
  read: () => Promise<RunCostInfo>,
  expectedRunId: string,
): Promise<RunCostRead> {
  try {
    const cost = await read();
    // A previous Plan's decision must never arm this Plan's install.
    if (
      !cost || !expectedRunId || cost.runId !== expectedRunId ||
      typeof cost.blocked !== "boolean"
    ) {
      return { status: "unavailable" };
    }
    if (!Array.isArray(cost.reasons) ||
      !cost.reasons.every((reason) => typeof reason === "string")) {
      // The refusal is authoritative even if its explanation cannot render.
      return cost.blocked
        ? { status: "loaded", cost: { ...cost, reasons: [] } }
        : { status: "unavailable" };
    }
    return { status: "loaded", cost };
  } catch {
    // Best-effort: a failed read never breaks the deploy UI, but it surfaces
    // as an unknown cost instead of disappearing.
    return { status: "unavailable" };
  }
}

export function runCostDisplayState(read: RunCostRead): RunCostDisplayState {
  if (read.status === "unavailable") return { kind: "unavailable" };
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

const RUN_COST_REASON_KEYS = {
  monthly_spending_limit: "run.cost.monthlyLimit",
  insufficient_funds: "run.cost.insufficientFunds",
  payment_delinquent: "run.cost.paymentDelinquent",
  payment_required: "run.cost.paymentRequired",
  wallet_unavailable: "run.cost.walletUnavailable",
  wallet_renewal_required: "run.cost.walletRenewalRequired",
} as const satisfies Record<string, MessageKey>;

export function formatRunCostReason(reason: string): string {
  const key = Object.hasOwn(RUN_COST_REASON_KEYS, reason)
    ? RUN_COST_REASON_KEYS[reason as keyof typeof RUN_COST_REASON_KEYS]
    : undefined;
  return key ? t(key) : reason;
}

export function formatUsdMicros(value: number): string {
  return new Intl.NumberFormat(locale() === "ja" ? "ja-JP" : "en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: value % 10_000 === 0 ? 2 : 6,
  }).format(value / 1_000_000);
}
