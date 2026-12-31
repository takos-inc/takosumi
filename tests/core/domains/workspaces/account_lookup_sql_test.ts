import { expect, test } from "bun:test";
import type { Workspace, WorkspaceMember } from "takosumi-contract/workspaces";
import { WorkspacesService } from "../../../../core/domains/workspaces/mod.ts";
import { SqlOpenTofuControlStore } from "../../../../core/domains/deploy-control/store_sql.ts";
import { CloudflareD1OpenTofuControlStore, ensureD1OpenTofuLedgerSchema } from "../../../../worker/src/d1_opentofu_store.ts";
import type { D1Database } from "../../../../worker/src/bindings.ts";
import type { SqlClient } from "../../../../core/adapters/storage/sql.ts";
import { isolatedWorkerRuntime } from "../../../helpers/isolated_workerd.ts";
import { workerdD1Database, workerdD1Module } from "../../../helpers/deploy-control/workerd_d1.ts";
import { PGliteSqlClient } from "../../../helpers/deploy-control/pglite_sql_client.ts";
import { SqliteFakeD1 } from "../../../helpers/deploy-control/sqlite_fake_d1.ts";
import { acquireControlD1MaintenanceFence, releaseControlD1MaintenanceFence } from "../../../../worker/src/d1_schema_maintenance.ts";

const NOW = "2026-12-28T00:00:00.000Z";
const workspace: Workspace = {
  id: "ws_account_lookup", handle: "account-lookup", displayName: "Account lookup",
  type: "personal", ownerUserId: "owner", createdAt: NOW, updatedAt: NOW,
};
const member: WorkspaceMember = {
  id: "wsm_account_lookup", workspaceId: workspace.id, accountId: "viewer",
  roles: ["viewer"], status: "active", createdAt: NOW, updatedAt: NOW,
};

test("bootstrap D1 retains the existing owner and active-member lookup rules", async () => {
  const db = new SqliteFakeD1();
  const store = new CloudflareD1OpenTofuControlStore(db);
  await store.putWorkspace(workspace);
  await store.putWorkspaceMember(member);
  const reader = new WorkspacesService({ store });
  expect(await reader.getWorkspaceForAccount("owner", workspace.id)).toEqual(workspace);
  expect(await reader.getWorkspaceForAccount("viewer", workspace.id)).toEqual(workspace);
  expect(await reader.getWorkspaceForAccount("stranger", workspace.id)).toBeUndefined();
  await store.putWorkspaceMember({ ...member, status: "suspended" });
  expect(await reader.getWorkspaceForAccount("viewer", workspace.id)).toBeUndefined();
  await db.prepare("UPDATE workspaces SET record_json = ? WHERE id = ?")
    .bind(JSON.stringify({ ...workspace, id: "ws_other" }), workspace.id).run();
  await expect(reader.getWorkspaceForAccount("owner", workspace.id))
    .rejects.toThrow("Workspace record identity is invalid");
});

