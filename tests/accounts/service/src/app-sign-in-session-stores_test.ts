import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { findActiveAccessToken } from "../../../../accounts/service/src/access-token-activity.ts";
import { PostgresAccountsStore } from "../../../../accounts/service/src/postgres-store.ts";
import type { AccountsStore } from "../../../../accounts/service/src/store.ts";
import { createRetentionAdapter } from "../fixtures/refresh-retention-adapters.ts";

const app = {
  clientId: "toc_app", capsuleId: "cap_app", issuer: "https://accounts.example.test",
  scope: "openid profile", subject: "pairwise_person", takosumiSubject: "tsub_person" as const,
};

async function openStore(
  backend: "memory" | "d1" | "postgres",
): Promise<{ readonly store: AccountsStore; close(): Promise<void> }> {
  if (backend !== "postgres") return await createRetentionAdapter(backend);
  const migrations = new URL("../../../../accounts/service/migrations/", import.meta.url);
  const db = new PGlite();
  for (const name of (await readdir(migrations)).filter((file) => file.endsWith(".sql")).sort()) {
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
