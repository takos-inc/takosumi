import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { en } from "../../../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../../../dashboard/src/i18n/ja.ts";
import type { ActivityEvent } from "../../../../../dashboard/src/lib/control-api.ts";
import {
  activityServiceName,
  describeActivityEvent,
} from "../../../../../dashboard/src/lib/activity-copy.ts";
import { activityEventHref } from "../../../../../dashboard/src/lib/activity-links.ts";
import { isFailureAction } from "../../../../../dashboard/src/lib/notifications.ts";
import { locale, setLocale } from "../../../../../dashboard/src/i18n/index.ts";

const notificationsSource = readFileSync(
  resolve(
    import.meta.dir,
    "../../../../../dashboard/src/views/notifications/NotificationsView.tsx",
  ),
  "utf8",
);
const topBarSource = readFileSync(
  resolve(
    import.meta.dir,
    "../../../../../dashboard/src/views/account/components/shell/TopBar.tsx",
  ),
  "utf8",
);
const userMenuSource = readFileSync(
  resolve(
    import.meta.dir,
    "../../../../../dashboard/src/views/account/components/auth/UserMenu.tsx",
  ),
  "utf8",
);
const userMenuPopoverSource = readFileSync(
  resolve(
    import.meta.dir,
    "../../../../../dashboard/src/views/account/components/auth/UserMenuPopover.tsx",
  ),
  "utf8",
);
const activityCopySource = readFileSync(
  resolve(import.meta.dir, "../../../../../dashboard/src/lib/activity-copy.ts"),
  "utf8",
);
const serviceNamesSource = readFileSync(
  resolve(import.meta.dir, "../../../../../dashboard/src/lib/service-names.ts"),
  "utf8",
);
const notificationsLibSource = readFileSync(
  resolve(import.meta.dir, "../../../../../dashboard/src/lib/notifications.ts"),
  "utf8",
);