test("predeployed D1 account lookup reads one statement and keeps owner, member, and maintenance rules", async () => {
  const runtime = await isolatedWorkerRuntime({
    compatibilityDate: "2026-07-17",
    modules: [workerdD1Module("account-lookup-sql.mjs")],
    d1Databases: { CONTROL: "account-lookup-sql" },
  }, "database");
  try {
    const native = workerdD1Database(runtime);
    await ensureD1OpenTofuLedgerSchema(native);
    const fenceInput = {
      sourceCommit: "a".repeat(40), manifestDigest: `sha256:${"b".repeat(64)}`,
      environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
    } as const;
    const initialFence = await acquireControlD1MaintenanceFence(native, fenceInput, NOW);
    await releaseControlD1MaintenanceFence(native, initialFence, "2026-12-28T00:00:01.000Z");
    const writer = new CloudflareD1OpenTofuControlStore(native, { schemaMode: "predeployed" });
    await writer.putWorkspace(workspace);
    await writer.putWorkspaceMember(member);

    const statements: string[] = [];
    const observed: D1Database = {
      prepare(query) { statements.push(query); return native.prepare(query); },
      batch(statements) { return native.batch(statements); },
    };
    const reader = new WorkspacesService({
      store: new CloudflareD1OpenTofuControlStore(observed, { schemaMode: "predeployed" }),
    });
    const lookup = async (accountId: string) => {
      statements.length = 0;
      const result = await reader.getWorkspaceForAccount(accountId, workspace.id);
      expect(statements).toHaveLength(1);
      expect(statements[0]).toContain("FROM _takosumi_control_schema_maintenance");
      expect(statements[0]).toContain("FROM workspace_members");
      return result;
    };

    expect(await lookup("viewer")).toEqual(workspace);
    expect(await lookup("owner")).toEqual(workspace); // Owner has no member row.
    expect(await lookup("stranger")).toBeUndefined();
    await writer.putWorkspaceMember({ ...member, status: "suspended" });
    expect(await lookup("viewer")).toBeUndefined();
    await writer.putWorkspaceMember(member);
    await native.prepare("UPDATE workspace_members SET record_json = ? WHERE id = ?")
      .bind(JSON.stringify({ ...member, accountId: "other" }), member.id).run();
    statements.length = 0;
    await expect(reader.getWorkspaceForAccount("viewer", workspace.id))
      .rejects.toThrow("Workspace membership evidence identity is invalid");
    expect(statements).toHaveLength(1);
    expect(await lookup("owner")).toEqual(workspace);

    await native.prepare("UPDATE workspaces SET record_json = ? WHERE id = ?")
      .bind(JSON.stringify({ ...workspace, id: "ws_other" }), workspace.id).run();
    for (const accountId of ["owner", "viewer"]) {
      statements.length = 0;
      await expect(reader.getWorkspaceForAccount(accountId, workspace.id))
        .rejects.toThrow("Workspace record identity is invalid");
      expect(statements).toHaveLength(1);
    }
    await native.prepare("UPDATE workspaces SET record_json = ? WHERE id = ?")
      .bind(JSON.stringify(workspace), workspace.id).run();

    await acquireControlD1MaintenanceFence(native, fenceInput, "2026-12-28T00:01:00.000Z");
    statements.length = 0;
    await expect(reader.getWorkspaceForAccount("viewer", workspace.id))
      .rejects.toThrow("maintenance_fence_active");
    expect(statements).toHaveLength(1);
  } finally {
    await runtime.dispose();
  }
}, 30_000);

test("Postgres account lookup reads one statement and rejects stale or corrupt member evidence", async () => {
  const pg = await PGliteSqlClient.create();
  try {
    const writer = new SqlOpenTofuControlStore({ client: pg });
    await writer.putWorkspace(workspace);
    await writer.putWorkspaceMember(member);
    const statements: string[] = [];
    const observed: SqlClient = {
      query(sql, parameters) { statements.push(sql); return pg.query(sql, parameters); },
      transaction(run) { return pg.transaction(run); },
    };
    const reader = new WorkspacesService({ store: new SqlOpenTofuControlStore({ client: observed }) });
    const lookup = async (accountId: string) => {
      statements.length = 0;
      const result = await reader.getWorkspaceForAccount(accountId, workspace.id);
      expect(statements).toHaveLength(1);
      expect(statements[0]).toContain("left join");
      return result;
    };
    expect(await lookup("viewer")).toEqual(workspace);
    expect(await lookup("owner")).toEqual(workspace);
    expect(await lookup("stranger")).toBeUndefined();
    await writer.putWorkspaceMember({ ...member, status: "suspended" });
    expect(await lookup("viewer")).toBeUndefined();
    await writer.putWorkspaceMember(member);
    await pg.query("UPDATE takosumi_workspace_members SET member_json = $1::jsonb WHERE id = $2", [
      JSON.stringify({ ...member, accountId: "other" }), member.id,
    ]);
    statements.length = 0;
    await expect(reader.getWorkspaceForAccount("viewer", workspace.id))
      .rejects.toThrow("Workspace membership evidence identity is invalid");
    expect(statements).toHaveLength(1);
    expect(await lookup("owner")).toEqual(workspace);
    await pg.query("UPDATE takosumi_workspaces SET space_json = $1::json WHERE id = $2", [
      JSON.stringify({ ...workspace, id: "ws_other" }), workspace.id,
    ]);
    for (const accountId of ["owner", "viewer"]) {
      statements.length = 0;
      await expect(reader.getWorkspaceForAccount(accountId, workspace.id))
        .rejects.toThrow("Workspace record identity is invalid");
      expect(statements).toHaveLength(1);
    }
  } finally {
    await pg.close();
  }
}, 30_000);
