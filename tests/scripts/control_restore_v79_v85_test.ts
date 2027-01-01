import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { buildControlD1SchemaPlan } from "../../deploy/platform/control_d1_schema.ts";
import { runControlD1SchemaProductionV79V85Cli } from "../../deploy/platform/control_d1_schema_cli.ts";
import { CloudflareControlD1RestDatabase } from "../../deploy/platform/control_d1_schema_rest.ts";
import type { D1Database } from "../../core/adapters/storage/d1.ts";
import { ensureD1OpenTofuLedgerSchema } from "../../worker/src/d1_opentofu_store.ts";
import { runControlRestoreCli } from "../../scripts/check-control-restore.ts";
import { FakeD1Account } from "../helpers/fake_d1_rest.ts";
import { isolatedD1Runtime } from "../helpers/deploy-control/d1_runtime.ts";
import { workerdD1Database, workerdD1Module } from "../helpers/deploy-control/workerd_d1.ts";

// The procedure in docs/operations/control-d1-restore-v79-v85.md, step by step.
const ACCOUNT = "a".repeat(32);
const LIVE = "11111111-2222-4333-8444-555555555555";
const REFERENCE = "66666666-7777-4888-8999-aaaaaaaaaaaa";
const now = "2026-12-31T00:00:00.000Z";
const COMMIT = "a".repeat(40);

const database = (account: FakeD1Account, id: string) => new CloudflareControlD1RestDatabase({
  accountId: ACCOUNT, databaseId: id, apiToken: "synthetic", fetch: account.fetch, wait: async () => {},
});

async function seed(db: D1Database): Promise<void> {
  await ensureD1OpenTofuLedgerSchema(db, { throughMigrationVersion: 79 });
  const insert = async (table: string, row: Record<string, string | number | null>) => {
    const names = Object.keys(row);
    await db.prepare(`insert into ${table}(${names.join(",")}) values(${names.map(() => "?").join(",")})`)
      .bind(...Object.values(row)).run();
  };
  await insert("workspaces", { id: "ws_1", handle: "one", created_at: now, updated_at: now, personal_bootstrap_owner_id: "account_1",
    record_json: JSON.stringify({ id: "ws_1", handle: "one", type: "personal", ownerUserId: "account_1", displayName: "line one\nline two 雪 'quoted'" }) });
  await insert("workspace_members", { id: "member_1", workspace_id: "ws_1", account_id: "account_1", status: "active", created_at: now, updated_at: now,
    record_json: JSON.stringify({ id: "member_1", workspaceId: "ws_1", accountId: "account_1", status: "active", roles: ["owner"] }) });
  await insert("connections", { id: "conn_1", space_id: "ws_1", provider: "github", status: "verified", created_at: now, updated_at: now,
    connection_json: JSON.stringify({ id: "conn_1", status: "verified", scope: "workspace", workspaceId: "ws_1" }) });
  await insert("runs", { id: "run_1", space_id: "ws_1", type: "apply", status: "succeeded", run_json: "{}", created_at: now });
}

async function schema(account: FakeD1Account, args: readonly string[], commit = COMMIT) {
  const output: string[] = [];
  const code = await runControlD1SchemaProductionV79V85Cli([...args, "--environment", "production"], {}, (value) => output.push(value), {
    sourceCommit: commit, now: () => now, maintenanceDrainMilliseconds: 0,
    inspectSourceCheckout: async () => ({ head: commit, clean: true }),
    createRemoteDatabase: async () => ({ database: database(account, LIVE), configurationDigest: `sha256:${"b".repeat(64)}`, databaseId: LIVE }),
  });
  return { code, ...JSON.parse(output.at(-1)!) };
}
async function check(account: FakeD1Account, mode: "capture" | "verify", digest?: string) {
  const output: string[] = [];
  const env = Object.fromEntries(Object.entries({
    CF_ACCOUNT_ID: ACCOUNT, CF_API_TOKEN: "synthetic", REFERENCE_DB_UUID: REFERENCE, REFERENCE_DB_NAME: "reference",
    CANDIDATE_DB_UUID: LIVE, CANDIDATE_DB_NAME: "live", REFERENCE_DIGEST: digest,
  }).map(([name, value]) => [`TAKOSUMI_CONTROL_RESTORE_${name}`, value]));
  const code = await runControlRestoreCli({ args: [mode], env, fetch: account.fetch,
    io: { out: (line) => output.push(line), err: (line) => output.push(line) } });
  return { code, output: output.at(-1)! };
}
const content = (db: Database) => (db.query("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '_cf_%' order by name").all() as { name: string }[])
  .map(({ name }) => [name, db.query(`select * from "${name}" order by 1`).all()]);

