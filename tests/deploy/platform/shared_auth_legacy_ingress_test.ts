import { expect, test } from "bun:test";
import {
  handleSharedAuthAccountBoundaryRequest,
  sharedAuthRequestFailure,
  sharedStagingAppAuthorizeSessionResolver,
  type SharedAuthEnvironment,
} from "../../../worker/src/shared_auth_rpc.ts";
import {
  handlePlatformSharedAuthControlRequest,
  verifyPlatformExtensionBearerToken,
  verifyPlatformExtensionSession,
  type CloudflareWorkerEnv,
} from "../../../deploy/platform/worker.ts";

const origin = "https://hosted.staging.example.test";
const aliases = [origin, "https://gateway.example.workers.dev",
  "https://preview-gateway.example.workers.dev", "https://alias.example.test"];
const env = {
  TAKOSUMI_SHARED_AUTH_PROFILE: "shared-account",
  TAKOSUMI_SHARED_AUTH_ORIGIN: origin,
  TAKOSUMI_ENVIRONMENT: "staging",
  TAKOSUMI_DEPLOY_CONTROL_TOKEN: "fixture-independent-operator-token",
  HOSTED: {
    fetchSharedAuth: async () => new Response(null, { status: 204 }),
    authenticateSharedAuth: async () => ({ kind: "authenticated", accountId: "tsub_current" }),
    resolveSharedAuthWorkspace: async () => ({ kind: "forbidden" }),
  },
} as CloudflareWorkerEnv;

test("shared product rejects the complete legacy human entry surface on every URL origin", async () => {
  for (const alias of aliases) {
    for (const path of ["/api/v1/auth", "/api/v1/auth/providers",
      "/api/v1/auth/passkeys/register/options", "/api/v1/auth/passkeys/authenticate/complete",
      "/api/v1/account", "/api/v1/account/tokens", "/api/v1/account/session/global-logout",
      "/api/v1/account/identity-merges", "/api/v1/privacy/requests",
      "/oauth/upstream/authorize", "/oauth/upstream/callback", "/oauth/authorize"]) {
      const request = new Request(alias + path, { headers: {
        cookie: "takosumi_session=sess_legacy", host: new URL(origin).host,
        "x-forwarded-host": new URL(origin).host, "x-forwarded-proto": "https",
        "x-takosumi-platform-subject": "tsub_current",
      } });
      const response = await handleSharedAuthAccountBoundaryRequest(request, env);
      expect(response?.status, alias + path).toBe(404);
      expect(response?.headers.get("cache-control")).toBe("no-store");
      expect(await handleSharedAuthAccountBoundaryRequest(request, {})).toBeUndefined();
    }
    const signIn = await handleSharedAuthAccountBoundaryRequest(new Request(alias + "/sign-in"), env);
    expect(signIn?.status).toBe(alias === origin ? 302 : 404);
  }
  for (const path of ["/oauth/token", "/oauth/introspect", "/oauth/revoke", "/oauth/jwks", "/oauth/userinfo"]) {
    expect(await handleSharedAuthAccountBoundaryRequest(new Request(origin + path), env)).toBeUndefined();
  }
});

