/**
 * Lightweight shared signal for the live needs-attention badge count.
 *
 * Kept separate from `notifications.ts` so the always-mounted shell
 * (`UserMenu`) and Home (`AppListView`) can read or update the live badge
 * count without eagerly loading the full Activity notification feed module.
 */
import { createSignal, untrack } from "solid-js";
import { registerControlSessionReset } from "./control-session-bridge.ts";

export interface LiveAttentionSummary {
  readonly needsAttentionApps: number;
  readonly pendingApprovals: number;
}

const [liveAttention, setLiveAttention] = createSignal<
  LiveAttentionSummary | undefined
>(undefined);

/** Live menu count from actual needs_attention apps + pending approvals. */
export function liveAttentionBadgeCount(): number | undefined {
  const current = liveAttention();
  return current
    ? current.needsAttentionApps + current.pendingApprovals
    : undefined;
}

/** Store the server-projected live attention summary (from dashboard bootstrap). */
export function setLiveAttentionSummary(
  summary: LiveAttentionSummary | undefined,
): void {
  setLiveAttention(summary);
}

/** Update the live needs_attention app count immediately when Home loads apps. */
export function syncLiveNeedsAttentionAppsCount(
  needsAttentionApps: number,
): void {
  const count = Math.max(0, needsAttentionApps);
  const previous = untrack(liveAttention);
  // When the server did not provide `liveAttention` (older hosts or minimal mocks)
  // and Home reports 0 apps needing attention, keep `liveAttention` undefined so
  // the menu preserves its legacy `attentionCount` fallback.
  if (previous === undefined && count === 0) return;
  setLiveAttention({
    needsAttentionApps: count,
    pendingApprovals: previous?.pendingApprovals ?? 0,
  });
}

/** Discard live attention counts on session change / teardown. */
export function clearLiveAttention(): void {
  setLiveAttention(undefined);
}

registerControlSessionReset(clearLiveAttention);
