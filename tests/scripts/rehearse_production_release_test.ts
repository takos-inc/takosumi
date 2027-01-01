import { afterAll, expect, spyOn, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProductionRehearsal, type RehearsalDependencies } from "../../scripts/rehearse-production-release.ts";
import { parseRehearsalNames, rehearsalCommand, rehearsalModule, rehearsalProvider, rehearsalWebConfig, type RehearsalNames } from "../../scripts/lib/production-rehearsal.ts";
import { prepareRehearsal, rehearsalSchemaSql, rehearsalSourceConfig } from "../../scripts/lib/production-rehearsal-setup.ts";
import { type ProductionProvider, type ProductionRequest } from "../../scripts/lib/production-worker-provider.ts";
import { hasCorePlatformDiscovery, platformWorkerCodeWithoutMigrations } from "../../scripts/platform-worker-release.ts";
import { buildAuthStagingWorker, AUTH_STAGING_WORKER_ENTRY } from "../../scripts/lib/auth-staging-worker-build.ts";
import { verifyD1OpenTofuLedgerSchemaPredeployed } from "../../worker/src/d1_opentofu_store.ts";
import { ensureAccountsD1WorkerSchema } from "../../deploy/accounts-cloudflare/src/d1-schema-gate.ts";
import { SqliteControlD1Database } from "../../deploy/platform/control_d1_schema.ts";
import { FakeAuthCloudflare, NEW as AUTH_NEW, OLD as AUTH_OLD, validConfig } from "../helpers/fake_auth_cloudflare.ts";
import { CONFIG, CONTROL_DB, FakeWebCloudflare, NEW, OLD, ZONE } from "../helpers/fake_web_cloudflare.ts";
import { isolatedD1Runtime } from "../helpers/deploy-control/d1_runtime.ts";

type Json = Record<string, any>;
const AUTH_DATABASES = ["33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444"] as const;
const WEB_DATABASES = ["66666666-6666-4666-8666-666666666666", CONTROL_DB] as const;
const LIVE_DATABASES = ["99999999-1111-4999-8999-999999999999", "99999999-2222-4999-8999-999999999999"];
const namesFor = ([accountsDatabaseId, controlDatabaseId]: readonly [string, string]): RehearsalNames => ({
  prefix: "rehearsal-t1", authHostname: "rehearsal-auth.example.test", webHostname: "rehearsal-app.example.test",
  otherHostnames: ["rehearsal-store.example.test"], accountsDatabaseId, controlDatabaseId, refusedDatabaseIds: LIVE_DATABASES,
});
const directory = mkdtempSync(join(tmpdir(), "takosumi-rehearsal-test-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

const PAIRS: readonly (readonly [string, string])[] = [
  ["takosumi-auth", "rehearsal-t1-auth"], ["takos-maintenance", "rehearsal-t1-maintenance"],
  ["takoserver-control", "rehearsal-t1-control"], ["takoserver-compute", "rehearsal-t1-compute"], ["takosumi", "rehearsal-t1-web"],
  ["auth.takos.jp", "rehearsal-auth.example.test"], ["app.takosumi.com", "rehearsal-app.example.test"], ["store.takosumi.com", "rehearsal-store.example.test"],
];
/** Exact values only, as the provider would hold them. */
const rename = (value: any, from: 0 | 1): any => {
  if (typeof value === "string") return PAIRS.find((pair) => pair[from] === value)?.[1 - from as 0 | 1] ?? value;
  if (Array.isArray(value)) return value.map((entry) => rename(entry, from));
  return typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).map(([key, entry]) =>
    [key, ["plain_text", "secret_text"].includes(value.type) && key === "text" ? entry : rename(entry, from)])) : value;
};

/** An account that holds the disposable resources next to the real ones. */
class Account {
  readonly sent: { method: string; path: string; body: any }[] = [];
  readonly fetched: string[] = [];
  databaseName = (id: string) => `rehearsal-t1-${id.slice(0, 4)}`;
  constructor(readonly fake: { runtime: { request: ProductionRequest; publicGet: (path: string) => Promise<Response>; controlSchemaHead: (databases: any) => Promise<number> } }) {}

