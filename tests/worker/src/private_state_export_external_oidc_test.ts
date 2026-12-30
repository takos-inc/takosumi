import { expect, test } from "bun:test";
import { D1AccountsStore } from "../../../accounts/service/src/d1-store.ts";
import { applyD1AccountsMigrationBatch, loadD1AccountsMigrationCatalog } from "../../../accounts/service/src/d1-migrations.ts";
import { CloudflareD1OpenTofuControlStore, ensureD1OpenTofuLedgerSchema } from "../../../worker/src/d1_opentofu_store.ts";
import { acquireControlD1MaintenanceFence, releaseControlD1MaintenanceFence } from "../../../worker/src/d1_schema_maintenance.ts";
import { SqliteFakeD1 } from "../../helpers/deploy-control/sqlite_fake_d1.ts";
import { seedCapsuleModel } from "../../helpers/deploy-control/model_fixture.ts";
import { externalStateExportSessionReader } from "../../../deploy/platform/state-export-session.ts";
import { issueSyntheticExportRpCookie, syntheticExportOidc } from "../../helpers/deploy-control/synthetic_export_oidc.ts";
import { stateExportEnabled } from "../../../deploy/platform/state-export.ts";
import type { CloudflareWorkerEnv } from "../../../deploy/platform/worker.ts";
import {
  readExternalOidcExportSession,
} from "../../../worker/src/external_oidc_rp.ts";

const { origin, issuer, clientId, sid, subject } = syntheticExportOidc;
const env = {
  TAKOSUMI_ENVIRONMENT: "production",
  TAKOSUMI_SHARED_AUTH_PROFILE: "shared-account",
  TAKOSUMI_SHARED_AUTH_ORIGIN: origin,
  TAKOSUMI_SHARED_AUTH_ISSUER: issuer,
  TAKOSUMI_ACCOUNTS_ISSUER: issuer,
  TAKOSUMI_SHARED_AUTH_CLIENT_ID: clientId,
  TAKOSUMI_SHARED_AUTH_CLIENT_SECRET: syntheticExportOidc.clientSecret,
  TAKOSUMI_SHARED_AUTH_SESSION_SECRET: syntheticExportOidc.sessionSecret,
  TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE: "predeployed",
  TAKOSUMI_CONTROL_D1_SCHEMA_MODE: "predeployed",
  TAKOSUMI_ACCOUNTS_DB: {}, TAKOSUMI_CONTROL_DB: {}, R2_STATE: {},
  TAKOSUMI_STATE_EXPORT_TARGET: "synthetic",
  TAKOSUMI_STATE_EXPORT_EXTERNAL_OIDC_ENABLED: "true",
  STATE_EXPORT_REVIEWS: { idFromName: () => "synthetic", get: () => ({}) },
  STATE_EXPORT_LIMITER: { limit: async () => ({ success: true }) },
  TAKOSUMI_SECRET_STORE_PASSPHRASE: "synthetic-fixture-only-key",
  TAKOSUMI_FEDERATED_ASSERTION_ISSUER: { isHostedGrantCurrent: async () => true },
} as unknown as CloudflareWorkerEnv;

test("external export capability needs explicit opt-in and exact production authority", () => {
  expect(stateExportEnabled(env, origin)).toBe(true);
  for (const changes of [
    { TAKOSUMI_STATE_EXPORT_EXTERNAL_OIDC_ENABLED: undefined },
    { TAKOSUMI_STATE_EXPORT_EXTERNAL_OIDC_ENABLED: "false" },
    { TAKOSUMI_ACCOUNTS_ISSUER: "https://other.invalid" },
    { TAKOSUMI_SHARED_AUTH_ISSUER: "https://other.invalid" },
    { TAKOSUMI_ACCOUNTS_DB: undefined },
    { TAKOSUMI_FEDERATED_ASSERTION_ISSUER: undefined },
  ]) expect(stateExportEnabled({ ...env, ...changes }, origin)).toBe(false);
  expect(stateExportEnabled(env, "https://other.invalid")).toBe(false);
});

