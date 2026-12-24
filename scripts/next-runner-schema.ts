import { createHash } from "node:crypto";
import { buildControlD1SchemaPlan, SqliteControlD1Database } from "../deploy/platform/control_d1_schema.ts";
import { ensureD1OpenTofuLedgerSchema } from "../core/adapters/storage/control-d1/store.ts";

function check(value: unknown, reason: string): asserts value {
  if (!value) throw new Error("next_runner_schema_" + reason);
}
const table = "runner_request_observations";
const ledger = "select version,name,checksum from schema_migrations order by version";
const shape = "select sql from sqlite_master where name='runner_request_observations'";
const runs = "select id,status,run_json from runs order by id";
const guards = "select name from sqlite_master where name='_takosumi_control_schema_maintenance' or (type='trigger' and tbl_name='schema_migrations')";
type Row = Record<string,unknown>;
type Read = (query: string) => Promise<Row[]>;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export async function runnerSchemaPlan() {
  const plan = await buildControlD1SchemaPlan({ throughMigrationVersion: 81 });
  const last = plan.migrations.at(-1)!;
  check(last.version === 81 && last.name === "d1_runner_request_observations" &&
    /^sha256:[a-f0-9]{64}$/.test(last.checksum), "catalog");
  const local = new SqliteControlD1Database();
  let ddl: string;
  try {
    await ensureD1OpenTofuLedgerSchema(local, { throughMigrationVersion: 81 });
    ddl = (await local.prepare(shape).first<{sql:string}>())!.sql;
    check(ddl.startsWith("CREATE TABLE " + table + " (") && !ddl.includes(";"), "ddl");
  } finally { local.close(); }
  // An existing table or ledger row must abort the file import, never be silently accepted.
  const sql = ddl + ";\ninsert into schema_migrations(version,name,checksum,applied_at) values " +
    `(81,'${last.name}','${last.checksum}',strftime('%Y-%m-%dT%H:%M:%fZ','now'));\n`;
  async function inspect(read: Read, head: 80 | 81) {
    const entries = await read(ledger);
    const expected = plan.migrations.filter(m => m.version <= head);
    check(entries.length === expected.length && expected.every((m,i) => {
      const row = entries[i]!;
      return m.version === row.version && m.name === row.name && m.checksum === row.checksum;
    }), "history");
    check((await read(guards)).length === 0, "managed_database");
    const definitions = await read(shape);
    check(head === 80 ? definitions.length === 0 : definitions.length === 1 && definitions[0]!.sql === ddl, "shape");
    const records = await read(runs);
    check(records.length === 2 && records[0]!.id === "next_runner_customer_v1" &&
      records[0]!.status === "succeeded" && records[1]!.id === "next_runner_operator_v1" &&
      records[1]!.status === "failed" && records.every(r => typeof r.run_json === "string"), "fixture");
    return digest(JSON.stringify(records.map(r => [r.id,r.status,r.run_json])));
  }
  return { sql, sha256: digest(sql), inspect };
}