  readonly provider: ProductionProvider = {
    ci: false,
    controlSchemaHead: (databases) => this.fake.runtime.controlSchemaHead(databases),
    fetch: Object.assign(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      this.fetched.push(url.href);
      expect(["rehearsal-auth.example.test", "rehearsal-app.example.test"]).toContain(url.host);
      return await this.fake.runtime.publicGet(`${url.pathname}${url.search}`);
    }, { preconnect: fetch.preconnect }),
    request: async (method, path, body) => {
      this.sent.push({ method, path, body });
      const database = /^\/d1\/database\/(.+)$/u.exec(path)?.[1];
      if (database) return { uuid: database, name: this.databaseName(database) };
      const worker = /^\/workers\/(?:scripts|workers)\/([a-z0-9-]+)\//u.exec(path)?.[1];
      const mapped = worker ? path.replace(worker, rename(worker, 1)) : path;
      const value = rename(await this.fake.runtime.request(method, mapped, rename(body, 1)), 0);
      if (path === "/workers/domains") return [...value, ...["auth.takos.jp", "app.takosumi.com", "other.takosumi.com"].map((hostname) => ({
        hostname, zone_id: "e".repeat(32), service: "takos-maintenance", enabled: true, previews_enabled: false }))];
      if (path === "/workers/scripts") return [...value, { id: "takosumi", etag: String(this.sent.length) }, { id: "takosumi-auth", etag: "x" }];
      if (path === `/zones/${ZONE}/workers/routes`) return [...value, { id: "r", pattern: "app.takosumi.com/*", script: "takosumi" }];
      return value;
    },
  };
}

const SOURCE = { commit: "c".repeat(40), clean: true, merged: true };
async function run(account: Account, names: RehearsalNames, argv: readonly string[], extra: Partial<RehearsalDependencies> = {}) {
  const path = join(directory, `names-${names.accountsDatabaseId}.json`);
  writeFileSync(path, JSON.stringify(names));
  const out = spyOn(process.stdout, "write").mockImplementation(() => true);
  const err = spyOn(process.stderr, "write").mockImplementation(() => true);
  try {
    const code = await runProductionRehearsal(["--names", path, ...argv], {
      provider: () => account.provider, command: async () => { throw new Error("no command expected"); },
      wait: async () => {}, source: async () => SOURCE, ...extra,
    });
    const text = out.mock.calls.map(([value]) => String(value)).join("");
    return { code, value: text ? JSON.parse(text) as Json : {}, error: err.mock.calls.map(([value]) => String(value)).join("") };
  } finally {
    out.mockRestore();
    err.mockRestore();
  }
}
/** Nothing that selects a resource may carry a production name. Variables and module bytes are data. */
function assertOnlyDisposableTargets(account: Account): void {
  const live = /(?<![\w-])(?:takosumi(?:-auth)?|takos-maintenance|takoserver-(?:control|compute))(?![\w-])|auth\.takos\.jp|(?:app|store|other)\.takosumi\.com/u;
  for (const { method, path, body } of account.sent) {
    expect(path).not.toMatch(live);
    const targets = JSON.parse(JSON.stringify(body ?? null));
    if (path.endsWith("-auth/versions") && method === "POST") {
      targets.bindings = targets.bindings.filter((entry: Json) => entry.type !== "plain_text");
      delete targets.modules;
    }
    expect(JSON.stringify(targets)).not.toMatch(live);
    for (const id of LIVE_DATABASES) expect(`${path}${JSON.stringify(body ?? null)}`).not.toContain(id);
  }
}

