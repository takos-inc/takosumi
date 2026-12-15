import { expect, test } from "bun:test";
import {
  connectProviderWithPopup,
  ProviderOAuthPopupError,
  providerOAuthPopupErrorKey,
} from "../../../../dashboard/src/lib/connection-oauth-popup.ts";
import {
  ControlApiError,
  ControlReadTransportError,
  resetAppOwnershipCache,
} from "../../../../dashboard/src/lib/control-api.ts";
import { en } from "../../../../dashboard/src/i18n/en.ts";
import { ja } from "../../../../dashboard/src/i18n/ja.ts";

test("OAuth popup accepts a personal result with a stale selector and follows an explicit legacy fallback", async () => {
  const realFetch = globalThis.fetch;
  const realTimeout = globalThis.setTimeout;
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const channelDescriptor = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  let completion: ((event: { data: unknown }) => void) | undefined;
  let channelClosed = false;
  class Channel {
    set onmessage(listener: (event: { data: unknown }) => void) { completion = listener; }
    close() { channelClosed = true; }
  }
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "https://dashboard.example.test" } } });
  Object.defineProperty(globalThis, "BroadcastChannel", { configurable: true, value: Channel });
  globalThis.setTimeout = ((callback: TimerHandler, _milliseconds?: number, ...args: unknown[]) => realTimeout(callback, 0, ...args)) as typeof setTimeout;
  try {
    for (const legacy of [false, true]) {
      resetAppOwnershipCache();
      channelClosed = false;
      let navigated = false;
      let personalStarts = 0;
      let legacyReads = 0;
      const connection = {
        id: "new-connection", scope: legacy ? "workspace" : "personal",
        ...(legacy ? { workspaceId: "stale" } : {}),
        status: "verified", credentialRecipe: { id: "recipe", authMode: "oauth" },
      };
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input);
        if (path === "/api/v1/apps?projection=home") return Response.json({ projection: "home", apps: [] });
        if (path === "/api/v1/connections") return Response.json({ connections: navigated ? [connection] : [] });
        if (path === "/api/v1/provider-connections?workspaceId=stale") {
          legacyReads += 1;
          return Response.json({ providerConnections: [connection] });
        }
        if (path.endsWith("/oauth/helper/start")) {
          const body = JSON.parse(String(init?.body)) as { workspaceId?: string };
          if (!body.workspaceId) {
            personalStarts += 1;
            if (legacy) return Response.json({ error: { code: "route_not_found" } }, { status: 404 });
          }
          return Response.json({ authorizationUrl: "https://provider.example.test/authorize", state: "flow" });
        }
        throw new Error(`unexpected ${path}`);
      }) as typeof fetch;
      const popup = {
        opener: {},
        location: { href: "https://provider.example.test/authorize", replace: () => {
          navigated = true;
          completion?.({ data: { kind: "connection-oauth", error: false, connectionId: connection.id, connectionStatus: "verified" } });
        } },
      };
      const result = await connectProviderWithPopup({
        helper: { id: "helper", providerSource: "p", credentialRecipe: { id: "recipe", authMode: "oauth" } },
        workspaceId: "stale", signal: new AbortController().signal, popup: popup as unknown as Window,
      });
      expect(result.id).toBe(connection.id);
      expect(personalStarts).toBe(1);
      expect(legacyReads).toBe(legacy ? 1 : 0);
      expect(popup.opener).toBeNull();
      expect(channelClosed).toBe(true);
    }
  } finally {
    resetAppOwnershipCache();
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realTimeout;
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
    else Reflect.deleteProperty(globalThis, "window");
    if (channelDescriptor) Object.defineProperty(globalThis, "BroadcastChannel", channelDescriptor);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test("OAuth popup forwards reconnectConnectionId and resolves the existing reconnected connection in place", async () => {
  const realFetch = globalThis.fetch;
  const realTimeout = globalThis.setTimeout;
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const channelDescriptor = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  let completion: ((event: { data: unknown }) => void) | undefined;
  class Channel {
    set onmessage(listener: (event: { data: unknown }) => void) { completion = listener; }
    close() {}
  }
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "https://dashboard.example.test" } } });
  Object.defineProperty(globalThis, "BroadcastChannel", { configurable: true, value: Channel });
  globalThis.setTimeout = ((callback: TimerHandler, _milliseconds?: number, ...args: unknown[]) => realTimeout(callback, 0, ...args)) as typeof setTimeout;
  try {
    resetAppOwnershipCache();
    let seenReconnectId: string | undefined;
    const existing = {
      id: "conn_existing_1",
      scope: "personal",
      status: "verified",
      credentialRecipe: { id: "recipe", authMode: "oauth" },
    };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/v1/apps?projection=home") return Response.json({ projection: "home", apps: [] });
      if (path === "/api/v1/connections") return Response.json({ connections: [existing] });
      if (path.endsWith("/oauth/helper/start")) {
        const body = JSON.parse(String(init?.body)) as { reconnectConnectionId?: string };
        seenReconnectId = body.reconnectConnectionId;
        return Response.json({ authorizationUrl: "https://provider.example.test/authorize", state: "flow_reconnect" });
      }
      throw new Error(`unexpected ${path}`);
    }) as typeof fetch;
    const popup = {
      opener: {},
      location: {
        href: "https://provider.example.test/authorize",
        replace: () => {
          completion?.({
            data: { kind: "connection-oauth", error: false, connectionId: existing.id, connectionStatus: "verified" },
          });
        },
      },
    };
    const result = await connectProviderWithPopup({
      helper: { id: "helper", providerSource: "p", credentialRecipe: { id: "recipe", authMode: "oauth" } },
      workspaceId: "ws_1",
      reconnectConnectionId: existing.id,
      signal: new AbortController().signal,
      popup: popup as unknown as Window,
    });
    expect(seenReconnectId).toBe(existing.id);
    expect(result.id).toBe(existing.id);
  } finally {
    resetAppOwnershipCache();
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realTimeout;
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
    else Reflect.deleteProperty(globalThis, "window");
    if (channelDescriptor) Object.defineProperty(globalThis, "BroadcastChannel", channelDescriptor);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test("[P0-11] OAuth popup detects closed window promptly after provider navigation instead of hanging for 10 minutes", async () => {
  const realFetch = globalThis.fetch;
  const realTimeout = globalThis.setTimeout;
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const channelDescriptor = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  let channelClosed = false;
  class Channel {
    set onmessage(_listener: (event: { data: unknown }) => void) {}
    close() { channelClosed = true; }
  }
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "https://dashboard.example.test" } } });
  Object.defineProperty(globalThis, "BroadcastChannel", { configurable: true, value: Channel });
  globalThis.setTimeout = ((callback: TimerHandler, _milliseconds?: number, ...args: unknown[]) => realTimeout(callback, 0, ...args)) as typeof setTimeout;
  try {
    resetAppOwnershipCache();
    let pollCount = 0;
    const popup = {
      opener: {},
      closed: false,
      location: {
        href: "https://provider.example.test/authorize",
        replace: () => {
          // Popup stays open on the cross-origin provider initially (no COOP severance).
        },
      },
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === "/api/v1/apps?projection=home") return Response.json({ projection: "home", apps: [] });
      if (path === "/api/v1/connections") {
        pollCount += 1;
        // After the first poll observes the popup open on the provider, the user closes it.
        if (pollCount === 2) popup.closed = true;
        return Response.json({ connections: [] });
      }
      if (path.endsWith("/oauth/helper/start")) {
        return Response.json({ authorizationUrl: "https://provider.example.test/authorize", state: "flow_closed" });
      }
      throw new Error(`unexpected ${path}`);
    }) as typeof fetch;

    let caught: unknown;
    try {
      await connectProviderWithPopup({
        helper: { id: "helper", providerSource: "p", credentialRecipe: { id: "recipe", authMode: "oauth" } },
        signal: new AbortController().signal,
        popup: popup as unknown as Window,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderOAuthPopupError);
    expect((caught as ProviderOAuthPopupError).code).toBe("cancelled");
    // 1 initial snapshot + 1 open poll + 2 closed polls (closed tick + 1 final grace re-check)
    expect(pollCount).toBeLessThanOrEqual(5);
    expect(channelClosed).toBe(true);
  } finally {
    resetAppOwnershipCache();
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realTimeout;
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
    else Reflect.deleteProperty(globalThis, "window");
    if (channelDescriptor) Object.defineProperty(globalThis, "BroadcastChannel", channelDescriptor);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test("OAuth popup survives COOP severance when popup.closed flips true on or right after navigation", async () => {
  const realFetch = globalThis.fetch;
  const realTimeout = globalThis.setTimeout;
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const channelDescriptor = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  class SilentChannel {
    set onmessage(_listener: (event: { data: unknown }) => void) {}
    close() {}
  }
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "https://dashboard.example.test" } } });
  Object.defineProperty(globalThis, "BroadcastChannel", { configurable: true, value: SilentChannel });
  globalThis.setTimeout = ((callback: TimerHandler, _milliseconds?: number, ...args: unknown[]) => realTimeout(callback, 0, ...args)) as typeof setTimeout;
  try {
    for (const mode of ["immediate", "after-about-blank"] as const) {
      resetAppOwnershipCache();
      let polls = 0;
      const created = {
        id: `conn_coop_${mode}`,
        scope: "personal",
        status: "verified",
        credentialRecipe: { id: "recipe", authMode: "oauth" },
        createdAt: new Date().toISOString(),
      };
      const popup = {
        opener: {},
        closed: false,
        location: {
          href: "about:blank",
          replace: () => {
            if (mode === "immediate") {
              // COOP: same-origin severs the handle immediately on navigation.
              popup.closed = true;
            }
          },
        },
      };
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const path = String(input);
        if (path === "/api/v1/apps?projection=home") return Response.json({ projection: "home", apps: [] });
        if (path === "/api/v1/connections") {
          polls += 1;
          if (mode === "after-about-blank" && polls === 2) {
            // Delayed COOP response commits after tick 1 while still on about:blank.
            popup.closed = true;
          }
          // Only complete after 5 polls (well past the old 3s / 2-poll abort).
          return Response.json({ connections: polls >= 6 ? [created] : [] });
        }
        if (path.endsWith("/oauth/helper/start")) {
          return Response.json({ authorizationUrl: "https://provider.example.test/coop-auth", state: `flow_coop_${mode}` });
        }
        throw new Error(`unexpected ${path}`);
      }) as typeof fetch;

      const result = await connectProviderWithPopup({
        helper: { id: "helper", providerSource: "p", credentialRecipe: { id: "recipe", authMode: "oauth" } },
        signal: new AbortController().signal,
        popup: popup as unknown as Window,
      });
      expect(result.id).toBe(created.id);
      expect(polls).toBeGreaterThanOrEqual(6);
    }
  } finally {
    resetAppOwnershipCache();
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realTimeout;
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
    else Reflect.deleteProperty(globalThis, "window");
    if (channelDescriptor) Object.defineProperty(globalThis, "BroadcastChannel", channelDescriptor);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test("OAuth popup detaches close watching when the visitor activates the fallback auth link", async () => {
  const realFetch = globalThis.fetch;
  const realTimeout = globalThis.setTimeout;
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const channelDescriptor = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  class SilentChannel {
    set onmessage(_listener: (event: { data: unknown }) => void) {}
    close() {}
  }
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "https://dashboard.example.test" } } });
  Object.defineProperty(globalThis, "BroadcastChannel", { configurable: true, value: SilentChannel });
  globalThis.setTimeout = ((callback: TimerHandler, _milliseconds?: number, ...args: unknown[]) => realTimeout(callback, 0, ...args)) as typeof setTimeout;
  try {
    resetAppOwnershipCache();
    let polls = 0;
    let detachPopupWatch: (() => void) | undefined;
    const created = {
      id: "conn_fallback_link_1",
      scope: "personal",
      status: "verified",
      credentialRecipe: { id: "recipe", authMode: "oauth" },
      createdAt: new Date().toISOString(),
    };
    const popup = {
      opener: {},
      closed: false,
      location: {
        get href(): string {
          throw new DOMException("Blocked cross-origin access", "SecurityError");
        },
        replace: () => {},
      },
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === "/api/v1/apps?projection=home") return Response.json({ projection: "home", apps: [] });
      if (path === "/api/v1/connections") {
        polls += 1;
        // Tick 1 observes popup open cross-origin (SecurityError). Then the user
        // clicks the fallback link and closes the original popup.
        if (polls === 2) {
          detachPopupWatch?.();
          popup.closed = true;
        }
        return Response.json({ connections: polls >= 6 ? [created] : [] });
      }
      if (path.endsWith("/oauth/helper/start")) {
        return Response.json({ authorizationUrl: "https://provider.example.test/auth", state: "flow_fallback" });
      }
      throw new Error(`unexpected ${path}`);
    }) as typeof fetch;

    const result = await connectProviderWithPopup({
      helper: { id: "helper", providerSource: "p", credentialRecipe: { id: "recipe", authMode: "oauth" } },
      signal: new AbortController().signal,
      popup: popup as unknown as Window,
      onAuthorizationUrl: (_url, controls) => {
        detachPopupWatch = controls.detachPopupWatch;
      },
    });
    expect(result.id).toBe(created.id);
    expect(polls).toBeGreaterThanOrEqual(6);
  } finally {
    resetAppOwnershipCache();
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realTimeout;
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
    else Reflect.deleteProperty(globalThis, "window");
    if (channelDescriptor) Object.defineProperty(globalThis, "BroadcastChannel", channelDescriptor);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test("ProviderOAuthPopupError exposes typed codes for failed and timeout outcomes and maps to localized JA/EN copy", async () => {
  const realFetch = globalThis.fetch;
  const realTimeout = globalThis.setTimeout;
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const channelDescriptor = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  let onMessage: ((event: { data: unknown }) => void) | undefined;
  class Channel {
    set onmessage(listener: (event: { data: unknown }) => void) { onMessage = listener; }
    close() {}
  }
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "https://dashboard.example.test" } } });
  Object.defineProperty(globalThis, "BroadcastChannel", { configurable: true, value: Channel });
  globalThis.setTimeout = ((callback: TimerHandler, _milliseconds?: number, ...args: unknown[]) => realTimeout(callback, 0, ...args)) as typeof setTimeout;
  try {
    // 1. BroadcastChannel error -> code: "failed"
    resetAppOwnershipCache();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === "/api/v1/apps?projection=home") return Response.json({ projection: "home", apps: [] });
      if (path === "/api/v1/connections") return Response.json({ connections: [] });
      if (path.endsWith("/oauth/helper/start")) {
        return Response.json({ authorizationUrl: "https://provider.example.test/auth", state: "flow_err" });
      }
      throw new Error(`unexpected ${path}`);
    }) as typeof fetch;

    const failedError = await connectProviderWithPopup({
      helper: { id: "helper", providerSource: "p", credentialRecipe: { id: "recipe", authMode: "oauth" } },
      signal: new AbortController().signal,
      popup: null,
      onAuthorizationUrl: () => {
        onMessage?.({ data: { kind: "connection-oauth", error: true } });
      },
    }).catch((error: unknown) => error);
    expect(failedError).toBeInstanceOf(ProviderOAuthPopupError);
    expect((failedError as ProviderOAuthPopupError).code).toBe("failed");

    // 2. Expired deadline -> code: "timeout"
    resetAppOwnershipCache();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === "/api/v1/apps?projection=home") return Response.json({ projection: "home", apps: [] });
      if (path === "/api/v1/connections") return Response.json({ connections: [] });
      if (path.endsWith("/oauth/helper/start")) {
        return Response.json({
          authorizationUrl: "https://provider.example.test/auth",
          state: "flow_timeout",
          expiresAt: new Date(Date.now() - 1000).toISOString(),
        });
      }
      throw new Error(`unexpected ${path}`);
    }) as typeof fetch;

    const timeoutError = await connectProviderWithPopup({
      helper: { id: "helper", providerSource: "p", credentialRecipe: { id: "recipe", authMode: "oauth" } },
      signal: new AbortController().signal,
      popup: null,
    }).catch((error: unknown) => error);
    expect(timeoutError).toBeInstanceOf(ProviderOAuthPopupError);
    expect((timeoutError as ProviderOAuthPopupError).code).toBe("timeout");

    // 3. Localized mapping never leaks raw English strings into JA copy
    for (const code of ["cancelled", "failed", "timeout"] as const) {
      for (const context of ["create", "reconnect"] as const) {
        const key = providerOAuthPopupErrorKey(code, context);
        expect(en[key]).toBeTruthy();
        expect(ja[key]).toBeTruthy();
        expect(ja[key]).not.toContain("Provider authorization");
      }
    }
  } finally {
    resetAppOwnershipCache();
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realTimeout;
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
    else Reflect.deleteProperty(globalThis, "window");
    if (channelDescriptor) Object.defineProperty(globalThis, "BroadcastChannel", channelDescriptor);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test("[P0-11] OAuth flow supports blocked popups (null window) and server-poll completion when BroadcastChannel is dropped", async () => {
  const realFetch = globalThis.fetch;
  const realTimeout = globalThis.setTimeout;
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const channelDescriptor = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  class SilentChannel {
    set onmessage(_listener: (event: { data: unknown }) => void) {}
    close() {}
  }
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "https://dashboard.example.test" } } });
  Object.defineProperty(globalThis, "BroadcastChannel", { configurable: true, value: SilentChannel });
  globalThis.setTimeout = ((callback: TimerHandler, _milliseconds?: number, ...args: unknown[]) => realTimeout(callback, 0, ...args)) as typeof setTimeout;
  try {
    resetAppOwnershipCache();
    let polls = 0;
    let capturedAuthUrl: string | undefined;
    const created = {
      id: "conn_mobile_poll_1",
      scope: "personal",
      status: "verified",
      credentialRecipe: { id: "recipe", authMode: "oauth" },
      createdAt: new Date().toISOString(),
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === "/api/v1/apps?projection=home") return Response.json({ projection: "home", apps: [] });
      if (path === "/api/v1/connections") {
        polls += 1;
        // First read = snapshot (empty); second read = saved on server without BroadcastChannel!
        return Response.json({ connections: polls >= 2 ? [created] : [] });
      }
      if (path.endsWith("/oauth/helper/start")) {
        return Response.json({ authorizationUrl: "https://provider.example.test/mobile-auth", state: "flow_mobile" });
      }
      throw new Error(`unexpected ${path}`);
    }) as typeof fetch;

    const result = await connectProviderWithPopup({
      helper: { id: "helper", providerSource: "p", credentialRecipe: { id: "recipe", authMode: "oauth" } },
      signal: new AbortController().signal,
      popup: null,
      onAuthorizationUrl: (url) => {
        capturedAuthUrl = url;
      },
    });
    expect(capturedAuthUrl).toBe("https://provider.example.test/mobile-auth");
    expect(result.id).toBe(created.id);
  } finally {
    resetAppOwnershipCache();
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realTimeout;
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
    else Reflect.deleteProperty(globalThis, "window");
    if (channelDescriptor) Object.defineProperty(globalThis, "BroadcastChannel", channelDescriptor);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test("OAuth popup polling survives transient network, transport, and 503 errors before resolving", async () => {
  const realFetch = globalThis.fetch;
  const realTimeout = globalThis.setTimeout;
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const channelDescriptor = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  class SilentChannel {
    set onmessage(_listener: (event: { data: unknown }) => void) {}
    close() {}
  }
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "https://dashboard.example.test" } } });
  Object.defineProperty(globalThis, "BroadcastChannel", { configurable: true, value: SilentChannel });
  globalThis.setTimeout = ((callback: TimerHandler, _milliseconds?: number, ...args: unknown[]) => realTimeout(callback, 0, ...args)) as typeof setTimeout;
  try {
    resetAppOwnershipCache();
    let reads = 0;
    const created = {
      id: "conn_transient_recovery_1",
      scope: "personal",
      status: "verified",
      credentialRecipe: { id: "recipe", authMode: "oauth" },
      createdAt: new Date().toISOString(),
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === "/api/v1/apps?projection=home") return Response.json({ projection: "home", apps: [] });
      if (path === "/api/v1/connections") {
        reads += 1;
        if (reads === 1) return Response.json({ connections: [] });
        if (reads === 2) throw new TypeError("Load failed");
        if (reads === 3) {
          return Response.json(
            { error: { code: "service_unavailable", message: "Service Unavailable" } },
            { status: 503 },
          );
        }
        if (reads === 4) {
          throw new ControlReadTransportError("Control read could not reach the server.");
        }
        return Response.json({ connections: [created] });
      }
      if (path.endsWith("/oauth/helper/start")) {
        return Response.json({ authorizationUrl: "https://provider.example.test/auth", state: "flow_transient" });
      }
      throw new Error(`unexpected ${path}`);
    }) as typeof fetch;

    const result = await connectProviderWithPopup({
      helper: { id: "helper", providerSource: "p", credentialRecipe: { id: "recipe", authMode: "oauth" } },
      signal: new AbortController().signal,
      popup: null,
    });
    expect(result.id).toBe(created.id);
    expect(reads).toBe(5);
  } finally {
    resetAppOwnershipCache();
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realTimeout;
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
    else Reflect.deleteProperty(globalThis, "window");
    if (channelDescriptor) Object.defineProperty(globalThis, "BroadcastChannel", channelDescriptor);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test("OAuth popup polling immediately rejects on 401 and 403 instead of hanging until timeout", async () => {
  const realFetch = globalThis.fetch;
  const realTimeout = globalThis.setTimeout;
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const channelDescriptor = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  let channelClosed = false;
  class SilentChannel {
    set onmessage(_listener: (event: { data: unknown }) => void) {}
    close() { channelClosed = true; }
  }
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "https://dashboard.example.test" } } });
  Object.defineProperty(globalThis, "BroadcastChannel", { configurable: true, value: SilentChannel });
  globalThis.setTimeout = ((callback: TimerHandler, _milliseconds?: number, ...args: unknown[]) => realTimeout(callback, 0, ...args)) as typeof setTimeout;
  try {
    for (const status of [401, 403] as const) {
      resetAppOwnershipCache();
      channelClosed = false;
      let reads = 0;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const path = String(input);
        if (path === "/api/v1/apps?projection=home") return Response.json({ projection: "home", apps: [] });
        if (path === "/api/v1/connections") {
          reads += 1;
          if (reads === 1) return Response.json({ connections: [] });
          return Response.json(
            { error: { code: status === 401 ? "unauthorized" : "forbidden", message: "revoked" } },
            { status },
          );
        }
        if (path.endsWith("/oauth/helper/start")) {
          return Response.json({ authorizationUrl: "https://provider.example.test/auth", state: `flow_${status}` });
        }
        throw new Error(`unexpected ${path}`);
      }) as typeof fetch;

      const caught = await connectProviderWithPopup({
        helper: { id: "helper", providerSource: "p", credentialRecipe: { id: "recipe", authMode: "oauth" } },
        signal: new AbortController().signal,
        popup: null,
      }).catch((error: unknown) => error);
      expect(caught).toBeInstanceOf(ControlApiError);
      expect((caught as ControlApiError).status).toBe(status);
      // 1 initial snapshot + 1 failing poll tick (no retry loop).
      expect(reads).toBe(2);
      expect(channelClosed).toBe(true);
    }
  } finally {
    resetAppOwnershipCache();
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realTimeout;
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
    else Reflect.deleteProperty(globalThis, "window");
    if (channelDescriptor) Object.defineProperty(globalThis, "BroadcastChannel", channelDescriptor);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test("OAuth popup falls back to the 10-minute window when expiresAt is malformed", async () => {
  const realFetch = globalThis.fetch;
  const realTimeout = globalThis.setTimeout;
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const channelDescriptor = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  class SilentChannel {
    set onmessage(_listener: (event: { data: unknown }) => void) {}
    close() {}
  }
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "https://dashboard.example.test" } } });
  Object.defineProperty(globalThis, "BroadcastChannel", { configurable: true, value: SilentChannel });
  globalThis.setTimeout = ((callback: TimerHandler, _milliseconds?: number, ...args: unknown[]) => realTimeout(callback, 0, ...args)) as typeof setTimeout;
  try {
    resetAppOwnershipCache();
    let reads = 0;
    const created = {
      id: "conn_malformed_expiry_1",
      scope: "personal",
      status: "verified",
      credentialRecipe: { id: "recipe", authMode: "oauth" },
      createdAt: new Date().toISOString(),
    };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === "/api/v1/apps?projection=home") return Response.json({ projection: "home", apps: [] });
      if (path === "/api/v1/connections") {
        reads += 1;
        return Response.json({ connections: reads >= 2 ? [created] : [] });
      }
      if (path.endsWith("/oauth/helper/start")) {
        return Response.json({
          authorizationUrl: "https://provider.example.test/auth",
          state: "flow_bad_expiry",
          expiresAt: "not-a-date",
        });
      }
      throw new Error(`unexpected ${path}`);
    }) as typeof fetch;

    const result = await connectProviderWithPopup({
      helper: { id: "helper", providerSource: "p", credentialRecipe: { id: "recipe", authMode: "oauth" } },
      signal: new AbortController().signal,
      popup: null,
    });
    expect(result.id).toBe(created.id);
    expect(reads).toBe(2);
  } finally {
    resetAppOwnershipCache();
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realTimeout;
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
    else Reflect.deleteProperty(globalThis, "window");
    if (channelDescriptor) Object.defineProperty(globalThis, "BroadcastChannel", channelDescriptor);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});

