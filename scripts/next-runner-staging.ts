import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

const surface = "takosumi-runner-next-staging";
const hosted = "takosumi-hosted-next-staging";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const root = resolve(import.meta.dir, "..");
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error("next_runner_" + reason);
}

const ownerClass = "RehearsalRunOwner";
const ownerConfig = {
  durable_objects: { bindings: [{ name: "RUN_OWNER", class_name: ownerClass }] },
  migrations: [{ tag: "next-owner-v1", new_sqlite_classes: [ownerClass] }],
};

export async function deployRunnerRehearsal(args: string[], schema = false, registerOwner = false) {
  const [mode, expected, workerVersion] = args;
  if (registerOwner) {
    check(!schema && ((args.length === 1 && mode === "--dry-run") ||
      (args.length === 3 && mode === "--register" && /^[a-f0-9]{64}$/.test(expected) && uuid.test(workerVersion))), "owner_arguments");
  } else if (schema) {
    check((args.length === 1 && mode === "--dry-run") ||
      (args.length === 3 && mode === "--apply" && /^[a-f0-9]{64}$/.test(expected) && uuid.test(workerVersion)), "schema_arguments");
  } else {
    check((args.length === 1 && mode === "--dry-run") ||
      (args.length === 2 && (mode === "--create" || mode === "--update") && /^[a-f0-9]{64}$/.test(expected)), "arguments");
  }
  const build = await Bun.build({ entrypoints: [resolve(root, "deploy/platform/next-runner-ledger.ts")],
    target: "browser", minify: true, external: ["cloudflare:workers"] });
  check(build.success && build.outputs.length === 1, "build");
  const bytes = new Uint8Array(await build.outputs[0]!.arrayBuffer());
  const bundleSha256 = createHash("sha256").update(bytes).digest("hex");
  const summary = { surface, environment: "rehearsal", bundleSha256 };
  const migration = schema ? await (await import("./next-runner-schema.ts")).runnerSchemaPlan() : null;
  if (registerOwner && mode === "--dry-run") return console.log(JSON.stringify({
    ...summary, surface:"takosumi-runner-next-owner", ...ownerConfig, targetTouched:false,
  }));
  if (migration && mode === "--dry-run") return console.log(JSON.stringify({
    ...summary, surface: "takosumi-runner-next-schema", sql: migration.sql, sha256: migration.sha256, targetTouched: false,
  }));
  if (mode === "--dry-run") return console.log(JSON.stringify({ ...summary, targetTouched: false }));
  check((migration?.sha256 ?? bundleSha256) === expected, "bundle_changed");
  const directory = mkdtempSync(resolve(tmpdir(), "runner-stage-"));
  const env: NodeJS.ProcessEnv = { CI: "true", WRANGLER_SEND_METRICS: "false" };
  for (const key of ["HOME", "PATH", "TMPDIR", "XDG_CONFIG_HOME", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  function cli(...argv: string[]) {
    return spawnSync(resolve(root, "node_modules/.bin/wrangler"), argv, { cwd: directory, env,
      encoding: "utf8", timeout: 120_000, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 4 * 1024 * 1024 });
  }
  function read(...argv: string[]) {
    const result = cli(...argv, "--json");
    check(result.status === 0, "read_" + argv[0]);
    try { return JSON.parse(result.stdout); } catch { throw new Error("next_runner_invalid_readback"); }
  }
  function active(name: string) {
    const versions = read("deployments", "status", "--name", name).versions;
    check(versions?.length === 1 && versions[0].percentage === 100 && uuid.test(versions[0].version_id), "split");
    const id = versions[0].version_id;
    const version = read("versions", "view", id, "--name", name);
    check(version.id === id && Array.isArray(version.resources?.bindings), "version");
    return { id, bindings: version.resources.bindings as Record<string, string>[] };
  }
  function database() {
    const rows = read("d1", "list") as {name:string; uuid:string}[];
    check(Array.isArray(rows), "database_list");
    const matches = rows.filter((row) => row.name === surface);
    check(matches.length <= 1 && (!matches.length || uuid.test(matches[0]!.uuid)), "ambiguous_database");
    return matches[0]?.uuid;
  }
  function checkBinding(version: ReturnType<typeof active>, id: string) {
    const owner=version.bindings.find(b=>b.name==="RUN_OWNER");
    if(owner)check(owner.type==="durable_object_namespace" && owner.class_name===ownerClass &&
      !owner.script_name && !!owner.namespace_id, "owner_binding");
    check(version.bindings.length === (owner ? 3 : 2) && version.bindings.some((b) => b.name === "TAKOSUMI_CONTROL_DB" &&
      b.type === "d1" && b.id === id) && version.bindings.some((b) => b.name === "TAKOSUMI_BILLING_REQUIRED" &&
      b.type === "plain_text" && b.text === "1"), "bindings");
    return owner?.namespace_id;
  }
  try {
    const preview=active(hosted);
    if(registerOwner)check(preview.bindings.some(b=>b.name==="TAKOSUMI_RUNNER_EXECUTIONS" &&
      b.type==="service" && b.service===surface && b.entrypoint==="RunnerLedger"),"owner_caller");
    let priorNamespace:string|undefined;
    check(preview.bindings.some((b) => b.type === "service" && b.name === "TAKOSERVER_NEXT_SERVICE" &&
      b.service === "takoserver-next-staging"), "wrong_account");
    let databaseId = database();
    if (mode === "--create") {
      const previous = cli("deployments", "status", "--name", surface, "--json");
      check(!databaseId && previous.status === 1 && /code:\s*10007/.test(previous.stderr + previous.stdout), "not_empty");
      check(cli("d1", "create", surface, "--location", "apac", "--no-update-config").status === 0, "database_creation_unknown");
      databaseId = database();
    } else {
      check(databaseId, "database_missing");
      const previous=active(surface);
      priorNamespace=checkBinding(previous,databaseId);
      if(registerOwner)check(!priorNamespace && previous.id===workerVersion,"owner_predecessor");
    }
    check(databaseId, "database_unverified");
    if (migration) {
      const binding = "TAKOSUMI_CONTROL_DB";
      writeFileSync(resolve(directory, "wrangler.json"), JSON.stringify({ name: surface, compatibility_date: "2026-07-01",
        d1_databases: [{ binding, database_name: surface, database_id: databaseId }] }), { flag: "wx", mode: 0o600 });
      const query = async (sql: string) => {
        const rows = read("d1", "execute", binding, "--remote", "--command", sql);
        check(rows.length === 1 && rows[0].success && Array.isArray(rows[0].results), "schema_read");
        return rows[0].results;
      };
      const before = await migration.inspect(query, 80);
      const serving = active(surface);
      checkBinding(serving, databaseId);
      check(serving.id === workerVersion, "schema_worker_changed");
      writeFileSync(resolve(directory, "migration.sql"), migration.sql, {flag:"wx", mode:0o600});
      console.log(JSON.stringify({ surface: "takosumi-runner-next-schema", phase:"import_attempt", sha256:migration.sha256 }));
      const result = cli("d1","execute",binding,"--remote","--file","migration.sql","--yes","--json");
      check(result.status === 0, "schema_import_unknown");
      check(await migration.inspect(query, 81) === before, "schema_records_changed");
      check(active(surface).id === workerVersion, "schema_worker_changed");
      return console.log(JSON.stringify({ surface:"takosumi-runner-next-schema", head:81, recordsUnchanged:true }));
    }
    if(registerOwner){
      const {runnerSchemaPlan}=await import("./next-runner-schema.ts");
      await (await runnerSchemaPlan()).inspect(async sql=>{
        const rows=read("d1","execute",surface,"--remote","--command",sql);
        check(rows.length===1 && rows[0].success && Array.isArray(rows[0].results),"owner_schema_read");
        return rows[0].results;
      },81);
      const predecessor=active(surface);
      check(predecessor.id===workerVersion && !checkBinding(predecessor,databaseId),"owner_changed");
    }
    const config = { ...(priorNamespace || registerOwner ? ownerConfig : {}), name: surface, main: "ledger.mjs", workers_dev: false, preview_urls: false,
      compatibility_date: "2026-07-01", compatibility_flags: ["nodejs_compat"],
      vars: { TAKOSUMI_BILLING_REQUIRED: "1" },
      d1_databases: [{ binding: "TAKOSUMI_CONTROL_DB", database_name: surface, database_id: databaseId }] };
    writeFileSync(resolve(directory, "ledger.mjs"), bytes, { flag: "wx", mode: 0o600 });
    writeFileSync(resolve(directory, "wrangler.json"), JSON.stringify(config), { flag: "wx", mode: 0o600 });
    const upload = cli("deploy", "--config", "wrangler.json", "--no-bundle", "--strict");
    const uploaded = upload.stdout?.match(/Current Version ID:\s*([a-f0-9-]+)/)?.[1];
    check(upload.status === 0 && uploaded && uuid.test(uploaded), "upload_unconfirmed");
    const current = active(surface);
    check(current.id === uploaded, "serving_version");
    const namespace=checkBinding(current,databaseId);
    check(registerOwner ? !!namespace : namespace===priorNamespace,"owner_unconfirmed");
    console.log(JSON.stringify({ ...summary, targetTouched: true, version: current.id, dedicatedD1: true }));
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