test("retired app issuer gives only top-level browser navigations safe localized guidance", async () => {
  const stageOrigin = "https://app-staging.takosumi.com";
  const direct = {
    ...env,
    TAKOSUMI_SHARED_AUTH_ORIGIN: stageOrigin,
    TAKOSUMI_SHARED_AUTH_ISSUER: "https://auth-staging.takos.jp",
    TAKOSUMI_ACCOUNTS_ISSUER: "https://auth-staging.takos.jp",
    TAKOSUMI_SHARED_AUTH_CLIENT_ID: "takosumi-hosted-staging-v1",
    TAKOSUMI_SHARED_AUTH_CLIENT_SECRET: "fixture-rp-client-secret",
    TAKOSUMI_SHARED_AUTH_SESSION_SECRET: "fixture-session-secret-at-least-32-bytes-long",
  } as CloudflareWorkerEnv;
  const sensitive = "opaque-state-and-client-value";
  const path = `/oauth/authorize?client_id=${sensitive}&state=${sensitive}&redirect_uri=${encodeURIComponent(`https://example.test/${sensitive}`)}`;
  const navigation = { accept: "text/html,application/xhtml+xml", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
  for (const [language, expected] of [
    ["ja-JP, en;q=0.7", "このアプリのログイン設定は更新が必要です"],
    ["en-US, ja;q=0.7", "This app's sign-in configuration needs an update"],
  ]) {
    const response = await handleSharedAuthAccountBoundaryRequest(new Request(stageOrigin + path, {
      headers: { ...navigation, "accept-language": language, cookie: `__Host-takosumi_rp_session=${sensitive}` },
    }), direct);
    expect(response?.status).toBe(404);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(response?.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response?.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response?.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response?.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(response?.headers.get("location")).toBeNull();
    const html = await response!.text();
    expect(html).toContain(expected);
    expect(html).toContain(language.startsWith("ja") ? "管理者" : "app owner");
    expect(html).toContain(language.startsWith("ja") ? "アプリを削除せず" : "keep it installed");
    expect(html).toContain(language.startsWith("ja") ? "URLは共有せず" : "without sharing its address");
    const nonce = html.match(/<style nonce="([0-9a-f]{32})">/u)?.[1];
    expect(nonce).toBeDefined();
    expect(response?.headers.get("content-security-policy")).toContain(`style-src 'nonce-${nonce}'`);
    expect(response?.headers.get("content-security-policy")).not.toContain("unsafe-inline");
    expect(html).not.toContain(sensitive);
    expect(html).not.toMatch(/<(?:a|script|form)\b/iu);
    expect(html).not.toContain("auth-staging.takos.jp");
  }

  for (const request of [
    new Request("https://alias.example.test" + path, { headers: navigation }),
    new Request(stageOrigin + path, { headers: { accept: "application/json", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } }),
    new Request(stageOrigin + path, { headers: { accept: "text/html" } }),
    new Request(stageOrigin + path, { headers: { ...navigation, "sec-fetch-dest": "empty" } }),
    new Request(stageOrigin + path, { method: "POST", headers: navigation }),
    new Request(stageOrigin + path, { headers: { ...navigation, authorization: `Bearer ${sensitive}` } }),
    new Request(stageOrigin + "/oauth/authorize/extra", { headers: navigation }),
    new Request(stageOrigin + "/oauth/token", { headers: navigation }),
  ]) {
    const response = await handleSharedAuthAccountBoundaryRequest(request, direct);
    expect(response?.status).toBe(404);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(response?.headers.get("content-type")).toContain("application/json");
    expect(await response?.json()).toEqual({ error: "not found" });
  }
});

test("only the official staging authorize request can use the private Hosted app proof", async () => {
  const stageOrigin = "https://app-staging.takosumi.com";
  const proof = {
    kind: "authenticated" as const, subject: "tsub_current" as const,
    issuer: "https://auth-staging.takos.jp", clientId: "takosumi-hosted-staging-v1",
    sessionId: "hsid_current", identityGeneration: 3, expiresAt: Date.now() + 30_000,
  };
  let calls = 0;
  let reply = proof;
  const selected = {
    ...env, TAKOSUMI_SHARED_AUTH_ORIGIN: stageOrigin, TAKOSUMI_ACCOUNTS_ISSUER: stageOrigin,
    HOSTED: {
      ...(env.HOSTED as object),
      async authenticateAppAuthorization(request: Request) {
        calls++;
        expect(request.headers.get("cookie")).toBe("__Host-rp=fixture");
        expect(request.headers.get("x-takosumi-account-session")).toBeNull();
        expect(request.headers.get("x-takosumi-platform-subject")).toBeNull();
        return reply;
      },
    },
  };
  const route = "/oauth/authorize?client_id=toc_fixture";
  const request = new Request(stageOrigin + route, { headers: {
    cookie: "__Host-rp=fixture", "x-takosumi-account-session": "sess_conflicting",
    "x-takosumi-platform-subject": "tsub_untrusted",
  } });
  expect(await handleSharedAuthAccountBoundaryRequest(request, selected)).toBeUndefined();
  expect(calls).toBe(0);
  for (const rejected of [
    new Request(origin + route),
    new Request(stageOrigin + "/oauth/authorize"),
    new Request(stageOrigin + route, { method: "POST" }),
    new Request(stageOrigin + route, { headers: { authorization: "Bearer fixture" } }),
  ]) expect((await handleSharedAuthAccountBoundaryRequest(rejected, selected))?.status).toBe(404);
  expect((await handleSharedAuthAccountBoundaryRequest(request, {
    ...selected, TAKOSUMI_ACCOUNTS_ISSUER: proof.issuer,
  }))?.status).toBe(404);
  const resolver = sharedStagingAppAuthorizeSessionResolver(selected)!;
  expect(await resolver(request)).toEqual(proof);
  reply = { ...proof, clientId: "another-client" };
  expect(await resolver(request)).toEqual({ kind: "unavailable" });
  expect(await resolver(new Request(origin + route))).toEqual({ kind: "unauthenticated" });
  expect(calls).toBe(2);
});

test("staging app authorize resolver uses the 40s deadline and retries only explicit RP unavailable contention", async () => {
  const stageOrigin = "https://app-staging.takosumi.com";
  const route = "/oauth/authorize?client_id=toc_fixture";
  const proof = {
    kind: "authenticated" as const, subject: "tsub_current" as const,
    issuer: "https://auth-staging.takos.jp", clientId: "takosumi-hosted-staging-v1",
    sessionId: "hsid_current", identityGeneration: 3, expiresAt: Date.now() + 30_000,
  };
  const makeEnv = (handler: (request: Request) => Promise<unknown>) => ({
    ...env,
    TAKOSUMI_SHARED_AUTH_ORIGIN: stageOrigin,
    TAKOSUMI_ACCOUNTS_ISSUER: stageOrigin,
    HOSTED: { ...(env.HOSTED as object), authenticateAppAuthorization: handler },
  }) as CloudflareWorkerEnv;
  const req = (signal?: AbortSignal) => new Request(stageOrigin + route, {
    headers: { cookie: "__Host-rp=fixture" },
    ...(signal ? { signal } : {}),
  });

  // 1. Retries explicit RP { kind: "unavailable" } using the 40s budget and returns valid proof.
  {
    let attempts = 0;
    const resolver = sharedStagingAppAuthorizeSessionResolver(makeEnv(async () => {
      attempts++;
      return attempts < 3 ? { kind: "unavailable" } : proof;
    }))!;
    const original = globalThis.setTimeout;
    const originalNow = Date.now;
    let now = originalNow();
    const delays: number[] = [];
    // Advance the same clock used for the absolute deadline. A real
    // millisecond can otherwise elapse before even the first timer is armed.
    Date.now = () => now;
    globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      delays.push(delay ?? 0);
      const backoff = delay === 300 || delay === 900 || delay === 1_800;
      if (backoff) now += delay;
      return original(handler, backoff ? 0 : delay, ...args);
    }) as typeof setTimeout;
    try {
      expect(await resolver(req())).toEqual(proof);
      expect(attempts).toBe(3);
      expect(delays).toEqual([40_000, 300, 39_700, 900, 38_800]);
    } finally {
      Date.now = originalNow;
      globalThis.setTimeout = original;
    }
  }

  // 2. Never retries unauthenticated, malformed proof, thrown errors, or aborted requests.
  for (const mode of ["unauthenticated", "malformed", "throw", "abort"] as const) {
    let attempts = 0;
    const controller = new AbortController();
    const resolver = sharedStagingAppAuthorizeSessionResolver(makeEnv(async () => {
      attempts++;
      if (mode === "unauthenticated") return { kind: "unauthenticated" };
      if (mode === "malformed") return { ...proof, clientId: "other-client" };
      if (mode === "throw") throw new Error("synthetic transport error");
      controller.abort();
      return { kind: "unavailable" };
    }))!;
    const result = await resolver(req(mode === "abort" ? controller.signal : undefined));
    expect(result).toEqual({ kind: mode === "unauthenticated" ? "unauthenticated" : "unavailable" });
    expect(attempts).toBe(1);
  }
});

