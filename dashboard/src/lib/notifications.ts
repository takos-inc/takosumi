/**
 * Shared notification-feed primitives.
 *
 * The app-owned page and bell share the server's bounded app Activity
 * projection. Legacy hosts retain a separate Workspace-scoped bell snapshot.
 * Both surfaces use the same failure predicate and count helper.
 *
 * Honesty contract (inherited from the original feed): only values the backend
 * already recorded as public-safe Activity metadata are surfaced — no invented
 * prices, formulas, or messages.
 */
import { createSignal, untrack } from "solid-js";
import {
  acknowledgeNotificationsOnServer,
  type ActivityEvent,
  listActivity,
} from "./control-api.ts";
import { clearDashboardBootstrapCache, fetchDashboardBootstrap } from "./dashboard-bootstrap.ts";

/** Max events fetched per Workspace and rendered in the merged feed. */
export const NOTIF_PER_WORKSPACE_LIMIT = 50;
export const NOTIF_FEED_LIMIT = 60;

/** An ActivityEvent plus the Workspace it came from (for cross-Workspace labelling). */
export interface FeedEntry {
  readonly event: ActivityEvent;
  readonly workspaceHandle: string;
}

/** Actions we treat as failures / needs-attention (danger styling + badge). */
export function isFailureAction(action: string): boolean {
  return (
    action === "run.failed" ||
    action === "capsule.drift_detected" ||
    action === "resource.drift_detected" ||
    action === "connection.revoked" ||
    // Auto-update failures carry failure-toned copy in describeEvent; keep the
    // icon/styling in step so they don't render with the neutral Bell.
    action === "capsule.auto_update_failed" ||
    action === "capsule.auto_update_apply_failed" ||
    // A scheduled deletion that stopped waits for the owner to decide.
    action === "capsule.uninstall_blocked" ||
    // Interface publication gave up; it stays down until someone retries it.
    action === "interface_materialization.dead_lettered"
  );
}

/** The app an event is about, when the backend recorded one. */
function eventAppKey(event: ActivityEvent): string | undefined {
  const recorded = (event.metadata ?? {}).capsuleId;
  const target =
    event.targetType === "capsule" && typeof event.targetId === "string"
      ? event.targetId.trim()
      : "";
  const id =
    typeof recorded === "string" && recorded.trim() ? recorded.trim() : target;
  // Capsule ids are never reused, but keep the key Workspace-scoped anyway.
  return id ? `${event.workspaceId}\u0000${id}` : undefined;
}

function eventTime(event: ActivityEvent): number {
  const at = Date.parse(event.createdAt);
  return Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY;
}

/** Removal is terminal for an app id: abandoned before apply (uninstall of a
 * never-applied app, or a discarded install) or torn down by a destroy. */
const APP_REMOVED_ACTIONS: ReadonlySet<string> = new Set([
  "capsule.abandoned",
  "run.destroyed",
]);

/** Failures a later successful apply or restore of the same app replaces. A failed
 * removal (destroy plan or destroy apply) is not replaced by an apply. */
function appliedRunSettles(event: ActivityEvent): boolean {
  const metadata = event.metadata ?? {};
  switch (event.action) {
    case "run.failed":
      return (
        metadata.operation !== "destroy" &&
        metadata.phase !== "destroy_apply" &&
        metadata.phase !== "destroy_plan"
      );
    case "capsule.drift_detected":
    case "resource.drift_detected":
    case "capsule.auto_update_failed":
    case "capsule.auto_update_apply_failed":
      return true;
    default:
      return false;
  }
}

const NON_DISMISSIBLE_PLAN_ERROR_CODES: ReadonlySet<string> = new Set([
  "runner_mutation_indeterminate",
  "apply_output_projection_failed",
  "capsule_lifecycle_action_failed",
]);

