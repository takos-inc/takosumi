import { afterEach, describe, expect, test } from "bun:test";

import {
  acknowledgeNotifications,
  attentionCount,
  attentionEvents,
  clearNotificationFeeds,
  type FeedEntry,
  isNotificationAcknowledged,
  liveAttentionBadgeCount,
  notificationFeed,
  refreshNotificationFeed,
  readAcknowledgedAt,
  refreshWorkspaceNotificationFeed,
  setNotificationSubject,
  syncLiveNeedsAttentionAppsCount,
  syncServerNotificationAcknowledgedAt,
  workspaceNotificationFeed,
} from "../../../../dashboard/src/lib/notifications.ts";
import type { ActivityEvent } from "../../../../dashboard/src/lib/control-api.ts";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
  clearNotificationFeeds();
});

function entry(
  workspaceId: string,
  action: string,
  handle = workspaceId,
): FeedEntry {
  const event: ActivityEvent = {
    id: `evt_${workspaceId}_${action}`,
    workspaceId,
    action,
    targetType: "run",
    targetId: "run_1",
    metadata: {},
    createdAt: "2026-07-01T00:00:00.000Z",
  };
  return { event, workspaceHandle: handle };
}

describe("attentionCount workspace scoping", () => {
  const feed: readonly FeedEntry[] = [
    entry("workspace_a", "run.failed"),
    entry("workspace_a", "run.applied"),
    entry("workspace_b", "run.failed"),
    entry("workspace_b", "capsule.drift_detected"),
    entry("workspace_b", "resource.drift_detected"),
  ];

  test("counts only the CURRENT workspace's failures when scoped", () => {
    // The bell badge / 要対応 banner must not keep the previous Workspace's
    // count after a switch — the feed stays cross-Workspace, the COUNT does not.
    expect(attentionCount(feed, "workspace_a")).toBe(1);
    expect(attentionCount(feed, "workspace_b")).toBe(3);
    expect(attentionCount(feed, "workspace_c")).toBe(0);
  });

  test("no scope (no workspace selected) counts every workspace", () => {
    expect(attentionCount(feed)).toBe(4);
    expect(attentionCount(feed, undefined)).toBe(4);
    expect(attentionCount(feed, "")).toBe(4);
  });

  test("empty feed counts zero", () => {
    expect(attentionCount(undefined, "workspace_a")).toBe(0);
    expect(attentionCount([], "workspace_a")).toBe(0);
  });

  test("acknowledgeNotifications clears attentionCount via localStorage", () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
        removeItem: (key: string) => store.delete(key),
      },
    });
    try {
      expect(attentionCount(feed, "workspace_a")).toBe(1);
      acknowledgeNotifications(feed);
      expect(attentionCount(feed, "workspace_a")).toBe(0);
      expect(attentionCount(feed)).toBe(0);
    } finally {
      if (previous) Object.defineProperty(globalThis, "localStorage", previous);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  });
});

/** One recorded event about an app, as the Activity trail stores it. */
function appEvent(
  id: string,
  action: string,
  capsuleId: string,
  createdAt: string,
  metadata: Record<string, unknown> = {},
  workspaceId = "workspace_a",
): FeedEntry {
  // Run events name the app in metadata; app lifecycle events target it.
  const capsuleTarget = action.startsWith("capsule.");
  const event: ActivityEvent = {
    id,
    workspaceId,
    action,
    targetType: capsuleTarget ? "capsule" : "run",
    targetId: capsuleTarget ? capsuleId : `run_${id}`,
    metadata: capsuleTarget ? metadata : { capsuleId, ...metadata },
    createdAt,
  };
  return { event, workspaceHandle: workspaceId };
}

function openIds(feed: readonly FeedEntry[]): string[] {
  const open = attentionEvents(feed);
  return feed.filter((item) => open.has(item.event)).map((item) => item.event.id);
}

