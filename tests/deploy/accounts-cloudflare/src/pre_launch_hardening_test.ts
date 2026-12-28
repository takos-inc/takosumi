import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  D1AccountsStore,
  InMemoryAccountsStore,
  createAccountsHandler,
} from "../../../../accounts/service/src/mod.ts";
import { serializeAccountSessionCookie } from "../../../../accounts/service/src/account-session.ts";
import { verifiedSocialOAuthProvider } from "../../../../accounts/service/src/upstream-verification.ts";
import { controllerErrorResponse } from "../../../../accounts/service/src/control/error-responses.ts";
import { __resetSessionHashSaltConfigForTesting } from "../../../../accounts/service/src/session-hash-salt.ts";
import {
  createCloudflareWorker,
  type CloudflareWorkerEnv,
} from "../../../../deploy/accounts-cloudflare/src/handler.ts";
import { REQUIRED_PLATFORM_BINDINGS } from "../../../../deploy/accounts-cloudflare/src/bindings-check.ts";
import { runScheduledAccountsSessionRetention } from "../../../../deploy/platform/scheduled-accounts-retention.ts";
import { runSourceMaintenanceSchedule } from "../../../../worker/src/source_maintenance_schedule.ts";
import { SqliteFakeD1 } from "../../../helpers/deploy-control/sqlite_fake_d1.ts";

const ORIGIN = "https://app.example.test";

afterEach(() => {
  __resetSessionHashSaltConfigForTesting();
});

function completeBindingsEnv(
  overrides: Record<string, unknown> = {},
): CloudflareWorkerEnv {
  const base: Record<string, unknown> = {
    TAKOSUMI_ACCOUNTS_ISSUER: ORIGIN,
  };
  for (const name of [
    ...REQUIRED_PLATFORM_BINDINGS.d1,
    ...REQUIRED_PLATFORM_BINDINGS.r2,
    ...REQUIRED_PLATFORM_BINDINGS.durableObjects,
    ...REQUIRED_PLATFORM_BINDINGS.assets,
  ]) {
    base[name] = {};
  }
  return { ...base, ...overrides } as unknown as CloudflareWorkerEnv;
}

