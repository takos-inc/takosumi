/** Writes the files that create the disposable side of a production rehearsal. Offline. */
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { applyD1AccountsMigrationBatch, loadD1AccountsMigrationCatalog } from "../../accounts/service/src/d1-migrations.ts";
import type { D1Database } from "../../core/adapters/storage/d1.ts";
import { AUTH_PRODUCTION_WORKER } from "../../deploy/accounts-cloudflare/src/auth-target.ts";
import { SqliteControlD1Database } from "../../deploy/platform/control_d1_schema.ts";
import { ensureD1OpenTofuLedgerSchema } from "../../worker/src/d1_opentofu_store.ts";
import { AUTH_PRODUCTION_SECRETS, validateAuthProductionConfig } from "../auth-production-release.ts";
import { WEB_PRODUCTION_SECRETS } from "../web-production-release.ts";
import { platformTargetForEnvironment, platformWorkerCodeWithoutMigrations } from "../platform-worker-release.ts";
import { REHEARSAL_IMAGE_DIGEST, type RehearsalNames, RehearsalRefusal, rehearsalWebConfig, rehearsalWorkers } from "./production-rehearsal.ts";
import { MAINTENANCE_WORKER } from "./production-worker-provider.ts";

const ROOT = resolve(import.meta.dir, "../..");
const COMPATIBILITY = { compatibility_date: "2026-04-01", compatibility_flags: ["nodejs_compat"], workers_dev: false, preview_urls: false };
type Json = Record<string, any>;

