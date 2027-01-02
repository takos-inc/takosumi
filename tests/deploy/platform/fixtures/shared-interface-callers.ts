/**
 * One seeded host for the callers of the Interface API on the shared sign-in
 * profile, as staging runs it: a dedicated issuer, two predeployed databases,
 * and real account, app and credential records. The same records back the Bun
 * tests and the native Worker test.
 */
import {
  applyD1AccountsMigrationBatch,
  loadD1AccountsMigrationCatalog,
} from "../../../../accounts/service/src/d1-migrations.ts";
import { D1AccountsStore } from "../../../../accounts/service/src/mod.ts";
import { oidcClientActivationDigest } from "../../../../accounts/service/src/oidc-activation.ts";
import { derivePairwiseSubject } from "../../../../accounts/service/src/subject.ts";
import { AUTH_STAGING_ISSUER } from "../../../../deploy/accounts-cloudflare/src/auth-target.ts";
import { D1AppOwnershipStore } from "../../../../core/domains/app-ownership/store.ts";
import type { D1Database } from "../../../../worker/src/bindings.ts";
import {
  CloudflareD1OpenTofuControlStore,
  ensureD1OpenTofuLedgerSchema,
} from "../../../../worker/src/d1_opentofu_store.ts";
import {
  acquireControlD1MaintenanceFence,
  releaseControlD1MaintenanceFence,
} from "../../../../worker/src/d1_schema_maintenance.ts";
import { seedCapsuleModel } from "../../../helpers/deploy-control/model_fixture.ts";

export const origin = "https://app-staging.takosumi.com";
export const issuer = AUTH_STAGING_ISSUER;
export const operatorToken = "synthetic-operator-token";
const sessionHashSalt = "synthetic-session-hash-salt-0123456789";
export const OWNER = "tsub_interface_owner" as const;
export const STRANGER = "tsub_interface_stranger" as const;
/** `cap_tool` is the installed app that signs people in. */
export const TOOL = "cap_tool";
export const EXTRA = "cap_extra";
export const FOREIGN = "cap_foreign";
export const CLIENT = "toc_interface_tool";
export const PERMISSION = "mcp.invoke";

/** The plain settings of the staging Worker; bindings are added by each host. */
export const settings = {
  TAKOSUMI_ENVIRONMENT: "staging",
  TAKOSUMI_SHARED_AUTH_PROFILE: "shared-account",
  TAKOSUMI_SHARED_AUTH_ORIGIN: origin,
  TAKOSUMI_SHARED_AUTH_ISSUER: issuer,
  TAKOSUMI_SHARED_AUTH_CLIENT_SECRET: "synthetic-client-secret-0123456789",
  TAKOSUMI_SHARED_AUTH_SESSION_SECRET: "synthetic-session-secret-0123456789abcdef",
  TAKOSUMI_SHARED_AUTH_API_KEYS: "enabled",
  TAKOSUMI_ACCOUNTS_ISSUER: issuer,
  TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE: "predeployed",
  TAKOSUMI_CONTROL_D1_SCHEMA_MODE: "predeployed",
  TAKOSUMI_ACCOUNT_SESSION_HASH_SALT: sessionHashSalt,
  TAKOSUMI_DEPLOY_CONTROL_TOKEN: operatorToken,
  TAKOSUMI_SECRET_STORE_PASSPHRASE: "synthetic-secret-store-passphrase-0123456789",
} as const;

export type HostFetch = (path: string, init?: RequestInit) => Promise<Response>;