describe("attention settles with later Activity of the same app", () => {
  test("a failed review of an app that was uninstalled since is history, not 要対応", () => {
    // Observed on production: eight never-applied apps were removed, yet the
    // page still said 要対応 7 件 and the bell 6 件 for their old review failures.
    const feed: readonly FeedEntry[] = [
      appEvent("abandon_a", "capsule.abandoned", "cap_a", "2026-10-29T03:00:00.000Z"),
      appEvent("abandon_b", "capsule.abandoned", "cap_b", "2026-10-29T03:00:01.000Z"),
      appEvent("fail_a", "run.failed", "cap_a", "2026-10-28T10:00:00.000Z", { phase: "plan", operation: "create" }),
      appEvent("fail_b", "run.failed", "cap_b", "2026-10-28T10:00:00.000Z", { phase: "plan", operation: "create" }),
      appEvent("fail_b2", "run.failed", "cap_b", "2026-10-28T11:00:00.000Z", { phase: "plan", operation: "create" }),
      appEvent("fail_live", "run.failed", "cap_live", "2026-10-28T12:00:00.000Z", { phase: "plan", operation: "create" }),
    ];
    expect(openIds(feed)).toEqual(["fail_live"]);
    expect(attentionCount(feed, "workspace_a")).toBe(1);
    // The settled failures stay in the feed itself.
    expect(feed.map((item) => item.event.id)).toContain("fail_a");
  });

  test("a destroyed app settles every failure about it, including ones after it was scheduled", () => {
    const feed: readonly FeedEntry[] = [
      appEvent("destroyed", "run.destroyed", "cap_a", "2026-10-29T03:00:00.000Z"),
      appEvent("blocked", "capsule.uninstall_blocked", "cap_a", "2026-10-29T02:00:00.000Z"),
      appEvent("drift", "capsule.drift_detected", "cap_a", "2026-10-29T01:00:00.000Z"),
      appEvent("dead", "interface_materialization.dead_lettered", "cap_a", "2026-10-29T00:00:00.000Z"),
    ];
    expect(openIds(feed)).toEqual([]);
    expect(attentionCount(feed)).toBe(0);
  });

  test("a later successful apply replaces a failed review, apply, drift or auto-update", () => {
    const feed: readonly FeedEntry[] = [
      appEvent("applied", "run.applied", "cap_a", "2026-10-29T03:00:00.000Z"),
      appEvent("plan", "run.failed", "cap_a", "2026-10-29T02:00:00.000Z", { phase: "plan", operation: "update" }),
      appEvent("apply", "run.failed", "cap_a", "2026-10-29T01:00:00.000Z", { phase: "apply", operation: "update" }),
      appEvent("drift", "capsule.drift_detected", "cap_a", "2026-10-29T00:30:00.000Z"),
      appEvent("auto", "capsule.auto_update_apply_failed", "cap_a", "2026-10-29T00:10:00.000Z"),
    ];
    expect(openIds(feed)).toEqual([]);
  });

  test("a failure after the last successful apply still needs attention", () => {
    const feed: readonly FeedEntry[] = [
      appEvent("plan_again", "run.failed", "cap_a", "2026-10-29T04:00:00.000Z", { phase: "plan", operation: "update" }),
      appEvent("applied", "run.applied", "cap_a", "2026-10-29T03:00:00.000Z"),
      appEvent("old_plan", "run.failed", "cap_a", "2026-10-29T02:00:00.000Z", { phase: "plan", operation: "update" }),
    ];
    expect(openIds(feed)).toEqual(["plan_again"]);
  });

  test("an apply does not settle a failed removal, an externally revoked bound connection, or another app's failure", () => {
    const feed: readonly FeedEntry[] = [
      appEvent("applied", "run.applied", "cap_a", "2026-10-29T03:00:00.000Z"),
      appEvent("destroy_plan", "run.failed", "cap_a", "2026-10-29T02:00:00.000Z", { phase: "plan", operation: "destroy" }),
      appEvent("destroy_apply", "run.failed", "cap_a", "2026-10-29T01:30:00.000Z", { phase: "destroy_apply", operation: "destroy" }),
      appEvent("blocked", "capsule.uninstall_blocked", "cap_a", "2026-10-29T01:00:00.000Z"),
      appEvent("other_app", "run.failed", "cap_b", "2026-10-29T00:30:00.000Z", { phase: "apply" }),
      // The same app id in another Workspace is never mixed in.
      appEvent("other_ws", "run.failed", "cap_a", "2026-10-29T00:20:00.000Z", { phase: "apply" }, "workspace_b"),
      // Unused connection revocation (no bound app) is suppressed as a false alert.
      {
        event: {
          id: "revoked_unused", workspaceId: "workspace_a", action: "connection.revoked", targetType: "connection",
          targetId: "pc_1", metadata: { provider: "cloudflare" }, createdAt: "2026-10-29T00:10:00.000Z",
        },
        workspaceHandle: "workspace_a",
      },
      // Self-revoked bound connection by the current user is suppressed.
      {
        event: {
          id: "revoked_self", workspaceId: "workspace_a", action: "connection.revoked", targetType: "connection",
          targetId: "pc_2", actorId: "user_self", metadata: { provider: "cloudflare", capsuleId: "cap_a" },
          createdAt: "2026-10-29T00:11:00.000Z",
        },
        workspaceHandle: "workspace_a",
      },
      // Bound connection revoked by someone else (or provider) stays open.
      {
        event: {
          id: "revoked_external", workspaceId: "workspace_a", action: "connection.revoked", targetType: "connection",
          targetId: "pc_3", actorId: "user_other", metadata: { provider: "cloudflare", capsuleId: "cap_a" },
          createdAt: "2026-10-29T00:12:00.000Z",
        },
        workspaceHandle: "workspace_a",
      },
    ];
    expect(
      feed
        .filter((item) => attentionEvents(feed, { currentSubject: "user_self" }).has(item.event))
        .map((item) => item.event.id),
    ).toEqual(["destroy_plan", "destroy_apply", "blocked", "other_app", "other_ws", "revoked_external"]);
  });

  test("new settling events clear matching failures without hiding unrelated or newer failures", () => {
    const feed: readonly FeedEntry[] = [
      // 1. interface_materialization.completed settles earlier dead-lettered screen
      appEvent("mat_ok", "interface_materialization.completed", "cap_a", "2026-10-29T05:00:00.000Z"),
      appEvent("mat_dead", "interface_materialization.dead_lettered", "cap_a", "2026-10-29T04:00:00.000Z"),
      // 2. capsule.drift_cleared settles earlier drift alerts
      appEvent("drift_clear", "capsule.drift_cleared", "cap_b", "2026-10-29T05:00:00.000Z"),
      appEvent("drift_1", "capsule.drift_detected", "cap_b", "2026-10-29T04:00:00.000Z"),
      appEvent("drift_2", "resource.drift_detected", "cap_b", "2026-10-29T03:00:00.000Z"),
      // 3. run.plan_succeeded settles earlier update plan failure (not apply failure!)
      appEvent("plan_ok", "run.plan_succeeded", "cap_c", "2026-10-29T05:00:00.000Z"),
      appEvent("plan_fail", "run.failed", "cap_c", "2026-10-29T04:00:00.000Z", { phase: "plan", operation: "update" }),
      appEvent("apply_fail", "run.failed", "cap_c", "2026-10-29T03:00:00.000Z", { phase: "apply", operation: "update" }),
      // 4. run.plan_dismissed settles earlier plan & destroy_plan failures (not apply/destroy_apply!)
      appEvent("plan_dismissed", "run.plan_dismissed", "cap_d", "2026-10-29T05:00:00.000Z"),
      appEvent("d_plan_fail", "run.failed", "cap_d", "2026-10-29T04:00:00.000Z", { phase: "plan", operation: "destroy" }),
      appEvent("d_destroy_apply_fail", "run.failed", "cap_d", "2026-10-29T03:00:00.000Z", { phase: "destroy_apply", operation: "destroy" }),
      // 5. restore.succeeded settles earlier failed apply & drift
      appEvent("restore_ok", "restore.succeeded", "cap_e", "2026-10-29T05:00:00.000Z"),
      appEvent("e_apply_fail", "run.failed", "cap_e", "2026-10-29T04:00:00.000Z", { phase: "apply", operation: "update" }),
      appEvent("e_drift", "capsule.drift_detected", "cap_e", "2026-10-29T03:00:00.000Z"),
      // 6. capsule.uninstall_cancelled settles earlier uninstall_blocked AND destroy_plan/destroy_apply failures
      appEvent("u_cancelled", "capsule.uninstall_cancelled", "cap_f", "2026-10-29T05:00:00.000Z"),
      appEvent("u_blocked", "capsule.uninstall_blocked", "cap_f", "2026-10-29T04:00:00.000Z"),
      appEvent("u_destroy_plan", "run.failed", "cap_f", "2026-10-29T03:00:00.000Z", { phase: "plan", operation: "destroy" }),
      appEvent("u_destroy_apply", "run.failed", "cap_f", "2026-10-29T02:00:00.000Z", { phase: "destroy_apply", operation: "destroy" }),
    ];
    expect(openIds(feed)).toEqual(["apply_fail", "d_destroy_apply_fail"]);
  });

  test("[P1-3] run.plan_succeeded and run.plan_dismissed NEVER settle honesty red-line error codes", () => {
    const feed: readonly FeedEntry[] = [
      appEvent("plan_ok", "run.plan_succeeded", "cap_r", "2026-10-29T06:00:00.000Z"),
      appEvent("plan_dismissed", "run.plan_dismissed", "cap_r", "2026-10-29T06:01:00.000Z"),
      appEvent("red_indet", "run.failed", "cap_r", "2026-10-29T04:00:00.000Z", {
        phase: "plan",
        errorCode: "runner_mutation_indeterminate",
      }),
      appEvent("red_proj", "run.failed", "cap_r", "2026-10-29T04:01:00.000Z", {
        phase: "plan",
        errorCode: "apply_output_projection_failed",
      }),
      appEvent("red_runtime", "run.failed", "cap_r", "2026-10-29T04:01:30.000Z", {
        phase: "plan",
        errorCode: "runtime_safety_mismatch",
      }),
      appEvent("red_life", "run.failed", "cap_r", "2026-10-29T04:02:00.000Z", {
        phase: "plan",
        errorCode: "capsule_lifecycle_action_failed",
      }),
      appEvent("normal_plan", "run.failed", "cap_r", "2026-10-29T04:03:00.000Z", {
        phase: "plan",
        errorCode: "plan_failed",
      }),
    ];
    expect(openIds(feed)).toEqual(["red_indet", "red_proj", "red_runtime", "red_life"]);
  });

  test("acknowledgement watermark is subject-scoped, syncs monotonically with server, and marks rows acknowledged", () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
        removeItem: (key: string) => store.delete(key),
      },
    });
    const sent: string[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.body) sent.push(String(init.body));
      return new Response(JSON.stringify({ acknowledgedAt: "2026-10-29T06:00:00.000Z" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const ev = appEvent("fail_1", "run.failed", "cap_a", "2026-10-29T04:00:00.000Z", { phase: "apply" });
      setNotificationSubject("user_alice");
      expect(isNotificationAcknowledged(ev, readAcknowledgedAt())).toBe(false);

      acknowledgeNotifications([ev]);
      expect(isNotificationAcknowledged(ev, readAcknowledgedAt())).toBe(true);
      expect(store.has("takosumi.notifications.acknowledgedAt:user_alice")).toBe(true);
      expect(sent.length).toBe(1);

      // Switching to another account isolates the acknowledgement watermark.
      setNotificationSubject("user_bob");
      expect(readAcknowledgedAt()).toBe(0);
      expect(isNotificationAcknowledged(ev, readAcknowledgedAt())).toBe(false);

      // Server watermark advances monotonically and syncs into Bob's subject-scoped storage.
      syncServerNotificationAcknowledgedAt("2026-10-29T05:00:00.000Z");
      expect(isNotificationAcknowledged(ev, readAcknowledgedAt())).toBe(true);
      expect(store.get("takosumi.notifications.acknowledgedAt:user_bob")).toBe("2026-10-29T05:00:00.000Z");

      // Live attention count updates immediately without waiting for Activity feed.
      syncLiveNeedsAttentionAppsCount(2);
      expect(liveAttentionBadgeCount()).toBe(2);
    } finally {
      if (previous) Object.defineProperty(globalThis, "localStorage", previous);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  });

  test("cancelling a stopped uninstall settles the earlier stop, not a later one", () => {
    const feed: readonly FeedEntry[] = [
      appEvent("blocked_again", "capsule.uninstall_blocked", "cap_a", "2026-10-29T04:00:00.000Z"),
      appEvent("cancelled", "capsule.uninstall_cancelled", "cap_a", "2026-10-29T03:00:00.000Z"),
      appEvent("blocked", "capsule.uninstall_blocked", "cap_a", "2026-10-29T02:00:00.000Z"),
    ];
    expect(openIds(feed)).toEqual(["blocked_again"]);
  });

  test("events without an app keep the plain failure rule", () => {
    const feed: readonly FeedEntry[] = [
      entry("workspace_a", "run.applied"),
      entry("workspace_a", "run.failed"),
    ];
    // Neither event names an app, so the apply cannot settle the failure.
    expect(attentionCount(feed, "workspace_a")).toBe(1);
  });
});