test("external export proof is bound to an authentic signed RP session, issuer, client, sid and expiry", async () => {
  const { config, now, sessionCookie } = await issueSyntheticExportRpCookie();
  const request = (cookieValue: string, requestOrigin = origin) => new Request(requestOrigin + "/account/state-export", {
    headers: { cookie: cookieValue },
  });
  const verified = await readExternalOidcExportSession(request(sessionCookie), config, now);
  expect(verified).toMatchObject({ accountId: subject, sid });
  expect(verified?.expiresAt).toBeGreaterThan(now);
  expect(verified?.sessionProof).toMatch(/^sha256:[a-f0-9]{64}$/u);
  expect(JSON.stringify(verified)).not.toContain(sessionCookie);
  expect(await readExternalOidcExportSession(request(sessionCookie), config, verified!.expiresAt)).toBeNull();
  expect(await readExternalOidcExportSession(request(sessionCookie.slice(0, -3) + "AAA"), config, now)).toBeNull();
  expect(await readExternalOidcExportSession(request(sessionCookie, "https://other.invalid"), config, now)).toBeNull();
  expect(await readExternalOidcExportSession(request(sessionCookie), { ...config, issuer: "https://other.invalid" }, now)).toBeNull();
  expect(await readExternalOidcExportSession(request(sessionCookie), { ...config, clientId: "other" }, now)).toBeNull();

  const accountsDb = new SqliteFakeD1();
  for (const migration of (await loadD1AccountsMigrationCatalog()).migrations) {
    await applyD1AccountsMigrationBatch(accountsDb, migration, 1_000 + migration.version);
  }
  const accounts = new D1AccountsStore(accountsDb, { schemaMode: "predeployed" });
  await accounts.saveAccount({ subject, createdAt: now, updatedAt: now });
  const controlDb = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(controlDb);
  const fence = await acquireControlD1MaintenanceFence(controlDb, {
    sourceCommit: "a".repeat(40), manifestDigest: "sha256:" + "b".repeat(64),
    environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
  }, "2026-12-01T00:00:00.000Z");
  await releaseControlD1MaintenanceFence(controlDb, fence, "2026-12-01T00:01:00.000Z");
  const control = new CloudflareD1OpenTofuControlStore(controlDb, { schemaMode: "predeployed" });
  const seeded = await seedCapsuleModel(control, { workspaceId: "ws_export", capsuleId: "cap_export" });
  const member = { id: "wsm_export", workspaceId: seeded.workspace.id, accountId: subject,
    roles: ["viewer"] as ["viewer"], status: "active" as const,
    createdAt: seeded.workspace.createdAt, updatedAt: seeded.workspace.updatedAt };
  await control.putWorkspaceMember(member);
  let grant = true;
  let grantChecks = 0;
  let revokeOnSecondCheck = false;
  let suspendOnSecondCheck = false;
  let allowedSid = sid;
  const reader = externalStateExportSessionReader({ ...env, TAKOSUMI_ACCOUNTS_DB: accountsDb,
    TAKOSUMI_CONTROL_DB: controlDb,
    TAKOSUMI_FEDERATED_ASSERTION_ISSUER: { isHostedGrantCurrent: async (input: { sid: string }) => {
      grantChecks++;
      if (revokeOnSecondCheck && grantChecks === 2) grant = false;
      if (suspendOnSecondCheck && grantChecks === 2) await control.putWorkspaceMember({ ...member, status: "suspended" });
      return grant && input.sid === allowedSid;
    } },
  } as unknown as CloudflareWorkerEnv);
  const read = (value = request(sessionCookie), workspaceId = seeded.workspace.id, capsuleId = seeded.capsule.id) =>
    reader.readStateExportSession(value, workspaceId, capsuleId);
  expect(await read()).toMatchObject({ accountId: subject, workspaceId: seeded.workspace.id,
    capsuleId: seeded.capsule.id, sessionProof: verified!.sessionProof, expiresAt: verified!.expiresAt });
  expect(grantChecks).toBe(2);
  const interrupted = new AbortController();
  let incomplete = 0;
  const stalled = externalStateExportSessionReader({ ...env, TAKOSUMI_CONTROL_DB: controlDb,
    TAKOSUMI_ACCOUNTS_DB: {
      prepare: () => ({
        bind() { return this; },
        first() {
          incomplete++;
          interrupted.abort();
          return new Promise(() => {});
        },
      }),
    },
  } as unknown as CloudflareWorkerEnv);
  expect(await stalled.readStateExportSession(new Request(origin + "/account/state-export", {
    headers: { cookie: sessionCookie }, signal: interrupted.signal,
  }), seeded.workspace.id, seeded.capsule.id)).toBeNull();
  expect(incomplete).toBe(1);
  expect(await read(request(sessionCookie.slice(0, -3) + "AAA"))).toBeNull();
  expect(await read(request(sessionCookie, "https://other.invalid"))).toBeNull();
  expect(await read(request(sessionCookie), "ws_foreign")).toBeNull();
  expect(await read(request(sessionCookie), seeded.workspace.id, "cap_foreign")).toBeNull();
  allowedSid = `hsid_${"b".repeat(43)}`;
  expect(await read()).toBeNull();
  allowedSid = sid;
  grantChecks = 0;
  revokeOnSecondCheck = true;
  expect(await read()).toBeNull();
  revokeOnSecondCheck = false;
  grant = true;
  grantChecks = 0;
  suspendOnSecondCheck = true;
  expect(await read()).toBeNull();
  suspendOnSecondCheck = false;
  await control.putWorkspaceMember(member);
  grant = false;
  expect(await read()).toBeNull();
  grant = true;
  await control.putWorkspaceMember({ ...member, status: "suspended" });
  expect(await read()).toBeNull();
  await control.putWorkspaceMember(member);
  await accounts.saveAccount({ subject, createdAt: now, updatedAt: now, disabledAt: now + 1 });
  expect(await read()).toBeNull();
  const abort = new AbortController();
  abort.abort();
  expect(await read(new Request(origin + "/account/state-export", {
    headers: { cookie: sessionCookie }, signal: abort.signal,
  }))).toBeNull();
});