export async function seedInterfaceHost(databases: {
  readonly accounts: D1Database;
  readonly control: D1Database;
}) {
  const { accounts, control } = databases;
  for (const migration of (await loadD1AccountsMigrationCatalog()).migrations) {
    await applyD1AccountsMigrationBatch(accounts, migration, 1_000 + migration.version);
  }
  await ensureD1OpenTofuLedgerSchema(control);
  await releaseControlD1MaintenanceFence(
    control,
    await acquireControlD1MaintenanceFence(control, {
      sourceCommit: "a".repeat(40), manifestDigest: `sha256:${"b".repeat(64)}`,
      environment: "staging", databaseRole: "in_place", releasePolicy: "in_place",
    }, "2026-12-01T00:00:00.000Z"),
    "2026-12-01T00:00:01.000Z",
  );
  const store = new D1AccountsStore(accounts, { schemaMode: "predeployed", sessionHashSalt });
  const ledger = new CloudflareD1OpenTofuControlStore(control);
  const ownership = new D1AppOwnershipStore(control as never, ledger);
  const now = Date.now();
  for (const subject of [OWNER, STRANGER]) {
    await store.saveAccount({ subject, createdAt: now, updatedAt: now });
  }

  const scopes = ["openid", "profile", "capsules:read"];
  const apps = [
    { id: TOOL, workspaceId: "ws_owner", owner: OWNER },
    { id: EXTRA, workspaceId: "ws_owner", owner: OWNER },
    { id: FOREIGN, workspaceId: "ws_stranger", owner: STRANGER },
  ] as const;
  for (const app of apps) {
    const seeded = await seedCapsuleModel(ledger, {
      workspaceId: app.workspaceId,
      capsuleId: app.id,
      name: app.id.replace("_", "-"),
      sourceId: `src_${app.id}`,
      snapshotId: `snap_${app.id}`,
      installConfigId: `cfg_${app.id}`,
      installConfig: {
        variableMapping: { oidc_client_id: app.id === TOOL ? CLIENT : `toc_${app.id}` },
        installExperience: {
          projections: [{
            kind: "oidc_client", variables: { clientId: "oidc_client_id" },
            callbackPath: "/auth/callback", scopes,
          }],
        },
      },
    });
    await ledger.putWorkspace({ ...seeded.workspace, ownerUserId: app.owner });
    await ledger.putWorkspaceMember({
      id: `member_${app.workspaceId}`, workspaceId: app.workspaceId, accountId: app.owner,
      status: "active", roles: ["owner"], createdAt: seeded.workspace.createdAt, updatedAt: seeded.workspace.updatedAt,
    });
    await ledger.putCapsule({ ...seeded.capsule, status: "active" });
    if (!await ownership.initializeOwnershipIfMissing({
      capsuleId: app.id, ownerAccountId: app.owner, ownershipEpoch: 0,
      managementState: "active", managementEpoch: 0, storageRoot: `apps/${app.id}`,
    })) throw new Error(`fixture ownership exists for ${app.id}`);
    if (app.id === TOOL) {
      await store.saveOidcClient({
        clientId: CLIENT, capsuleId: TOOL, namespacePath: "identity.oidc", issuerUrl: issuer,
        redirectUris: ["https://tool.app.example.test/auth/callback"], allowedScopes: scopes,
        subjectMode: "pairwise", tokenEndpointAuthMethod: "none", createdAt: now, updatedAt: now,
        activationDigest: await oidcClientActivationDigest({
          scopeRef: app.workspaceId, capsuleId: TOOL,
          executionAuthorityEpoch: await ledger.getCapsuleExecutionAuthorityEpoch(TOOL),
          installConfig: seeded.installConfig,
        }),
      });
    }
  }
  const appSubject = await derivePairwiseSubject({
    secret: "synthetic-pairwise-secret", takosumiSubject: OWNER, clientId: CLIENT,
  });

  let count = 0;
  /** A live API key of the owner. */
  async function key(
    input: {
      readonly scopes?: readonly ("read" | "write" | "admin")[];
      readonly appIds?: readonly string[];
      readonly workspaceId?: string;
      readonly expiresAt?: number;
      readonly subject?: typeof OWNER | typeof STRANGER;
    } = {},
  ) {
    const id = `pat_interface_${++count}`;
    const token = `synthetic-key-${count}-${crypto.randomUUID()}`;
    await store.savePersonalAccessToken(token, {
      tokenId: id, tokenPrefix: "fixture", subject: input.subject ?? OWNER, name: "Interface fixture",
      scopes: [...(input.scopes ?? ["read", "write"])], createdAt: now,
      ...(input.appIds ? { appIds: [...input.appIds] } : {}),
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
    });
    return { id, token };
  }
  /** The access token that the installed app got when the owner signed in to it. */
  async function appToken(record: Record<string, unknown> = {}) {
    const token = `synthetic-app-token-${++count}-${crypto.randomUUID()}`;
    await store.saveAccessToken(token, {
      issuer, identityGeneration: 0, issuerSessionId: `sha256:${"s".repeat(42)}${count % 10}`,
      clientId: CLIENT, scope: scopes.join(" "), subject: appSubject, takosumiSubject: OWNER,
      capsuleId: TOOL, expiresAt: now + 3_600_000, ...record,
    } as Parameters<typeof store.saveAccessToken>[1]);
    return token;
  }
  return { store, ledger, ownership, key, appToken, appSubject, accounts, control, now };
}

/** The operator declares one MCP Interface per app and grants it. */
export async function declareInterfaces(
  fetch: HostFetch,
  subjects: readonly string[],
): Promise<Record<typeof TOOL | typeof EXTRA | typeof FOREIGN, string>> {
  const operator = { authorization: `Bearer ${operatorToken}`, "content-type": "application/json" };
  const ids: Record<string, string> = {};
  for (const [capsuleId, workspaceId] of [[TOOL, "ws_owner"], [EXTRA, "ws_owner"], [FOREIGN, "ws_stranger"]] as const) {
    const created = await fetch("/api/v1/interfaces", {
      method: "POST", headers: operator,
      body: JSON.stringify({
        workspaceId, name: "mcp", ownerRef: { kind: "Capsule", id: capsuleId },
        spec: {
          type: "mcp.server", version: "2025-11-25", document: { transport: "streamable-http" },
          inputs: { endpoint: { source: "literal", value: address(capsuleId) } },
          access: { visibility: "private", resourceUriInput: "endpoint" },
        },
      }),
    });
    if (created.status !== 201) throw new Error(`fixture Interface ${created.status}: ${await created.text()}`);
    const id = (await created.json() as { metadata: { id: string } }).metadata.id;
    for (const subject of subjects) {
      const bound = await fetch(`/api/v1/interfaces/${id}/bindings`, {
        method: "POST", headers: operator,
        body: JSON.stringify({
          subjectRef: { kind: "Principal", id: subject }, permissions: [PERMISSION], delivery: { type: "oauth2" },
        }),
      });
      if (bound.status !== 201) throw new Error(`fixture Binding ${bound.status}: ${await bound.text()}`);
      const binding = await bound.json() as { status: { phase: string } };
      if (binding.status.phase !== "Ready") throw new Error(`fixture Binding is ${JSON.stringify(binding.status)}`);
    }
    ids[capsuleId] = id;
  }
  return ids as Record<typeof TOOL | typeof EXTRA | typeof FOREIGN, string>;
}

export function address(capsuleId: string): string {
  return `https://${capsuleId.replace("_", "-")}.app.example.test/mcp`;
}