test("Auth apply, open, close and rollback run the production command on disposable names only", async () => {
  const names = namesFor(AUTH_DATABASES);
  const fake = new FakeAuthCloudflare();
  const account = new Account(fake);
  const config = join(directory, "auth.toml");
  writeFileSync(config, validConfig());
  const apply = ["auth", "apply", "--config", config, "--predecessor", AUTH_OLD];
  const plan = await run(account, names, apply);
  expect(plan.code, plan.error).toBe(0);
  expect(account.sent.every(({ method }) => method === "GET")).toBe(true);
  const applied = await run(account, names, [...apply, "--confirm", plan.value.confirmation]);
  expect(applied, applied.error).toMatchObject({ code: 0, value: { version: AUTH_NEW, mutation: true } });
  const open = ["auth", "open", "--version", AUTH_NEW];
  const opened = await run(account, names, [...open, "--confirm", (await run(account, names, open)).value.confirmation]);
  expect(opened, opened.error).toMatchObject({ code: 0, value: { route: "open" } });
  expect(fake.owner()).toBe("takosumi-auth");
  const closed = await run(account, names, ["auth", "close", "--confirm", (await run(account, names, ["auth", "close"])).value.confirmation]);
  expect(closed, closed.error).toMatchObject({ code: 0, value: { route: "closed" } });
  expect(fake.owner()).toBe("takos-maintenance");
  const back = ["auth", "rollback", "--version", AUTH_OLD, "--predecessor", AUTH_NEW];
  const rolled = await run(account, names, [...back, "--confirm", (await run(account, names, back)).value.confirmation]);
  expect(rolled, rolled.error).toMatchObject({ code: 0, value: { mutation: true } });
  expect(fake.deployments[0]).toBe(AUTH_OLD);
  // The move carried the other maintenance hostname along and no production one.
  const moves = account.sent.filter(({ path }) => path.endsWith("/domains/records"));
  expect(moves.flatMap(({ body }) => body.origins.map((entry: Json) => entry.hostname)).sort()).toEqual(
    ["rehearsal-auth.example.test", "rehearsal-app.example.test", "rehearsal-auth.example.test", "rehearsal-store.example.test"].sort());
  assertOnlyDisposableTargets(account);
}, 60_000);

