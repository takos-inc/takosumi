import { afterEach, describe, expect, test } from "bun:test";
import {
  TAKOSUMI_ACCOUNTS_ACCOUNT_TOKENS_PATH,
  TAKOSUMI_ACCOUNTS_CURRENT_PAT_AUTHORITY_PATH,
  type TakosumiSubject,
} from "@takosjp/takosumi-accounts-contract";
import type { Run, Workspace } from "../../../../contract/mod.ts";
import {
  D1AccountsStore,
  InMemoryAccountsStore,
  TAKOSUMI_PRIVACY_OPERATIONS_TOKEN_HEADER,
  createAccountsHandler,
  createEphemeralAccountsHandler,
  type AccountsStore,
  type ControlPlaneOperations,
  type OidcClientRegistration,
} from "../../../../accounts/service/src/mod.ts";
import {
  ACCOUNT_SESSION_COOKIE_NAME,
  TAKOSUMI_ACCOUNTS_SESSION_ME_PATH,
  rotateAccountSession,
  serializeAccountSessionCookie,
} from "../../../../accounts/service/src/account-session.ts";
import { base64UrlEncodeBytes } from "../../../../accounts/service/src/encoding.ts";
import { __resetSessionHashSaltConfigForTesting } from "../../../../accounts/service/src/session-hash-salt.ts";
import { SqliteFakeD1 } from "../../../helpers/deploy-control/sqlite_fake_d1.ts";

const ORIGIN = "https://accounts.example.test";
const OPERATOR_TOKEN = "operator-kill-switch-secret-token";
const PRIVACY_TOKEN = "privacy-operator-secret-token";
const TARGET_SUBJECT = "tsub_target_account" as TakosumiSubject;
const OTHER_SUBJECT = "tsub_other_account" as TakosumiSubject;

afterEach(() => {
  __resetSessionHashSaltConfigForTesting();
});

function createFakeOperations(input: {
  readonly workspaces: readonly Workspace[];
  readonly runsByWorkspace: Record<string, Run[]>;
}) {
  const cancelledRunIds: string[] = [];
  const runsById = new Map<string, Run>();
  for (const list of Object.values(input.runsByWorkspace)) {
    for (const run of list) runsById.set(run.id, run);
  }
  const operations = {
    workspaces: {
      async listWorkspacesForAccountPage(accountId: string) {
        const matched = input.workspaces.filter(
          (ws) => ws.ownerUserId === accountId || ws.id === "ws_shared",
        );
        return { items: matched, nextCursor: undefined };
      },
      async getWorkspace(id: string) {
        const ws = input.workspaces.find((w) => w.id === id);
        if (!ws) throw new Error(`workspace ${id} not found`);
        return ws;
      },
    },
    async listRuns(workspaceId: string) {
      return [...(input.runsByWorkspace[workspaceId] ?? [])];
    },
    async cancelRun(id: string) {
      cancelledRunIds.push(id);
      const existing = runsById.get(id);
      if (!existing) throw new Error(`run ${id} not found`);
      const updated: Run = { ...existing, status: "cancelled" };
      runsById.set(id, updated);
      return updated;
    },
  } as unknown as ControlPlaneOperations;

  return { operations, cancelledRunIds };
}

function makeWorkspace(id: string, ownerUserId: string): Workspace {
  const now = new Date().toISOString();
  return {
    id,
    name: id,
    ownerUserId,
    createdAt: now,
    updatedAt: now,
    status: "active",
    policy: {},
  } as unknown as Workspace;
}

function makeRun(
  id: string,
  workspaceId: string,
  status: Run["status"],
  createdBy: string,
): Run {
  return {
    id,
    workspaceId,
    type: "apply",
    status,
    createdBy,
    createdAt: new Date().toISOString(),
  } as Run;
}