/** Failures a later succeeded plan or explicit plan dismissal settles (read-only plan failures only). */
function planEventSettles(event: ActivityEvent, allowDestroyPlan: boolean): boolean {
  const metadata = event.metadata ?? {};
  if (
    typeof metadata.errorCode === "string" &&
    NON_DISMISSIBLE_PLAN_ERROR_CODES.has(metadata.errorCode)
  ) {
    return false;
  }
  if (event.action === "capsule.auto_update_failed") return true;
  if (event.action !== "run.failed") return false;
  const phase = metadata.phase ?? metadata.runType;
  if (phase === "apply" || phase === "destroy_apply" || phase === "restore") return false;
  if (phase === "destroy_plan" || metadata.operation === "destroy") {
    return allowDestroyPlan;
  }
  return phase === "plan" || metadata.policyStatus === "deny" || metadata.errorCode === "policy_denied";
}

function isRemovalFailure(event: ActivityEvent): boolean {
  if (event.action === "capsule.uninstall_blocked") return true;
  if (event.action !== "run.failed") return false;
  const metadata = event.metadata ?? {};
  return (
    metadata.operation === "destroy" ||
    metadata.phase === "destroy_plan" ||
    metadata.phase === "destroy_apply" ||
    metadata.runType === "destroy_plan" ||
    metadata.runType === "destroy_apply"
  );
}

function isSuppressedConnectionRevocation(
  event: ActivityEvent,
  currentSubject: string | undefined,
): boolean {
  if (event.action !== "connection.revoked") return false;
  if (event.actorId === "dashboard-session") return true;
  if (currentSubject && event.actorId === currentSubject) return true;
  const metadata = event.metadata ?? {};
  if (metadata.unused === true || metadata.affectedCapsuleCount === 0) return true;
  // Standalone connection revocations without an affected app are suppressed;
  // any affected app surfaces `connection_unavailable` directly on its own state.
  return eventAppKey(event) === undefined;
}

/**
 * The failures in a feed that still need someone to act, as a set of the
 * feed's own events.
 *
 * A failure stops needing attention once later Activity of the same app
 * settles it: the app was removed (uninstalled, discarded or destroyed), a
 * later successful apply or restore replaced a failed review/apply/drift, a
 * succeeded or dismissed read-only plan settled an earlier plan failure,
 * screen materialization completed, drift cleared, or the owner cancelled an
 * uninstall. Self-deleted or unused `connection.revoked` events are suppressed.
 */
export function attentionEvents(
  entries: readonly FeedEntry[] | undefined,
  options?: { readonly currentSubject?: string },
): ReadonlySet<ActivityEvent> {
  const subject = options?.currentSubject ?? currentNotificationSubject;
  const removed = new Set<string>();
  const lastApplied = new Map<string, number>();
  const lastPlanSucceeded = new Map<string, number>();
  const lastPlanDismissed = new Map<string, number>();
  const lastMaterialized = new Map<string, number>();
  const lastDriftCleared = new Map<string, number>();
  const lastUninstallCancelled = new Map<string, number>();
  const latest = (times: Map<string, number>, key: string, at: number) => {
    if (at > (times.get(key) ?? Number.NEGATIVE_INFINITY)) times.set(key, at);
  };
  for (const { event } of entries ?? []) {
    const key = eventAppKey(event);
    if (!key) continue;
    const at = eventTime(event);
    if (APP_REMOVED_ACTIONS.has(event.action)) removed.add(key);
    else if (event.action === "run.applied" || event.action === "restore.succeeded") {
      latest(lastApplied, key, at);
    } else if (event.action === "run.plan_succeeded") {
      latest(lastPlanSucceeded, key, at);
    } else if (event.action === "run.plan_dismissed") {
      latest(lastPlanDismissed, key, at);
    } else if (event.action === "interface_materialization.completed") {
      latest(lastMaterialized, key, at);
    } else if (event.action === "capsule.drift_cleared") {
      latest(lastDriftCleared, key, at);
    } else if (event.action === "capsule.uninstall_cancelled") {
      latest(lastUninstallCancelled, key, at);
    }
  }
  const open = new Set<ActivityEvent>();
  for (const { event } of entries ?? []) {
    if (!isFailureAction(event.action)) continue;
    if (isSuppressedConnectionRevocation(event, subject)) continue;
    const key = eventAppKey(event);
    if (key) {
      if (removed.has(key)) continue;
      const at = eventTime(event);
      if (appliedRunSettles(event) && (lastApplied.get(key) ?? Number.NEGATIVE_INFINITY) > at) continue;
      if (
        planEventSettles(event, false) &&
        (lastPlanSucceeded.get(key) ?? Number.NEGATIVE_INFINITY) > at
      ) {
        continue;
      }
      if (
        planEventSettles(event, true) &&
        (lastPlanDismissed.get(key) ?? Number.NEGATIVE_INFINITY) > at
      ) {
        continue;
      }
      if (
        event.action === "interface_materialization.dead_lettered" &&
        (lastMaterialized.get(key) ?? Number.NEGATIVE_INFINITY) > at
      ) {
        continue;
      }
      if (
        (event.action === "capsule.drift_detected" || event.action === "resource.drift_detected") &&
        (lastDriftCleared.get(key) ?? Number.NEGATIVE_INFINITY) > at
      ) {
        continue;
      }
      if (
        isRemovalFailure(event) &&
        (lastUninstallCancelled.get(key) ?? Number.NEGATIVE_INFINITY) > at
      ) {
        continue;
      }
    }
    open.add(event);
  }
  return open;
}

