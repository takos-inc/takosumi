import { afterAll, afterEach, describe, expect, test } from "bun:test";
import type { ProviderConnection } from "../../../../dashboard/src/lib/control-api.ts";
import {
  notifyConnectionMutated,
  runControlSessionResets,
} from "../../../../dashboard/src/lib/control-session-bridge.ts";
import {
  clearSession,
  refreshSession,
} from "../../../../dashboard/src/views/account/lib/session.ts";
import type { ListReturnScope } from "../../../../dashboard/src/lib/list-return-cache.ts";

// Install minimal DOM stubs BEFORE importing `list-return-cache.ts` so its
// module-level `visibilitychange` and `pagehide` listeners bind cleanly.
const originalDocument = globalThis.document;
const originalWindow = globalThis.window;
const originalFetch = globalThis.fetch;
const originalDateNow = Date.now;

let visibilityState: DocumentVisibilityState = "visible";
const docListeners = new Map<string, Set<() => void>>();
const winListeners = new Map<string, Set<() => void>>();

const fakeDocument = {
  get visibilityState() {
    return visibilityState;
  },
  get hidden() {
    return visibilityState === "hidden";
  },
  addEventListener(event: string, fn: () => void) {
    let set = docListeners.get(event);
    if (!set) docListeners.set(event, (set = new Set()));
    set.add(fn);
  },
  removeEventListener(event: string, fn: () => void) {
    docListeners.get(event)?.delete(fn);
  },
};

const fakeWindow = {
  addEventListener(event: string, fn: () => void) {
    let set = winListeners.get(event);
    if (!set) winListeners.set(event, (set = new Set()));
    set.add(fn);
  },
  removeEventListener(event: string, fn: () => void) {
    winListeners.get(event)?.delete(fn);
  },
};

Object.defineProperty(globalThis, "document", {
  configurable: true,
  writable: true,
  value: fakeDocument,
});
Object.defineProperty(globalThis, "window", {
  configurable: true,
  writable: true,
  value: fakeWindow,
});

function dispatchVisibility(next: DocumentVisibilityState): void {
  visibilityState = next;
  for (const fn of docListeners.get("visibilitychange") ?? []) fn();
}

function dispatchPageHide(): void {
  for (const fn of winListeners.get("pagehide") ?? []) fn();
}

const cache = await import(
  `../../../../dashboard/src/lib/list-return-cache.ts?test=${Date.now()}`
);

const scopeA: ListReturnScope = {
  subject: "sub_a",
  accountId: "acc_a",
};
const scopeAWs1: ListReturnScope = {
  subject: "sub_a",
  accountId: "acc_a",
  workspaceId: "ws_1",
};
const scopeAWs2: ListReturnScope = {
  subject: "sub_a",
  accountId: "acc_a",
  workspaceId: "ws_2",
};
const scopeB: ListReturnScope = {
  subject: "sub_b",
  accountId: "acc_b",
};

const sampleConnections = (id = "conn_1"): readonly ProviderConnection[] => [
  {
    id,
    provider: "cloudflare",
    providerSource: "registry.opentofu.org/cloudflare/cloudflare",
    scope: "personal",
    status: "verified",
    materialization: "env",
    envNames: [],
    displayName: "Cloudflare",
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  },
];

afterEach(() => {
  Date.now = originalDateNow;
  globalThis.fetch = originalFetch;
  visibilityState = "visible";
  cache.forgetAllListReturns();
  clearSession();
});

afterAll(() => {
  Date.now = originalDateNow;
  globalThis.fetch = originalFetch;
  if (originalDocument === undefined) {
    Reflect.deleteProperty(globalThis, "document");
  } else {
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      writable: true,
      value: originalDocument,
    });
  }
  if (originalWindow === undefined) {
    Reflect.deleteProperty(globalThis, "window");
  } else {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: originalWindow,
    });
  }
});

