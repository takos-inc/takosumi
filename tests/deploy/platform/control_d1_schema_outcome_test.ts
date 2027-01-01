import { expect, test } from "bun:test";
import { buildControlD1SchemaPlan } from "../../../deploy/platform/control_d1_schema.ts";
import { runControlD1SchemaCli, runControlD1SchemaProductionV79V85Cli } from "../../../deploy/platform/control_d1_schema_cli.ts";
import { CloudflareControlD1RestDatabase } from "../../../deploy/platform/control_d1_schema_rest.ts";
import { ensureD1OpenTofuLedgerSchema } from "../../../worker/src/d1_opentofu_store.ts";
import { type D1Fault, FakeD1Account, type FakeD1Request } from "../../helpers/fake_d1_rest.ts";

const source = "a".repeat(40);
const id = "synthetic-production79to85";
const now = "2026-12-31T00:00:00.000Z";

function open(account: FakeD1Account) {
  let clock = 0;
  return new CloudflareControlD1RestDatabase({
    accountId: "account_123", databaseId: id, apiToken: "secret-token", fetch: account.fetch,
    requestTimeoutMilliseconds: 50, importPollIntervalMilliseconds: 1_000,
    clock: () => clock, wait: async (milliseconds) => { clock += milliseconds; },
  });
}
async function baseline(version = 79) {
  const account = new FakeD1Account();
  account.create(id, "control");
  await ensureD1OpenTofuLedgerSchema(open(account), { throughMigrationVersion: version });
  return account;
}
async function cli(account: FakeD1Account, ...args: string[]) {
  const output: string[] = [];
  const code = await runControlD1SchemaProductionV79V85Cli([...args, "--environment", "production"], {}, (value) => output.push(value), {
    sourceCommit: source, now: () => now, maintenanceDrainMilliseconds: 0,
    inspectSourceCheckout: async () => ({ head: source, clean: true }),
    createRemoteDatabase: async () => ({ database: open(account), configurationDigest: `sha256:${"b".repeat(64)}`, databaseId: id }),
  });
  return { code, transcript: JSON.parse(output.at(-1)!) };
}
const apply = async (account: FakeD1Account) => {
  const plan = await buildControlD1SchemaPlan({ throughMigrationVersion: 85 });
  return cli(account, "apply", "--confirm-manifest", plan.manifestDigest, "--retain-maintenance-fence");
};
const head = (account: FakeD1Account) =>
  (account.db(id).query("select max(version) as head from schema_migrations").get() as { head: number }).head;
/** Applies one fault to the first matching request. */
function once(fault: D1Fault, match: (request: FakeD1Request) => boolean) {
  let done = false;
  return (request: FakeD1Request) => {
    if (done || !match(request)) return undefined;
    done = true;
    return fault;
  };
}

test("a write without an answer is an unknown outcome; a refused write and a read are not", async () => {
  for (const [sql, fault, unknown] of [
    ["insert into t values (1)", "hang", "cloudflare_d1_request_failed"],
    ["insert into t values (1)", "lost", "cloudflare_d1_request_failed"],
    ["insert into t values (1)", "unavailable", "cloudflare_d1_response_invalid"],
    ["insert into t values (1)", "refused", undefined],
    ["insert into missing values (1)", undefined, undefined],
    ["select * from t", "hang", undefined],
  ] as const) {
    const account = new FakeD1Account();
    account.create(id, "control").exec("create table t (x)");
    account.fault = () => fault;
    const database = open(account);
    await expect(database.prepare(sql).run()).rejects.toThrow(/^cloudflare_d1_/u);
    expect(database.unknownWriteOutcome, `${sql} ${fault}`).toBe(unknown);
  }
});

test("an import is unknown only from its ingest on, and its polling is bounded", async () => {
  const cases: [string, D1Fault, string | undefined, boolean][] = [
    ["init", "hang", undefined, false],
    ["upload", "hang", undefined, false],
    ["ingest", "refused", undefined, false],
    ["ingest", "hang", "cloudflare_d1_import_request_failed", false],
    ["ingest", "lost", "cloudflare_d1_import_request_failed", true],
    ["poll", "refused", "cloudflare_d1_import_failed", true],
  ];
  const trigger = "create trigger stop before insert on t begin select raise(abort, 'stop'); end";
  const run = async (prepare: (account: FakeD1Account) => void) => {
    const account = new FakeD1Account();
    account.create(id, "control").exec("create table t (x)");
    prepare(account);
    const database = open(account);
    const error = await database.batch([database.prepare(trigger)]).then(() => undefined, (caught: unknown) => caught as Error);
    const applied = account.db(id).query("select count(*) as n from sqlite_master where type = 'trigger'").get() as { n: number };
    return { error: error?.message, unknown: database.unknownWriteOutcome, applied: applied.n === 1,
      polls: account.requests.filter((request) => request.action === "poll").length };
  };
  for (const [action, fault, unknown, applied] of cases) {
    const result = await run((account) => { account.pendingPolls = 2; account.fault = (request) => request.action === action ? fault : undefined; });
    expect(result, `${action} ${fault}`).toMatchObject({ unknown, applied });
    expect(result.error).toBeDefined();
  }
  // Lost poll answers are asked again.
  expect(await run((account) => {
    account.pendingPolls = 2;
    account.fault = once("unavailable", (request) => request.action === "poll");
  })).toEqual({ error: undefined, unknown: undefined, applied: true, polls: 3 });
  // A definite SQL error is a failure.
  expect(await run((account) => account.db(id).exec("drop table t"))).toMatchObject({
    error: "cloudflare_d1_import_failed", unknown: undefined, applied: false });
  // An import that runs longer than we wait, and one that ended unobserved.
  expect(await run((account) => { account.pendingPolls = 100_000; })).toMatchObject({
    error: "cloudflare_d1_import_timeout", unknown: "cloudflare_d1_import_timeout", applied: true, polls: 300 });
  expect(await run((account) => {
    account.pendingPolls = 2;
    account.fault = (request) => { if (request.action === "poll") account.forgetImport(); return undefined; };
  })).toMatchObject({ error: "cloudflare_d1_import_outcome_lost", unknown: "cloudflare_d1_import_outcome_lost" });
});