for (const [label, createStore] of [
  ["InMemoryAccountsStore", () => new InMemoryAccountsStore()],
  [
    "D1AccountsStore",
    () =>
      new D1AccountsStore(new SqliteFakeD1(), {
        sessionHashSalt: "kill-switch-test-salt",
      }),
  ],
] as const) {
  describe(`[P0-4] Operator account kill-switch (${label})`, () => {
    test("enforces strict operator-only authorization boundary", async () => {
      const store: AccountsStore = createStore();
      await store.saveAccount({
        subject: TARGET_SUBJECT,
        displayName: "Target User",
        createdAt: 1000,
        updatedAt: 1000,
      });
      const sessionId = "sess_regular_user_cookie";
      await store.saveAccountSession({
        sessionId,
        subject: TARGET_SUBJECT,
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      });
      const userPat = "tkpat_regular_user_token_value";
      await store.savePersonalAccessToken(userPat, {
        tokenId: "pat_regular_user",
        tokenPrefix: "tkpat_re",
        subject: TARGET_SUBJECT,
        name: "user-pat",
        scopes: ["read", "write"],
        createdAt: Date.now(),
      });

      // Unconfigured operator credentials -> 503
      const unconfigured = createAccountsHandler({
        issuer: ORIGIN,
        store,
      });
      const unconfiguredRes = await unconfigured(
        new Request(
          `${ORIGIN}/internal/v1/operator/accounts/${TARGET_SUBJECT}/suspend`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
          },
        ),
      );
      expect(unconfiguredRes.status).toBe(503);

      // Configured operator credentials
      const handler = createAccountsHandler({
        issuer: ORIGIN,
        store,
        operatorControlToken: OPERATOR_TOKEN,
        privacyOperationsToken: PRIVACY_TOKEN,
      });

      // Missing auth -> 401
      const noAuth = await handler(
        new Request(
          `${ORIGIN}/internal/v1/operator/accounts/${TARGET_SUBJECT}/suspend`,
          { method: "POST" },
        ),
      );
      expect(noAuth.status).toBe(401);

      // Wrong bearer token -> 401
      const wrongBearer = await handler(
        new Request(
          `${ORIGIN}/internal/v1/operator/accounts/${TARGET_SUBJECT}/suspend`,
          {
            method: "POST",
            headers: { authorization: "Bearer wrong-token" },
          },
        ),
      );
      expect(wrongBearer.status).toBe(401);

      // Regular user browser session cookie -> 401
      const userCookieRes = await handler(
        new Request(
          `${ORIGIN}/internal/v1/operator/accounts/${TARGET_SUBJECT}/suspend`,
          {
            method: "POST",
            headers: {
              cookie: serializeAccountSessionCookie(sessionId, {
                secure: true,
              }).split(";")[0]!,
            },
          },
        ),
      );
      expect(userCookieRes.status).toBe(401);

      // Regular user PAT -> 401
      const userPatRes = await handler(
        new Request(
          `${ORIGIN}/internal/v1/operator/accounts/${TARGET_SUBJECT}/suspend`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${userPat}` },
          },
        ),
      );
      expect(userPatRes.status).toBe(401);

      // Privacy operator header works
      const viaPrivacy = await handler(
        new Request(
          `${ORIGIN}/internal/v1/operator/accounts/${TARGET_SUBJECT}/suspend`,
          {
            method: "POST",
            headers: {
              [TAKOSUMI_PRIVACY_OPERATIONS_TOKEN_HEADER]: PRIVACY_TOKEN,
            },
          },
        ),
      );
      expect(viaPrivacy.status).toBe(200);
      expect((await store.findAccount(TARGET_SUBJECT))?.disabledAt).toBeNumber();
    });

    test("suspend revokes sessions & PATs, fences auth, cancels active runs, and unsuspend restores login without resurrecting revoked creds", async () => {
      const store: AccountsStore = createStore();
      const now = Date.now();
      await store.saveAccount({
        subject: TARGET_SUBJECT,
        displayName: "Target User",
        createdAt: now - 5_000,
        updatedAt: now - 5_000,
      });
      await store.saveAccount({
        subject: OTHER_SUBJECT,
        displayName: "Other User",
        createdAt: now - 5_000,
        updatedAt: now - 5_000,
      });

      // Seed active browser session & PAT for target, plus unaffected session for other user
      const targetSession = await rotateAccountSession({
        store,
        subject: TARGET_SUBJECT,
        now,
        ttlMs: 3600_000,
      });
      const otherSession = await rotateAccountSession({
        store,
        subject: OTHER_SUBJECT,
        now,
        ttlMs: 3600_000,
      });
      const targetPat = "tkpat_target_active_secret";
      await store.savePersonalAccessToken(targetPat, {
        tokenId: "pat_target_1",
        tokenPrefix: "tkpat_ta",
        subject: TARGET_SUBJECT,
        name: "cli-token",
        scopes: ["read", "write"],
        createdAt: now,
      });

      const fake = createFakeOperations({
        workspaces: [
          makeWorkspace("ws_owned", TARGET_SUBJECT),
          makeWorkspace("ws_shared", OTHER_SUBJECT),
        ],
        runsByWorkspace: {
          ws_owned: [
            makeRun("run_queued_owned", "ws_owned", "queued", TARGET_SUBJECT),
            makeRun("run_running_owned", "ws_owned", "running", OTHER_SUBJECT),
            makeRun("run_done_owned", "ws_owned", "succeeded", TARGET_SUBJECT),
          ],
          ws_shared: [
            makeRun("run_shared_by_target", "ws_shared", "running", TARGET_SUBJECT),
            makeRun("run_shared_by_other", "ws_shared", "running", OTHER_SUBJECT),
          ],
        },
      });

      const handler = createAccountsHandler({
        issuer: ORIGIN,
        store,
        operatorControlToken: OPERATOR_TOKEN,
        controlPlaneOperations: fake.operations,
      });

      const targetCookie = serializeAccountSessionCookie(
        targetSession.sessionId,
        { secure: true },
      ).split(";")[0]!;
      const otherCookie = serializeAccountSessionCookie(
        otherSession.sessionId,
        { secure: true },
      ).split(";")[0]!;

      // Sanity check before suspend: session & PAT work
      const preSessionRes = await handler(
        new Request(`${ORIGIN}${TAKOSUMI_ACCOUNTS_SESSION_ME_PATH}`, {
          headers: { cookie: targetCookie },
        }),
      );
      expect(preSessionRes.status).toBe(200);
      const prePatRes = await handler(
        new Request(`${ORIGIN}${TAKOSUMI_ACCOUNTS_CURRENT_PAT_AUTHORITY_PATH}`, {
          headers: { authorization: `Bearer ${targetPat}` },
        }),
      );
      expect(prePatRes.status).toBe(200);

      // Operator suspends target account
      const suspendRes = await handler(
        new Request(
          `${ORIGIN}/internal/v1/operator/accounts/${TARGET_SUBJECT}/suspend`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${OPERATOR_TOKEN}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ reason: "abuse_mitigation" }),
          },
        ),
      );
      expect(suspendRes.status).toBe(200);
      const suspendBody = (await suspendRes.json()) as {
        subject: string;
        suspended: boolean;
        disabledAt: number;
        reason?: string;
        revokedSessions: number;
        revokedPersonalAccessTokens: number;
        cancelledRunIds: string[];
        failedRunCancellations: string[];
      };
      expect(suspendBody.subject).toBe(TARGET_SUBJECT);
      expect(suspendBody.suspended).toBe(true);
      expect(suspendBody.reason).toBe("abuse_mitigation");
      expect(suspendBody.revokedSessions).toBe(1);
      expect(suspendBody.revokedPersonalAccessTokens).toBe(1);
      expect(suspendBody.cancelledRunIds).toEqual([
        "run_queued_owned",
        "run_running_owned",
        "run_shared_by_target",
      ]);
      expect(suspendBody.failedRunCancellations).toEqual([]);
      expect(fake.cancelledRunIds.sort()).toEqual([
        "run_queued_owned",
        "run_running_owned",
        "run_shared_by_target",
      ]);

      // Target account is fenced immediately
      expect(await store.isAccountAuthenticationFenced?.(TARGET_SUBJECT)).toBe(true);

      // Existing browser session immediately fails with 401 on authenticated endpoints
      // and reports { session: null } on /session/me
      const postSessionMeRes = await handler(
        new Request(`${ORIGIN}${TAKOSUMI_ACCOUNTS_SESSION_ME_PATH}`, {
          headers: { cookie: targetCookie },
        }),
      );
      expect(postSessionMeRes.status).toBe(200);
      expect(await postSessionMeRes.json()).toEqual({ session: null });

      const postSessionTokensRes = await handler(
        new Request(`${ORIGIN}${TAKOSUMI_ACCOUNTS_ACCOUNT_TOKENS_PATH}`, {
          headers: { cookie: targetCookie },
        }),
      );
      expect(postSessionTokensRes.status).toBe(401);

      // Existing PAT immediately fails with 401
      const postPatRes = await handler(
        new Request(`${ORIGIN}${TAKOSUMI_ACCOUNTS_CURRENT_PAT_AUTHORITY_PATH}`, {
          headers: { authorization: `Bearer ${targetPat}` },
        }),
      );
      expect(postPatRes.status).toBe(401);

      // New session issuance via rotateAccountSession is refused
      await expect(
        rotateAccountSession({
          store,
          subject: TARGET_SUBJECT,
          now: now + 1000,
          ttlMs: 3600_000,
        }),
      ).rejects.toThrow("account authentication is suspended");

      // Other user's session remains completely unaffected
      const otherRes = await handler(
        new Request(`${ORIGIN}${TAKOSUMI_ACCOUNTS_SESSION_ME_PATH}`, {
          headers: { cookie: otherCookie },
        }),
      );
      expect(otherRes.status).toBe(200);

      // Operator unsuspends target account
      const unsuspendRes = await handler(
        new Request(
          `${ORIGIN}/internal/v1/operator/accounts/${TARGET_SUBJECT}/unsuspend`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
          },
        ),
      );
      expect(unsuspendRes.status).toBe(200);
      const unsuspendBody = (await unsuspendRes.json()) as {
        suspended: boolean;
      };
      expect(unsuspendBody.suspended).toBe(false);
      expect(await store.isAccountAuthenticationFenced?.(TARGET_SUBJECT)).toBe(false);

      // Previously revoked session & PAT stay dead
      expect(
        (
          await handler(
            new Request(`${ORIGIN}${TAKOSUMI_ACCOUNTS_ACCOUNT_TOKENS_PATH}`, {
              headers: { cookie: targetCookie },
            }),
          )
        ).status,
      ).toBe(401);
      expect(
        (
          await handler(
            new Request(`${ORIGIN}${TAKOSUMI_ACCOUNTS_CURRENT_PAT_AUTHORITY_PATH}`, {
              headers: { authorization: `Bearer ${targetPat}` },
            }),
          )
        ).status,
      ).toBe(401);

      // Fresh login works again
      const freshSession = await rotateAccountSession({
        store,
        subject: TARGET_SUBJECT,
        now: now + 2000,
        ttlMs: 3600_000,
      });
      const freshCookie = serializeAccountSessionCookie(
        freshSession.sessionId,
        { secure: true },
      ).split(";")[0]!;
      expect(
        (
          await handler(
            new Request(`${ORIGIN}${TAKOSUMI_ACCOUNTS_SESSION_ME_PATH}`, {
              headers: { cookie: freshCookie },
            }),
          )
        ).status,
      ).toBe(200);
    });

    test("pruneExpiredAccountSessions deletes at most limit expired sessions while keeping active sessions", async () => {
      const store: AccountsStore = createStore();
      const now = 1_700_000_000_000;
      await store.saveAccountSession({
        sessionId: "sess_expired_1",
        subject: TARGET_SUBJECT,
        createdAt: now - 10_000,
        expiresAt: now - 5_000,
      });
      await store.saveAccountSession({
        sessionId: "sess_expired_2",
        subject: TARGET_SUBJECT,
        createdAt: now - 10_000,
        expiresAt: now - 4_000,
      });
      await store.saveAccountSession({
        sessionId: "sess_expired_3",
        subject: TARGET_SUBJECT,
        createdAt: now - 10_000,
        expiresAt: now - 3_000,
      });
      await store.saveAccountSession({
        sessionId: "sess_active_1",
        subject: TARGET_SUBJECT,
        createdAt: now - 1_000,
        expiresAt: now + 60_000,
      });

      const first = await store.pruneExpiredAccountSessions!({ now, limit: 2 });
      expect(first.deleted).toBe(2);
      const second = await store.pruneExpiredAccountSessions!({ now, limit: 2 });
      expect(second.deleted).toBe(1);
      const third = await store.pruneExpiredAccountSessions!({ now, limit: 2 });
      expect(third.deleted).toBe(0);
      expect(await store.findAccountSession("sess_active_1")).toBeDefined();
    });

    test("suspend revokes OIDC artifacts and rejects token/refresh/userinfo/introspect even without loginEmailAllowlist", async () => {
      const store: AccountsStore = createStore();
      const now = Date.now();
      await store.saveAccount({
        subject: TARGET_SUBJECT,
        email: "target@example.test",
        emailVerified: true,
        displayName: "Target User",
        createdAt: now - 5_000,
        updatedAt: now - 5_000,
      });

      const oidcClient: OidcClientRegistration = {
        clientId: "oidc-kill-switch-client",
        clientSecret: "oidc-kill-switch-secret",
        redirectUris: ["https://app.example.test/callback"],
        allowedScopes: ["openid", "email", "profile", "offline_access"],
      };
      const handler = await createEphemeralAccountsHandler({
        issuer: ORIGIN,
        store,
        clients: [oidcClient],
        operatorControlToken: OPERATOR_TOKEN,
        allowEphemeralKeyOnHttpsIssuer: true,
      });
      const clientAuthHeader = `Basic ${btoa(`${oidcClient.clientId}:${oidcClient.clientSecret}`)}`;
      const pkceVerifier = "v".repeat(43);
      const pkceChallenge = base64UrlEncodeBytes(
        new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(pkceVerifier),
          ),
        ),
      );

      // Seed active OAuth artifacts and hosted OIDC grant before suspension
      await store.saveAuthorizationCode("code_before_suspend", {
        clientId: oidcClient.clientId,
        redirectUri: oidcClient.redirectUris[0]!,
        scope: "openid email profile offline_access",
        subject: TARGET_SUBJECT,
        takosumiSubject: TARGET_SUBJECT,
        codeChallenge: pkceChallenge,
        codeChallengeMethod: "S256",
        expiresAt: now + 300_000,
      });
      await store.saveAccessToken("takat_before_suspend", {
        clientId: oidcClient.clientId,
        scope: "openid email profile",
        subject: TARGET_SUBJECT,
        takosumiSubject: TARGET_SUBJECT,
        expiresAt: now + 300_000,
      });
      await store.saveRefreshToken("takrt_before_suspend", {
        clientId: oidcClient.clientId,
        scope: "openid email profile offline_access",
        subject: TARGET_SUBJECT,
        takosumiSubject: TARGET_SUBJECT,
        expiresAt: now + 3_600_000,
      });
      await store.saveHostedOidcGrant?.({
        sid: "hsid_before_suspend",
        issuer: ORIGIN,
        clientId: "hosted-client",
        subject: TARGET_SUBJECT,
        issuerSessionId: "iss_sess_hash_1",
        scope: "openid email",
        authTime: Math.floor(now / 1000),
        createdAt: now,
        absoluteExpiresAt: now + 3_600_000,
        identityGeneration: 0,
      });

      // Sanity check before suspend: userinfo and introspect succeed
      expect(
        (
          await handler(
            new Request(`${ORIGIN}/oauth/userinfo`, {
              headers: { authorization: "Bearer takat_before_suspend" },
            }),
          )
        ).status,
      ).toBe(200);
      expect(
        await (
          await handler(
            new Request(`${ORIGIN}/oauth/introspect`, {
              method: "POST",
              headers: {
                authorization: clientAuthHeader,
                "content-type": "application/x-www-form-urlencoded",
              },
              body: new URLSearchParams({ token: "takat_before_suspend" }),
            }),
          )
        ).json(),
      ).toMatchObject({ active: true, sub: TARGET_SUBJECT });

      // Operator suspends target account
      const suspendRes = await handler(
        new Request(
          `${ORIGIN}/internal/v1/operator/accounts/${TARGET_SUBJECT}/suspend`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
          },
        ),
      );
      expect(suspendRes.status).toBe(200);

      // Pre-existing OAuth tokens, authorization codes, and hosted grants are revoked/deleted
      expect(await store.consumeAuthorizationCode("code_before_suspend")).toBeUndefined();
      expect(await store.findAccessToken("takat_before_suspend")).toBeUndefined();
      expect(await store.findRefreshToken("takrt_before_suspend")).toBeUndefined();
      expect((await store.findHostedOidcGrant?.("hsid_before_suspend"))?.revokedAt).toBeNumber();

      // Re-seed credentials directly while suspended to prove runtime live-grant
      // and introspection/userinfo guards fail closed even without loginEmailAllowlist
      await store.saveAuthorizationCode("code_while_suspended", {
        clientId: oidcClient.clientId,
        redirectUri: oidcClient.redirectUris[0]!,
        scope: "openid email profile offline_access",
        subject: TARGET_SUBJECT,
        takosumiSubject: TARGET_SUBJECT,
        codeChallenge: pkceChallenge,
        codeChallengeMethod: "S256",
        expiresAt: now + 300_000,
      });
      await store.saveAccessToken("takat_while_suspended", {
        clientId: oidcClient.clientId,
        scope: "openid email profile",
        subject: TARGET_SUBJECT,
        takosumiSubject: TARGET_SUBJECT,
        expiresAt: now + 300_000,
      });
      await store.saveRefreshToken("takrt_while_suspended", {
        clientId: oidcClient.clientId,
        scope: "openid email profile offline_access",
        subject: TARGET_SUBJECT,
        takosumiSubject: TARGET_SUBJECT,
        expiresAt: now + 3_600_000,
      });
      const patWhileSuspended = "tkpat_seeded_while_suspended";
      await store.savePersonalAccessToken(patWhileSuspended, {
        tokenId: "pat_while_suspended",
        tokenPrefix: "tkpat_se",
        subject: TARGET_SUBJECT,
        name: "seeded-pat",
        scopes: ["read"],
        createdAt: now,
      });

      // POST /oauth/token (authorization_code) -> 400 invalid_grant
      const codeExchange = await handler(
        new Request(`${ORIGIN}/oauth/token`, {
          method: "POST",
          headers: {
            authorization: clientAuthHeader,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: "code_while_suspended",
            redirect_uri: oidcClient.redirectUris[0]!,
            code_verifier: pkceVerifier,
          }),
        }),
      );
      expect(codeExchange.status).toBe(400);
      expect(await codeExchange.json()).toEqual({ error: "invalid_grant" });

      // POST /oauth/token (refresh_token) -> 400 invalid_grant
      const refreshExchange = await handler(
        new Request(`${ORIGIN}/oauth/token`, {
          method: "POST",
          headers: {
            authorization: clientAuthHeader,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: "takrt_while_suspended",
          }),
        }),
      );
      expect(refreshExchange.status).toBe(400);
      expect(await refreshExchange.json()).toEqual({ error: "invalid_grant" });

      // GET /oauth/userinfo (OAuth access token & PAT) -> 401 invalid_token
      expect(
        (
          await handler(
            new Request(`${ORIGIN}/oauth/userinfo`, {
              headers: { authorization: "Bearer takat_while_suspended" },
            }),
          )
        ).status,
      ).toBe(401);
      expect(
        (
          await handler(
            new Request(`${ORIGIN}/oauth/userinfo`, {
              headers: { authorization: `Bearer ${patWhileSuspended}` },
            }),
          )
        ).status,
      ).toBe(401);

      // POST /oauth/introspect (OAuth access token, refresh token, and PAT) -> { active: false }
      await store.saveRefreshToken("takrt_introspect_suspended", {
        clientId: oidcClient.clientId,
        scope: "openid email profile offline_access",
        subject: TARGET_SUBJECT,
        takosumiSubject: TARGET_SUBJECT,
        expiresAt: now + 3_600_000,
      });
      for (const tokenValue of [
        "takat_while_suspended",
        "takrt_introspect_suspended",
        patWhileSuspended,
      ]) {
        const introspectRes = await handler(
          new Request(`${ORIGIN}/oauth/introspect`, {
            method: "POST",
            headers: {
              authorization: clientAuthHeader,
              "content-type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({ token: tokenValue }),
          }),
        );
        expect(introspectRes.status).toBe(200);
        expect(await introspectRes.json()).toEqual({ active: false });
      }
    });

    test("password login for a suspended account returns 403 account_suspended instead of 500", async () => {
      const store: AccountsStore = createStore();
      const now = Date.now();
      await store.saveAccount({
        subject: TARGET_SUBJECT,
        email: "password-target@example.test",
        emailVerified: true,
        displayName: "Password Target",
        createdAt: now - 5_000,
        updatedAt: now - 5_000,
      });
      await store.linkUpstreamIdentity({
        providerId: "google",
        upstreamIssuer: "https://accounts.google.com",
        upstreamSubject: "upstream-pw-target",
        subject: TARGET_SUBJECT,
        createdAt: now - 5_000,
        updatedAt: now - 5_000,
      });
      await store.saveAccountSession({
        sessionId: "sess_pw_setup",
        subject: TARGET_SUBJECT,
        createdAt: now,
        expiresAt: now + 300_000,
      });

      const handler = await createEphemeralAccountsHandler({
        issuer: ORIGIN,
        store,
        passwordAuthMode: "login",
        operatorControlToken: OPERATOR_TOKEN,
        allowEphemeralKeyOnHttpsIssuer: true,
      });
      const username = "suspended-pw-user";
      const password = "copper lanterns along the cedar trail";

      // Configure password credential while active
      const setupRes = await handler(
        new Request(`${ORIGIN}/api/v1/account/sign-in-methods/password`, {
          method: "POST",
          headers: {
            cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=sess_pw_setup`,
            origin: ORIGIN,
            "content-type": "application/json",
          },
          body: JSON.stringify({ username, password }),
        }),
      );
      expect(setupRes.status).toBe(200);

      // Verify password login works before suspension
      const beforeSuspendLogin = await handler(
        new Request(`${ORIGIN}/api/v1/auth/password/login`, {
          method: "POST",
          headers: {
            origin: ORIGIN,
            "content-type": "application/json",
          },
          body: JSON.stringify({ username, password }),
        }),
      );
      expect(beforeSuspendLogin.status).toBe(200);

      // Operator suspends target account
      const suspendRes = await handler(
        new Request(
          `${ORIGIN}/internal/v1/operator/accounts/${TARGET_SUBJECT}/suspend`,
          {
            method: "POST",
            headers: { authorization: `Bearer ${OPERATOR_TOKEN}` },
          },
        ),
      );
      expect(suspendRes.status).toBe(200);

      // Password login now fails closed with 403 account_suspended (never 500)
      const suspendedLogin = await handler(
        new Request(`${ORIGIN}/api/v1/auth/password/login`, {
          method: "POST",
          headers: {
            origin: ORIGIN,
            "content-type": "application/json",
          },
          body: JSON.stringify({ username, password }),
        }),
      );
      expect(suspendedLogin.status).toBe(403);
      expect(await suspendedLogin.json()).toEqual({ error: "account_suspended" });
      expect(suspendedLogin.headers.get("set-cookie")).toBeNull();
    });
  });
}

