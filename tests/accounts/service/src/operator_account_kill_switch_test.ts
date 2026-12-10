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
  type AccountsStore,
  type ControlPlaneOperations,
} from "../../../../accounts/service/src/mod.ts";
import {
  TAKOSUMI_ACCOUNTS_SESSION_ME_PATH,
  rotateAccountSession,
  serializeAccountSessionCookie,
} from "../../../../accounts/service/src/account-session.ts";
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
  });
}
