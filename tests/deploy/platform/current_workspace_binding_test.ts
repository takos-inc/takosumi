import { expect, test } from "bun:test";
import { D1AccountsStore, d1AccountsTableNames } from "../../../accounts/service/src/d1-store.ts";
import { applyD1AccountsMigrationBatch, loadD1AccountsMigrationCatalog } from "../../../accounts/service/src/d1-migrations.ts";
import { createDerivedWorkspaceBillingEnrollment } from "../../../accounts/service/src/workspace-billing-organization.ts";
import { WorkspacesService } from "../../../core/domains/workspaces/mod.ts";
import { AUTH_STAGING_WORKSPACE_BILLING_AUTHORITY as authority } from "../../../deploy/accounts-cloudflare/src/staging-target.ts";
import { CloudflareD1OpenTofuControlStore, ensureD1OpenTofuLedgerSchema } from "../../../worker/src/d1_opentofu_store.ts";
import { acquireControlD1MaintenanceFence, releaseControlD1MaintenanceFence } from "../../../worker/src/d1_schema_maintenance.ts";
import { isolatedD1Runtime } from "../../helpers/deploy-control/d1_runtime.ts";
import { workerdD1Database, workerdD1Module } from "../../helpers/deploy-control/workerd_d1.ts";

test("private Workspace RPC requires current membership and the issuer's retained binding", async () => {
  const built = await Bun.build({ entrypoints: ["deploy/platform/entry-worker.ts"], target: "browser",
    external: ["cloudflare:workers"], minify: true });
  expect(built.success, built.logs.join("\n")).toBe(true);
  const d1Databases = { TAKOSUMI_ACCOUNTS_DB: "current-accounts", TAKOSUMI_CONTROL_DB: "current-control" };
  const compatibilityDate = "2026-07-17";
  const runtime = await isolatedD1Runtime({ workers: [
    { name: "fixture", compatibilityDate, d1Databases, modules: [workerdD1Module("db.mjs", Object.keys(d1Databases))] },
    { name: "platform", compatibilityDate, d1Databases, compatibilityFlags: ["nodejs_compat"],
      bindings: { TAKOSUMI_ENVIRONMENT: "staging", TAKOSUMI_SHARED_AUTH_PROFILE: "shared-account",
        TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE: "predeployed", TAKOSUMI_CONTROL_D1_SCHEMA_MODE: "predeployed" },
      modules: [{ type: "ESModule", path: "platform.mjs", contents: await built.outputs[0]!.text() }] },
    { name: "client", compatibilityDate, serviceBindings: { DIRECTORY: { name: "platform", entrypoint: "PrivateWorkspaceBindingWorker" } },
      modules: [{ type: "ESModule", path: "caller.mjs", contents: `
        export default { async fetch(request, env) {
          if (request.method === "GET") return env.DIRECTORY.fetch(request);
          try { return Response.json(await env.DIRECTORY.currentWorkspace(await request.json())); }
          catch { return new Response(null, { status: 503 }); }
        } }` }] },
  ] });
  try {
    const db = workerdD1Database(runtime, "TAKOSUMI_ACCOUNTS_DB");
    for (const migration of (await loadD1AccountsMigrationCatalog()).migrations) {
      await applyD1AccountsMigrationBatch(db, migration, 1000 + migration.version);
    }
    const account = "tsub_workspace_fixture";
    const accounts = new D1AccountsStore(db, { schemaMode: "predeployed" });
    const profile = { subject: account, createdAt: 1000, updatedAt: 1000 } as const;
    await accounts.saveAccount(profile);
    const control = workerdD1Database(runtime, "TAKOSUMI_CONTROL_DB");
    await ensureD1OpenTofuLedgerSchema(control);
    const fence = () => acquireControlD1MaintenanceFence(control, {
      sourceCommit: "a".repeat(40), manifestDigest: "sha256:" + "b".repeat(64),
      environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
    }, "2026-08-15T00:00:00.000Z");
    await releaseControlD1MaintenanceFence(control, await fence(), "2026-08-15T00:00:01.000Z");
    const store = new CloudflareD1OpenTofuControlStore(control, { schemaMode: "predeployed" });
    const service = new WorkspacesService({ store });
    const { id: workspaceId } = await service.ensurePersonalWorkspaceForSharedAccount(account, "workspace-fixture");
    const selection = { account, workspaceId };
    const client = await runtime.getWorker("client");
    const url = "https://fixture.invalid/";
    const read = (input: unknown = selection) => client.fetch(url, { method: "POST", body: JSON.stringify(input) });
    expect((await client.fetch(url)).status).toBe(404);
    expect(await (await read()).json()).toBeNull();
    expect(await service.billingBindings.get(workspaceId)).toEqual({});
    const intent = await service.billingBindings.prepare({ workspaceId, actorAccountId: account, billingAuthority: authority });
    expect(await (await read()).json()).toBeNull();
    const ack = await createDerivedWorkspaceBillingEnrollment(authority).ensureOrganization(intent);
    await service.billingBindings.claim({ ...ack!, actorAccountId: account });
    expect(await (await read()).json()).toEqual({ ...selection, workspaceRef: intent.workspaceRef, organization: ack!.organizationRef });
    expect(await (await read({ ...selection, organization: ack!.organizationRef })).json()).toBeNull();
    expect(await (await read({ ...selection, account: "tsub_other" })).json()).toBeNull();
    const owner = { ...selection, requireOwner: true };
    expect(await (await read(owner)).json()).toEqual({ ...selection, workspaceRef: intent.workspaceRef, organization: ack!.organizationRef });
    expect(await (await read({ ...selection, requireOwner: false })).json()).toBeNull();
    const member = (await store.getWorkspaceMember(workspaceId, account))!;
    await store.putWorkspaceMember({ ...member, roles: ["viewer"] });
    expect(await (await read()).json()).toMatchObject(selection);
    expect(await (await read(owner)).json()).toBeNull();
    await store.putWorkspaceMember(member);
    await store.putWorkspaceMember({ ...member, status: "suspended" });
    expect(await (await read()).json()).toBeNull();
    await store.putWorkspaceMember(member);
    expect(await (await read()).json()).toMatchObject(selection);
    await service.updateWorkspace(workspaceId, { archived: true });
    expect(await (await read()).json()).toBeNull();
    await service.updateWorkspace(workspaceId, { archived: false });
    expect(await (await read()).json()).toMatchObject(selection);
    const activeFence = await fence();
    expect((await read()).status).toBe(503);
    await releaseControlD1MaintenanceFence(control, activeFence, "2026-08-15T00:02:00.000Z");
    expect(await (await read()).json()).toMatchObject(selection);
    // A primary-key lookup must not follow a merge or accept a missing
    // operation for a locked owner, even on an already warm Worker.
    for (const [bucket, record] of [
      ["canonical_accounts", { targetSubject: "tsub_other" }],
      ["identity_merge_locks", { operationId: "pending" }],
    ] as const) {
      await db.prepare(`INSERT INTO ${d1AccountsTableNames.documents} (bucket,key,document,updated_at) VALUES (?,?,?,?)`)
        .bind(bucket, account, JSON.stringify(record), 1001).run();
      expect(await (await read(owner)).json()).toBeNull();
      await db.prepare(`DELETE FROM ${d1AccountsTableNames.documents} WHERE bucket=? AND key=?`).bind(bucket, account).run();
      expect(await (await read(owner)).json()).toMatchObject(selection);
    }
    await accounts.saveAccount({ ...profile, disabledAt: 2000 });
    expect(await (await read()).json()).toBeNull();

  } finally { await runtime.dispose(); }
}, 30_000);
