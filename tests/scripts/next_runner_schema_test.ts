import { expect, test } from "bun:test";
import { SqliteControlD1Database } from "../../deploy/platform/control_d1_schema.ts";
import { ensureD1OpenTofuLedgerSchema, verifyD1OpenTofuLedgerSchemaPredeployed } from "../../core/adapters/storage/control-d1/store.ts";
import { runnerSchemaPlan } from "../../scripts/next-runner-schema.ts";
import { deployRunnerRehearsal } from "../../scripts/next-runner-staging.ts";

test("schema and Worker surfaces reject each other's mutation commands before any remote calls", async () => {
  await expect(deployRunnerRehearsal(["--apply","a".repeat(64),crypto.randomUUID()])).rejects.toThrow("arguments");
  await expect(deployRunnerRehearsal(["--update","a".repeat(64)],true)).rejects.toThrow("schema_arguments");
  await expect(deployRunnerRehearsal(["--apply","a".repeat(64)],true)).rejects.toThrow("schema_arguments");
});

test("the dedicated SQL only advances v80 with the known closed rehearsal pair and preserves their payloads", async () => {
  const db = new SqliteControlD1Database();
  try {
    const plan = await runnerSchemaPlan();
    const read = async (sql: string) => (await db.prepare(sql).all<Record<string,unknown>>()).results!;
    await ensureD1OpenTofuLedgerSchema(db, { throughMigrationVersion:80 });
    await expect(plan.inspect(read,80)).rejects.toThrow("fixture");
    const records = [
      {id:"next_runner_customer_v1",status:"succeeded",run_json:"{}"},
      {id:"next_runner_operator_v1",status:"failed",run_json:"{}"},
    ];
    const query = async (sql:string) => sql.endsWith("from runs order by id") ? records : read(sql);
    const before = await plan.inspect(query,80);
    db.exec("create table _takosumi_control_schema_maintenance (id integer)");
    await expect(plan.inspect(query,80)).rejects.toThrow("managed_database");
    db.exec("drop table _takosumi_control_schema_maintenance");
    db.exec("create table runner_request_observations(id integer)");
    await expect(plan.inspect(query,80)).rejects.toThrow("shape");
    db.exec("drop table runner_request_observations");
    db.exec(plan.sql);
    await verifyD1OpenTofuLedgerSchemaPredeployed(db);
    expect(await plan.inspect(query,81)).toBe(before);
    await expect(plan.inspect(query,80)).rejects.toThrow("history");
    expect(() => db.exec(plan.sql)).toThrow();
    records[0]!.run_json = '{"changed":true}';
    expect(await plan.inspect(query,81)).not.toBe(before);
    db.exec("update schema_migrations set checksum='invalid' where version=80");
    await expect(plan.inspect(query,81)).rejects.toThrow("history");
  } finally { db.close(); }
});

test("only the pinned dedicated topology surface admits owner registration",async()=>{
  const args=["--register","a".repeat(64),crypto.randomUUID()];
  await expect(deployRunnerRehearsal(args)).rejects.toThrow("arguments");
  await expect(deployRunnerRehearsal(args,true)).rejects.toThrow("schema_arguments");
  await expect(deployRunnerRehearsal(["--update",args[1]!],false,true)).rejects.toThrow("owner_arguments");
  await expect(deployRunnerRehearsal(args.slice(0,2),false,true)).rejects.toThrow("owner_arguments");
  await expect(deployRunnerRehearsal(args,false,true)).rejects.toThrow("bundle_changed");
});
