import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  AUTH_PRODUCTION_HOST,
  AUTH_PRODUCTION_ISSUER,
  AUTH_PRODUCTION_WORKER,
  assertAuthTargetVariables,
} from "../deploy/accounts-cloudflare/src/auth-target.ts";
import {
  AUTH_STAGING_WORKER_ENTRY,
  assertAuthStagingWorkerOutput,
  buildAuthStagingWorker,
} from "./lib/auth-staging-worker-build.ts";

const ROOT = resolve(import.meta.dir, "..");
const FORBIDDEN_BINDING_SECTIONS = [
  "r2_buckets",
  "durable_objects",
  "kv_namespaces",
  "queues",
  "containers",
  "services",
  "assets",
] as const;

export const AUTH_PRODUCTION_RELEASE_SURFACE = {
  surface: "takosumi-auth",
  target: `cloudflare-worker:${AUTH_PRODUCTION_WORKER}`,
  lineage: "production-routine",
  triggers: ["authority"],
  requiresScripts: ["deploy"],
  requiresTools: ["bun"],
  requiresEnv: [],
  obligations: {
    provenance:
      "validates the declarative path-free production config (takosumi-private/auth/wrangler.production.toml) against the canonical OIDC client and target SSOT (auth-target.ts) and builds deploy/accounts-cloudflare/src/entry-worker.ts with the schema-bundle check",
    "independent-review":
      "production auth mutations require explicit operator review of the exact config, secret set, and OIDC client registration before any Wrangler upload outside this plan/validate command",
    "post-conditions":
      "verify GET https://auth.takos.jp/healthz, /readyz, /.well-known/openid-configuration, and /oauth/jwks serve the expected issuer and active version header",
    reversal:
      "restore the previous takosumi-auth Worker Version from provider history; D1 migrations remain forward-only",
    "failure-handling":
      "fails closed before any provider mutation on config drift, forbidden bindings (R2/DO/containers/services), embedded secrets/account_id/emails/paths, or build failure",
  },
} as const;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate the declarative production config for minimal-privilege invariants. */
export function validateAuthProductionConfig(source: string): Readonly<{
  worker: string;
  issuer: string;
  host: string;
  d1Bindings: readonly string[];
  configSha256: string;
}> {
  if (/^\s*account_id\s*=/mu.test(source)) {
    throw new Error("auth_production_config_forbids_account_id");
  }
  if (/^\s*main\s*=/mu.test(source)) {
    throw new Error("auth_production_config_forbids_main_path");
  }
  if (/[\w.+-]+@[\w-]+\.[\w.-]+/u.test(source)) {
    throw new Error("auth_production_config_forbids_email");
  }
  if (/\/(?:root|home|Users)\//u.test(source)) {
    throw new Error("auth_production_config_forbids_local_path");
  }
  const parsed = Bun.TOML.parse(source) as unknown;
  if (!record(parsed)) throw new Error("auth_production_config_invalid");
  if (parsed.name !== AUTH_PRODUCTION_WORKER) {
    throw new Error("auth_production_config_worker_mismatch");
  }
  if (parsed.workers_dev !== false || parsed.preview_urls !== false) {
    throw new Error("auth_production_config_must_disable_preview_urls");
  }
  for (const section of FORBIDDEN_BINDING_SECTIONS) {
    if (parsed[section] !== undefined) {
      throw new Error(`auth_production_config_forbids_${section}`);
    }
  }
  const routes = parsed.routes;
  if (
    !Array.isArray(routes) ||
    routes.length !== 1 ||
    !record(routes[0]) ||
    routes[0].pattern !== AUTH_PRODUCTION_HOST ||
    routes[0].custom_domain !== true
  ) {
    throw new Error("auth_production_config_route_invalid");
  }
  const d1 = parsed.d1_databases;
  if (!Array.isArray(d1)) throw new Error("auth_production_config_d1_invalid");
  const d1Bindings = d1.map((entry) => {
    if (!record(entry) || typeof entry.binding !== "string") {
      throw new Error("auth_production_config_d1_invalid");
    }
    return entry.binding;
  }).sort();
  if (JSON.stringify(d1Bindings) !== JSON.stringify(["TAKOSUMI_ACCOUNTS_DB", "TAKOSUMI_CONTROL_DB"])) {
    throw new Error("auth_production_config_d1_bindings_invalid");
  }
  const metadata = parsed.version_metadata;
  if (!record(metadata) || metadata.binding !== "TAKOSUMI_VERSION_METADATA") {
    throw new Error("auth_production_config_version_metadata_invalid");
  }
  const vars = parsed.vars;
  if (!record(vars)) throw new Error("auth_production_config_vars_invalid");
  for (const key of Object.keys(vars)) {
    if (/(?:SECRET|PRIVATE_JWK|TOKEN)$/u.test(key)) {
      throw new Error("auth_production_config_forbids_secret_var");
    }
  }
  assertAuthTargetVariables(vars);
  return {
    worker: AUTH_PRODUCTION_WORKER,
    issuer: AUTH_PRODUCTION_ISSUER,
    host: AUTH_PRODUCTION_HOST,
    d1Bindings,
    configSha256: `sha256:${createHash("sha256").update(source).digest("hex")}`,
  };
}

export async function runAuthProductionRelease(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command !== "validate" && command !== "plan") {
    process.stderr.write(
      "usage: bun run deploy -- takosumi-auth <validate|plan> --config <absolute-path>\n",
    );
    return 1;
  }
  const configIdx = rest.indexOf("--config");
  const configPath = configIdx >= 0 ? rest[configIdx + 1] : undefined;
  if (!configPath || !isAbsolute(configPath)) {
    process.stderr.write("takosumi-auth requires --config <absolute-path>\n");
    return 1;
  }
  const source = readFileSync(configPath, "utf8");
  const validated = validateAuthProductionConfig(source);
  if (command === "validate") {
    process.stdout.write(`${JSON.stringify({ ok: true, command, ...validated }, null, 2)}\n`);
    return 0;
  }
  const build = await buildAuthStagingWorker(ROOT, AUTH_STAGING_WORKER_ENTRY);
  assertAuthStagingWorkerOutput(build, "auth production build failed");
  const bytes = new Uint8Array(await build.outputs[0]!.arrayBuffer());
  const artifactSha256 = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const directory = mkdtempSync(join(tmpdir(), "takosumi-auth-plan-"));
  try {
    const outPath = join(directory, "auth.mjs");
    writeFileSync(outPath, bytes);
    const check = Bun.spawn(
      [process.execPath, join(ROOT, "scripts/assert-worker-schema-bundle.ts"), outPath],
      { cwd: ROOT, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    if ((await check.exited) !== 0) {
      throw new Error("auth production schema bundle check failed");
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  process.stdout.write(
    `${JSON.stringify({ ok: true, command, ...validated, artifactSha256, bytes: bytes.byteLength }, null, 2)}\n`,
  );
  return 0;
}
