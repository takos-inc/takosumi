import { expect, test } from "bun:test";
import { SqliteFakeD1 } from "../../helpers/deploy-control/sqlite_fake_d1.ts";
import type { D1Database } from "../../../worker/src/bindings.ts";
import { ensureD1OpenTofuLedgerSchema } from "../../../worker/src/d1_opentofu_store.ts";
import { acquireControlD1MaintenanceFence, releaseControlD1MaintenanceFence } from "../../../worker/src/d1_schema_maintenance.ts";
import { createD1CustomerRunnerSchemaScope } from "../../../worker/src/d1_customer_runner_schema_scope.ts";

test("one customer Runner authority scope shares immutable qualification but rereads mutable fences", async () => {
  const db = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(db, { throughMigrationVersion: 84 });
  const fence = await acquireControlD1MaintenanceFence(db, {
    sourceCommit: "a".repeat(40), manifestDigest: `sha256:${"b".repeat(64)}`,
    environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
  }, "2026-10-15T00:00:00.000Z");
  await releaseControlD1MaintenanceFence(db, fence, "2026-10-15T00:00:01.000Z");
  const statements: string[] = [];
  const observed = { prepare(sql: string) { statements.push(sql); return db.prepare(sql); } } as D1Database;
  const scope = createD1CustomerRunnerSchemaScope(observed);
  expect(await scope.currentHead(observed)).toBe(84);
  expect(await scope.currentHead(observed)).toBe(84);
  expect(await scope.currentHead(observed)).toBe(84);
  const structureReads = () => statements.filter(sql => sql.includes("pragma_table_xinfo(master.name)")).length;
  const mutableReads = () => statements.filter(sql => sql.includes("as schema_head")).length;
  expect(structureReads()).toBe(1);
  expect(mutableReads()).toBe(4); // One before and after proof, then one per recheck.
  await expect(scope.currentHead(db)).rejects.toThrow("binding changed");
  await db.prepare("update _takosumi_control_schema_maintenance set active=1 where singleton=1").run();
  await expect(scope.currentHead(observed)).rejects.toThrow();
  await db.prepare("update _takosumi_control_schema_maintenance set active=0 where singleton=1").run();
  expect(await scope.currentHead(observed)).toBe(84);
  expect(structureReads()).toBe(2); // A failed admission never retains proof.
  const second = createD1CustomerRunnerSchemaScope(observed);
  expect(await second.currentHead(observed)).toBe(84);
  expect(structureReads()).toBe(3); // No authority proof crosses operations.
  const migration = await db.prepare("select checksum from schema_migrations where version=84")
    .first<{ checksum: string }>();
  await db.prepare("update schema_migrations set checksum='tampered' where version=84").run();
  const changed = createD1CustomerRunnerSchemaScope(observed);
  await expect(changed.currentHead(observed)).rejects.toThrow("schema verification failed");
  await db.prepare("update schema_migrations set checksum=? where version=84").bind(migration!.checksum).run();
  expect(await changed.currentHead(observed)).toBe(84); // Failed proof is retried.
  expect(structureReads()).toBe(5);
});

test("v85 returns the physical fence version and rejects a proof held across migration", async () => {
  const db = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(db, { throughMigrationVersion: 84 });
  const fence = await acquireControlD1MaintenanceFence(db, {
    sourceCommit: "a".repeat(40), manifestDigest: `sha256:${"b".repeat(64)}`,
    environment: "test", databaseRole: "in_place", releasePolicy: "in_place",
  }, "2026-10-15T00:00:00.000Z");
  await releaseControlD1MaintenanceFence(db, fence, "2026-10-15T00:00:01.000Z");
  const scope = createD1CustomerRunnerSchemaScope(db);
  expect(await scope.currentHead(db)).toBe(84);
  await ensureD1OpenTofuLedgerSchema(db);
  await expect(scope.currentHead(db)).rejects.toThrow("Customer Runner schema changed");
  expect(await createD1CustomerRunnerSchemaScope(db).currentHead(db)).toBe(85);
  await db.prepare("drop index capsules_owner_inventory_idx").run();
  await expect(createD1CustomerRunnerSchemaScope(db).currentHead(db))
    .rejects.toThrow("schema verification failed");
});