test("apply reports a lost fence answer as unknown with the observed state, and the same apply resumes", async () => {
  const account = await baseline();
  account.fault = once("lost", (request) => request.action === "ingest");
  const { code, transcript } = await apply(account);
  expect(code).toBe(1);
  expect(transcript).toMatchObject({ status: "unknown", failureCode: "write_outcome_unknown",
    stoppedAt: "maintenance_fence_acquire_failed", unknownWrite: "cloudflare_d1_import_request_failed",
    observed: { latestMigrationVersion: 79, maintenance: "active" } });
  expect(JSON.stringify(transcript)).not.toContain("secret-token");
  expect(await cli(account, "preflight")).toMatchObject({ code: 0, transcript: { status: "ready", applyMode: "resume" } });
  expect(await apply(account)).toMatchObject({ code: 0, transcript: { status: "ready", maintenanceStatus: "retained" } });
  expect(head(account)).toBe(85);
});

test("apply reports a lost migration answer as unknown and resumes from the committed head", async () => {
  const account = await baseline();
  account.fault = once("lost", (request) => ["query", "ingest"].includes(request.action) &&
    /insert[^;]*schema_migrations/iu.test(request.sql) && head(account) === 81);
  const { transcript } = await apply(account);
  expect(transcript).toMatchObject({ status: "unknown", observed: { maintenance: "active", latestMigrationVersion: 82 } });
  expect(head(account)).toBe(82);
  expect(await apply(account)).toMatchObject({ code: 0 });
  expect(head(account)).toBe(85);
});

test("a refused write stays a failure", async () => {
  const account = await baseline();
  account.fault = (request) => request.action === "ingest" ? "refused" : undefined;
  expect((await apply(account)).transcript).toMatchObject({ status: "failed", failureCode: "maintenance_fence_acquire_failed" });
});

test("preflight reads the head, the fence and the active Runs and writes nothing", async () => {
  const account = await baseline();
  const reads = async () => {
    account.requests.length = 0;
    const result = await cli(account, "preflight");
    expect(account.requests.every((request) => request.action === "query" && /^\s*(?:select|pragma)/iu.test(request.sql))).toBe(true);
    return result;
  };
  expect(await reads()).toMatchObject({ code: 0, transcript: { mode: "preflight", status: "ready", issues: [],
    latestMigrationVersion: 79, applyMode: "new", pendingMigrationVersions: [80, 81, 82, 83, 84, 85],
    maintenance: { status: "absent" }, activeRuns: { active: 0, retainedLeases: 0, byStatus: {} } } });
  const run = account.db(id).query("insert into runs(id,space_id,type,status,lease_token,run_json,created_at) values(?,'ws','apply',?,?,'{}',?)");
  run.run("run_1", "running", "lease-must-not-print", now);
  run.run("run_2", "queued", null, now);
  run.run("run_3", "succeeded", "lease-must-not-print", now);
  run.run("run_4", "waiting_approval", null, now);
  account.db(id).exec("delete from schema_migrations where version = 10");
  const blocked = await reads();
  expect(blocked).toMatchObject({ code: 1, transcript: { status: "blocked", applyMode: null,
    issues: ["maintenance_runs_active", "production_v79_v85_ledger_mismatch"],
    activeRuns: { active: 3, retainedLeases: 2, byStatus: { queued: 1, running: 1, succeeded: 1 } } } });
  expect(JSON.stringify(blocked.transcript)).not.toContain("lease-must-not-print");
  account.fault = () => "unavailable";
  expect((await cli(account, "preflight")).transcript).toMatchObject({ status: "failed" });
});

test("preflight exists only on the v79 to v85 lane", async () => {
  const output: string[] = [];
  expect(await runControlD1SchemaCli(["preflight", "--environment", "staging"], {}, (value) => output.push(value), {
    sourceCommit: source, createRemoteDatabase: async () => { throw new Error("must_not_open"); } })).toBe(1);
  expect(JSON.parse(output[0]!).failureCode).toBe("arguments_invalid");
});