describe("Notifications", () => {
  test("does not credit a dependency when the app's own source changed", () => {
    expect(activityCopySource).toContain(
      'metaString(m, "reason") === "source_ref_changed"',
    );
    expect(ja["notif.event.staleSourceNamed"]).toContain("{name}");
    expect(en["notif.event.staleSourceNamed"]).toContain("{name}");
    const previousLocale = locale();
    const event: ActivityEvent = {
      id: "stale-source-event",
      workspaceId: "ws_alpha",
      action: "capsule.stale",
      targetType: "capsule",
      targetId: "cap_app",
      metadata: {
        reason: "source_ref_changed",
        producerCapsuleName: "Upstream service",
      },
      createdAt: "2026-10-13T00:00:00.000Z",
    };
    try {
      setLocale("en");
      expect(describeActivityEvent(event, "App service").title).toBe(
        "A new version of “App service” is available",
      );
      setLocale("ja");
      expect(describeActivityEvent(event, "アプリ").title).toBe(
        "「アプリ」の新しいバージョンがあります",
      );
    } finally {
      setLocale(previousLocale);
    }
  });

  test("a provider's link decisions read as plain sentences, never raw actions", () => {
    const previousLocale = locale();
    const event = (action: string): ActivityEvent => ({
      id: `evt_${action}`, workspaceId: "ws_alpha", action, targetType: "interface_link", targetId: "ifl_a",
      metadata: { interfaceLinkId: "ifl_a", consumerCapsuleId: "cap_consumer", providerCapsuleId: "cap_provider" },
      createdAt: "2026-10-29T00:00:00.000Z",
    });
    try {
      setLocale("ja");
      expect(describeActivityEvent(event("interface_link.approved")).title).toBe("連携の依頼を承認しました");
      expect(describeActivityEvent(event("interface_link.declined")).title).toBe("連携の依頼を断りました");
      setLocale("en");
      expect(describeActivityEvent(event("interface_link.approved")).title).toBe("Approved a link request");
      expect(describeActivityEvent(event("interface_link.declined")).title).toBe("Declined a link request");
    } finally {
      setLocale(previousLocale);
    }
  });

  test("notifications link to where each event is acted on, with no raw history screen", () => {
    expect(notificationsSource).not.toContain('href="/activity"');
    expect(notificationsSource).not.toContain("notif.viewRaw");
    expect(notificationsSource).toContain("describeActivityEvent(");
    expect(notificationsSource).toContain("activityEventHref");
    expect(activityCopySource).toContain('t("notif.event.recorded")');
    expect(notificationsSource).not.toContain("title: event.action");
    // A truly empty feed with zero live attention shows only the calm EmptyState;
    // when live attention is reported by the host (!legacyNotifications()), the
    // page banner aligns with the menu's liveAttentionBadgeCount() instead of
    // conflicting with a different feed-failure count.
    expect(notificationsSource).not.toContain('t("app.backHome")');
    expect(notificationsSource).toContain("liveAttentionBadgeCount()");
    expect(notificationsSource).toContain("!legacyNotifications() ? liveAttentionBadgeCount() : undefined");
    expect(notificationsSource).toContain("liveAttentionCount() !== undefined && liveAttentionCount()! > 0");
    expect(notificationsSource).toContain("liveAttentionCount() === undefined && failureCount() > 0");
    expect(notificationsSource).toContain("when={list().length > 0 || showLiveAttentionBanner()}");
    expect(notificationsSource).toContain('data-testid="notif-live-attention-fallback"');
    expect(notificationsSource).toContain("when={showLiveAttentionBanner()}");
    expect(notificationsSource).toContain("when={list().length > 0}");
    expect(notificationsSource).toContain('t("notif.liveAttention.title"');
    expect(notificationsSource).toContain('t("notif.liveAttention.cta")');
    expect(ja["notif.liveAttention.cta"]).toBe("ホームで要対応アプリを確認する");
    expect(en["notif.liveAttention.cta"]).toBe("Check apps needing attention on Home");
    expect(en["notif.event.recorded"]).toBe("App activity");
    expect(ja["notif.event.recorded"]).toBe("アプリの操作が行われました");
    expect(ja["notif.event.recordedNamed"]).toContain("{name}");
    expect(en["notif.event.recordedNamed"]).toContain("{name}");
    const base = {
      id: "act",
      workspaceId: "ws_alpha",
      action: "run.applied",
      metadata: {},
      createdAt: "2026-10-27T00:00:00.000Z",
    };
    expect(activityEventHref({ ...base, targetType: "run", targetId: "run_1" })).toBe("/runs/run_1");
    expect(activityEventHref({ ...base, targetType: "capsule", targetId: "cap_1" })).toBe("/apps/cap_1");
    expect(activityEventHref({ ...base, targetType: "connection", targetId: "pc_1" })).toBe("/connections");
    // Value sharing between workspaces has no screen any more.
    expect(activityEventHref({ ...base, targetType: "output_share", targetId: "share_1" })).toBeUndefined();
  });
  test("menu count and /notifications share the same failure-count derivation without a navigation fanout", () => {
    // One derivation, owned by lib/notifications.ts: attentionCount. The
    // App-owned page and menu share one bounded feed; legacy menu reads
    // retain the selected-Workspace projection.
    expect(notificationsLibSource).toContain("export function attentionCount");
    expect(notificationsLibSource).toContain(
      "export async function refreshNotificationFeed",
    );
    // Failures settled by later Activity of the same app (removed, or replaced
    // by a successful run) are excluded by the one shared attentionEvents.
    expect(notificationsLibSource).toContain("export function attentionEvents");
    expect(notificationsLibSource).toContain("open.has(entry.event)");
    // The rows' 要対応 badge reads the same set, never the raw action alone.
    expect(notificationsSource).toContain("attentionEvents(feed())");
    expect(notificationsSource).not.toContain("isFailureAction(");
    // One Workspace Activity request when the menu opens (TTL-throttled, no
    // polling loop), count via the shared derivation.
    expect(userMenuPopoverSource).toContain(
      "refreshWorkspaceNotificationFeed(workspaceId)",
    );
    expect(userMenuPopoverSource).toContain("workspaceNotificationFeed(workspaceId)");
    // A badge nobody can clear stops being a signal — both the count and the
    // "mark all read" action come from the shared module, so the count drops
    // the moment the page acknowledges.
    expect(notificationsLibSource).toContain(
      "export function acknowledgeNotifications",
    );
    expect(notificationsLibSource).toContain(
      "isAcknowledged(entry, seenBefore)",
    );
    expect(notificationsSource).toContain("acknowledgeNotifications(feed())");
    expect(userMenuPopoverSource).toContain("createResource(");
    expect(userMenuSource).toContain("<Show when={open()}>");
    expect(userMenuSource).toContain("<UserMenuPopover");
    expect(topBarSource).not.toContain("refreshNotificationFeed");
    expect(topBarSource).not.toContain("refreshWorkspaceNotificationFeed");
    expect(topBarSource).not.toContain("peekCapsulesCached");
    expect(userMenuPopoverSource).toContain("refreshNotificationFeed()");
    expect(userMenuSource).not.toContain("setInterval");
    expect(userMenuPopoverSource).not.toContain("setInterval");
    // NotificationsView: same feed (revalidated in the background), same count.
    expect(notificationsSource).toContain("refreshNotificationFeed({");
    expect(notificationsSource).toContain("legacyNotifications() ? currentWorkspaceId() || undefined : undefined");
    expect(notificationsSource).toContain(
      "attentionCount(feed(), selectedWorkspaceId())",
    );
    expect(notificationsSource).not.toMatch(
      /filter\(\(e\) => isFailureAction\(e\.event\.action\)\)\.length/,
    );
    expect(notificationsLibSource).not.toContain(
      "const spaces = await listSpaces()",
    );
    expect(notificationsLibSource).toContain(
      "export async function refreshWorkspaceNotificationFeed",
    );
    // The browser no longer fans out per Workspace at all.
    expect(notificationsLibSource).not.toContain("NOTIF_FANOUT_CONCURRENCY");
    expect(notificationsLibSource).not.toContain("Promise.allSettled(");
    expect(notificationsLibSource).not.toContain("tg_notif_seen_at");
  });

  test("only legacy notifications load Workspace membership chrome", () => {
    // Legacy hosts retain their count filter; app-owned UI uses the account's
    // authorized feed without depending on Workspace membership or selection.
    expect(notificationsLibSource).toContain("workspaceId?: string");
    expect(notificationsLibSource).toContain(
      "(!workspaceId || entry.event.workspaceId === workspaceId)",
    );
    expect(notificationsSource).toContain("createResource(legacyNotifications, () => listWorkspacesCached())");
    expect(notificationsSource).toContain("legacyNotifications() && (readyOrUndefined(workspaces) ?? []).length >= 2");
    expect(userMenuPopoverSource).toContain("attentionCount(notificationFeed())");
  });

  test("the notification link opens onto the existing snapshot, not a full skeleton", () => {
    // /notifications renders the shared feed snapshot immediately and only
    // REVALIDATES in the background — skeleton/error are for the first-ever
    // load (no snapshot yet).
    expect(notificationsSource).toContain(
      "const feed = () => notificationFeed();",
    );
    expect(notificationsSource).toContain(
      "const loading = () => feed() === undefined && (personalApps.loading || refreshed.loading);",
    );
    expect(notificationsSource).toMatch(
      /const error = \(\) =>\s*\n?\s*feed\(\) === undefined/,
    );
  });

  test("retry refetches through the feed resource with busy feedback and no unguarded refresh call", () => {
    expect(notificationsSource).toContain(
      "const [refreshed, { refetch: refetchFeed }] = createResource(",
    );
    expect(notificationsSource).toContain(
      "busy={personalApps.loading || refreshed.loading}",
    );
    expect(notificationsSource).toContain("void refetchFeed()");
    expect(notificationsSource).not.toContain(
      "void refreshNotificationFeed(",
    );
  });

  test("run and app notification lines name the app when the payload allows", () => {
    // The batched projection carries only a recorded name; the page never
    // opens a second per-Workspace Capsule-list fan-out.
    expect(notificationsLibSource).toContain("includeNotifications: true");
    expect(notificationsSource).not.toContain(
      "loadNotificationCapsuleNameIndex",
    );
    expect(activityCopySource).toContain(
      'metaString(metadata, "capsuleName")',
    );
    expect(notificationsSource).toContain("serviceNameFor(entry.event)");
    expect(notificationsSource).toContain("activityServiceName(event)");
    expect(activityCopySource).toContain('t("notif.event.planReadyNamed"');
    expect(activityCopySource).toContain('t("notif.event.failedNamed"');
    // Billing usage rows resolve app ids over removed apps the same way.
    expect(serviceNamesSource).toContain(
      "listCapsulesCached(key.workspaceId, { includeDestroyed: true })",
    );
    for (const key of [
      "notif.event.planReadyNamed",
      "notif.event.approvedNamed",
      "notif.event.appliedNamed",
      "notif.event.destroyedNamed",
      "notif.event.failedNamed",
      "notif.event.driftNamed",
      "notif.event.staleNamed",
      "notif.event.autoUpdateFailedNamed",
    ] as const) {
      expect(ja[key]).toContain("{name}");
      expect(en[key]).toContain("{name}");
    }
  });

  test("a dead-lettered screen publication reads as a failure that opens its app", () => {
    // Recorded by core/domains/interfaces/materialization_intent_drain.ts.
    // It used to render as the neutral "Recorded activity" line with no link,
    // so the only screen that can retry it was reachable only through
    // Settings > Manage.
    const deadLettered: ActivityEvent = {
      id: "act_dead_letter",
      workspaceId: "ws_alpha",
      action: "interface_materialization.dead_lettered",
      targetType: "capsule_interface_materialization_intent",
      targetId: "cimi_1",
      metadata: { capsuleId: "cap_app", errorCode: "store_unavailable" },
      createdAt: "2026-10-20T00:00:00.000Z",
    };
    const retryRequested: ActivityEvent = {
      ...deadLettered,
      id: "act_retry",
      action: "interface_materialization.retry_requested",
    };
    expect(isFailureAction(deadLettered.action)).toBe(true);
    expect(isFailureAction(retryRequested.action)).toBe(false);
    // The app's page owns the retry; without an app id the link opens ホーム.
    expect(activityEventHref(deadLettered)).toBe("/apps/cap_app");
    expect(activityEventHref(retryRequested)).toBe("/apps/cap_app");
    expect(
      activityEventHref({ ...deadLettered, metadata: { errorCode: "x" } }),
    ).toBe("/");
    expect(
      activityServiceName(deadLettered, new Map([["cap_app", "App service"]])),
    ).toBe("App service");
    const previousLocale = locale();
    try {
      setLocale("en");
      expect(describeActivityEvent(deadLettered, "App service")).toEqual({
        title: "The screen for “App service” couldn't be set up",
        detail: "Try again from the app's page",
      });
      expect(describeActivityEvent(retryRequested).title).toBe(
        "Retrying an app's screen setup",
      );
      setLocale("ja");
      expect(describeActivityEvent(deadLettered, "アプリ")).toEqual({
        title: "「アプリ」の画面を用意できませんでした",
        detail: "アプリのページから、もう一度試してください",
      });
      expect(describeActivityEvent(deadLettered).title).not.toBe(
        ja["notif.event.recorded"],
      );
      // The detail names where the link goes.
      expect(ja["notif.event.interfaceDeadLetteredDetail"]).toContain(
        "アプリのページ",
      );
    } finally {
      setLocale(previousLocale);
    }
  });

  test("app lifecycle, sharing, fallback and failure-detail rows read cleanly with consistent punctuation", () => {
    const previousLocale = locale();
    const make = (action: string, metadata: Record<string, unknown> = {}): ActivityEvent => ({
      id: `evt_${action}`,
      workspaceId: "ws_alpha",
      action,
      targetType: "capsule",
      targetId: "cap_app",
      metadata,
      createdAt: "2026-10-30T00:00:00.000Z",
    });
    try {
      setLocale("ja");
      expect(describeActivityEvent(make("capsule.abandoned"), "オフィス").title).toBe("「オフィス」の未完了のインストールを破棄しました");
      expect(describeActivityEvent(make("capsule.uninstall_destroy_started"), "オフィス").title).toBe("「オフィス」のアンインストールを開始しました");
      expect(describeActivityEvent(make("app.member_added"), "オフィス").title).toBe("「オフィス」の共有メンバーを追加しました");
      expect(describeActivityEvent(make("app.ownership_transferred"), "オフィス").title).toBe("「オフィス」の所有権を譲渡しました");
      expect(describeActivityEvent(make("unmapped.future_action"), "オフィス").title).toBe("「オフィス」の操作が行われました");
      expect(describeActivityEvent(make("unmapped.future_action")).title).toBe("アプリの操作が行われました");
      // Run failure detail trims trailing Japanese period so adjacent rows stay uniform.
      const failed = describeActivityEvent(make("run.failed", { errorCode: "provider_auth_failed" }), "オフィス");
      expect(failed.detail).toBeDefined();
      expect(failed.detail?.endsWith("。")).toBe(false);
    } finally {
      setLocale(previousLocale);
    }
  });

  test("Wave 7A: parallel cold load, inline refresh-error recovery, header refresh, and non-suspending ownership reads", () => {
    // Non-suspending reads via readyOrUndefined(personalApps) in both views.
    expect(notificationsSource).toContain("readyOrUndefined(personalApps)");
    expect(notificationsSource).not.toContain("personalApps()");
    expect(userMenuPopoverSource).toContain("readyOrUndefined(personalApps)");
    expect(userMenuPopoverSource).not.toContain("personalApps()");

    // Cold load starts feed refresh in parallel instead of waiting for appOwnershipAvailable().
    expect(notificationsSource).toContain(
      '() => (personalApps.error ? null : (selectedWorkspaceId() ?? ""))',
    );
    // Header refresh button and inline refresh-error banner with Retry.
    expect(notificationsSource).toContain('t("common.refresh")');
    expect(notificationsSource).toContain('data-testid="notif-refresh-error"');
    expect(notificationsSource).toContain("const refreshError = () =>");
  });
});