// --- shared feed snapshot (TopBar badge + /notifications banner) -------------

/** Navigation-driven refresh throttle — no polling loop, just "don't refetch
 * the whole cross-Workspace trail on every route change". */
const NOTIF_FEED_TTL_MS = 30_000;

const [sharedFeed, setSharedFeed] = createSignal<
  readonly FeedEntry[] | undefined
>(undefined);
let sharedFeedFetchedAt = 0;
let sharedFeedScope = "";
let requestedSharedFeedScope = "";
const sharedFeedInflight = new Map<string, Promise<readonly FeedEntry[]>>();
let homeSessionFeed: Promise<readonly FeedEntry[]> | undefined;

interface WorkspaceFeedSnapshot {
  readonly workspaceId: string;
  readonly entries: readonly FeedEntry[];
  readonly fetchedAt: number;
}

const [workspaceFeedSnapshot, setWorkspaceFeedSnapshot] = createSignal<
  WorkspaceFeedSnapshot | undefined
>(undefined);
const workspaceFeedInflight = new Map<string, Promise<readonly FeedEntry[]>>();
let requestedWorkspaceId = "";
let notificationEpoch = 0;

/** The Home badge will refresh its previously loaded app feed on navigation. */
export function shouldShareHomeNotificationRead(): boolean {
  return requestedSharedFeedScope === "" && sharedFeedScope === "" && untrack(sharedFeed) !== undefined &&
    Date.now() - sharedFeedFetchedAt >= NOTIF_FEED_TTL_MS &&
    !sharedFeedInflight.has("");
}

/** While the session owner is reading the Home feed, share its settled snapshot. */
export function shareHomeNotificationRefresh(sessionRefresh: Promise<unknown>): void {
  const request: Promise<readonly FeedEntry[]> = sessionRefresh
    .then(() => homeSessionFeed === request ? untrack(sharedFeed) ?? [] : [])
    .finally(() => {
      if (homeSessionFeed === request) homeSessionFeed = undefined;
    });
  homeSessionFeed = request;
  void request.catch(() => undefined);
}

export interface LiveAttentionSummary {
  readonly needsAttentionApps: number;
  readonly pendingApprovals: number;
}

const [liveAttention, setLiveAttention] = createSignal<LiveAttentionSummary | undefined>(undefined);

/** Live TopBar badge count from actual needs_attention apps + pending approvals. */
export function liveAttentionBadgeCount(): number | undefined {
  const current = liveAttention();
  return current ? current.needsAttentionApps + current.pendingApprovals : undefined;
}

/** Update the live needs_attention app count immediately when Home loads apps. */
export function syncLiveNeedsAttentionAppsCount(needsAttentionApps: number): void {
  const count = Math.max(0, needsAttentionApps);
  const previous = untrack(liveAttention);
  // When the server did not provide `liveAttention` (older hosts or minimal mocks)
  // and Home reports 0 apps needing attention, keep `liveAttention` undefined so
  // TopBar preserves its legacy `attentionCount` fallback.
  if (previous === undefined && count === 0) return;
  setLiveAttention({
    needsAttentionApps: count,
    pendingApprovals: previous?.pendingApprovals ?? 0,
  });
}