test("OAuth popup propagates input.signal to personal listProviderConnections and startConnectionOAuth", async () => {
  const realFetch = globalThis.fetch;
  const realTimeout = globalThis.setTimeout;
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const channelDescriptor = Object.getOwnPropertyDescriptor(globalThis, "BroadcastChannel");
  class SilentChannel {
    set onmessage(_listener: (event: { data: unknown }) => void) {}
    close() {}
  }
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "https://dashboard.example.test" } } });
  Object.defineProperty(globalThis, "BroadcastChannel", { configurable: true, value: SilentChannel });
  globalThis.setTimeout = ((callback: TimerHandler, _milliseconds?: number, ...args: unknown[]) => realTimeout(callback, 0, ...args)) as typeof setTimeout;
  try {
    // 1. Signal propagates to initial snapshot, startConnectionOAuth, and polling reads;
    //    aborting during the polling read cancels the in-flight request immediately.
    resetAppOwnershipCache();
    const pollController = new AbortController();
    const observedSignals: { readonly path: string; readonly signal: AbortSignal | null | undefined }[] = [];
    let connectionReads = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      observedSignals.push({ path, signal: init?.signal });
      if (path === "/api/v1/apps?projection=home") return Response.json({ projection: "home", apps: [] });
      if (path === "/api/v1/connections") {
        connectionReads += 1;
        if (connectionReads === 1) return Response.json({ connections: [] });
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener("abort", onAbort, { once: true });
          pollController.abort(new DOMException("User cancelled", "AbortError"));
        });
      }
      if (path.endsWith("/oauth/helper/start")) {
        return Response.json({ authorizationUrl: "https://provider.example.test/auth", state: "flow_abort_poll" });
      }
      throw new Error(`unexpected ${path}`);
    }) as typeof fetch;

    const pollAborted = await connectProviderWithPopup({
      helper: { id: "helper", providerSource: "p", credentialRecipe: { id: "recipe", authMode: "oauth" } },
      signal: pollController.signal,
      popup: null,
    }).catch((error: unknown) => error);
    expect(pollAborted).toBeInstanceOf(DOMException);
    expect((pollAborted as DOMException).name).toBe("AbortError");
    const connectionSignals = observedSignals.filter((entry) => entry.path === "/api/v1/connections");
    expect(connectionSignals).toHaveLength(2);
    expect(connectionSignals[0]!.signal).toBe(pollController.signal);
    expect(connectionSignals[1]!.signal).toBe(pollController.signal);
    const startCall = observedSignals.find((entry) => entry.path.endsWith("/oauth/helper/start"));
    expect(startCall?.signal).toBe(pollController.signal);

    // 2. Aborting during startConnectionOAuth cancels the POST immediately.
    resetAppOwnershipCache();
    const startController = new AbortController();
    let startSignalSeen: AbortSignal | null | undefined;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/v1/apps?projection=home") return Response.json({ projection: "home", apps: [] });
      if (path === "/api/v1/connections") return Response.json({ connections: [] });
      if (path.endsWith("/oauth/helper/start")) {
        startSignalSeen = init?.signal;
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
          if (init?.signal?.aborted) {
            onAbort();
            return;
          }
          init?.signal?.addEventListener("abort", onAbort, { once: true });
          startController.abort(new DOMException("Cancelled before popup", "AbortError"));
        });
      }
      throw new Error(`unexpected ${path}`);
    }) as typeof fetch;

    const startAborted = await connectProviderWithPopup({
      helper: { id: "helper", providerSource: "p", credentialRecipe: { id: "recipe", authMode: "oauth" } },
      signal: startController.signal,
      popup: null,
    }).catch((error: unknown) => error);
    expect(startSignalSeen).toBe(startController.signal);
    expect(startAborted).toBeInstanceOf(DOMException);
    expect((startAborted as DOMException).name).toBe("AbortError");
  } finally {
    resetAppOwnershipCache();
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realTimeout;
    if (windowDescriptor) Object.defineProperty(globalThis, "window", windowDescriptor);
    else Reflect.deleteProperty(globalThis, "window");
    if (channelDescriptor) Object.defineProperty(globalThis, "BroadcastChannel", channelDescriptor);
    else Reflect.deleteProperty(globalThis, "BroadcastChannel");
  }
});