test("alternate URL Control requests and invalid shared composition never fall through to legacy Accounts", async () => {
  let operations = 0;
  for (const alias of aliases.slice(1)) {
    const response = await handlePlatformSharedAuthControlRequest(new Request(alias + "/api/v1/workspaces", {
      headers: { cookie: "takosumi_session=sess_legacy", "x-forwarded-host": new URL(origin).host },
    }), env, { resolveOperations: async () => { operations++; throw new Error("legacy fallback"); } });
    expect(response?.status).toBe(401);
  }
  for (const change of [{ HOSTED: undefined }, { TAKOSUMI_SHARED_AUTH_PROFILE: "invalid" },
    { TAKOSUMI_SHARED_AUTH_ORIGIN: undefined }, { TAKOSUMI_ENVIRONMENT: "production" }]) {
    const invalid = { ...env, ...change } as CloudflareWorkerEnv;
    const request = new Request(origin + "/extensions/test", { headers: { authorization: "Bearer fixture-independent-operator-token" } });
    expect(sharedAuthRequestFailure(request, invalid)?.status).toBe(503);
    expect(await verifyPlatformExtensionSession(request, invalid)).toEqual({ authenticated: false, unavailable: true });
  }
  expect(operations).toBe(0);
});

test("only the verified independent operator survives; human OAuth, PAT and Principal Interface grants cannot become machine authority", async () => {
  let introspections = 0;
  for (const alias of aliases) {
    for (const tokenUse of ["oauth_access", "personal_access", "interface_oauth"]) {
      const request = new Request(alias + "/extensions/test", { headers: {
        authorization: "Bearer arbitrary-human-token", "x-takosumi-platform-auth-kind": "service-token",
        "x-takosumi-platform-subject": "operator", "x-takosumi-platform-scopes": "admin",
      } });
      expect(await verifyPlatformExtensionSession(request, env)).toEqual({ authenticated: false });
      const result = await verifyPlatformExtensionBearerToken(request, env, "arbitrary-human-token", undefined, async () => {
        introspections++;
        return Response.json({ active: true, token_use: tokenUse, sub: "tsub_legacy", scope: "admin" });
      });
      expect(result).toEqual({ authenticated: false });
    }
    const operator = new Request(alias + "/extensions/test", { headers: {
      authorization: "Bearer fixture-independent-operator-token",
      "x-takosumi-platform-subject": "forged",
    } });
    expect(await verifyPlatformExtensionSession(operator, env)).toEqual({ authenticated: true,
      authKind: "service-token", subject: "takosumi:deploy-control", scopes: ["admin"] });
    expect(await verifyPlatformExtensionSession(new Request(operator, { headers: {
      authorization: operator.headers.get("authorization")!, cookie: "__Host-rp=real-cookie",
    } }), env)).toEqual({ authenticated: false });
  }
  expect(introspections).toBe(0);
  // Stock OSS still resolves its existing opaque human grant through Accounts.
  const stock = await verifyPlatformExtensionBearerToken(new Request(origin), {
    TAKOSUMI_ACCOUNTS_CLIENT_ID: "fixture-client", TAKOSUMI_ACCOUNTS_CLIENT_SECRET: "fixture-secret",
  } as CloudflareWorkerEnv, "human-token", undefined, async () => Response.json({
    active: true, token_use: "oauth_access", sub: "tsub_legacy", scope: "admin",
  }));
  expect(stock).toMatchObject({ authenticated: true, authKind: "oauth-access-token" });
});

test("stock OSS composition ignores unrelated HOSTED and has no global credential ambiguity policy", () => {
  expect(sharedAuthRequestFailure(new Request(origin, { headers: {
    authorization: "Bearer fixture-independent-operator-token", cookie: "takosumi_session=legacy",
  } }), { HOSTED: env.HOSTED } as SharedAuthEnvironment)).toBeUndefined();
});

test("only the exact operator-owned privacy completion POST reaches its existing verifier", async () => {
  const path = "/api/v1/privacy/requests/prq_" + "a".repeat(20) + "/complete";
  expect(await handleSharedAuthAccountBoundaryRequest(new Request(origin + path, { method: "POST" }), env)).toBeUndefined();
  for (const [pathname, method] of [[path, "GET"], [path + "/", "POST"], [path + "/extra", "POST"],
    [path.replace("prq_", "other_"), "POST"], ["/api/v1/privacy/requests", "POST"]]) {
    expect((await handleSharedAuthAccountBoundaryRequest(new Request(origin + pathname, { method }), env))?.status).toBe(404);
  }
});