/** Same file with its databases, buckets, rate limits and runner image replaced. */
export function rehearsalSourceConfig(source: string, names: RehearsalNames): string {
  let section = "";
  let binding = "";
  let limits = 0;
  const databases: Record<string, readonly [string, string]> = {
    TAKOSUMI_ACCOUNTS_DB: [names.accountsDatabaseId, `${names.prefix}-accounts`],
    TAKOSUMI_CONTROL_DB: [names.controlDatabaseId, `${names.prefix}-control`],
  };
  return source.split(/^(?=\[)/mu).map((block) => {
    section = /^\[+([^\]]+)\]/u.exec(block)?.[1] ?? "";
    binding = /^binding\s*=\s*"([^"]+)"/mu.exec(block)?.[1] ?? "";
    const set = (key: string, value: string) => {
      block = block.replace(new RegExp(`^${key}\\s*=.*$`, "mu"), () => `${key} = ${JSON.stringify(value)}`);
    };
    if (section === "d1_databases") {
      const [id, name] = databases[binding] ?? refuse(`database_not_listed:${binding}`);
      set("database_id", id);
      set("database_name", name);
    } else if (section === "r2_buckets") {
      set("bucket_name", `${names.prefix}-${binding.toLowerCase().replaceAll("_", "-")}`);
    } else if (section === "ratelimits") {
      set("namespace_id", String(990000 + limits++));
    } else if (section === "vars") {
      block = block.replace(/^(TAKOSUMI_TAKOFORM_RUNNER_IMAGE\s*=\s*"[^"@]+@)sha256:[a-f0-9]{64}"/mu, `$1${REHEARSAL_IMAGE_DIGEST}"`);
    }
    return block;
  }).join("");
}
const refuse = (code: string): never => {
  throw new RehearsalRefusal(code);
};

const literal = (value: unknown): string =>
  value === null ? "NULL" : typeof value === "number" ? String(value) : `'${String(value).replaceAll("'", "''")}'`;

async function dump(database: D1Database): Promise<string> {
  const rows = async (sql: string) => (await database.prepare(sql).all<Json>()).results ?? [];
  const objects = await rows("select type, name, sql from sqlite_master where sql is not null and name not like 'sqlite_%' order by rowid");
  const tables = objects.filter((entry) => entry.type === "table");
  const lines = ["PRAGMA defer_foreign_keys=TRUE;", ...tables.map((entry) => `${entry.sql};`)];
  for (const { name } of tables) {
    for (const row of await rows(`select * from "${name}"`)) {
      lines.push(`INSERT INTO "${name}" (${Object.keys(row).map((key) => `"${key}"`).join(",")}) VALUES(${Object.values(row).map(literal).join(",")});`);
    }
  }
  return `${[...lines, ...objects.filter((entry) => entry.type !== "table").map((entry) => `${entry.sql};`)].join("\n")}\n`;
}

export async function rehearsalSchemaSql(): Promise<{ accounts: string; control: string }> {
  const accounts = new SqliteControlD1Database();
  for (const migration of (await loadD1AccountsMigrationCatalog()).migrations.filter((entry) => entry.version <= 5)) {
    await applyD1AccountsMigrationBatch(accounts, migration, Date.now());
  }
  const control = new SqliteControlD1Database();
  await ensureD1OpenTofuLedgerSchema(control, { throughMigrationVersion: 79 });
  return { accounts: await dump(accounts), control: await dump(control) };
}

const UNAVAILABLE = `() => new Response("rehearsal", { status: 503, headers: { "cache-control": "no-store" } })`;

export async function prepareRehearsal(names: RehearsalNames, authSource: string, webSource: string, directory: string): Promise<readonly string[]> {
  if (!isAbsolute(directory) || !relative(ROOT, directory).startsWith("..")) return refuse("directory_must_be_outside_the_repository");
  const workers = rehearsalWorkers(names);
  const worker = (name: string) => workers.get(name)!;
  validateAuthProductionConfig(authSource);
  const auth = rehearsalSourceConfig(authSource, names);
  const web = rehearsalSourceConfig(webSource, names);
  rehearsalWebConfig(platformWorkerCodeWithoutMigrations(web), names);
  const authConfig = Bun.TOML.parse(auth) as Json;
  const webConfig = Bun.TOML.parse(web) as Json;
  const schema = await rehearsalSchemaSql();

  const secret = () => randomBytes(48).toString("base64url");
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const shared = secret();
  const secrets = (list: readonly string[]) => Object.fromEntries(list.map((name) => [name, name.endsWith("_HOSTED_PROD_CLIENT_SECRET") ? shared : secret()]));
  const authSecrets = { ...secrets(AUTH_PRODUCTION_SECRETS),
    TAKOSUMI_ACCOUNTS_ES256_PRIVATE_JWK: JSON.stringify({ ...await crypto.subtle.exportKey("jwk", key.privateKey), kid: "rehearsal", alg: "ES256" }) };
  const classes = (webConfig.durable_objects.bindings as Json[]).map((entry) => String(entry.class_name));
  const upstreams = String(authConfig.vars.TAKOSUMI_ACCOUNTS_UPSTREAM_PROVIDERS).replace(/replace-with-[a-z0-9-]+/u, "rehearsal-google-client");

  const files: Record<string, unknown> = {
    "auth.toml": auth,
    "web.toml": web,
    "accounts-v5.sql": schema.accounts,
    "control-v79.sql": schema.control,
    "maintenance/worker.mjs": `export default { fetch: ${UNAVAILABLE} };\n`,
    "maintenance/wrangler.json": { name: worker(MAINTENANCE_WORKER), main: "worker.mjs", ...COMPATIBILITY,
      routes: [names.authHostname, names.webHostname, ...names.otherHostnames].map((pattern) => ({ pattern, custom_domain: true })) },
    "compute/worker.mjs": `export default { fetch: ${UNAVAILABLE} };\n`,
    "compute/wrangler.json": { name: worker("takoserver-compute"), main: "worker.mjs", ...COMPATIBILITY },
    "control/worker.mjs": `import { WorkerEntrypoint } from "cloudflare:workers";
const unavailable = ${UNAVAILABLE};
export class TakosumiExecutionHost extends WorkerEntrypoint { fetch() { return unavailable(); } }
export class ComputeFundedHost extends WorkerEntrypoint { fetch() { return unavailable(); } }
export class TakosumiWebBilling extends WorkerEntrypoint { fetch() { return unavailable(); } webBilling() { throw new Error("rehearsal"); } }
export default { fetch: unavailable };
`,
    "control/wrangler.json": { name: worker("takoserver-control"), main: "worker.mjs", ...COMPATIBILITY,
      services: [{ binding: "COMPUTE_CONTAINER", service: worker("takoserver-compute") }],
      vars: { DEPLOY_ENVIRONMENT: "production", WORKER_SURFACE: "takoserver-control", COMPUTE_RUNNER_DIGEST: REHEARSAL_IMAGE_DIGEST,
        COMPUTE_IMAGE_DIGEST: REHEARSAL_IMAGE_DIGEST, COMPUTE_INSTANCE: "basic", COMPUTE_ENABLE_INTERNET: "true" } },
    "auth-seed/worker.mjs": `export default { fetch: ${UNAVAILABLE} };\n`,
    "auth-seed/wrangler.json": { name: worker(AUTH_PRODUCTION_WORKER), main: "worker.mjs", ...COMPATIBILITY,
      version_metadata: authConfig.version_metadata, d1_databases: authConfig.d1_databases,
      vars: { ...authConfig.vars, TAKOSUMI_ACCOUNTS_UPSTREAM_PROVIDERS: upstreams } },
    "auth-seed/secrets.json": authSecrets,
    "web-seed/assets/index.html": "<!doctype html><title>rehearsal</title>\n",
    "web-seed/worker.mjs": `import { DurableObject } from "cloudflare:workers";
${classes.map((name) => `export class ${name} extends DurableObject {}`).join("\n")}
export default { fetch: ${UNAVAILABLE} };
`,
    "web-seed/wrangler.json": { name: worker(platformTargetForEnvironment("production").workerName), main: "worker.mjs", ...COMPATIBILITY,
      assets: { ...webConfig.assets, directory: "./assets" }, version_metadata: webConfig.version_metadata,
      d1_databases: webConfig.d1_databases, r2_buckets: webConfig.r2_buckets, durable_objects: webConfig.durable_objects,
      // One step with the final tag: a new Worker has no older classes to delete.
      migrations: [{ tag: webConfig.migrations.at(-1).tag, new_sqlite_classes: classes }], vars: webConfig.vars },
    "web-seed/secrets.json": secrets(WEB_PRODUCTION_SECRETS),
  };
  mkdirSync(directory, { mode: 0o700 });
  for (const [path, value] of Object.entries(files)) {
    const target = join(directory, path);
    mkdirSync(resolve(target, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(target, typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  }
  return [...Object.keys(files), ...(webConfig.r2_buckets as Json[] ?? []).map((entry) => `bucket: ${entry.bucket_name}`)];
}