describe("[P0-4] D1 findHostedGrantAuthority suspended-account guard", () => {
  test("findHostedGrantAuthority and findHostedGrantAuthorityWithAccessToken fail closed when account has disabledAt set", async () => {
    const store = new D1AccountsStore(new SqliteFakeD1(), {
      sessionHashSalt: "kill-switch-hosted-grant-salt",
    });
    const now = Date.now();
    const account = {
      subject: TARGET_SUBJECT,
      email: "hosted@example.test",
      emailVerified: true,
      displayName: "Hosted User",
      createdAt: now - 5_000,
      updatedAt: now - 5_000,
    };
    await store.saveAccount(account);
    await store.saveHostedOidcGrant({
      sid: "hsid_d1_guard",
      issuer: ORIGIN,
      clientId: "hosted",
      subject: TARGET_SUBJECT,
      issuerSessionId: "iss_sess_d1_1",
      scope: "openid email",
      authTime: Math.floor(now / 1000),
      createdAt: now,
      absoluteExpiresAt: now + 3_600_000,
      identityGeneration: 0,
    });
    await store.saveAccessToken("hat_d1_guard", {
      oidcProfile: "shared-account",
      issuer: ORIGIN,
      sid: "hsid_d1_guard",
      issuerSessionId: "iss_sess_d1_1",
      authTime: Math.floor(now / 1000),
      identityGeneration: 0,
      clientId: "hosted",
      scope: "openid email",
      subject: TARGET_SUBJECT,
      takosumiSubject: TARGET_SUBJECT,
      expiresAt: now + 300_000,
    });

    const lookup = {
      sid: "hsid_d1_guard",
      subject: TARGET_SUBJECT,
      issuerSessionId: "iss_sess_d1_1",
      clientId: "hosted",
    };

    // Active before suspension
    const before = await store.findHostedGrantAuthority(lookup);
    expect(before?.grant.sid).toBe("hsid_d1_guard");
    const beforeWithToken = await store.findHostedGrantAuthorityWithAccessToken(
      lookup,
      "hat_d1_guard",
    );
    expect(beforeWithToken?.authority?.grant.sid).toBe("hsid_d1_guard");

    // Suspend the account document directly (leaving hosted_oidc_grants row unrevoked)
    // to verify FIND_HOSTED_GRANT_AUTHORITY_SQL enforces json_type(account.document, '$.disabledAt') IS NULL
    await store.saveAccount({
      ...account,
      disabledAt: now,
      updatedAt: now,
    });

    expect(await store.findHostedGrantAuthority(lookup)).toBeUndefined();
    const afterWithToken = await store.findHostedGrantAuthorityWithAccessToken(
      lookup,
      "hat_d1_guard",
    );
    expect(afterWithToken?.record).toBeDefined();
    expect(afterWithToken?.authority).toBeUndefined();
  });
});