test("Web apply, activate, open and close upload only the renamed config", async () => {
  const names = namesFor(WEB_DATABASES);
  const fake = new FakeWebCloudflare();
  const account = new Account(fake);
  const root = join(directory, "root");
  mkdirSync(join(root, "docs/node_modules/.bin"), { recursive: true });
  writeFileSync(join(root, "docs/node_modules/.bin/vitepress"), "#!/bin/sh\n");
  chmodSync(join(root, "docs/node_modules/.bin/vitepress"), 0o755);
  let uploaded: { config: Json; module: string } | undefined;
  const command: RehearsalDependencies["command"] = async (argv) => {
    if (argv.join(" ") === "bun run build") {
      mkdirSync(join(root, "dashboard/dist"), { recursive: true });
      writeFileSync(join(root, "dashboard/dist/index.html"), "dashboard");
    } else if (argv.includes("--dry-run")) {
      writeFileSync(join(argv[argv.indexOf("--outdir") + 1]!, "index.js"), "var main = { fetch() {} };\nexport {\n  main as default\n};\n");
    } else if (argv[1] === "versions") {
      const source = readFileSync(argv[argv.indexOf("--config") + 1]!, "utf8");
      uploaded = { config: Bun.TOML.parse(source) as Json, module: readFileSync(argv[3]!, "utf8") };
      const back = source.replace(/^(name|service|pattern) = "([^"]+)"$/gmu, (_, key, value) => `${key} = "${rename(value, 1)}"`);
      const pack = await fake.runtime.package("");
      const id = await pack.upload(back, argv[argv.indexOf("--tag") + 1]!, argv[argv.indexOf("--message") + 1]!);
      return { exitCode: 0, stdout: `Worker Version ID: ${id}\n`, stderr: "" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  // The stand-in for Compute uses the image digest that prepare writes.
  const source = rehearsalSourceConfig(CONFIG, names);
  const image = /sha256:0{64}/u.exec(source)![0];
  fake.set("33333333-3333-4333-8333-333333333333", "COMPUTE_RUNNER_DIGEST", { text: image });
  fake.set("33333333-3333-4333-8333-333333333333", "COMPUTE_IMAGE_DIGEST", { text: image });
  const old = fake.versions.get(OLD)!.resources.bindings as Json[];
  for (const entry of old) {
    if (entry.type === "r2_bucket") entry.bucket_name = "rehearsal-t1-r2-state";
    if (entry.type === "ratelimit") entry.namespace_id = String(entry.name).includes("GLOBAL") ? "990000" : "990001";
  }
  const config = join(directory, "web.toml");
  writeFileSync(config, source);
  const apply = ["web", "apply", "--config", config, "--predecessor", OLD];
  const plan = await run(account, names, apply, { command, root });
  expect(plan, plan.error).toMatchObject({ code: 0, value: { openCheck: "ready" } });
  const applied = await run(account, names, [...apply, "--confirm", plan.value.confirmation], { command, root });
  expect(applied, applied.error).toMatchObject({ code: 0, value: { version: NEW, mutation: true } });
  expect(uploaded!.config).toMatchObject({ name: "rehearsal-t1-web", routes: [{ pattern: "rehearsal-app.example.test" }] });
  expect(uploaded!.config.services.map((entry: Json) => entry.service)).toEqual(
    ["rehearsal-t1-auth", "rehearsal-t1-auth", "rehearsal-t1-control", "rehearsal-t1-control"]);
  expect(uploaded!.module).toContain("__rehearsalDefault as default");
  const open = ["web", "open", "--version", NEW];
  const opened = await run(account, names, [...open, "--confirm", (await run(account, names, open)).value.confirmation]);
  expect(opened, opened.error).toMatchObject({ code: 0, value: { route: "open" } });
  const closed = await run(account, names, ["web", "close", "--confirm", (await run(account, names, ["web", "close"])).value.confirmation]);
  expect(closed, closed.error).toMatchObject({ code: 0, value: { route: "closed" } });
  assertOnlyDisposableTargets(account);
}, 60_000);

test("the names file accepts no production name, database or hostname", () => {
  const good = namesFor(AUTH_DATABASES);
  const parse = (change: Json) => () => parseRehearsalNames(JSON.stringify({ ...good, ...change }));
  expect(parse({})()).toEqual(good);
  for (const hostname of ["auth.takos.jp", "app.takosumi.com", "store.takosumi.com", "takos.jp", "rehearsal-a.jp", "x.rehearsal-a.test", "*.example.test", "rehearsal-a.example.test/x"]) {
    expect(parse({ authHostname: hostname })).toThrow("rehearsal_hostname_invalid");
    expect(parse({ otherHostnames: [hostname] })).toThrow("rehearsal_hostname_invalid");
  }
  for (const prefix of ["takosumi", "rehearsal-", "rehearsal-a/b", ""]) expect(parse({ prefix })).toThrow("rehearsal_prefix_invalid");
  expect(parse({ controlDatabaseId: LIVE_DATABASES[1] })).toThrow("rehearsal_production_database_id");
  expect(parse({ refusedDatabaseIds: [] })).toThrow("rehearsal_database_id_invalid");
  expect(parse({ workers: { takosumi: "takosumi" } })).toThrow("rehearsal_names_invalid");
  expect(parse({ webHostname: good.authHostname })).toThrow("rehearsal_hostname_repeated");
});

test("the request boundary refuses everything it does not list, before the network", async () => {
  const names = namesFor(AUTH_DATABASES);
  const account = new Account(new FakeAuthCloudflare());
  const provider = rehearsalProvider(account.provider, names);
  const origin = (hostname: string) => [{ hostname, zone_id: ZONE }];
  const upload = (bindings: Json[]) => ({ bindings, modules: [] });
  const changeset = "/workers/scripts/takosumi-auth/domains/changeset?replace_state=true";
  const refused: readonly [Parameters<ProductionRequest>[0], string, unknown, string][] = [
    ["GET", "/workers/scripts/takosumi-staging/deployments", undefined, "request_not_listed"],
    ["GET", "/workers/scripts/rehearsal-t1-auth/deployments", undefined, "request_not_listed"],
    ["GET", "/d1/database/x/query", undefined, "request_not_listed"],
    ["GET", "/workers/scripts/takosumi-auth/secrets", undefined, "request_not_listed"],
    ["GET", "/workers/scripts/takosumi-auth/../takosumi/deployments", undefined, "request_not_listed"],
    ["PUT", "/workers/scripts/takosumi-auth/subdomain", {}, "request_not_listed"],
    ["PUT", "/workers/scripts/takoserver-control/schedules", [], "request_not_listed"],
    ["PUT", "/workers/scripts/takos-maintenance/schedules", [], "request_not_listed"],
    ["POST", "/workers/scripts/takoserver-control/deployments", {}, "request_not_listed"],
    ["DELETE", `/workers/workers/takosumi-auth/versions/${AUTH_OLD}`, undefined, "request_not_listed"],
    ["GET", `/zones/${"e".repeat(32)}/workers/routes`, undefined, "zone_not_listed"],
    ["POST", changeset, origin("other.takosumi.com"), "hostname_not_listed"],
    ["POST", changeset, origin("rehearsal-unlisted.example.test"), "hostname_not_listed"],
    ["PUT", "/workers/scripts/takosumi-auth/domains/records", { origins: origin("store.takosumi.com") }, "hostname_not_listed"],
  ];
  for (const [method, path, body, code] of refused) {
    await expect(provider.request(method, path, body), `${method} ${path}`).rejects.toThrow(`rehearsal_${code}`);
  }
  await expect(provider.fetch("https://store.takosumi.com/")).rejects.toThrow("rehearsal_hostname_not_listed");
  await expect(provider.fetch("http://auth.takos.jp/")).rejects.toThrow("rehearsal_hostname_not_listed");
  await expect(provider.controlSchemaHead({ TAKOSUMI_CONTROL_DB: LIVE_DATABASES[1]! })).rejects.toThrow("rehearsal_database_not_listed");
  expect(account.sent).toEqual([]);
  expect(account.fetched).toEqual([]);

  const versions = "/workers/workers/takosumi-auth/versions";
  await expect(provider.request("POST", versions, upload([{ name: "DB", type: "d1", id: LIVE_DATABASES[0] }]))).rejects.toThrow("rehearsal_database_not_listed");
  await expect(provider.request("POST", versions, upload([{ name: "X", type: "service", service: "takosumi" }]))).rejects.toThrow("rehearsal_binding_not_listed");
  // A listed id whose database does not carry the prefix is somebody's real database.
  account.databaseName = () => "takosumi-control-prod";
  const fresh = rehearsalProvider(account.provider, names);
  await expect(fresh.request("POST", versions, upload([]))).rejects.toThrow("rehearsal_database_name_not_disposable");
  await expect(fresh.controlSchemaHead({ TAKOSUMI_CONTROL_DB: names.controlDatabaseId })).rejects.toThrow("rehearsal_database_name_not_disposable");
  expect(account.sent.every(({ method }) => method === "GET")).toBe(true);
});

test("a disposable Worker that holds an unlisted hostname, or a real Worker on a listed one, stops the run", async () => {
  const names = namesFor(AUTH_DATABASES);
  const domains = (rows: Json[]) => rehearsalProvider({ ...new Account(new FakeAuthCloudflare()).provider, request: async () => rows }, names)
    .request("GET", "/workers/domains");
  await expect(domains([{ hostname: "app.takosumi.com", zone_id: ZONE, service: "rehearsal-t1-maintenance" }])).rejects.toThrow("rehearsal_hostname_not_listed");
  await expect(domains([{ hostname: names.authHostname, zone_id: ZONE, service: "takos-maintenance" }])).rejects.toThrow("rehearsal_production_worker_found");
  const routes = async (pattern: string, script: string) => {
    const provider = rehearsalProvider({ ...new Account(new FakeAuthCloudflare()).provider, request: async (_method, path) =>
      path === "/workers/domains" ? [{ hostname: names.authHostname, zone_id: ZONE, service: "rehearsal-t1-maintenance" }] : [{ pattern, script }] }, names);
    await provider.request("GET", "/workers/domains");
    return await provider.request("GET", `/zones/${ZONE}/workers/routes`);
  };
  // A wildcard route that would take the disposable hostnames stays visible as one on the production hostnames.
  expect(await routes("*.example.test/*", "other")).toEqual([{ pattern: "auth.takos.jp/*", script: "other" }, { pattern: "app.takosumi.com/*", script: "other" }]);
  expect(await routes("auth.takos.jp/*", "takosumi-auth")).toEqual([]);
});

test("the Web upload refuses a config or command that reaches anything else", async () => {
  const names = namesFor(WEB_DATABASES);
  const good = platformWorkerCodeWithoutMigrations(rehearsalSourceConfig(CONFIG, names));
  expect(Bun.TOML.parse(rehearsalWebConfig(good, names))).toMatchObject({ name: "rehearsal-t1-web" });
  const refuses = (from: string, to: string, code: string) => {
    expect(good).toContain(from);
    expect(() => rehearsalWebConfig(good.replace(from, () => to), names), to).toThrow(`rehearsal_${code}`);
  };
  refuses('name = "takosumi"', 'name = "takosumi-staging"', "config_name_invalid");
  refuses('name = "takosumi"', "name = 'takosumi'", "config_name_invalid");
  refuses('service = "takoserver-control"', 'service = "takosumi-hosted"', "service_not_listed");
  refuses('service = "takoserver-control"', "service = 'takoserver-control'", "config_not_disposable");
  refuses('pattern = "app.takosumi.com"', 'pattern = "store.takosumi.com"', "hostname_not_listed");
  refuses(names.controlDatabaseId, LIVE_DATABASES[1]!, "config_not_disposable");
  refuses('bucket_name = "rehearsal-t1-r2-state"', 'bucket_name = "takosumi-state"', "config_not_disposable");
  refuses('namespace_id = "990000"', 'namespace_id = "101"', "config_not_disposable");
  refuses("[triggers]", '[[kv_namespaces]]\nbinding = "KV"\nid = "x"\n\n[triggers]', "config_section_not_listed:kv_namespaces");
  refuses('class_name = "OpenTofuRunOwnerObject"', 'class_name = "OpenTofuRunOwnerObject"\nscript_name = "takosumi"', "config_not_disposable");

  const ran: string[][] = [];
  const wrapped = rehearsalCommand(async (argv) => { ran.push([...argv]); return { exitCode: 0, stdout: "", stderr: "" }; },
    rehearsalProvider(new Account(new FakeWebCloudflare()).provider, names), names);
  await expect(wrapped(["/x/wrangler", "deploy", "--config", "/x"])).rejects.toThrow("rehearsal_upload_command_invalid");
  await expect(wrapped(["/x/wrangler", "secret", "put", "A"])).rejects.toThrow("rehearsal_upload_command_invalid");
  expect(ran).toEqual([]);
});

test("the production commands have no way into the rehearsal", () => {
  for (const file of ["scripts/web-production-release.ts", "scripts/auth-production-release.ts", "scripts/deploy.mjs", "scripts/lib/production-worker-provider.ts"]) {
    expect(readFileSync(join(import.meta.dir, "../..", file), "utf8")).not.toMatch(/production-rehearsal|rehearse-production/u);
  }
});

test("a missing merge stays an error without the rehearsal flag", async () => {
  const names = namesFor(AUTH_DATABASES);
  const config = join(directory, "auth-unmerged.toml");
  writeFileSync(config, validConfig());
  const source = async () => ({ ...SOURCE, merged: false });
  const apply = ["auth", "apply", "--config", config, "--predecessor", AUTH_OLD];
  const account = new Account(new FakeAuthCloudflare());
  const plan = await run(account, names, apply, { source });
  const confirmed = [...apply, "--confirm", plan.value.confirmation];
  expect((await run(account, names, confirmed, { source })).error).toContain("auth_production_source_not_on_main");
  const allowed = await run(account, names, ["--allow-unmerged-source", ...confirmed], { source });
  expect(allowed, allowed.error).toMatchObject({ code: 0 });
  expect(allowed.error).toContain("rehearsal uses unmerged commit");
  const dirty = await run(account, names, ["--allow-unmerged-source", ...apply], { source: async () => ({ ...SOURCE, clean: false }) });
  expect(dirty.error).toContain("auth_production_source_not_clean");
}, 60_000);

test("the schema lane gets only the disposable Control database", async () => {
  const names = namesFor(AUTH_DATABASES);
  const account = new Account(new FakeAuthCloudflare());
  const calls: [readonly string[], string | undefined][] = [];
  const schema: RehearsalDependencies["schema"] = async (argv, env) => { calls.push([argv, env!.TAKOSUMI_CONTROL_D1_PRODUCTION_DATABASE_ID]); return 0; };
  const before = process.env.TAKOSUMI_CONTROL_D1_PRODUCTION_DATABASE_ID;
  process.env.TAKOSUMI_CONTROL_D1_PRODUCTION_DATABASE_ID = LIVE_DATABASES[1];
  try {
    expect((await run(account, names, ["schema", "apply", "--confirm-manifest", "m"], { schema })).code).toBe(0);
    expect(calls).toEqual([[["apply", "--environment", "production", "--confirm-manifest", "m", "--retain-maintenance-fence"], names.controlDatabaseId]]);
    account.databaseName = () => "takosumi-control-prod";
    expect((await run(account, names, ["schema", "preflight"], { schema })).error).toContain("rehearsal_database_name_not_disposable");
    expect(calls).toHaveLength(1);
  } finally {
    if (before === undefined) delete process.env.TAKOSUMI_CONTROL_D1_PRODUCTION_DATABASE_ID;
    else process.env.TAKOSUMI_CONTROL_D1_PRODUCTION_DATABASE_ID = before;
  }
});

/** Requests arrive as they do from the edge, with the disposable hostname in the URL and the Host header. */
const FRONT = { name: "front", compatibilityDate: "2026-04-01", serviceBindings: { APP: "app" }, modules: [{ type: "ESModule" as const, path: "front.mjs",
  contents: `export default { fetch(request, env) {
    const url = new URL(request.headers.get("x-url"));
    return env.APP.fetch(new Request(url, { headers: { host: url.host }, redirect: "manual" }));
  } };` }] };
const STUB = { name: "stub", compatibilityDate: "2026-04-01", modules: [{ type: "ESModule" as const, path: "stub.mjs",
  contents: `import { WorkerEntrypoint } from "cloudflare:workers";
export class Stub extends WorkerEntrypoint {}
export default { fetch: () => new Response(null, { status: 503 }) };` }] };
const module = (path: string, contents: string) => [{ type: "ESModule" as const, path, contents }];
async function serve(app: Json, files: string) {
  const runtime = await isolatedD1Runtime({ workers: [FRONT, STUB, { name: "app", compatibilityDate: "2026-04-01",
    d1Databases: { TAKOSUMI_ACCOUNTS_DB: "accounts", TAKOSUMI_CONTROL_DB: "control" }, ...app } as any] }, "database-and-bucket");
  for (const [binding, file] of [["TAKOSUMI_ACCOUNTS_DB", "accounts-v5.sql"], ["TAKOSUMI_CONTROL_DB", "control-v79.sql"]] as const) {
    const database = await runtime.getD1Database(binding, "app");
    for (const statement of readFileSync(join(files, file), "utf8").split(/;\n(?=CREATE|INSERT|PRAGMA|$)/u).filter((value) => value.trim())) {
      await database.prepare(statement).run();
    }
  }
  return { dispose: () => runtime.dispose(),
    get: (host: string, path: string) => runtime.dispatchFetch("http://front/", { headers: { "x-url": `https://${host}${path}` }, redirect: "manual" }) };
}
const readJson = (directory: string, path: string) => JSON.parse(readFileSync(join(directory, path), "utf8")) as Json;

test("prepare writes databases, Workers and private secrets, and the built Auth Worker accepts them", async () => {
  const names = namesFor(AUTH_DATABASES);
  const target = join(directory, "prepared");
  const written = await prepareRehearsal(names, validConfig(), CONFIG, target);
  expect(written).toContain("bucket: rehearsal-t1-r2-state");
  await expect(prepareRehearsal(names, validConfig(), CONFIG, join(import.meta.dir, "prepared"))).rejects.toThrow("outside_the_repository");
  expect(statSync(join(target, "auth-seed/secrets.json")).mode & 0o777).toBe(0o600);
  for (const seed of ["maintenance", "control", "compute", "auth-seed", "web-seed"]) {
    expect(readJson(target, `${seed}/wrangler.json`).name).toStartWith("rehearsal-t1-");
  }
  expect(readJson(target, "maintenance/wrangler.json").routes.map((entry: Json) => entry.pattern)).toEqual(
    [names.authHostname, names.webHostname, ...names.otherHostnames]);

  const load = (sql: string) => { const database = new SqliteControlD1Database(); database.exec(sql); return database; };
  const { accounts, control } = await rehearsalSchemaSql();
  expect((await ensureAccountsD1WorkerSchema(load(accounts))).headVersion).toBe(5);
  await verifyD1OpenTofuLedgerSchemaPredeployed(load(control));

  const build = await buildAuthStagingWorker(join(import.meta.dir, "../.."), AUTH_STAGING_WORKER_ENTRY);
  const served = await serve({ compatibilityFlags: ["nodejs_compat"], modules: module("auth.mjs", rehearsalModule(await build.outputs[0]!.text(), names)),
    bindings: { ...readJson(target, "auth-seed/wrangler.json").vars, ...readJson(target, "auth-seed/secrets.json"), TAKOSUMI_VERSION_METADATA: { id: AUTH_NEW } } }, target);
  try {
    for (const path of ["/healthz", "/readyz", "/.well-known/openid-configuration", "/oauth/jwks"]) {
      const response = await served.get(names.authHostname, path);
      expect(response.status, `${path} ${await response.clone().text()}`).toBe(200);
      expect(response.headers.get("x-takosumi-worker-version")).toBe(AUTH_NEW);
    }
    expect(await (await served.get(names.authHostname, "/.well-known/openid-configuration")).json()).toMatchObject({ issuer: "https://auth.takos.jp" });
    expect((await served.get("rehearsal-other.example.test", "/healthz")).status).toBe(404);
  } finally {
    await served.dispose();
  }
}, 120_000);

test("the built Web Worker answers the production readback on the disposable hostname", async () => {
  const names = namesFor(WEB_DATABASES);
  const target = join(directory, "prepared-web");
  await prepareRehearsal(names, validConfig(), CONFIG, target);
  const build = await Bun.build({ entrypoints: [join(import.meta.dir, "../../deploy/platform/entry-worker.ts")], target: "browser", format: "esm", minify: true, external: ["cloudflare:workers"] });
  const stub = { name: "stub", entrypoint: "Stub" };
  const limit = (namespace_id: string) => ({ namespace_id, simple: { limit: 20, period: 60 } });
  const served = await serve({ compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
    modules: module("web.mjs", rehearsalModule(await build.outputs[0]!.text(), names)), r2Buckets: { R2_STATE: "state" },
    durableObjects: { RUN_OWNER: { className: "OpenTofuRunOwnerObject", useSQLite: true } },
    ratelimits: { HOSTED_OIDC_LOGIN_GLOBAL_RATE_LIMITER: limit("1"), HOSTED_OIDC_LOGIN_IP_RATE_LIMITER: limit("2") },
    serviceBindings: { ASSETS: "stub", TAKOSUMI_CAPSULE_OWNER_SUBJECT: stub, TAKOSUMI_FEDERATED_ASSERTION_ISSUER: stub, TAKOSUMI_EXECUTION_HOST: stub, TAKOSUMI_WEB_BILLING: stub },
    bindings: { ...readJson(target, "web-seed/wrangler.json").vars, ...readJson(target, "web-seed/secrets.json"), TAKOSUMI_VERSION_METADATA: { id: NEW } } }, target);
  try {
    const discovery = await served.get(names.webHostname, "/.well-known/takosumi");
    expect(discovery.headers.get("x-takosumi-version-id")).toBe(NEW);
    expect(hasCorePlatformDiscovery(await discovery.json(), "https://app.takosumi.com")).toBe(true);
    const login = await served.get(names.webHostname, "/auth/oidc/login?return=%2F");
    expect(login.status).toBe(302);
    expect(login.headers.get("location")).toStartWith("https://auth.takos.jp/oauth/authorize?");
  } finally {
    await served.dispose();
  }
}, 120_000);
