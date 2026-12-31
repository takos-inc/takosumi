import { beforeEach, describe, expect, test } from "bun:test";
import { handlePlatformSharedAuthControlRequest, type CloudflareWorkerEnv } from "../../../deploy/platform/worker.ts";
import { appExecutionFixture, capsuleId, readyInitialRetry } from "../../helpers/deploy-control/app_execution_review_fixture.ts";
import {
  EXTERNAL_OIDC_SESSION_COOKIE,
  EXTERNAL_OIDC_TX_COOKIE,
  authenticateExternalOidcRequest,
  clearExternalOidcJwksCache,
  handleExternalOidcRoute,
  resolveExternalOidcConfig,
} from "../../../worker/src/external_oidc_rp.ts";
import {
  authenticateSharedAuthRequest,
  handleSharedAuthAccountBoundaryRequest,
  handleSharedAuthRouteRequest,
  sharedAuthRequestFailure,
  type SharedAuthEnvironment,
} from "../../../worker/src/shared_auth_rpc.ts";

const PROD_ORIGIN = "https://app.takosumi.com";
const PROD_ISSUER = "https://auth.takos.jp";
const PROD_CLIENT_ID = "takosumi-hosted-production-v1";
const SESSION_SECRET = "s".repeat(48);
const CLIENT_SECRET = "c".repeat(32);

function baseEnv(overrides: Partial<SharedAuthEnvironment> = {}): SharedAuthEnvironment {
  return {
    TAKOSUMI_ENVIRONMENT: "production",
    TAKOSUMI_SHARED_AUTH_PROFILE: "shared-account",
    TAKOSUMI_SHARED_AUTH_ORIGIN: PROD_ORIGIN,
    TAKOSUMI_SHARED_AUTH_ISSUER: PROD_ISSUER,
    TAKOSUMI_SHARED_AUTH_CLIENT_ID: PROD_CLIENT_ID,
    TAKOSUMI_SHARED_AUTH_CLIENT_SECRET: CLIENT_SECRET,
    TAKOSUMI_SHARED_AUTH_SESSION_SECRET: SESSION_SECRET,
    TAKOSUMI_ACCOUNTS_ISSUER: PROD_ISSUER,
    HOSTED_OIDC_LOGIN_GLOBAL_RATE_LIMITER: { limit: async () => ({ success: true }) },
    HOSTED_OIDC_LOGIN_IP_RATE_LIMITER: { limit: async () => ({ success: true }) },
    ...overrides,
  };
}

function base64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function extractCookie(response: Response, name: string): string | undefined {
  for (const header of response.headers.getSetCookie()) {
    if (header.startsWith(`${name}=`)) {
      return header.split(";")[0];
    }
  }
  return undefined;
}

async function generateSigningKeyPair(kid: string) {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const publicJwk = {
    ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    kid,
    use: "sig",
    alg: "ES256",
  };
  return { privateKey: pair.privateKey, publicJwk };
}

async function signIdToken(
  privateKey: CryptoKey,
  header: Record<string, unknown>,
  claims: Record<string, unknown>,
): Promise<string> {
  const h = base64Url(new TextEncoder().encode(JSON.stringify(header)));
  const p = base64Url(new TextEncoder().encode(JSON.stringify(claims)));
  const input = new TextEncoder().encode(`${h}.${p}`);
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    input,
  );
  return `${h}.${p}.${base64Url(new Uint8Array(sig))}`;
}