describe("[P0-12 / P1-2..4] Pre-launch Accounts & Worker hardening", () => {
  test("rate limits /oauth/upstream/authorize, /oauth/upstream/callback, and deploy-control POST writes (binding + in-memory fallback)", async () => {
    const store = new InMemoryAccountsStore();
    const bindingCalls: string[] = [];
    let allowBinding = true;

    const boundHandler = createAccountsHandler({
      issuer: ORIGIN,
      store,
      rateLimiters: {
        upstreamOAuth: {
          async limit({ key }) {
            bindingCalls.push(key);
            return { success: allowBinding };
          },
        },
        controlWrites: {
          async limit({ key }) {
            bindingCalls.push(key);
            return { success: allowBinding };
          },
        },
      },
    });

    // Allowed when binding returns success: true (reaches unconfigured 503 / auth 401)
    const okAuth = await boundHandler(
      new Request(`${ORIGIN}/oauth/upstream/authorize?provider=google`, {
        headers: { "cf-connecting-ip": "203.0.113.10" },
      }),
    );
    expect(okAuth.status).not.toBe(429);

    // Denied with 429 + Retry-After when binding returns success: false
    allowBinding = false;
    const limitedAuthorize = await boundHandler(
      new Request(`${ORIGIN}/oauth/upstream/authorize?provider=google`, {
        headers: { "cf-connecting-ip": "203.0.113.10" },
      }),
    );
    expect(limitedAuthorize.status).toBe(429);
    expect(limitedAuthorize.headers.get("retry-after")).toBe("60");

    const limitedCallback = await boundHandler(
      new Request(`${ORIGIN}/oauth/upstream/callback?code=abc&state=xyz`, {
        headers: { "cf-connecting-ip": "203.0.113.10" },
      }),
    );
    expect(limitedCallback.status).toBe(429);

    for (const path of [
      "/api/v1/runs",
      "/api/v1/install-plans",
      "/api/v1/sources",
      "/api/v1/capsules",
      "/api/v1/source-ref-resolutions",
      "/api/v1/workspaces/ws_1/capsules",
    ]) {
      const res = await boundHandler(
        new Request(`${ORIGIN}${path}`, {
          method: "POST",
          headers: {
            origin: ORIGIN,
            "cf-connecting-ip": "203.0.113.10",
            "content-type": "application/json",
          },
          body: "{}",
        }),
      );
      expect(res.status).toBe(429);
    }
    // GET requests are not limited by controlWrites
    const getCapsules = await boundHandler(
      new Request(`${ORIGIN}/api/v1/capsules`, {
        method: "GET",
        headers: { "cf-connecting-ip": "203.0.113.10" },
      }),
    );
    expect(getCapsules.status).not.toBe(429);
    expect(bindingCalls.some((k) => k === "upstream_oauth:203.0.113.10")).toBe(true);
    expect(bindingCalls.some((k) => k === "control_writes:203.0.113.10")).toBe(true);

    // In-memory fallback enforces budget when bindings are absent
    const fallbackHandler = createAccountsHandler({
      issuer: ORIGIN,
      store,
      rateLimiters: {
        upstreamOAuthMaxPerMinute: 2,
        controlWritesMaxPerMinute: 1,
      },
    });
    expect(
      (
        await fallbackHandler(
          new Request(`${ORIGIN}/oauth/upstream/authorize?provider=google`, {
            headers: { "cf-connecting-ip": "198.51.100.7" },
          }),
        )
      ).status,
    ).not.toBe(429);
    expect(
      (
        await fallbackHandler(
          new Request(`${ORIGIN}/oauth/upstream/callback?code=1&state=2`, {
            headers: { "cf-connecting-ip": "198.51.100.7" },
          }),
        )
      ).status,
    ).not.toBe(429);
    expect(
      (
        await fallbackHandler(
          new Request(`${ORIGIN}/oauth/upstream/authorize?provider=google`, {
            headers: { "cf-connecting-ip": "198.51.100.7" },
          }),
        )
      ).status,
    ).toBe(429);

    expect(
      (
        await fallbackHandler(
          new Request(`${ORIGIN}/api/v1/install-plans`, {
            method: "POST",
            headers: {
              origin: ORIGIN,
              "cf-connecting-ip": "198.51.100.7",
              "content-type": "application/json",
            },
            body: "{}",
          }),
        )
      ).status,
    ).not.toBe(429);
    expect(
      (
        await fallbackHandler(
          new Request(`${ORIGIN}/api/v1/install-plans`, {
            method: "POST",
            headers: {
              origin: ORIGIN,
              "cf-connecting-ip": "198.51.100.7",
              "content-type": "application/json",
            },
            body: "{}",
          }),
        )
      ).status,
    ).toBe(429);
  });

  test("SPA HTML fast-path responses include HSTS, X-Content-Type-Options, and X-Frame-Options", async () => {
    const worker = createCloudflareWorker();
    const env = completeBindingsEnv({
      ASSETS: {
        async fetch() {
          return new Response("<!doctype html><html><body>hi</body></html>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        },
      },
    });
    for (const path of ["/", "/connections", "/docs/"]) {
      const res = await worker.fetch(new Request(`${ORIGIN}${path}`), env);
      expect(res.status).toBe(200);
      expect(res.headers.get("strict-transport-security")).toBe(
        "max-age=31536000; includeSubDomains",
      );
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("referrer-policy")).toBe("no-referrer");
      expect(res.headers.get("content-security-policy")).toBeTruthy();
    }
  });

  test("handler catch logs redacted error with requestId and never returns raw error.message", async () => {
    const worker = createCloudflareWorker();
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await worker.fetch(
        new Request(`${ORIGIN}/api/v1/workspaces`),
        // Missing TAKOSUMI_ACCOUNTS_DB throws inside cachedAccountsHandler
        { TAKOSUMI_ACCOUNTS_ISSUER: ORIGIN } as unknown as CloudflareWorkerEnv,
      );
      expect(res.status).toBe(500);
      const body = (await res.json()) as {
        error: string;
        error_description: string;
        requestId: string;
      };
      expect(body.error).toBe("worker_configuration_error");
      expect(body.error_description).toBe("Internal server error.");
      expect(body.requestId).toMatch(/^req_[0-9a-f]{32}$/);
      expect(JSON.stringify(body)).not.toContain("TAKOSUMI_ACCOUNTS_DB");

      const logged = errorSpy.mock.calls.find(
        (call) => call[0] === "accounts_worker_unhandled_error",
      );
      expect(logged).toBeDefined();
      expect(String(logged?.[1])).toContain(body.requestId);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("controllerErrorResponse correlates generated requestId between structured console.error and JSON body", async () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = controllerErrorResponse(new Error("boom secret=Bearer xyz123"));
      expect(res.status).toBe(500);
      const body = (await res.json()) as {
        error: { code: string; message: string; requestId: string };
      };
      expect(body.error.code).toBe("internal_error");
      expect(body.error.requestId).toMatch(/^req_[0-9a-f]{32}$/);

      const logged = errorSpy.mock.calls.find(
        (call) => call[0] === "control.internal_error",
      );
      expect(logged).toBeDefined();
      const payload = JSON.parse(String(logged?.[1])) as {
        requestId: string;
        error: string;
      };
      expect(payload.requestId).toBe(body.error.requestId);
      expect(payload.error).not.toContain("xyz123");
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("/readyz runs SELECT 1 probe on bound D1 databases and returns 503 on probe failure while /healthz stays I/O-free", async () => {
    const worker = createCloudflareWorker();
    let accountsProbes = 0;
    let controlProbes = 0;
    const healthyDb = (inc: () => void) => ({
      prepare(sql: string) {
        expect(sql).toBe("SELECT 1");
        return {
          async first() {
            inc();
            return { 1: 1 };
          },
        };
      },
    });
    const brokenDb = {
      prepare() {
        return {
          async first() {
            throw new Error("D1 unreachable");
          },
        };
      },
    };

    const okEnv = completeBindingsEnv({
      TAKOSUMI_ACCOUNTS_DB: healthyDb(() => {
        accountsProbes += 1;
      }),
      TAKOSUMI_CONTROL_DB: healthyDb(() => {
        controlProbes += 1;
      }),
    });

    // /healthz never queries D1
    const health = await worker.fetch(new Request(`${ORIGIN}/healthz`), okEnv);
    expect(health.status).toBe(200);
    expect(accountsProbes).toBe(0);
    expect(controlProbes).toBe(0);

    // /readyz probes both D1 databases
    const ready = await worker.fetch(new Request(`${ORIGIN}/readyz`), okEnv);
    expect(ready.status).toBe(200);
    expect(accountsProbes).toBe(1);
    expect(controlProbes).toBe(1);

    // /readyz fails with 503 if either D1 probe fails
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const broken = await worker.fetch(
        new Request(`${ORIGIN}/readyz`),
        completeBindingsEnv({
          TAKOSUMI_ACCOUNTS_DB: healthyDb(() => {}),
          TAKOSUMI_CONTROL_DB: brokenDb,
        }),
      );
      expect(broken.status).toBe(503);
      const body = (await broken.json()) as {
        ok: boolean;
        failedProbes: string[];
      };
      expect(body.ok).toBe(false);
      expect(body.failedProbes).toEqual(["TAKOSUMI_CONTROL_DB"]);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("runSourceMaintenanceSchedule skips claiming scheduled.source_poll.started when pollEnabled is false", async () => {
    const db = new SqliteFakeD1();
    await db.exec(`
      CREATE TABLE audit_events (
        id TEXT PRIMARY KEY,
        space_id TEXT NOT NULL,
        actor_id TEXT,
        action TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        run_id TEXT,
        record_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    let polled = 0;
    let swept = 0;
    await runSourceMaintenanceSchedule({
      db,
      cron: "*/5 * * * *",
      pollEnabled: false,
      retirementEnabled: true,
      now: "2026-12-10T00:00:00.000Z",
      poll: async () => {
        polled += 1;
      },
      sweep: async () => {
        swept += 1;
      },
    });
    expect(polled).toBe(0);
    expect(swept).toBe(1);
    const rows = (
      await db.prepare("SELECT action FROM audit_events").all<{ action: string }>()
    ).results;
    expect(rows.map((r) => r.action)).toEqual(["scheduled.source_retirement.started"]);
  });

  test("runScheduledAccountsSessionRetention deletes expired sessions in bounded slices", async () => {
    const db = new SqliteFakeD1();
    const store = new D1AccountsStore(db, {
      sessionHashSalt: "retention-test-salt",
    });
    const now = Date.now();
    await store.saveAccountSession({
      sessionId: "sess_expired_a",
      subject: "tsub_retention" as never,
      createdAt: now - 10_000,
      expiresAt: now - 1_000,
    });
    await store.saveAccountSession({
      sessionId: "sess_valid_a",
      subject: "tsub_retention" as never,
      createdAt: now - 1_000,
      expiresAt: now + 60_000,
    });

    const result = await runScheduledAccountsSessionRetention({
      TAKOSUMI_ACCOUNTS_DB: db,
    });
    expect(result).toEqual({ deleted: 1, failures: 0 });
    expect(await store.findAccountSession("sess_valid_a")).toBeDefined();
  });

  test("verificationProfile google-oidc + hostedSessionPolicy works end-to-end with SignInCallbackView SPA flow", async () => {
    const keyPair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const publicJwk = {
      ...(await crypto.subtle.exportKey("jwk", keyPair.publicKey)),
      kid: "google-test-kid",
      alg: "RS256",
      use: "sig",
    };
    const b64url = (input: Uint8Array | string): string => {
      const bytes =
        typeof input === "string" ? new TextEncoder().encode(input) : input;
      return Buffer.from(bytes)
        .toString("base64")
        .replace(/=/g, "")
        .replace(/\+/g, "-")
        .replace(/\//g, "_");
    };
    const signIdToken = async (claims: Record<string, unknown>): Promise<string> => {
      const header = b64url(JSON.stringify({ alg: "RS256", kid: "google-test-kid", typ: "JWT" }));
      const payload = b64url(JSON.stringify(claims));
      const sig = new Uint8Array(
        await crypto.subtle.sign(
          "RSASSA-PKCS1-v1_5",
          keyPair.privateKey,
          new TextEncoder().encode(`${header}.${payload}`),
        ),
      );
      return `${header}.${payload}.${b64url(sig)}`;
    };

    const db = new SqliteFakeD1();
    const store = new D1AccountsStore(db, {
      sessionHashSalt: "google-oidc-hosted-test-salt",
    });
    await store.initialize();

    let capturedNonce = "";
    const googleFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://oauth2.googleapis.com/token") {
        const nowSec = Math.floor(Date.now() / 1000);
        const idToken = await signIdToken({
          iss: "https://accounts.google.com",
          aud: "google-client-id",
          sub: "google-user-123",
          email: "alice@example.test",
          email_verified: true,
          name: "Alice",
          nonce: capturedNonce,
          iat: nowSec,
          exp: nowSec + 3600,
        });
        return Response.json({
          access_token: "google-access-token",
          token_type: "Bearer",
          id_token: idToken,
        });
      }
      if (url === "https://www.googleapis.com/oauth2/v3/certs") {
        return Response.json({ keys: [publicJwk] });
      }
      if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
        return Response.json({
          sub: "google-user-123",
          name: "Alice",
          picture: "https://lh3.googleusercontent.com/test",
        });
      }
      throw new Error(`unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    const handler = createAccountsHandler({
      issuer: ORIGIN,
      store,
      hostedSessionPolicy: true,
      upstreamOAuth: {
        subjectSecret: "subject-secret-32-bytes-minimum-test-val",
        fetch: googleFetch,
        providers: [
          {
            providerId: "google",
            clientId: "google-client-id",
            clientSecret: "google-client-secret",
            redirectUri: `${ORIGIN}/sign-in/callback`,
            scopes: ["openid", "email", "profile"],
            provider: verifiedSocialOAuthProvider({
              id: "google",
              profile: "google-oidc",
            }),
          },
        ],
      },
    });

    // 1. SPA starts OAuth with its own state/redirect_uri/code_challenge query params
    const authorizeRes = await handler(
      new Request(
        `${ORIGIN}/oauth/upstream/authorize?provider=google&state=spa_state_1&redirect_uri=${encodeURIComponent(`${ORIGIN}/sign-in/callback`)}&code_challenge=spa_challenge_1&code_challenge_method=S256`,
      ),
    );
    expect(authorizeRes.status).toBe(302);
    const upstreamCookie = authorizeRes.headers.get("set-cookie")!.split(";")[0]!;
    expect(upstreamCookie.startsWith("__Host-takosumi_upstream=")).toBe(true);
    const googleAuthUrl = new URL(authorizeRes.headers.get("location")!);
    const serverState = googleAuthUrl.searchParams.get("state")!;
    capturedNonce = googleAuthUrl.searchParams.get("nonce")!;
    expect(capturedNonce.length).toBeGreaterThan(10);

    // 2. SPA SignInCallbackView calls /oauth/upstream/callback with code, state, provider, code_verifier
    const callbackRes = await handler(
      new Request(
        `${ORIGIN}/oauth/upstream/callback?code=auth_code_1&state=${encodeURIComponent(serverState)}&provider=google&code_verifier=${"v".repeat(48)}`,
        { headers: { cookie: upstreamCookie } },
      ),
    );
    expect(callbackRes.status).toBe(200);
    const setCookies = callbackRes.headers.getSetCookie();
    const sessionCookie = setCookies
      .find((c) => c.startsWith("__Host-takosumi_session="))
      ?.split(";")[0];
    expect(sessionCookie).toBeDefined();

    // 3. SPA refreshSession() calls GET /api/v1/account/session/me with __Host-takosumi_session
    const meRes = await handler(
      new Request(`${ORIGIN}/api/v1/account/session/me`, {
        headers: { cookie: sessionCookie! },
      }),
    );
    expect(meRes.status).toBe(200);
    const meBody = (await meRes.json()) as { subject?: string };
    expect(meBody.subject).toMatch(/^tsub_/);
  });

  test("source-ref-resolutions rejects cross-site GET/POST cookie CSRF and enforces POST write rate limiting", async () => {
    const store = new InMemoryAccountsStore();
    const sessionId = "sess_csrf_regression_token_123456";
    const now = Date.now();
    store.saveAccount({
      subject: "tsub_csrf_owner",
      email: "csrf-owner@example.test",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await store.saveAccountSession({
      sessionId,
      subject: "tsub_csrf_owner",
      createdAt: now,
      expiresAt: now + 3_600_000,
    });
    const resolvedUrls: string[] = [];
    const handler = createAccountsHandler({
      issuer: ORIGIN,
      store,
      rateLimiters: { controlWritesMaxPerMinute: 2 },
      controlPlaneOperations: {
        resolveStableSourceTag: async (url: string) => {
          resolvedUrls.push(url);
          return { tag: "v1.2.3", commit: "a".repeat(40) };
        },
      } as never,
    });
    const cookie = serializeAccountSessionCookie(sessionId, {
      secure: true,
      maxAgeSeconds: 3600,
    }).split(";")[0]!;
    const targetUrl = "https://github.com/example/app.git";

    // Cross-site top-level GET navigation with ambient SameSite=Lax cookie must fail with 405
    const getRes = await handler(
      new Request(
        `${ORIGIN}/api/v1/source-ref-resolutions?url=${encodeURIComponent(targetUrl)}`,
        { method: "GET", headers: { cookie, "cf-connecting-ip": "198.51.100.42" } },
      ),
    );
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("POST");
    expect(resolvedUrls).toEqual([]);

    // Cross-site POST without Origin header must fail with 403 csrf_failed
    const noOriginPost = await handler(
      new Request(`${ORIGIN}/api/v1/source-ref-resolutions`, {
        method: "POST",
        headers: {
          cookie,
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.42",
        },
        body: JSON.stringify({ url: targetUrl }),
      }),
    );
    expect(noOriginPost.status).toBe(403);
    expect(resolvedUrls).toEqual([]);

    // Cross-site POST with foreign Origin must fail with 403 csrf_failed
    const foreignOriginPost = await handler(
      new Request(`${ORIGIN}/api/v1/source-ref-resolutions`, {
        method: "POST",
        headers: {
          cookie,
          origin: "https://attacker.example",
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.42",
        },
        body: JSON.stringify({ url: targetUrl }),
      }),
    );
    expect(foreignOriginPost.status).toBe(403);
    expect(resolvedUrls).toEqual([]);

    // Cross-site POST with non-JSON form Content-Type must fail with 415
    const formPost = await handler(
      new Request(`${ORIGIN}/api/v1/source-ref-resolutions`, {
        method: "POST",
        headers: {
          cookie,
          origin: ORIGIN,
          "content-type": "application/x-www-form-urlencoded",
          "cf-connecting-ip": "198.51.100.42",
        },
        body: `url=${encodeURIComponent(targetUrl)}`,
      }),
    );
    expect(formPost.status).toBe(415);
    expect(resolvedUrls).toEqual([]);

    // Positive control: same-origin POST with application/json succeeds and consumes write budget
    const ok1 = await handler(
      new Request(`${ORIGIN}/api/v1/source-ref-resolutions`, {
        method: "POST",
        headers: {
          cookie,
          origin: ORIGIN,
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.42",
        },
        body: JSON.stringify({ url: targetUrl }),
      }),
    );
    expect(ok1.status).toBe(200);
    expect(await ok1.json()).toEqual({ tag: "v1.2.3", commit: "a".repeat(40) });
    expect(resolvedUrls).toEqual([targetUrl]);

    const ok2 = await handler(
      new Request(`${ORIGIN}/api/v1/source-ref-resolutions`, {
        method: "POST",
        headers: {
          cookie,
          origin: ORIGIN,
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.42",
        },
        body: JSON.stringify({ url: targetUrl }),
      }),
    );
    expect(ok2.status).toBe(200);

    // 3rd POST within the minute hits controlWriteLimiter (429)
    const rateLimited = await handler(
      new Request(`${ORIGIN}/api/v1/source-ref-resolutions`, {
        method: "POST",
        headers: {
          cookie,
          origin: ORIGIN,
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.42",
        },
        body: JSON.stringify({ url: targetUrl }),
      }),
    );
    expect(rateLimited.status).toBe(429);
    expect(resolvedUrls).toHaveLength(2);
  });
});