export function primeHomeNotificationFeed(
  entries: readonly FeedEntry[],
  meta?: {
    readonly acknowledgedAt?: string;
    readonly liveAttention?: LiveAttentionSummary;
  },
): void {
  if (requestedSharedFeedScope !== "") return;
  sharedFeedFetchedAt = Date.now();
  sharedFeedScope = "";
  setSharedFeed(entries.slice(0, NOTIF_FEED_LIMIT));
  if (meta?.acknowledgedAt) syncServerNotificationAcknowledgedAt(meta.acknowledgedAt);
  if (meta?.liveAttention) setLiveAttention(meta.liveAttention);
}

/** Discard the previous session's snapshots and fence its pending reads. */
export function clearNotificationFeeds(): void {
  notificationEpoch++;
  clearDashboardBootstrapCache();
  setSharedFeed(undefined);
  setLiveAttention(undefined);
  currentNotificationSubject = undefined;
  serverAcknowledgedAt = 0;
  sharedFeedFetchedAt = 0;
  sharedFeedScope = "";
  requestedSharedFeedScope = "";
  sharedFeedInflight.clear();
  homeSessionFeed = undefined;
  setWorkspaceFeedSnapshot(undefined);
  requestedWorkspaceId = "";
  workspaceFeedInflight.clear();
  notifyAcknowledged();
}

/** Reactive last-loaded cross-Workspace feed (`undefined` before first load). */
export const notificationFeed = sharedFeed;

/** Last loaded badge feed for `workspaceId`, or `undefined` while that
 * Workspace has not been loaded. The snapshot is deliberately separate from
 * the cross-Workspace notifications page feed. */
export function workspaceNotificationFeed(
  workspaceId: string,
): readonly FeedEntry[] | undefined {
  const snapshot = workspaceFeedSnapshot();
  return snapshot?.workspaceId === workspaceId ? snapshot.entries : undefined;
}

/** Unsettled failures currently in the feed for a Workspace — the count both
 * the TopBar bell badge and the /notifications page's 要対応 banner show, from
 * one shared derivation ({@link attentionEvents}). The count is scoped to the
 * CURRENT Workspace when `workspaceId` is given — the feed itself stays
 * cross-Workspace (the page labels other Workspaces' entries). An empty/absent
 * `workspaceId` counts every Workspace. */
export function attentionCount(
  entries: readonly FeedEntry[] | undefined,
  workspaceId?: string,
): number {
  const seenBefore = readAcknowledgedAt();
  const open = attentionEvents(entries);
  return (entries ?? []).filter(
    (entry) =>
      open.has(entry.event) &&
      (!workspaceId || entry.event.workspaceId === workspaceId) &&
      !isAcknowledged(entry, seenBefore),
  ).length;
}

const ACK_STORAGE_KEY = "takosumi.notifications.acknowledgedAt";
const [acknowledgedVersion, setAcknowledgedVersion] = createSignal(0);
let currentNotificationSubject: string | undefined;
let serverAcknowledgedAt = 0;
let storageListenerInstalled = false;

function ackStorageKey(): string {
  return currentNotificationSubject
    ? `${ACK_STORAGE_KEY}:${currentNotificationSubject}`
    : ACK_STORAGE_KEY;
}

function ensureStorageListener(): void {
  if (storageListenerInstalled) return;
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  storageListenerInstalled = true;
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key === ackStorageKey() || event.key === ACK_STORAGE_KEY) {
      notifyAcknowledged();
    }
  });
}

/** Scope the local acknowledgement watermark to the signed-in account subject. */
export function setNotificationSubject(subject: string | undefined): void {
  const normalized = subject?.trim() || undefined;
  if (currentNotificationSubject === normalized) return;
  currentNotificationSubject = normalized;
  serverAcknowledgedAt = 0;
  notifyAcknowledged();
}