/** Exercise the actual header boundary between the RP and Accounts. */
async function verifyPaidRetry(cookie: string, env: SharedAuthEnvironment) {
  const subject = "tsub_alice_01";
  const f = await appExecutionFixture(false, "operator", subject);
  const url = PROD_ORIGIN + "/api/v1/capsules/" + capsuleId + "/retry-initial-plan";
  await readyInitialRetry(f);
  const send = async (approval?: string, origin = PROD_ORIGIN, preview = false) => {
    const response = await handlePlatformSharedAuthControlRequest(new Request(preview ? url + "-review" : url, {
      method: "POST",
      headers: {
        cookie, origin, "content-type": "application/json", "idempotency-key": "retry:fixture",
        "x-takosumi-platform-subject": "untrusted", "x-takosumi-internal-actor": "untrusted",
        ...(approval ? { "X-Takosumi-Execution-Approval": approval } : {}),
      },
      body: JSON.stringify({ compatibilityReportId: "caprep_selected" }),
    }), env as CloudflareWorkerEnv, { store: f.accounts, resolveOperations: async () => f.operations });
    return response!;
  };
  expect((await send(undefined, "https://other.example.test", true)).status).toBe(403);
  const preview = await send(undefined, PROD_ORIGIN, true);
  expect(preview.status).toBe(200);
  expect(preview.headers.get("cache-control")).toContain("no-store");
  const { executionReview } = await preview.json();
  expect(executionReview).toMatchObject({ action: "retry-initial", capsuleId, computeProvider: "operator" });
  expect(f.approvals).toHaveLength(0);
  const offer = await send();
  expect(offer.status).toBe(409);
  const { error } = await offer.json();
  expect(error.code).toBe("app_execution_review_required");
  expect(error.details.executionReview.action).toBe("retry-initial");
  const id = executionReview.reviewId;
  expect((await send("confirm:" + id, "https://other.example.test")).status).toBe(403);
  expect((await (await send("confirm:bad")).json()).error.code).toBe("app_execution_review_changed");
  expect(f.approvals).toHaveLength(0);
  await send("confirm:" + id);
  expect(f.approvals).toHaveLength(1);
  expect(f.approvals[0]).toMatchObject({
    actor: subject, reviewId: id, action: "retry-initial", capsuleId,
  });
}