describe("list-return-cache", () => {
  test("hydrates same-scope Connections snapshots within 30s TTL and expires cleanly at boundary", () => {
    let now = 1_700_000_000_000;
    Date.now = () => now;

    const conns = sampleConnections("conn_alpha");
    cache.rememberConnectionsReturn(scopeA, conns, () => true);
    expect(cache.readConnectionsReturn(scopeA)).toBe(conns);

    // Just before TTL expiry: still valid.
    now += cache.LIST_RETURN_TTL_MS - 1;
    expect(cache.readConnectionsReturn(scopeA)).toBe(conns);

    // At TTL boundary: expired and cleared.
    now += 1;
    expect(cache.readConnectionsReturn(scopeA)).toBeUndefined();

    // Even if clock moves backward, the expired slot was forgotten.
    now -= 10_000;
    expect(cache.readConnectionsReturn(scopeA)).toBeUndefined();
  });

  test("enforces strict scope isolation across subject, accountId, workspaceId, and empty scopes", () => {
    const conns = sampleConnections("conn_ws1");

    cache.rememberConnectionsReturn(scopeAWs1, conns, () => true);
    expect(cache.readConnectionsReturn(scopeAWs2)).toBeUndefined();
    expect(cache.readConnectionsReturn(scopeAWs1)).toBeUndefined();

    cache.rememberConnectionsReturn(scopeAWs1, conns, () => true);
    expect(cache.readConnectionsReturn(scopeA)).toBeUndefined();
    expect(cache.readConnectionsReturn(scopeAWs1)).toBeUndefined();

    // Different subject or accountId misses and clears.
    cache.rememberConnectionsReturn(scopeA, conns, () => true);
    expect(cache.readConnectionsReturn({ subject: "sub_a", accountId: "acc_other" })).toBeUndefined();
    expect(cache.readConnectionsReturn(scopeA)).toBeUndefined();

    cache.rememberConnectionsReturn(scopeA, conns, () => true);
    expect(cache.readConnectionsReturn(scopeB)).toBeUndefined();
    expect(cache.readConnectionsReturn(scopeA)).toBeUndefined();

    // Empty / whitespace / undefined scopes are refused and clear any cached value.
    cache.rememberConnectionsReturn(scopeA, conns, () => true);
    expect(cache.readConnectionsReturn(undefined)).toBeUndefined();
    expect(cache.readConnectionsReturn(scopeA)).toBeUndefined();

    cache.rememberConnectionsReturn({ subject: "  ", accountId: "acc_a" }, conns, () => true);
    expect(cache.readConnectionsReturn({ subject: "  ", accountId: "acc_a" })).toBeUndefined();

    cache.rememberConnectionsReturn({ subject: "sub_a", accountId: "" }, conns, () => true);
    expect(cache.readConnectionsReturn({ subject: "sub_a", accountId: "" })).toBeUndefined();
  });

  test("rejects reads and writes when sessionIsCurrent returns false", () => {
    let active = true;
    const conns = sampleConnections("conn_live");

    cache.rememberConnectionsReturn(scopeA, conns, () => active);
    expect(cache.readConnectionsReturn(scopeA)).toBe(conns);

    active = false;
    expect(cache.readConnectionsReturn(scopeA)).toBeUndefined();

    // Writing with an already-stale session check is ignored.
    cache.rememberConnectionsReturn(scopeA, conns, () => false);
    expect(cache.readConnectionsReturn(scopeA)).toBeUndefined();
  });

  test("clears cache on visibilitychange: hidden and blocks reads/writes while hidden", () => {
    const conns = sampleConnections("conn_vis");

    cache.rememberConnectionsReturn(scopeA, conns, () => true);

    dispatchVisibility("hidden");
    expect(cache.readConnectionsReturn(scopeA)).toBeUndefined();

    // Late in-flight responses settling while hidden must never repopulate the cache.
    cache.rememberConnectionsReturn(scopeA, conns, () => true);
    dispatchVisibility("visible");
    expect(cache.readConnectionsReturn(scopeA)).toBeUndefined();

    // Once visible again, fresh writes succeed.
    cache.rememberConnectionsReturn(scopeA, conns, () => true);
    expect(cache.readConnectionsReturn(scopeA)).toBe(conns);
  });

  test("clears cache immediately on window pagehide", () => {
    cache.rememberConnectionsReturn(scopeA, sampleConnections(), () => true);

    dispatchPageHide();

    expect(cache.readConnectionsReturn(scopeA)).toBeUndefined();
  });

  test("clears cache on control session resets (401 / sign-out bridge)", () => {
    cache.rememberConnectionsReturn(scopeA, sampleConnections(), () => true);

    runControlSessionResets();

    expect(cache.readConnectionsReturn(scopeA)).toBeUndefined();
  });

  test("clears Connections return snapshot immediately on notifyConnectionMutated()", () => {
    const conns = sampleConnections("conn_mutated");
    cache.rememberConnectionsReturn(scopeA, conns, () => true);
    expect(cache.readConnectionsReturn(scopeA)).toBe(conns);

    notifyConnectionMutated();

    expect(cache.readConnectionsReturn(scopeA)).toBeUndefined();
  });

  test("clears cache on onSessionStateChange sign-out or subject/account switch while keeping same-account refresh", async () => {
    let subject = "user_one";
    let primaryAccountId = "acc_one";
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      if (path === "/api/v1/dashboard/bootstrap?includeWorkspaces=false") {
        return Response.json({ session: { subject, primaryAccountId } });
      }
      throw new Error(`unexpected fetch: ${path}`);
    }) as typeof fetch;

    await refreshSession();
    const currentScope = cache.currentListReturnScope();
    expect(currentScope).toEqual({ subject: "user_one", accountId: "acc_one" });

    const conns = sampleConnections("conn_one");
    cache.rememberConnectionsReturn(currentScope, conns);
    expect(cache.readConnectionsReturn(currentScope)).toBe(conns);

    // Same-identity session refresh keeps the current snapshot valid.
    await refreshSession();
    expect(cache.readConnectionsReturn(currentScope)).toBe(conns);

    // Primary account change clears immediately.
    primaryAccountId = "acc_two";
    await refreshSession();
    expect(cache.readConnectionsReturn(currentScope)).toBeUndefined();

    const scopeAccTwo = cache.currentListReturnScope();
    expect(scopeAccTwo).toEqual({ subject: "user_one", accountId: "acc_two" });
    cache.rememberConnectionsReturn(scopeAccTwo, conns);

    // Subject switch clears immediately.
    subject = "user_two";
    await refreshSession();
    expect(cache.readConnectionsReturn(scopeAccTwo)).toBeUndefined();

    // Sign-out / unauthenticated state clears immediately.
    const scopeUserTwo = cache.currentListReturnScope();
    cache.rememberConnectionsReturn(scopeUserTwo, conns);
    clearSession();
    expect(cache.currentListReturnScope()).toBeUndefined();
    expect(cache.readConnectionsReturn(scopeUserTwo)).toBeUndefined();
  });

  test("explicit forgetConnectionsReturn() invalidates the cached snapshot", () => {
    const conns = sampleConnections("conn_mut");

    cache.rememberConnectionsReturn(scopeA, conns, () => true);
    expect(cache.readConnectionsReturn(scopeA)).toBe(conns);

    cache.forgetConnectionsReturn();
    expect(cache.readConnectionsReturn(scopeA)).toBeUndefined();
  });
});