describe("Workspace-scoped TopBar notification feed", () => {
  test("uses one Activity request and never lists every Workspace", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = typeof input === "string" ? input : String(input);
      calls.push(path);
      return new Response(
        JSON.stringify({
          events: [entry("workspace_badge", "run.failed").event],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const loaded = await refreshWorkspaceNotificationFeed("workspace_badge", {
      force: true,
    });

    expect(calls).toEqual([
      "/api/v1/workspaces/workspace_badge/activity?limit=50",
    ]);
    expect(loaded).toHaveLength(1);
    expect(workspaceNotificationFeed("workspace_badge")).toEqual(loaded);
  });

  test("shares a concurrent scoped Activity request", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 1));
      return new Response(JSON.stringify({ events: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const [first, second] = await Promise.all([
      refreshWorkspaceNotificationFeed("workspace_concurrent"),
      refreshWorkspaceNotificationFeed("workspace_concurrent"),
    ]);

    expect(calls).toBe(1);
    expect(first).toEqual(second);
  });

  test("force: true bypasses in-flight dedup and prevents slower non-forced reads from overwriting fresher feeds", async () => {
    // 1. Shared personal notification feed (`refreshNotificationFeed`)
    clearNotificationFeeds();
    const slowShared = Promise.withResolvers<Response>();
    const fastShared = Promise.withResolvers<Response>();
    let sharedCalls = 0;
    globalThis.fetch = (async () => {
      sharedCalls += 1;
      return sharedCalls === 1 ? slowShared.promise : fastShared.promise;
    }) as typeof fetch;

    const slowSharedReq = refreshNotificationFeed();
    const forcedSharedReq = refreshNotificationFeed({ force: true });
    expect(sharedCalls).toBe(2);

    const freshSharedEntry = entry("ws_fresh", "run.failed");
    const staleSharedEntry = entry("ws_stale", "run.failed");
    fastShared.resolve(Response.json({ notifications: [freshSharedEntry] }));
    expect(await forcedSharedReq).toEqual([freshSharedEntry]);

    slowShared.resolve(Response.json({ notifications: [staleSharedEntry] }));
    expect(await slowSharedReq).toEqual([staleSharedEntry]);

    // Subsequent cached read returns the fresher forced snapshot.
    expect(await refreshNotificationFeed()).toEqual([freshSharedEntry]);
    expect(sharedCalls).toBe(2);

    // 2. Workspace-scoped notification feed (`refreshWorkspaceNotificationFeed`)
    clearNotificationFeeds();
    const slowWs = Promise.withResolvers<Response>();
    const fastWs = Promise.withResolvers<Response>();
    let wsCalls = 0;
    globalThis.fetch = (async () => {
      wsCalls += 1;
      return wsCalls === 1 ? slowWs.promise : fastWs.promise;
    }) as typeof fetch;

    const slowWsReq = refreshWorkspaceNotificationFeed("ws_race");
    const forcedWsReq = refreshWorkspaceNotificationFeed("ws_race", { force: true });
    expect(wsCalls).toBe(2);

    const freshEvent = entry("ws_race", "run.failed").event;
    const staleEvent = { ...freshEvent, id: "evt_stale" };
    fastWs.resolve(Response.json({ events: [freshEvent] }));
    await forcedWsReq;

    slowWs.resolve(Response.json({ events: [staleEvent] }));
    await slowWsReq;

    expect(workspaceNotificationFeed("ws_race")?.map((item) => item.event.id)).toEqual([
      freshEvent.id,
    ]);
  });

  test("non-forced A to B to A reuses in-flight A and still publishes A for shared and workspace feeds", async () => {
    // 1. Shared feed (`refreshNotificationFeed`)
    clearNotificationFeeds();
    const sharedA = Promise.withResolvers<Response>();
    const sharedB = Promise.withResolvers<Response>();
    const sharedScopes: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const id =
        new URL(String(input), "https://dashboard.test").searchParams.get(
          "workspaceId",
        ) ?? "";
      sharedScopes.push(id);
      return id === "ws_a" ? sharedA.promise : sharedB.promise;
    }) as typeof fetch;

    const firstA = refreshNotificationFeed({ selectedWorkspaceId: "ws_a" });
    const middleB = refreshNotificationFeed({ selectedWorkspaceId: "ws_b" });
    const reusedA = refreshNotificationFeed({ selectedWorkspaceId: "ws_a" });
    expect(sharedScopes).toEqual(["ws_a", "ws_b"]);

    const entryA = entry("ws_a", "run.failed");
    const entryB = entry("ws_b", "run.failed");
    sharedB.resolve(Response.json({ notifications: [entryB] }));
    expect(await middleB).toEqual([entryB]);
    // B settled while A is the latest requested scope, so B must not publish.
    expect(notificationFeed()).toBeUndefined();

    sharedA.resolve(Response.json({ notifications: [entryA] }));
    const [firstAResult, reusedAResult] = await Promise.all([firstA, reusedA]);
    expect(firstAResult).toEqual([entryA]);
    expect(reusedAResult).toEqual([entryA]);
    expect(notificationFeed()).toEqual([entryA]);

    // 2. Workspace-scoped feed (`refreshWorkspaceNotificationFeed`)
    clearNotificationFeeds();
    const wsA = Promise.withResolvers<Response>();
    const wsB = Promise.withResolvers<Response>();
    const wsCalls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = String(input);
      wsCalls.push(path);
      return path.includes("/ws_a/") ? wsA.promise : wsB.promise;
    }) as typeof fetch;

    const firstWsA = refreshWorkspaceNotificationFeed("ws_a");
    const middleWsB = refreshWorkspaceNotificationFeed("ws_b");
    const reusedWsA = refreshWorkspaceNotificationFeed("ws_a");
    expect(wsCalls).toEqual([
      "/api/v1/workspaces/ws_a/activity?limit=50",
      "/api/v1/workspaces/ws_b/activity?limit=50",
    ]);

    wsB.resolve(Response.json({ events: [entryB.event] }));
    await middleWsB;
    expect(workspaceNotificationFeed("ws_b")).toBeUndefined();

    wsA.resolve(Response.json({ events: [entryA.event] }));
    const [wsAResult, wsAReusedResult] = await Promise.all([firstWsA, reusedWsA]);
    expect(wsAResult).toEqual([entryA]);
    expect(wsAReusedResult).toEqual([entryA]);
    expect(workspaceNotificationFeed("ws_a")).toEqual([entryA]);
  });

  test("late acknowledgeNotifications server response cannot pollute a switched account", async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
        removeItem: (key: string) => store.delete(key),
      },
    });
    const pendingAck = Promise.withResolvers<Response>();
    globalThis.fetch = (async () => pendingAck.promise) as typeof fetch;

    try {
      const ev = appEvent("fail_alice", "run.failed", "cap_a", "2026-10-29T04:00:00.000Z", { phase: "apply" });
      setNotificationSubject("user_alice");
      acknowledgeNotifications([ev]);

      // Switch to Bob before Alice's server ack completes.
      setNotificationSubject("user_bob");
      expect(readAcknowledgedAt()).toBe(0);

      pendingAck.resolve(
        Response.json({ acknowledgedAt: "2026-10-29T09:00:00.000Z" }),
      );
      await Promise.resolve();
      await Promise.resolve();

      expect(readAcknowledgedAt()).toBe(0);
      expect(store.has("takosumi.notifications.acknowledgedAt:user_bob")).toBe(false);
    } finally {
      if (previous) Object.defineProperty(globalThis, "localStorage", previous);
      else Reflect.deleteProperty(globalThis, "localStorage");
    }
  });

  test("syncLiveNeedsAttentionAppsCount(0) preserves legacy fallback when server omitted liveAttention, and updates normally once primed", async () => {
    clearNotificationFeeds();
    // Server returned no liveAttention (legacy / minimal mock) -> syncing 0 must NOT clobber fallback.
    expect(liveAttentionBadgeCount()).toBeUndefined();
    syncLiveNeedsAttentionAppsCount(0);
    expect(liveAttentionBadgeCount()).toBeUndefined();

    // Non-zero live Home count still surfaces immediately.
    syncLiveNeedsAttentionAppsCount(2);
    expect(liveAttentionBadgeCount()).toBe(2);
    syncLiveNeedsAttentionAppsCount(0);
    expect(liveAttentionBadgeCount()).toBe(0);

    // Server-primed liveAttention updates cleanly to 0 while preserving pendingApprovals.
    clearNotificationFeeds();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (!String(input).includes("includeNotifications=true")) return new Response(null, { status: 404 });
      return Response.json({
        notifications: [],
        liveAttention: { needsAttentionApps: 1, pendingApprovals: 1 },
      });
    }) as typeof fetch;
    await refreshNotificationFeed({ force: true });
    expect(liveAttentionBadgeCount()).toBe(2);
    syncLiveNeedsAttentionAppsCount(0);
    expect(liveAttentionBadgeCount()).toBe(1);
  });
});