/** Merge a server-persisted acknowledgement watermark monotonically. */
export function syncServerNotificationAcknowledgedAt(iso: string | undefined): void {
  if (!iso) return;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return;
  let changed = false;
  if (parsed > serverAcknowledgedAt) {
    serverAcknowledgedAt = parsed;
    changed = true;
  }
  if (typeof localStorage !== "undefined") {
    try {
      const key = ackStorageKey();
      const existing = localStorage.getItem(key);
      const existingMs = existing ? Date.parse(existing) : Number.NaN;
      if (!Number.isFinite(existingMs) || parsed > existingMs) {
        localStorage.setItem(key, new Date(parsed).toISOString());
        changed = true;
      }
    } catch {
      // Ignore restricted storage environments; in-memory server watermark still applies.
    }
  }
  if (changed) notifyAcknowledged();
}

/**
 * Read the "everything up to here has been seen" mark.
 *
 * Scoped per account subject in `localStorage` and merged monotonically with
 * the server-persisted watermark so clearing notifications persists across
 * tabs and devices without leaking between accounts.
 */
export function readAcknowledgedAt(): number {
  ensureStorageListener();
  void acknowledgedVersion();
  let localMs = 0;
  if (typeof localStorage !== "undefined") {
    try {
      const raw = localStorage.getItem(ackStorageKey());
      const value = raw ? Date.parse(raw) : Number.NaN;
      if (Number.isFinite(value)) localMs = value;
    } catch {
      // Storage unavailable.
    }
  }
  return Math.max(serverAcknowledgedAt, localMs);
}

export function isNotificationAcknowledged(entry: FeedEntry, seenBefore: number): boolean {
  if (seenBefore === 0) return false;
  const at = Date.parse(entry.event.createdAt);
  return Number.isFinite(at) && at <= seenBefore;
}

function isAcknowledged(entry: FeedEntry, seenBefore: number): boolean {
  return isNotificationAcknowledged(entry, seenBefore);
}

/** Mark every currently-known event as seen (locally + persisted on server). */
export function acknowledgeNotifications(
  entries: readonly FeedEntry[] | undefined,
): void {
  const newest = (entries ?? []).reduce((max, entry) => {
    const at = Date.parse(entry.event.createdAt);
    return Number.isFinite(at) && at > max ? at : max;
  }, 0);
  const currentMark = readAcknowledgedAt();
  const mark = Math.max(currentMark, newest > 0 ? newest : Date.now());
  const iso = new Date(mark).toISOString();
  let storedLocally = false;
  if (typeof localStorage !== "undefined") {
    try {
      localStorage.setItem(ackStorageKey(), iso);
      storedLocally = true;
    } catch {
      // Ignore storage failures; server persistence and in-memory state still update.
    }
  }
  if (currentNotificationSubject || !storedLocally) {
    serverAcknowledgedAt = mark;
  }
  notifyAcknowledged();
  if (currentNotificationSubject && typeof fetch === "function") {
    void acknowledgeNotificationsOnServer(iso)
      .then((saved) => {
        if (saved?.acknowledgedAt) syncServerNotificationAcknowledgedAt(saved.acknowledgedAt);
      })
      .catch(() => undefined);
  }
}

const ackListeners = new Set<() => void>();
export function onNotificationsAcknowledged(listener: () => void): () => void {
  ackListeners.add(listener);
  return () => ackListeners.delete(listener);
}
function notifyAcknowledged(): void {
  setAcknowledgedVersion((n) => n + 1);
  for (const listener of [...ackListeners]) listener();
}

/**
 * Loads (or re-loads) the shared feed snapshot. TTL-throttled unless `force`;
 * concurrent callers share one in-flight request. Rejects only when the
 * Workspace list itself is unreachable (per-Workspace activity failures are
 * already absorbed by {@link loadNotificationFeed}).
 */