test("v79 to v85: a partial head resumes, and the restored bookmark returns to a verified v79 that can be applied again", async () => {
  const account = new FakeD1Account();
  account.create(LIVE, "live");
  await seed(database(account, LIVE));
  const before = content(account.db(LIVE));
  const manifest = (await buildControlD1SchemaPlan({ throughMigrationVersion: 85 })).manifestDigest;
  const apply = ["apply", "--confirm-manifest", manifest, "--retain-maintenance-fence"];

  expect(await schema(account, ["preflight"])).toMatchObject({ status: "ready", applyMode: "new" });
  const bookmark = account.bookmark(LIVE);
  // The reference stands for the imported export; the next test covers the file itself.
  account.create(REFERENCE, "reference").close();
  account.restore(REFERENCE, bookmark);
  const captured = await check(account, "capture");
  expect(captured.code, captured.output).toBe(0);
  const digest = JSON.parse(captured.output).digest as string;
  expect(await check(account, "verify", digest)).toMatchObject({ code: 0 });

  // Interrupted after v82 committed.
  let failed = false;
  account.fault = (request) => {
    const head = account.db(LIVE).query("select max(version) as head from schema_migrations").get() as { head: number };
    if (failed || head.head !== 82 || !["query", "ingest"].includes(request.action) || !/insert[^;]*schema_migrations/iu.test(request.sql)) return undefined;
    failed = true;
    return "unavailable";
  };
  expect(await schema(account, apply)).toMatchObject({ code: 1, status: "unknown",
    observed: { latestMigrationVersion: 82, maintenance: "active" } });
  account.fault = () => undefined;
  const partial = account.bookmark(LIVE);

  // Same commit, manifest and database: resume.
  expect(await schema(account, ["preflight"])).toMatchObject({ status: "ready", applyMode: "resume", pendingMigrationVersions: [83, 84, 85] });
  expect(await schema(account, apply)).toMatchObject({ code: 0, status: "ready" });

  // Another commit cannot resume that fence and needs the restore.
  account.restore(LIVE, partial);
  const other = "c".repeat(40);
  expect(await schema(account, ["preflight"], other)).toMatchObject({ status: "blocked", issues: ["production_v79_v85_fence_mismatch"] });
  expect(await schema(account, apply, other)).toMatchObject({ code: 1, status: "failed", failureCode: "production_v79_v85_fence_mismatch" });
  const mismatch = await check(account, "verify", digest);
  expect(mismatch.code).toBe(1);
  expect(JSON.parse(mismatch.output)).toMatchObject({ reason: "authority_mismatch", differences: [{ category: "schema_migrations", missing: 0, extra: 3, changed: 0 }] });

  account.restore(LIVE, bookmark);
  expect(await check(account, "verify", digest)).toMatchObject({ code: 0 });
  expect(content(account.db(LIVE))).toEqual(before);
  expect(await schema(account, ["preflight"], other)).toMatchObject({ status: "ready", applyMode: "new", maintenance: { status: "absent" } });
  expect(await schema(account, apply, other)).toMatchObject({ code: 0, status: "ready" });
  expect(await schema(account, ["release", "--confirm-manifest", manifest], other)).toMatchObject({ code: 0, status: "released" });
  // Released at v85: only forward repair is left.
  expect(await schema(account, ["preflight"], other)).toMatchObject({ status: "blocked" });
});

test("a local D1 export carries a v79 database except a NUL byte and a mixed newline", async () => {
  const runtime = await isolatedD1Runtime({
    compatibilityDate: "2026-07-17",
    modules: [workerdD1Module("control-restore-export.mjs", ["CONTROL"])],
    d1Databases: { CONTROL: "control-restore-export" },
  });
  try {
    const live = workerdD1Database(runtime, "CONTROL");
    await seed(live);
    const dump = async () => (await live.prepare("PRAGMA miniflare_d1_export(?,?,?);").bind(0, 0).raw<string>())[0]!.join("\n");
    const imported = (sql: string) => {
      const db = new Database(":memory:");
      db.exec(sql);
      return db;
    };
    const tables = content(imported(await dump()));
    expect(tables.length).toBeGreaterThan(40);
    for (const [name, rows] of tables) {
      expect((await live.prepare(`select * from "${name}" order by 1`).all()).results, String(name)).toEqual(rows as never);
    }

    // The detection queries are the ones the runbook tells the operator to run.
    const runbook = readFileSync(new URL("../../docs/operations/control-d1-restore-v79-v85.md", import.meta.url), "utf8");
    const generator = /```sql\n(select[\s\S]*?)```/u.exec(runbook)![1]!;
    const findings = async () => {
      const queries = (await live.prepare(generator).all<{ query: string }>()).results!;
      const found = [];
      for (const { query } of queries) {
        const row = (await live.prepare(query).first<{ name: string; nul: number; mixed: number; large: number }>())!;
        if (row.nul || row.mixed || row.large) found.push(row);
      }
      return found;
    };
    expect(await findings()).toEqual([]);

    const set = (value: Uint8Array) => live.prepare("update runs set run_json = cast(x'" + Buffer.from(value).toString("hex") + "' as text)").run();
    await set(Buffer.from('{"a":"real\nand \\n escaped"}'));
    expect(await findings()).toEqual([{ name: "runs", nul: 0, mixed: 1, large: 0 }]);
    expect((imported(await dump()).query("select run_json from runs").get() as { run_json: string }).run_json)
      .toBe('{"a":"real\nand \n escaped"}');

    await set(Buffer.from('{"a":"b\0c"}'));
    expect(await findings()).toEqual([{ name: "runs", nul: 1, mixed: 0, large: 0 }]);
    const nul = await dump();
    expect(nul).toContain("b\0c");
    const statement = nul.split("\n").find((line) => line.startsWith('INSERT INTO "runs"'))!;
    await expect(live.prepare(statement).run()).rejects.toThrow("unrecognized token");
  } finally {
    await runtime.dispose();
  }
});
