import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { findActiveAccessToken } from "../../../../accounts/service/src/access-token-activity.ts";
import { PostgresAccountsStore } from "../../../../accounts/service/src/postgres-store.ts";
import {
  appSignInSessionState,
  handleAccountSessionMeDelete,
  rotateAccountSession,
} from "../../../../accounts/service/src/account-session.ts";
import type { AccountsStore } from "../../../../accounts/service/src/store.ts";
import { createRetentionAdapter } from "../fixtures/refresh-retention-adapters.ts";

const app = {
  clientId: "toc_app", capsuleId: "cap_app", issuer: "https://accounts.example.test",
  scope: "openid profile", subject: "pairwise_person", takosumiSubject: "tsub_person" as const,
};

async function openStore(
  backend: "memory" | "d1" | "postgres",
  lastMigration = "999",
): Promise<{ readonly store: AccountsStore; close(): Promise<void> }> {
  if (backend !== "postgres") return await createRetentionAdapter(backend);
  const migrations = new URL("../../../../accounts/service/migrations/", import.meta.url);
  const db = new PGlite();
  for (const name of (await readdir(migrations)).filter((file) => file.endsWith(".sql") && file.slice(0, 3) <= lastMigration).sort()) {
    await db.exec(await Bun.file(new URL(name, migrations)).text());
  }
  const store = new PostgresAccountsStore({
    queryObject: async <T>(sql: string, args: readonly unknown[] = []) => ({ rows: (await db.query(sql, [...args])).rows as T[] }),
  });
  return { store, close: () => db.close() };
}

for (const backend of ["memory", "d1", "postgres"] as const) {
  test(`${backend} keeps the session of an app sign-in and ends the sign-in with it`, async () => {
    const { store, close } = await openStore(backend);
    try {
      const now = Date.now();
      await store.saveAccount({ subject: app.takosumiSubject, createdAt: now, updatedAt: now });
      await store.saveAuthorizationCode("app_code", {
        ...app, issuerSessionId: "sha256:this", redirectUri: "https://app.example.test/callback",
        codeChallenge: "challenge", codeChallengeMethod: "S256", expiresAt: now + 60_000,
      });
      expect((await store.consumeAuthorizationCode("app_code"))?.issuerSessionId).toBe("sha256:this");

      await store.saveAccessToken("token_this", { ...app, issuerSessionId: "sha256:this", expiresAt: now + 60_000 });
      await store.saveAccessToken("token_other", { ...app, issuerSessionId: "sha256:other", expiresAt: now + 60_000 });
      const active = async () => await Promise.all(["token_this", "token_other"].map(async (token) =>
        (await findActiveAccessToken({ store, token }))?.issuerSessionId));
      expect(await active()).toEqual(["sha256:this", "sha256:other"]);

      await store.revokeHostedOidcSessionGrants!("sha256:this", now);
      expect(await active()).toEqual([undefined, "sha256:other"]);
    } finally {
      await close();
    }
  }, 60_000);
}

test("a Postgres schema that cannot record a sign-out still signs in and out", async () => {
  const { store, close } = await openStore("postgres", "044");
  try {
    const now = Date.now();
    await store.saveAccount({ subject: app.takosumiSubject, createdAt: now, updatedAt: now });
    await store.saveAccountSession({ sessionId: "sess_old", subject: app.takosumiSubject, createdAt: now, expiresAt: now + 60_000 });
    const { sessionId } = await rotateAccountSession({
      store, oldSessionId: "sess_old", subject: app.takosumiSubject, now, ttlMs: 60_000,
    });
    // So no app token of such a service outlives five minutes.
    expect(await appSignInSessionState(store, "sha256:this")).toBe("unrecorded");
    const signedOut = await handleAccountSessionMeDelete({
      request: new Request(`${app.issuer}/api/v1/account/session/me`, {
        method: "DELETE", headers: { "x-takosumi-account-session": sessionId },
      }),
      store, secureCookie: true,
    });
    expect(signedOut.status).toBe(204);
    expect(await store.findAccountSession(sessionId)).toBeUndefined();
  } finally {
    await close();
  }
}, 60_000);
