import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  canStartHostedBrowserLoginDirectly,
  HOSTED_BROWSER_LOGIN_ACCEPT,
  HOSTED_BROWSER_LOGIN_LOCK,
  hostedLoginPath,
  redirectToSignIn,
  resetHostedBrowserLoginForTest,
  sanitizeHostedLocalReturnPath,
  signInFallbackHref,
  startHostedBrowserLogin,
} from "../../../../dashboard/src/lib/hosted-browser-login.ts";
import * as sharedAuthPreflight from "../../../../dashboard/src/lib/shared-auth-session-preflight.ts";
import {
  clearSharedAuthSessionPreflight,
  probeInitialSharedAuthSession,
} from "../../../../dashboard/src/lib/shared-auth-session-preflight.ts";
import { apiFetch } from "../../../../dashboard/src/views/account/lib/http.ts";
import {
  initialSessionOptions,
  refreshSession,
} from "../../../../dashboard/src/views/account/lib/session.ts";

const realFetch = globalThis.fetch;
const realLocationDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  "location",
);
const realNavigatorDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  "navigator",
);
const realWindowDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  "window",
);

function installWindowEventsMock() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(listener);
      },
      removeEventListener: (
        type: string,
        listener: (event: unknown) => void,
      ) => {
        listeners.get(type)?.delete(listener);
      },
    },
  });
  return {
    dispatch(type: string, event: Record<string, unknown>) {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener(event);
      }
    },
    listenerCount(type: string): number {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

const ISSUER_URL =
  "https://auth-staging.takos.jp/oauth/authorize?client_id=takosumi-hosted-staging-v1&state=abc123";

interface LockCall {
  readonly name: string;
  readonly signal?: AbortSignal;
}

function installLocationMock(
  overrides: Partial<{
    pathname: string;
    search: string;
    hash: string;
  }> = {},
) {
  const calls: Array<{ readonly mode: "assign" | "replace"; readonly url: string }> =
    [];
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: {
      pathname: overrides.pathname ?? "/new",
      search: overrides.search ?? "",
      hash: overrides.hash ?? "",
      assign: (url: string) => {
        calls.push({ mode: "assign", url });
      },
      replace: (url: string) => {
        calls.push({ mode: "replace", url });
      },
    },
  });
  return calls;
}

function installNavigatorLocksMock(
  handler?: (
    name: string,
    options: LockOptions,
    callback: () => Promise<unknown>,
  ) => Promise<unknown>,
) {
  const lockCalls: LockCall[] = [];
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      locks: {
        request: (
          name: string,
          options: LockOptions,
          callback: () => Promise<unknown>,
        ) => {
          lockCalls.push({ name, signal: options?.signal });
          if (handler) return handler(name, options, callback);
          return Promise.resolve().then(callback);
        },
      },
    },
  });
  return lockCalls;
}

async function markHostedRoutePresent(): Promise<void> {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input) === "/auth/oidc/session") {
      return Response.json({ authenticated: false }, { status: 401 });
    }
    throw new Error(`unexpected probe fetch: ${String(input)}`);
  }) as typeof fetch;
  const result = await probeInitialSharedAuthSession();
  expect(result.route).toBe("present");
}

afterEach(() => {
  resetHostedBrowserLoginForTest();
  clearSharedAuthSessionPreflight();
  globalThis.fetch = realFetch;
  if (realLocationDescriptor) {
    Object.defineProperty(globalThis, "location", realLocationDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, "location");
  }
  if (realNavigatorDescriptor) {
    Object.defineProperty(globalThis, "navigator", realNavigatorDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, "navigator");
  }
  if (realWindowDescriptor) {
    Object.defineProperty(globalThis, "window", realWindowDescriptor);
  } else {
    Reflect.deleteProperty(globalThis, "window");
  }
});

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

