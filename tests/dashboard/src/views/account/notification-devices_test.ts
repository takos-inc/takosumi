/**
 * アカウント > 通知を受け取る端末: the Takosumi Mobile devices registered for
 * this instance's own notifications, with removal and a visible failing state.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  deleteNotificationPusher,
  listNotificationPushers,
  notificationPusherHealth,
} from "../../../../../dashboard/src/views/account/lib/notification-pushers.ts";
import { en } from "../../../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../../../dashboard/src/i18n/ja.ts";

const read = (relativePath: string) =>
  readFileSync(
    resolve(import.meta.dir, "../../../../../dashboard/src/views/account", relativePath),
    "utf8",
  );

const view = read("AccountView.tsx");
const card = read("components/NotificationDevicesCard.tsx");
const client = read("lib/notification-pushers.ts");

describe("notification devices", () => {
  test("is an account section listing devices from the Accounts API", () => {
    expect(view).toContain('href: "/account/devices", labelKey: "account.section.devices"');
    expect(view).toContain("<NotificationDevicesCard />");
    expect(client).toContain("TAKOSUMI_ACCOUNTS_NOTIFICATION_PUSHERS_PATH");
    expect(client).toContain("takosumiAccountsNotificationPusherPath(pusherId)");
    expect(client).toContain('method: "DELETE"');
    expect(ja["account.section.devices"]).toBe("通知を受け取る端末");
    expect(en["account.section.devices"]).toBe("Notification devices");
  });

  test("removal is confirmed inline and a failing device says what to do", () => {
    expect(card).toContain("setConfirming(pusher.id)");
    expect(card).toContain('t("account.devices.removeConsequence")');
    expect(card).toContain("void remove(pusher.id)");
    expect(card).toContain('t("account.devices.failingHelp")');
    expect(card).toContain("web_push_unavailable_reason");
    for (const key of ["account.devices.unavailable.secret", "account.devices.unavailable.relay", "account.devices.unavailable.issuer"] as const) {
      expect(card).toContain(`"${key}"`);
      expect(ja[key]).toBeTruthy();
      expect(en[key]).toBeTruthy();
    }
    // Device secrets never reach the dashboard: only display fields are read.
    expect(card).not.toContain(".auth");
    expect(card).not.toContain("pushkey");
  });

  test("health follows the latest outcome", () => {
    expect(notificationPusherHealth({ failing: true, last_success_at: "2026-10-30T00:00:00.000Z" })).toBe("failing");
    expect(notificationPusherHealth({ failing: false, last_success_at: "2026-10-30T00:00:00.000Z" })).toBe("ok");
    expect(notificationPusherHealth({ failing: false, last_success_at: null })).toBe("unused");
  });

  test("the new Activity kinds read plainly in the bell", () => {
    const copy = readFileSync(resolve(import.meta.dir, "../../../../../dashboard/src/lib/activity-copy.ts"), "utf8");
    expect(copy).toContain('case "run.approval_required"');
    expect(copy).toContain('case "interface_link.approval_requested"');
    for (const key of [
      "notif.event.approvalRequired",
      "notif.event.approvalRequiredNamed",
      "notif.event.interfaceLinkRequested",
      "notif.event.interfaceLinkRequestedNamed",
    ] as const) {
      expect(ja[key]).toBeTruthy();
      expect(en[key]).toBeTruthy();
    }
  });

  test("listNotificationPushers and deleteNotificationPusher forward AbortSignal to fetch", async () => {
    const originalFetch = globalThis.fetch;
    const seen: Array<{ readonly url: string; readonly method: string | undefined; readonly signal: AbortSignal | null | undefined }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push({
        url: typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        method: init?.method,
        signal: init?.signal,
      });
      return new Response(JSON.stringify({ pushers: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const controller = new AbortController();
      await listNotificationPushers({ signal: controller.signal });
      await deleteNotificationPusher("pusher_1", { signal: controller.signal });
      expect(seen).toHaveLength(2);
      expect(seen[0]?.method).toBe("GET");
      expect(seen[0]?.signal).toBe(controller.signal);
      expect(seen[1]?.method).toBe("DELETE");
      expect(seen[1]?.signal).toBe(controller.signal);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("NotificationDevicesCard aborts on cleanup and guards refetch, errors, and #main focus against unmount and session changes", async () => {
    expect(card).toContain("const requests = new AbortController();");
    expect(card).toContain("onCleanup(() => requests.abort());");
    expect(card).toContain("listNotificationPushers({ signal: requests.signal })");
    expect(card).toContain("deleteNotificationPusher(pusherId, { signal: requests.signal })");
    expect(card).toContain("listSectionRef?.isConnected");

    const removeStart = card.indexOf("  const remove = async (pusherId: string) => {");
    const removeEnd = card.indexOf("  const rows =");
    expect(removeStart).toBeGreaterThan(0);
    expect(removeEnd).toBeGreaterThan(removeStart);
    const removeJs = new Bun.Transpiler({ loader: "ts", target: "bun" }).transformSync(
      `${card.slice(removeStart, removeEnd)}\nreturn remove;`,
    );

    const buildHarness = (opts: {
      readonly deleteImpl: (id: string, init?: { signal?: AbortSignal }) => Promise<void>;
      readonly refetchImpl?: () => Promise<void>;
      readonly sectionConnected?: () => boolean;
      readonly remainingTriggers?: () => Array<{ focus: () => void }>;
    }) => {
      const requests = new AbortController();
      let sessionAlive = true;
      let busyVal = false;
      let errorVal: string | undefined;
      let confirmingVal: string | undefined = "p1";
      let refetchCalls = 0;
      let mainFocused = 0;
      const frames: Array<() => void> = [];

      const listSectionRef = {
        get isConnected() {
          return opts.sectionConnected ? opts.sectionConnected() : true;
        },
        querySelectorAll() {
          return opts.remainingTriggers ? opts.remainingTriggers() : [];
        },
      };
      const fakeDocument = {
        getElementById(id: string) {
          if (id === "main") {
            return {
              focus() {
                mainFocused += 1;
              },
            };
          }
          return null;
        },
      };

      const remove = new Function(
        "requests",
        "currentSessionCheck",
        "busy",
        "setBusy",
        "setError",
        "setConfirming",
        "rows",
        "deleteNotificationPusher",
        "refetch",
        "requestAnimationFrame",
        "listSectionRef",
        "document",
        "friendlyError",
        "t",
        removeJs,
      )(
        requests,
        () => () => sessionAlive,
        () => busyVal,
        (v: boolean) => {
          busyVal = v;
        },
        (v: string | undefined) => {
          errorVal = v;
        },
        (v: string | undefined) => {
          confirmingVal = v;
        },
        () => [{ id: "p1" }, { id: "p2" }],
        opts.deleteImpl,
        async () => {
          refetchCalls += 1;
          await opts.refetchImpl?.();
        },
        (cb: () => void) => {
          frames.push(cb);
          return frames.length;
        },
        listSectionRef,
        fakeDocument,
        (cause: unknown) => ({ message: cause instanceof Error ? cause.message : String(cause) }),
        (k: string) => k,
      ) as (pusherId: string) => Promise<void>;

      return {
        requests,
        remove,
        invalidateSession: () => {
          sessionAlive = false;
        },
        flushFrames: () => {
          while (frames.length > 0) frames.shift()!();
        },
        state: () => ({
          busy: busyVal,
          error: errorVal,
          confirming: confirmingVal,
          refetchCalls,
          mainFocused,
          pendingFrames: frames.length,
        }),
      };
    };

    // 1. Navigating away (abort) mid-delete skips refetch, error reporting, and focus moves.
    let releaseDelete!: () => void;
    const hAbort = buildHarness({
      deleteImpl: () =>
        new Promise<void>((resolve) => {
          releaseDelete = resolve;
        }),
    });
    const pendingAbort = hAbort.remove("p1");
    hAbort.requests.abort();
    releaseDelete();
    await pendingAbort;
    hAbort.flushFrames();
    expect(hAbort.state()).toEqual({
      busy: false,
      error: undefined,
      confirming: "p1",
      refetchCalls: 0,
      mainFocused: 0,
      pendingFrames: 0,
    });

    // 2. Delete rejection after session change does not set error on stale session.
    let rejectDelete!: (err: Error) => void;
    const hSession = buildHarness({
      deleteImpl: () =>
        new Promise<void>((_resolve, reject) => {
          rejectDelete = reject;
        }),
    });
    const pendingSession = hSession.remove("p1");
    hSession.invalidateSession();
    rejectDelete(new Error("boom"));
    await pendingSession;
    expect(hSession.state().error).toBeUndefined();
    expect(hSession.state().refetchCalls).toBe(0);

    // 3. Disconnected section when rAF fires never hijacks #main focus on another route.
    let connected = true;
    const hDisconnected = buildHarness({
      deleteImpl: async () => {},
      sectionConnected: () => connected,
    });
    await hDisconnected.remove("p1");
    expect(hDisconnected.state().refetchCalls).toBe(1);
    expect(hDisconnected.state().pendingFrames).toBe(1);
    connected = false;
    hDisconnected.flushFrames();
    expect(hDisconnected.state().mainFocused).toBe(0);

    // 4. Connected section in the same session focuses #main when last device is removed.
    const hConnected = buildHarness({
      deleteImpl: async () => {},
      sectionConnected: () => true,
      remainingTriggers: () => [],
    });
    await hConnected.remove("p1");
    hConnected.flushFrames();
    expect(hConnected.state().confirming).toBeUndefined();
    expect(hConnected.state().refetchCalls).toBe(1);
    expect(hConnected.state().mainFocused).toBe(1);
  });

  test("Wave 9A: reads device list through settledOrUndefined so initial load stays local without suspending AppShell", () => {
    expect(card).toContain("settledOrUndefined(list)?.pushers");
    expect(card).toContain("settledOrUndefined(list)?.web_push_unavailable_reason");
    expect(card).toContain('list.state === "pending"');
    expect(card).not.toContain("list.latest");
  });
});