export async function refreshNotificationFeed(
  options: {
    readonly force?: boolean;
    readonly selectedWorkspaceId?: string;
  } = {},
): Promise<readonly FeedEntry[]> {
  const scope = options.selectedWorkspaceId?.trim() ?? "";
  if (!options.force && !scope && homeSessionFeed) return homeSessionFeed;
  // A navigation effect may call this cache accessor. Cache invalidation must
  // not subscribe that effect and restart a read during session teardown.
  const current = untrack(sharedFeed);
  if (
    !options.force &&
    current !== undefined &&
    sharedFeedScope === scope &&
    Date.now() - sharedFeedFetchedAt < NOTIF_FEED_TTL_MS
  ) {
    return current;
  }
  requestedSharedFeedScope = scope;
  const currentInflight = sharedFeedInflight.get(scope);
  if (currentInflight) return currentInflight;
  const epoch = notificationEpoch;
  const request = (async () => {
    const bootstrap = await fetchDashboardBootstrap({
      includeNotifications: true,
      selectedWorkspaceId: scope || undefined,
    });
    if (!Array.isArray(bootstrap?.notifications)) {
      throw new Error("Dashboard notification projection is unavailable");
    }
    const entries = bootstrap.notifications.slice(0, NOTIF_FEED_LIMIT);
    if (notificationEpoch === epoch && requestedSharedFeedScope === scope) {
      sharedFeedFetchedAt = Date.now();
      sharedFeedScope = scope;
      setSharedFeed(entries);
      if (bootstrap.session?.subject) {
        setNotificationSubject(bootstrap.session.subject);
      }
      if (bootstrap.notificationsAcknowledgedAt) {
        syncServerNotificationAcknowledgedAt(bootstrap.notificationsAcknowledgedAt);
      }
      if (bootstrap.liveAttention) {
        setLiveAttention(bootstrap.liveAttention);
      }
    }
    return entries;
  })().finally(() => {
    if (sharedFeedInflight.get(scope) === request) {
      sharedFeedInflight.delete(scope);
    }
  });
  sharedFeedInflight.set(scope, request);
  return request;
}

/**
 * Refresh the TopBar badge from exactly one Workspace Activity endpoint.
 *
 * Navigation used to call {@link refreshNotificationFeed}, which first listed
 * every Workspace and then opened one Activity request for every result. A
 * user with N Workspaces therefore paid N+1 API requests on ordinary shell
 * navigation. This path is intentionally scoped and bounded to one request.
 */
export async function refreshWorkspaceNotificationFeed(
  workspaceId: string,
  options: { readonly force?: boolean } = {},
): Promise<readonly FeedEntry[]> {
  const normalizedWorkspaceId = workspaceId.trim();
  if (!normalizedWorkspaceId) return [];
  requestedWorkspaceId = normalizedWorkspaceId;

  const current = untrack(workspaceFeedSnapshot);
  if (
    !options.force &&
    current?.workspaceId === normalizedWorkspaceId &&
    Date.now() - current.fetchedAt < NOTIF_FEED_TTL_MS
  ) {
    return current.entries;
  }

  const currentInflight = workspaceFeedInflight.get(normalizedWorkspaceId);
  if (currentInflight) return currentInflight;
  const epoch = notificationEpoch;

  const request = listActivity(normalizedWorkspaceId, NOTIF_PER_WORKSPACE_LIMIT)
    .then((events): readonly FeedEntry[] =>
      events.slice(0, NOTIF_FEED_LIMIT).map((event) => ({
        event,
        // The badge never renders the handle. Keeping this non-secret field
        // deterministic avoids a Workspace-list read solely for decoration.
        workspaceHandle: normalizedWorkspaceId,
      })),
    )
    .then((entries) => {
      if (notificationEpoch === epoch && requestedWorkspaceId === normalizedWorkspaceId) {
        setWorkspaceFeedSnapshot({
          workspaceId: normalizedWorkspaceId,
          entries,
          fetchedAt: Date.now(),
        });
      }
      return entries;
    })
    .finally(() => {
      if (workspaceFeedInflight.get(normalizedWorkspaceId) === request) {
        workspaceFeedInflight.delete(normalizedWorkspaceId);
      }
    });
  workspaceFeedInflight.set(normalizedWorkspaceId, request);
  return request;
}