describe("external OIDC RP mode (no env.HOSTED)", () => {
  beforeEach(() => {
    clearExternalOidcJwksCache();
  });

  test("staging RP requests the same minimum identity scopes", async () => {
    const stageOrigin = "https://app-staging.takosumi.com";
    const stageIssuer = "https://auth-staging.takos.jp";
    const config = resolveExternalOidcConfig(baseEnv({
      TAKOSUMI_ENVIRONMENT: "staging",
      TAKOSUMI_SHARED_AUTH_ORIGIN: stageOrigin,
      TAKOSUMI_SHARED_AUTH_ISSUER: stageIssuer,
      TAKOSUMI_SHARED_AUTH_CLIENT_ID: "takosumi-hosted-staging-v1",
      TAKOSUMI_ACCOUNTS_ISSUER: stageIssuer,
    }));
    const response = await handleExternalOidcRoute(new Request(`${stageOrigin}/auth/oidc/login`), config);
    expect(response?.status).toBe(302);
    const authorize = new URL(response!.headers.get("location")!);
    expect(authorize.origin).toBe(stageIssuer);
    expect(authorize.searchParams.get("scope")).toBe("openid email");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
  });

  const browserLogin = {
    accept: "application/vnd.takosumi.hosted-browser-login+json",
    "sec-fetch-site": "same-origin",
  };

  test("only the dashboard fetch negotiates a JSON login destination after admission", async () => {
    const login = PROD_ORIGIN + "/auth/oidc/login?return=%2Faccount";
    let starts = 0;
    const env = baseEnv({
      HOSTED_OIDC_LOGIN_IP_RATE_LIMITER: {
        limit: async () => ({ success: ++starts === 1 }),
      },
    });
    const start = () => handleSharedAuthRouteRequest(new Request(login, { headers: browserLogin }), env);
    const first = await start();
    expect(first?.status).toBe(200);
    expect(first?.headers.get("location")).toBeNull();
    expect(first?.headers.get("cache-control")).toBe("no-store");
    expect(first?.headers.getSetCookie()).toHaveLength(1);
    expect(first?.headers.getSetCookie()[0]).toContain("HttpOnly; Secure; SameSite=Lax");
    expect(Object.keys(await first!.json())).toEqual(["location"]);
    const limited = await start();
    expect(limited?.status).toBe(429);
    expect(limited?.headers.getSetCookie()).toHaveLength(0);
    expect(limited?.headers.has("location")).toBe(false);
    expect(starts).toBe(2);
    for (const init of [
      { headers: { accept: browserLogin.accept } },
      { headers: { ...browserLogin, accept: "application/json" } },
      { headers: { ...browserLogin, "sec-fetch-site": "cross-site" } },
      { headers: { ...browserLogin, origin: "https://other.example" } },
      { headers: { ...browserLogin, "sec-fetch-mode": "navigate" } },
      { headers: browserLogin, method: "HEAD" },
    ]) {
      const document = await handleSharedAuthRouteRequest(new Request(login, init), baseEnv());
      expect(document?.status).toBe(302);
      expect(document?.headers.get("location")?.startsWith(PROD_ISSUER + "/oauth/authorize?")).toBe(true);
      expect(document?.headers.get("cache-control")).toBe("no-store");
      expect(document?.body).toBeNull();
    }
  });

  test.each(["document", "dashboard"])("completes %s PKCE login -> callback -> verified __Host- session -> logout without env.HOSTED", async (client) => {
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    const { privateKey, publicJwk } = await generateSigningKeyPair("kid-1");
    const config = resolveExternalOidcConfig(baseEnv());

    // Both representations use the same cookie, callback and PKCE verifier.
    const fromDashboard = client === "dashboard";
    const returnTo = fromDashboard
      ? "/new?git=https%3A%2F%2Fexample.org%2Fapp.git&path=deploy%2Ftofu"
      : "/apps/hello";
    const loginRes = (await handleExternalOidcRoute(
      new Request(`${PROD_ORIGIN}/auth/oidc/login?return=${encodeURIComponent(returnTo)}`, {
        headers: fromDashboard ? { ...browserLogin, origin: PROD_ORIGIN } : {},
      }),
      config,
      { now: () => nowMs },
    ))!;
    expect(loginRes.status).toBe(fromDashboard ? 200 : 302);
    expect(loginRes.headers.get("cache-control")).toBe("no-store");
    if (fromDashboard) {
      expect(loginRes.headers.get("content-type")).toContain("application/json");
      expect(loginRes.headers.has("location")).toBe(false);
    }
    const authorizeUrl = new URL(fromDashboard
      ? (await loginRes.json()).location
      : loginRes.headers.get("location")!);
    expect(authorizeUrl.origin).toBe(PROD_ISSUER);
    expect(authorizeUrl.pathname).toBe("/oauth/authorize");
    expect(authorizeUrl.searchParams.get("client_id")).toBe(PROD_CLIENT_ID);
    expect(authorizeUrl.searchParams.get("redirect_uri")).toBe(`${PROD_ORIGIN}/auth/oidc/callback`);
    expect(authorizeUrl.searchParams.get("scope")).toBe("openid email");
    expect(authorizeUrl.searchParams.get("code_challenge_method")).toBe("S256");
    const state = authorizeUrl.searchParams.get("state")!;
    const nonce = authorizeUrl.searchParams.get("nonce")!;
    const codeChallenge = authorizeUrl.searchParams.get("code_challenge")!;
    const txCookie = extractCookie(loginRes, EXTERNAL_OIDC_TX_COOKIE)!;
    expect(txCookie).toBeTruthy();

    // 2. Callback verifies state, exchanges code with Basic auth + PKCE verifier, verifies ES256 ID token
    let seenAuthHeader: string | null = null;
    let seenVerifier: string | null = null;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `${PROD_ISSUER}/oauth/token`) {
        seenAuthHeader = new Headers(init?.headers).get("authorization");
        const params = new URLSearchParams(String(init?.body));
        seenVerifier = params.get("code_verifier")!;
        const digest = new Uint8Array(
          await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seenVerifier)),
        );
        expect(base64Url(digest)).toBe(codeChallenge);
        const idToken = await signIdToken(
          privateKey,
          { alg: "ES256", typ: "JWT", kid: "kid-1" },
          {
            iss: PROD_ISSUER,
            aud: PROD_CLIENT_ID,
            sub: "tsub_alice_01",
            sid: `hsid_${"a".repeat(43)}`,
            email: "alice@example.test",
            email_verified: true,
            nonce,
            iat: nowSec,
            exp: nowSec + 300,
          },
        );
        return Response.json({ access_token: "at_1", id_token: idToken });
      }
      if (url === `${PROD_ISSUER}/oauth/jwks`) {
        return Response.json({ keys: [publicJwk] });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const callbackRes = (await handleExternalOidcRoute(
      new Request(`${PROD_ORIGIN}/auth/oidc/callback?code=auth_code_1&state=${encodeURIComponent(state)}`, {
        headers: { cookie: txCookie },
      }),
      config,
      { fetchImpl, now: () => nowMs },
    ))!;
    expect(callbackRes.status).toBe(302);
    expect(callbackRes.headers.get("location")).toBe(PROD_ORIGIN + returnTo);
    expect(seenAuthHeader).toBe(`Basic ${btoa(`${encodeURIComponent(PROD_CLIENT_ID)}:${encodeURIComponent(CLIENT_SECRET)}`)}`);
    const sessionCookie = extractCookie(callbackRes, EXTERNAL_OIDC_SESSION_COOKIE)!;
    expect(sessionCookie).toBeTruthy();

    // 3. Session endpoint and authenticator accept valid cookie and reject tampered cookie
    const sessionRes = (await handleExternalOidcRoute(
      new Request(`${PROD_ORIGIN}/auth/oidc/session`, { headers: { cookie: sessionCookie } }),
      config,
      { now: () => nowMs },
    ))!;
    expect(sessionRes.status).toBe(200);
    expect(sessionRes.headers.get("cache-control")).toBe("no-store");
    expect(await sessionRes.json()).toEqual({ authenticated: true });
    expect(await authenticateExternalOidcRequest(
      new Request(`${PROD_ORIGIN}/api/v1/apps`, { headers: { cookie: sessionCookie } }),
      config,
      nowMs,
    )).toEqual({ kind: "authenticated", accountId: "tsub_alice_01", sid: `hsid_${"a".repeat(43)}`, email: "alice@example.test", emailVerified: true });

    const tampered = `${sessionCookie.slice(0, -4)}AAAA`;
    const tamperedHealth = (await handleExternalOidcRoute(
      new Request(`${PROD_ORIGIN}/auth/oidc/session`, { headers: { cookie: tampered } }),
      config,
      { now: () => nowMs },
    ))!;
    expect(tamperedHealth.status).toBe(401);
    expect(await tamperedHealth.json()).toEqual({ authenticated: false });
    const signedOutHealth = (await handleExternalOidcRoute(
      new Request(`${PROD_ORIGIN}/auth/oidc/session`),
      config,
      { now: () => nowMs },
    ))!;
    expect(signedOutHealth.status).toBe(401);
    expect(await signedOutHealth.json()).toEqual({ authenticated: false });
    expect(
      await authenticateExternalOidcRequest(
        new Request(`${PROD_ORIGIN}/api/v1/apps`, { headers: { cookie: tampered } }),
        config,
        nowMs,
      ),
    ).toEqual({ kind: "unauthenticated" });

    // Expired cookie is rejected
    expect(
      await authenticateExternalOidcRequest(
        new Request(`${PROD_ORIGIN}/api/v1/apps`, { headers: { cookie: sessionCookie } }),
        config,
        nowMs + 4 * 24 * 60 * 60 * 1000,
      ),
    ).toEqual({ kind: "unauthenticated" });

    // 4. A sealed RP session is current only while its issuer grant remains
    // current. A missing private status binding is unavailable, not accepted.
    const statusCalls: unknown[] = [];
    let grantCurrent = true;
    const binding = {
      async isHostedGrantCurrent(input: unknown) { statusCalls.push(input); return grantCurrent; },
      async revokeHostedGrantForSession(input: unknown) { statusCalls.push(input); grantCurrent = false; return true; },
      async issueForHostedSession() { return undefined; },
    };
    const protectedRequest = new Request(`${PROD_ORIGIN}/api/v1/apps`, { headers: { cookie: sessionCookie } });
    expect(await authenticateSharedAuthRequest(protectedRequest, baseEnv({ TAKOSUMI_FEDERATED_ASSERTION_ISSUER: binding }))).toMatchObject({ kind: "authenticated", accountId: "tsub_alice_01" });
    expect(statusCalls).toEqual([{ subject: "tsub_alice_01", sid: `hsid_${"a".repeat(43)}` }]);
    const sessionRequest = new Request(`${PROD_ORIGIN}/auth/oidc/session`, { headers: { cookie: sessionCookie } });
    expect((await handleSharedAuthRouteRequest(sessionRequest, baseEnv({ TAKOSUMI_FEDERATED_ASSERTION_ISSUER: binding })))?.status).toBe(200);
    expect(await authenticateSharedAuthRequest(protectedRequest, baseEnv())).toMatchObject({ kind: "unavailable" });
    grantCurrent = false;
    expect(await authenticateSharedAuthRequest(protectedRequest, baseEnv({ TAKOSUMI_FEDERATED_ASSERTION_ISSUER: binding }))).toEqual({ kind: "unauthenticated" });
    expect((await handleSharedAuthRouteRequest(sessionRequest, baseEnv({ TAKOSUMI_FEDERATED_ASSERTION_ISSUER: binding })))?.status).toBe(401);
    grantCurrent = true;

    await verifyPaidRetry(sessionCookie, baseEnv({ TAKOSUMI_FEDERATED_ASSERTION_ISSUER: binding }));

    // 5. Logout revokes only the exact sealed grant before clearing cookies.
    const wrongOrigin = await handleSharedAuthRouteRequest(new Request(`${PROD_ORIGIN}/auth/oidc/logout`, {
      method: "POST", headers: { origin: "https://evil.example.test", cookie: sessionCookie },
    }), baseEnv({ TAKOSUMI_FEDERATED_ASSERTION_ISSUER: binding }));
    expect(wrongOrigin?.status).toBe(403);
    const noRevoke = await handleExternalOidcRoute(new Request(`${PROD_ORIGIN}/auth/oidc/logout`, {
      method: "POST", headers: { origin: PROD_ORIGIN, cookie: sessionCookie },
    }), config, { now: () => nowMs });
    expect(noRevoke?.status).toBe(503);
    expect(noRevoke?.headers.getSetCookie()).toEqual([]);
    const logoutRes = (await handleExternalOidcRoute(
      new Request(`${PROD_ORIGIN}/auth/oidc/logout`, {
        method: "POST",
        headers: { origin: PROD_ORIGIN, cookie: sessionCookie },
      }),
      config,
      { now: () => nowMs, revokeHostedGrant: binding.revokeHostedGrantForSession },
    ))!;
    expect(logoutRes.status).toBe(200);
    const setCookies = logoutRes.headers.getSetCookie();
    expect(setCookies.some((c) => c.startsWith(`${EXTERNAL_OIDC_SESSION_COOKIE}=;`) && c.includes("Max-Age=0"))).toBe(true);
    expect(setCookies.some((c) => c.startsWith(`${EXTERNAL_OIDC_TX_COOKIE}=;`) && c.includes("Max-Age=0"))).toBe(true);
    expect(statusCalls.at(-1)).toEqual({ subject: "tsub_alice_01", sid: `hsid_${"a".repeat(43)}` });
  });

  test("an old sid-less sealed RP cookie cannot authorize management but can sign out locally", async () => {
    const nowMs = Date.now(), nowSec = Math.floor(nowMs / 1000);
    const { privateKey, publicJwk } = await generateSigningKeyPair("legacy-kid");
    const config = resolveExternalOidcConfig(baseEnv());
    const login = (await handleExternalOidcRoute(new Request(`${PROD_ORIGIN}/auth/oidc/login`), config, { now: () => nowMs }))!;
    const authorize = new URL(login.headers.get("location")!);
    const state = authorize.searchParams.get("state")!, nonce = authorize.searchParams.get("nonce")!;
    const txCookie = extractCookie(login, EXTERNAL_OIDC_TX_COOKIE)!;
    const fetchImpl: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === `${PROD_ISSUER}/oauth/jwks`) return Response.json({ keys: [publicJwk] });
      if (url === `${PROD_ISSUER}/oauth/token`) return Response.json({ id_token: await signIdToken(privateKey,
        { alg: "ES256", typ: "JWT", kid: "legacy-kid" },
        { iss: PROD_ISSUER, aud: PROD_CLIENT_ID, sub: "tsub_legacy", nonce, iat: nowSec, exp: nowSec + 300 }) });
      throw new Error("unexpected legacy issuer fetch");
    };
    const callback = (await handleExternalOidcRoute(new Request(`${PROD_ORIGIN}/auth/oidc/callback?code=legacy&state=${state}`, {
      headers: { cookie: txCookie },
    }), config, { now: () => nowMs, fetchImpl }))!;
    expect(callback.status).toBe(302);
    const sessionCookie = extractCookie(callback, EXTERNAL_OIDC_SESSION_COOKIE)!;
    let statusCalls = 0, revokeCalls = 0;
    const binding = {
      async isHostedGrantCurrent() { statusCalls++; return true; },
      async revokeHostedGrantForSession() { revokeCalls++; return true; },
      async issueForHostedSession() { return undefined; },
    };
    const env = baseEnv({ TAKOSUMI_FEDERATED_ASSERTION_ISSUER: binding });
    expect(await authenticateSharedAuthRequest(new Request(`${PROD_ORIGIN}/api/v1/apps`, {
      headers: { cookie: sessionCookie },
    }), env)).toEqual({ kind: "unauthenticated" });
    expect(statusCalls).toBe(0);
    const logout = await handleSharedAuthRouteRequest(new Request(`${PROD_ORIGIN}/auth/oidc/logout`, {
      method: "POST", headers: { origin: PROD_ORIGIN, cookie: sessionCookie },
    }), env);
    expect(logout?.status).toBe(200);
    expect(revokeCalls).toBe(0);
    expect(logout?.headers.getSetCookie().some((cookie) => cookie.startsWith(`${EXTERNAL_OIDC_SESSION_COOKIE}=;`))).toBe(true);
  });

  test("rejects wrong state, bad nonce, wrong aud/iss, and bad signature", async () => {
    const nowMs = 1_766_600_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const key1 = await generateSigningKeyPair("kid-1");
    const wrongKey = await generateSigningKeyPair("kid-1");
    const config = resolveExternalOidcConfig(baseEnv());

    const start = async () => {
      const loginRes = (await handleExternalOidcRoute(
        new Request(`${PROD_ORIGIN}/auth/oidc/login`),
        config,
        { now: () => nowMs },
      ))!;
      const loc = new URL(loginRes.headers.get("location")!);
      return {
        state: loc.searchParams.get("state")!,
        nonce: loc.searchParams.get("nonce")!,
        txCookie: extractCookie(loginRes, EXTERNAL_OIDC_TX_COOKIE)!,
      };
    };

    // Wrong state
    const s1 = await start();
    const badState = (await handleExternalOidcRoute(
      new Request(`${PROD_ORIGIN}/auth/oidc/callback?code=c&state=wrong`, { headers: { cookie: s1.txCookie } }),
      config,
      { now: () => nowMs },
    ))!;
    expect(badState.status).toBe(400);

    // Invalid claim variants
    const invalidCases: Array<[string, CryptoKey, Record<string, unknown>]> = [
      ["bad signature", wrongKey.privateKey, { iss: PROD_ISSUER, aud: PROD_CLIENT_ID }],
      ["wrong issuer", key1.privateKey, { iss: "https://evil.example", aud: PROD_CLIENT_ID }],
      ["wrong audience", key1.privateKey, { iss: PROD_ISSUER, aud: "other-client" }],
      ["wrong nonce", key1.privateKey, { iss: PROD_ISSUER, aud: PROD_CLIENT_ID, nonce: "wrong-nonce" }],
      ["expired token", key1.privateKey, { iss: PROD_ISSUER, aud: PROD_CLIENT_ID, exp: nowSec - 120 }],
    ];
    for (const [label, signingKey, overrides] of invalidCases) {
      clearExternalOidcJwksCache();
      const s = await start();
      const res = (await handleExternalOidcRoute(
        new Request(`${PROD_ORIGIN}/auth/oidc/callback?code=c&state=${encodeURIComponent(s.state)}`, {
          headers: { cookie: s.txCookie },
        }),
        config,
        {
          now: () => nowMs,
          fetchImpl: async (input) => {
            const url = String(input);
            if (url.endsWith("/oauth/jwks")) return Response.json({ keys: [key1.publicJwk] });
            const token = await signIdToken(
              signingKey,
              { alg: "ES256", typ: "JWT", kid: "kid-1" },
              {
                sub: "tsub_alice_01",
                nonce: s.nonce,
                iat: nowSec,
                exp: nowSec + 300,
                ...overrides,
              },
            );
            return Response.json({ id_token: token });
          },
        },
      ))!;
      expect(res.status, label).toBe(503);
      expect(extractCookie(res, EXTERNAL_OIDC_SESSION_COOKIE), label).toBeUndefined();
    }
  });

  test("refreshes JWKS once on unknown kid for key rotation", async () => {
    const nowMs = 1_766_600_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const oldKey = await generateSigningKeyPair("kid-old");
    const newKey = await generateSigningKeyPair("kid-new");
    const config = resolveExternalOidcConfig(baseEnv());
    let jwksCalls = 0;

    const loginRes = (await handleExternalOidcRoute(
      new Request(`${PROD_ORIGIN}/auth/oidc/login`),
      config,
      { now: () => nowMs },
    ))!;
    const loc = new URL(loginRes.headers.get("location")!);
    const txCookie = extractCookie(loginRes, EXTERNAL_OIDC_TX_COOKIE)!;

    const callbackRes = (await handleExternalOidcRoute(
      new Request(`${PROD_ORIGIN}/auth/oidc/callback?code=c&state=${encodeURIComponent(loc.searchParams.get("state")!)}`, {
        headers: { cookie: txCookie },
      }),
      config,
      {
        now: () => nowMs,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.endsWith("/oauth/jwks")) {
            jwksCalls += 1;
            return Response.json({ keys: jwksCalls === 1 ? [oldKey.publicJwk] : [oldKey.publicJwk, newKey.publicJwk] });
          }
          const token = await signIdToken(
            newKey.privateKey,
            { alg: "ES256", typ: "JWT", kid: "kid-new" },
            {
              iss: PROD_ISSUER,
              aud: PROD_CLIENT_ID,
              sub: "tsub_rotated",
              nonce: loc.searchParams.get("nonce")!,
              iat: nowSec,
              exp: nowSec + 300,
            },
          );
          return Response.json({ id_token: token });
        },
      },
    ))!;
    expect(callbackRes.status).toBe(302);
    expect(jwksCalls).toBe(2);
  });

  test("disables duplicate issuer endpoints on app.takosumi.com when external OIDC mode is active", async () => {
    const env = baseEnv();
    expect(sharedAuthRequestFailure(new Request(`${PROD_ORIGIN}/`), env)).toBeUndefined();

    for (const path of [
      "/.well-known/openid-configuration",
      "/oauth",
      "/oauth/authorize?client_id=toc_takosumi_store",
      "/oauth/token",
      "/oauth/jwks",
      "/oauth/userinfo",
      "/oauth/revoke",
      "/oauth/introspect",
      "/oauth/upstream/google",
      "/api/v1/auth/providers",
      "/api/v1/account/profile",
      "/api/v1/privacy/export",
    ]) {
      const res = await handleSharedAuthAccountBoundaryRequest(
        new Request(`${PROD_ORIGIN}${path}`),
        env,
      );
      expect(res?.status, path).toBe(404);
      expect(res?.headers.get("cache-control"), path).toBe("no-store");
    }

    // /api/v1/account/session/me stays mounted on app host
    expect(
      await handleSharedAuthAccountBoundaryRequest(
        new Request(`${PROD_ORIGIN}/api/v1/account/session/me`),
        env,
      ),
    ).toBeUndefined();

    // /sign-in redirects to /auth/oidc/login
    const signInRes = await handleSharedAuthAccountBoundaryRequest(
      new Request(`${PROD_ORIGIN}/sign-in?return=%2Fapps`),
      env,
    );
    expect(signInRes?.status).toBe(302);
    expect(signInRes?.headers.get("location")).toBe(`${PROD_ORIGIN}/auth/oidc/login?return=%2Fapps`);

    // Logout CSRF enforced via handleSharedAuthRouteRequest without env.HOSTED
    const badCsrf = await handleSharedAuthRouteRequest(
      new Request(`${PROD_ORIGIN}/auth/oidc/logout`, {
        method: "POST",
        headers: { origin: "https://evil.example" },
      }),
      env,
    );
    expect(badCsrf?.status).toBe(403);

    // OSS self-host mode (no external issuer) leaves issuer endpoints untouched
    for (const path of ["/.well-known/openid-configuration", "/oauth/authorize", "/oauth/jwks"]) {
      expect(
        await handleSharedAuthAccountBoundaryRequest(new Request(`https://selfhost.example${path}`), {}),
      ).toBeUndefined();
    }
  });

  test("fails closed when session secret or client secret is missing", () => {
    expect(() => resolveExternalOidcConfig(baseEnv({ TAKOSUMI_SHARED_AUTH_SESSION_SECRET: "short" }))).toThrow();
    expect(() => resolveExternalOidcConfig(baseEnv({ TAKOSUMI_SHARED_AUTH_CLIENT_SECRET: undefined }))).toThrow();
    expect(() => resolveExternalOidcConfig(baseEnv({ TAKOSUMI_ACCOUNTS_ISSUER: PROD_ORIGIN }))).toThrow();
    const failed = sharedAuthRequestFailure(
      new Request(`${PROD_ORIGIN}/`),
      baseEnv({ TAKOSUMI_SHARED_AUTH_SESSION_SECRET: undefined }),
    );
    expect(failed?.status).toBe(503);
  });
});