function compileSignInRedirectWithLoader(
  loadHostedBrowserLogin: () => Promise<{
    readonly startHostedBrowserLogin: typeof startHostedBrowserLogin;
  }>,
): {
  readonly redirectToSignIn: typeof redirectToSignIn;
} {
  const source = readFileSync(
    new URL("../../../../dashboard/src/lib/sign-in-redirect.ts", import.meta.url),
    "utf8",
  );
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(source);
  const rewritten = js
    .replace(
      /^import\s+\{([^}]+)\}\s+from\s+"\.\/shared-auth-session-preflight\.ts";$/mu,
      (_m: string, names: string) =>
        `const { ${names.replaceAll(/\bas\b/gu, ":")} } = __preflight;`,
    )
    .replace(
      /import\("\.\/hosted-browser-login\.ts"\)/gu,
      "__loadHostedBrowserLogin()",
    )
    .replaceAll(/^export\s+/gmu, "");

  return new Function(
    "__preflight",
    "__loadHostedBrowserLogin",
    `${rewritten}\nreturn { redirectToSignIn };`,
  )(sharedAuthPreflight, loadHostedBrowserLogin) as {
    readonly redirectToSignIn: typeof redirectToSignIn;
  };
}

describe("hosted-browser-login", () => {
  test("sanitizeHostedLocalReturnPath, hostedLoginPath, and signInFallbackHref enforce strict local URL bounds", () => {
    expect(hostedLoginPath()).toBe("/auth/oidc/login");
    expect(hostedLoginPath("")).toBe("/auth/oidc/login");
    expect(hostedLoginPath("/new?git=https%3A%2F%2Fexample.test%2Fa.git")).toBe(
      `/auth/oidc/login?${new URLSearchParams({ return: "/new?git=https%3A%2F%2Fexample.test%2Fa.git" })}`,
    );
    expect(sanitizeHostedLocalReturnPath("/apps/Cap_1#links")).toBe(
      "/apps/Cap_1#links",
    );
    expect(hostedLoginPath("/apps/Cap_1#links")).toBe(
      `/auth/oidc/login?${new URLSearchParams({ return: "/apps/Cap_1#links" })}`,
    );

    for (const unsafe of [
      "//evil.example/path",
      "https://evil.example/path",
      "/\\evil.example",
      "\\\\evil.example",
      "/\t/evil.example",
      "/a/..//evil.example",
      "/.//evil.example",
      "/bad\npath",
      "/bad\r\npath",
      "/bad\x7fpath",
      "/has space",
      " /leading-space",
      "/trailing-space ",
      "javascript:alert(1)",
      "/" + "a".repeat(4096),
      "/" + "あ".repeat(1400),
      "/" + "あ".repeat(600),
    ]) {
      expect(sanitizeHostedLocalReturnPath(unsafe), JSON.stringify(unsafe)).toBeUndefined();
      expect(hostedLoginPath(unsafe), JSON.stringify(unsafe)).toBe("/auth/oidc/login");
      expect(signInFallbackHref(unsafe), JSON.stringify(unsafe)).toBe("/sign-in");
    }

    expect(signInFallbackHref()).toBe("/sign-in");
    expect(signInFallbackHref("/")).toBe("/sign-in?return=%2F");
    expect(signInFallbackHref("/new")).toBe("/sign-in?return=%2Fnew");
  });

  test("redirectToSignIn matches signInFallbackHref for root, dot-segments, spaces, control chars, backslashes, and >4096 B paths", async () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["/", "/sign-in?return=%2F"],
      ["/apps/cap_1", "/sign-in?return=%2Fapps%2Fcap_1"],
      ["/a/..//evil.example", "/sign-in"],
      ["/.//evil.example", "/sign-in"],
      ["/has space", "/sign-in"],
      ["/bad\x7fpath", "/sign-in"],
      ["/a\\b", "/sign-in"],
      ["/" + "a".repeat(4096), "/sign-in"],
      ["/" + "あ".repeat(1400), "/sign-in"],
      ["/" + "あ".repeat(600), "/sign-in"],
    ];

    // 1. Synchronous OSS / non-direct fallback path.
    for (const [returnPath, expectedHref] of cases) {
      expect(signInFallbackHref(returnPath), JSON.stringify(returnPath)).toBe(
        expectedHref,
      );
      const locationCalls = installLocationMock();
      redirectToSignIn(returnPath);
      expect(locationCalls, `sync fallback for ${JSON.stringify(returnPath)}`).toEqual([
        { mode: "assign", url: expectedHref },
      ]);
    }

    // 2. Hosted direct-login fallback when /auth/oidc/login fails.
    for (const [returnPath, expectedHref] of cases) {
      resetHostedBrowserLoginForTest();
      clearSharedAuthSessionPreflight();
      const locationCalls = installLocationMock();
      installNavigatorLocksMock();
      await markHostedRoutePresent();
      globalThis.fetch = (async () =>
        Response.json({ error: "unavailable" }, { status: 500 })) as typeof fetch;

      redirectToSignIn(returnPath);
      await flushMicrotasks();

      expect(
        locationCalls,
        `hosted fallback for ${JSON.stringify(returnPath)}`,
      ).toEqual([{ mode: "assign", url: expectedHref }]);
    }
  });

  test("redirectToSignIn falls back safely to signInFallbackHref when dynamic import of hosted-browser-login rejects", async () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["/", "/sign-in?return=%2F"],
      ["/apps/cap_1", "/sign-in?return=%2Fapps%2Fcap_1"],
      ["/a/..//evil.example", "/sign-in"],
      ["/.//evil.example", "/sign-in"],
      ["/has space", "/sign-in"],
      ["/bad\x7fpath", "/sign-in"],
      ["/a\\b", "/sign-in"],
      ["/" + "a".repeat(4096), "/sign-in"],
    ];

    let importAttempts = 0;
    const isolated = compileSignInRedirectWithLoader(() => {
      importAttempts += 1;
      return Promise.reject(new Error("chunk load failed"));
    });

    for (const [returnPath, expectedHref] of cases) {
      clearSharedAuthSessionPreflight();
      const locationCalls = installLocationMock();
      installNavigatorLocksMock();
      await markHostedRoutePresent();

      const before = importAttempts;
      isolated.redirectToSignIn(returnPath);
      await flushMicrotasks();

      expect(importAttempts).toBe(before + 1);
      expect(
        locationCalls,
        `dynamic-import rejection fallback for ${JSON.stringify(returnPath)}`,
      ).toEqual([{ mode: "assign", url: expectedHref }]);
    }
  });

  test("OSS mode synchronously redirects to /sign-in with zero fetch calls", async () => {
    const locationCalls = installLocationMock();
    const lockCalls = installNavigatorLocksMock();
    const fetches: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = String(input);
      fetches.push(path);
      if (path === "/auth/oidc/session") {
        return Response.json(
          { error: "not_found" },
          {
            status: 404,
            headers: {
              "cache-control": "no-store",
              "x-takosumi-shared-auth-absent": "1",
            },
          },
        );
      }
      throw new Error(`unexpected fetch: ${path}`);
    }) as typeof fetch;

    // Before probing (unknown route)
    expect(canStartHostedBrowserLoginDirectly()).toBe(false);
    redirectToSignIn("/new");
    expect(locationCalls).toEqual([
      { mode: "assign", url: "/sign-in?return=%2Fnew" },
    ]);
    expect(fetches).toEqual([]);
    expect(lockCalls).toEqual([]);

    // After probing confirms OSS absence
    await probeInitialSharedAuthSession();
    expect(canStartHostedBrowserLoginDirectly()).toBe(false);
    fetches.length = 0;
    locationCalls.length = 0;
    redirectToSignIn("/apps/cap_1");
    expect(locationCalls).toEqual([
      { mode: "assign", url: "/sign-in?return=%2Fapps%2Fcap_1" },
    ]);
    expect(fetches).toEqual([]);
    expect(lockCalls).toEqual([]);
  });

  test("Hosted mode acquires the shared lock, fetches JSON login URL, and replaces directly to the issuer", async () => {
    installLocationMock();
    const lockCalls = installNavigatorLocksMock();
    await markHostedRoutePresent();
    expect(canStartHostedBrowserLoginDirectly()).toBe(true);

    const requests: Array<{
      readonly url: string;
      readonly accept: string | null;
      readonly credentials?: RequestCredentials;
      readonly redirect?: RequestRedirect;
      readonly hasSignal: boolean;
    }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(input),
        accept: new Headers(init?.headers).get("accept"),
        credentials: init?.credentials,
        redirect: init?.redirect,
        hasSignal: init?.signal instanceof AbortSignal,
      });
      return Response.json({ location: ISSUER_URL });
    }) as typeof fetch;

    const navigations: Array<{ readonly url: string; readonly mode: string }> =
      [];
    await startHostedBrowserLogin({
      returnPath: "/new",
      fallbackHref: "/sign-in?return=%2Fnew",
      navigate: (url, mode) => navigations.push({ url, mode }),
    });

    expect(lockCalls).toHaveLength(1);
    expect(lockCalls[0]!.name).toBe(HOSTED_BROWSER_LOGIN_LOCK);
    expect(lockCalls[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(requests).toEqual([
      {
        url: "/auth/oidc/login?return=%2Fnew",
        accept: HOSTED_BROWSER_LOGIN_ACCEPT,
        credentials: "same-origin",
        redirect: "error",
        hasSignal: true,
      },
    ]);
    expect(navigations).toEqual([{ url: ISSUER_URL, mode: "replace" }]);
  });

  test("falls back to assign(fallbackHref) on non-JSON HTML, HTTP errors, network failure, missing locks, and unsafe URLs", async () => {
    const cases: Array<{
      readonly label: string;
      readonly setup?: () => void;
      readonly respond: () => Promise<Response>;
    }> = [
      {
        label: "text/html interstitial response",
        respond: async () =>
          new Response("<!doctype html><title>RP login</title>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          }),
      },
      {
        label: "text/plain with json parameter",
        respond: async () =>
          new Response(JSON.stringify({ location: ISSUER_URL }), {
            status: 200,
            headers: { "content-type": "text/plain; json" },
          }),
      },
      {
        label: "missing content-type header",
        respond: async () =>
          new Response(JSON.stringify({ location: ISSUER_URL }), {
            status: 200,
          }),
      },
      {
        label: "HTTP 500 error",
        respond: async () =>
          Response.json({ error: "internal" }, { status: 500 }),
      },
      {
        label: "HTTP 429 rate limit",
        respond: async () =>
          Response.json({ error: "rate_limited" }, { status: 429 }),
      },
      {
        label: "network transport error",
        respond: async () => {
          throw new TypeError("Failed to fetch");
        },
      },
      {
        label: "non-HTTPS http:// destination",
        respond: async () =>
          Response.json({
            location: "http://auth-staging.takos.jp/oauth/authorize",
          }),
      },
      {
        label: "javascript: destination",
        respond: async () => Response.json({ location: "javascript:alert(1)" }),
      },
      {
        label: "credentialed HTTPS destination",
        respond: async () =>
          Response.json({
            location: "https://user:pass@auth-staging.takos.jp/oauth/authorize",
          }),
      },
      {
        label: "username-only HTTPS destination",
        respond: async () =>
          Response.json({
            location: "https://user@auth-staging.takos.jp/oauth/authorize",
          }),
      },
      {
        label: "relative path destination",
        respond: async () => Response.json({ location: "/oauth/authorize" }),
      },
      {
        label: "missing location field",
        respond: async () => Response.json({ ok: true }),
      },
      {
        label: "missing navigator.locks",
        setup: () => {
          Object.defineProperty(globalThis, "navigator", {
            configurable: true,
            value: {},
          });
        },
        respond: async () => {
          throw new Error("fetch must not run without navigator.locks");
        },
      },
    ];

    for (const entry of cases) {
      resetHostedBrowserLoginForTest();
      clearSharedAuthSessionPreflight();
      installLocationMock();
      installNavigatorLocksMock();
      await markHostedRoutePresent();
      entry.setup?.();
      globalThis.fetch = (async () => entry.respond()) as typeof fetch;

      const navigations: Array<{ readonly url: string; readonly mode: string }> =
        [];
      await startHostedBrowserLogin({
        returnPath: "/new",
        fallbackHref: "/sign-in?return=%2Fnew",
        navigate: (url, mode) => navigations.push({ url, mode }),
      });

      expect(navigations, entry.label).toEqual([
        { url: "/sign-in?return=%2Fnew", mode: "assign" },
      ]);
    }
  });

  test("falls back cleanly when the login handshake times out", async () => {
    installLocationMock();
    installNavigatorLocksMock();
    await markHostedRoutePresent();

    let aborted = false;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      })) as typeof fetch;

    const navigations: Array<{ readonly url: string; readonly mode: string }> =
      [];
    await startHostedBrowserLogin({
      returnPath: "/new",
      fallbackHref: "/sign-in?return=%2Fnew",
      navigate: (url, mode) => navigations.push({ url, mode }),
      timeoutMs: 25,
    });

    expect(aborted).toBe(true);
    expect(navigations).toEqual([
      { url: "/sign-in?return=%2Fnew", mode: "assign" },
    ]);
  });

  test("concurrent calls deduplicate into a single lock, fetch, and navigation", async () => {
    installLocationMock();
    const lockCalls = installNavigatorLocksMock();
    await markHostedRoutePresent();

    const releaseFetch = Promise.withResolvers<Response>();
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      return await releaseFetch.promise;
    }) as typeof fetch;

    const navigations: Array<{ readonly url: string; readonly mode: string }> =
      [];
    const first = startHostedBrowserLogin({
      returnPath: "/new",
      fallbackHref: "/sign-in?return=%2Fnew",
      navigate: (url, mode) => navigations.push({ url, mode }),
    });
    const second = startHostedBrowserLogin({
      returnPath: "/apps",
      fallbackHref: "/sign-in?return=%2Fapps",
      navigate: (url, mode) => navigations.push({ url, mode }),
    });
    expect(second).toBe(first);

    releaseFetch.resolve(Response.json({ location: ISSUER_URL }));
    await Promise.all([first, second]);

    // A late call during browser unload also reuses the completed handoff
    // rather than overwriting the attempt cookie with a second /auth/oidc/login.
    await startHostedBrowserLogin({
      returnPath: "/late",
      fallbackHref: "/sign-in?return=%2Flate",
      navigate: (url, mode) => navigations.push({ url, mode }),
    });

    expect(lockCalls).toHaveLength(1);
    expect(fetchCount).toBe(1);
    expect(navigations).toEqual([{ url: ISSUER_URL, mode: "replace" }]);
  });

  test("accepts both application/json and vendor hosted-browser-login+json media types and honors navigationMode", async () => {
    for (const entry of [
      {
        contentType: "application/json; charset=utf-8",
        navigationMode: undefined,
        expectedMode: "replace",
      },
      {
        contentType: `${HOSTED_BROWSER_LOGIN_ACCEPT}; charset=utf-8`,
        navigationMode: "assign" as const,
        expectedMode: "assign",
      },
      {
        contentType: HOSTED_BROWSER_LOGIN_ACCEPT,
        navigationMode: "replace" as const,
        expectedMode: "replace",
      },
    ]) {
      resetHostedBrowserLoginForTest();
      clearSharedAuthSessionPreflight();
      installLocationMock();
      installNavigatorLocksMock();
      await markHostedRoutePresent();

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ location: ISSUER_URL }), {
          status: 200,
          headers: { "content-type": entry.contentType },
        })) as typeof fetch;

      const navigations: Array<{ readonly url: string; readonly mode: string }> =
        [];
      await startHostedBrowserLogin({
        returnPath: "/new",
        fallbackHref: "/sign-in?return=%2Fnew",
        navigationMode: entry.navigationMode,
        navigate: (url, mode) => navigations.push({ url, mode }),
      });

      expect(navigations, entry.contentType).toEqual([
        { url: ISSUER_URL, mode: entry.expectedMode },
      ]);
    }
  });

  test("bfcache pageshow (persisted: true) clears inflightLogin while persisted: false keeps deduplication", async () => {
    installLocationMock();
    const lockCalls = installNavigatorLocksMock();
    const win = installWindowEventsMock();
    await markHostedRoutePresent();

    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      return Response.json({ location: `${ISSUER_URL}&attempt=${fetchCount}` });
    }) as typeof fetch;

    const navigations: Array<{ readonly url: string; readonly mode: string }> =
      [];
    await startHostedBrowserLogin({
      returnPath: "/new",
      fallbackHref: "/sign-in?return=%2Fnew",
      navigationMode: "assign",
      navigate: (url, mode) => navigations.push({ url, mode }),
    });
    expect(win.listenerCount("pageshow")).toBe(1);

    // Non-bfcache pageshow must not prematurely clear the handoff lock.
    win.dispatch("pageshow", { persisted: false });
    await startHostedBrowserLogin({
      returnPath: "/new",
      fallbackHref: "/sign-in?return=%2Fnew",
      navigationMode: "assign",
      navigate: (url, mode) => navigations.push({ url, mode }),
    });
    expect(fetchCount).toBe(1);
    expect(lockCalls).toHaveLength(1);

    // Restoring from bfcache must clear inflightLogin so clicking Sign in again
    // starts a fresh handshake.
    win.dispatch("pageshow", { persisted: true });
    await startHostedBrowserLogin({
      returnPath: "/new",
      fallbackHref: "/sign-in?return=%2Fnew",
      navigationMode: "assign",
      navigate: (url, mode) => navigations.push({ url, mode }),
    });

    expect(lockCalls).toHaveLength(2);
    expect(fetchCount).toBe(2);
    expect(navigations).toEqual([
      { url: `${ISSUER_URL}&attempt=1`, mode: "assign" },
      { url: `${ISSUER_URL}&attempt=2`, mode: "assign" },
    ]);

    resetHostedBrowserLoginForTest();
    expect(win.listenerCount("pageshow")).toBe(0);
  });

  test("bfcache pageshow aborts an active handshake cleanly without fallback navigation", async () => {
    installLocationMock();
    installNavigatorLocksMock();
    const win = installWindowEventsMock();
    await markHostedRoutePresent();

    let aborted = false;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      })) as typeof fetch;

    const navigations: Array<{ readonly url: string; readonly mode: string }> =
      [];
    const pending = startHostedBrowserLogin({
      returnPath: "/new",
      fallbackHref: "/sign-in?return=%2Fnew",
      navigate: (url, mode) => navigations.push({ url, mode }),
    });

    await Promise.resolve();
    win.dispatch("pageshow", { persisted: true });
    await pending;

    expect(aborted).toBe(true);
    expect(navigations).toEqual([]);
  });

  test("postNavigateResetMs deduplicates immediate races then releases after the grace period", async () => {
    installLocationMock();
    const lockCalls = installNavigatorLocksMock();
    await markHostedRoutePresent();

    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      return Response.json({ location: `${ISSUER_URL}&attempt=${fetchCount}` });
    }) as typeof fetch;

    const navigations: Array<{ readonly url: string; readonly mode: string }> =
      [];
    await startHostedBrowserLogin({
      returnPath: "/new",
      fallbackHref: "/sign-in?return=%2Fnew",
      navigate: (url, mode) => navigations.push({ url, mode }),
      postNavigateResetMs: 30,
    });

    // Immediate call within the grace window deduplicates.
    await startHostedBrowserLogin({
      returnPath: "/late",
      fallbackHref: "/sign-in?return=%2Flate",
      navigate: (url, mode) => navigations.push({ url, mode }),
      postNavigateResetMs: 30,
    });
    expect(fetchCount).toBe(1);
    expect(lockCalls).toHaveLength(1);

    // After the grace period expires (e.g. user pressed Esc/Stop without unload),
    // a new attempt can run cleanly.
    await Bun.sleep(50);
    await startHostedBrowserLogin({
      returnPath: "/retry",
      fallbackHref: "/sign-in?return=%2Fretry",
      navigate: (url, mode) => navigations.push({ url, mode }),
      postNavigateResetMs: 30,
    });

    expect(lockCalls).toHaveLength(2);
    expect(fetchCount).toBe(2);
    expect(navigations).toEqual([
      { url: `${ISSUER_URL}&attempt=1`, mode: "replace" },
      { url: `${ISSUER_URL}&attempt=2`, mode: "replace" },
    ]);
  });

  test("account apiFetch 401 in Hosted mode preserves direct issuer login across clearSession()", async () => {
    const locationCalls = installLocationMock({
      pathname: "/account/cli",
      search: "?from=keys",
      hash: "",
    });
    const lockCalls = installNavigatorLocksMock();
    const loginCompleted = Promise.withResolvers<void>();
    const originalReplace = globalThis.location.replace;
    globalThis.location.replace = (url: string) => {
      originalReplace(url);
      loginCompleted.resolve();
    };

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/auth/oidc/session") {
        return Response.json({ authenticated: true });
      }
      if (path.startsWith("/api/v1/dashboard/bootstrap?")) {
        return Response.json({ session: { subject: "tsub_hosted_user" } });
      }
      if (path === "/api/v1/account/tokens") {
        return new Response(null, { status: 401 });
      }
      if (path === "/api/v1/account/session/me" && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (path === "/auth/oidc/login?return=%2Faccount%2Fcli%3Ffrom%3Dkeys") {
        expect(new Headers(init?.headers).get("accept")).toBe(
          HOSTED_BROWSER_LOGIN_ACCEPT,
        );
        return Response.json({ location: ISSUER_URL });
      }
      throw new Error(`unexpected fetch: ${path}`);
    }) as typeof fetch;

    await refreshSession(initialSessionOptions);
    await expect(apiFetch("/api/v1/account/tokens")).rejects.toMatchObject({
      status: 401,
    });
    await loginCompleted.promise;

    expect(lockCalls).toHaveLength(1);
    expect(locationCalls).toEqual([{ mode: "replace", url: ISSUER_URL }]);
  });
});
