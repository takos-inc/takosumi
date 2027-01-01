import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  AUTH_PRODUCTION_HOST,
  AUTH_PRODUCTION_ISSUER,
  AUTH_PRODUCTION_WORKER,
  AUTH_STAGING_COMPATIBILITY_DATE,
  AUTH_STAGING_RETRY_CRON,
  assertAuthTargetVariables,
} from "../deploy/accounts-cloudflare/src/auth-target.ts";
import { exactHandlerSurface } from "./auth-staging-release.ts";
import {
  AUTH_STAGING_WORKER_ENTRY,
  assertAuthStagingWorkerOutput,
  buildAuthStagingWorker,
} from "./lib/auth-staging-worker-build.ts";
import {
  deployProductionVersion,
  MAINTENANCE_WORKER,
  moveProductionHostname,
  parseProductionOptions,
  pollProductionRead,
  productionCronReport,
  productionHostOwner,
  productionSecretRefusal,
  PRODUCTION_CONTROL_SCHEMA_MAX,
  productionProvider,
  productionRecords,
  type ProductionProvider,
  type ProductionRecord,
  type ProductionRequest,
  ProductionSecretsChangedError,
  readProductionServingVersion,
  readProductionSource,
  VERSION_ID as UUID,
} from "./lib/production-worker-provider.ts";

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
  requiresEnv: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"],
  obligations: {
    provenance:
      "validates the path-free production config (takosumi-private/auth/wrangler.production.toml) against auth-target.ts and builds entry-worker.ts with the schema-bundle check; apply requires a clean checkout whose commit is on origin/main, CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID, and records the source commit and artifact digest in the Version",
    "independent-review":
      "review the plan printed without --confirm: exact predecessor, changed variable names, inherited secret names, D1 identities kept from the predecessor, schema heads and route state; the confirmation is the digest of that plan",
    "post-conditions":
      "the uploaded Version alone serves 100 percent with the exact bindings and entrypoints and an unchanged route; open additionally reads /healthz, /readyz, discovery and JWKS from that Version, close requires takos-maintenance on the hostname and no cron",
    reversal:
      "close returns auth.takos.jp to takos-maintenance from any checkout; rollback restores a recorded Version only while the route is closed and only if it can read the current Control schema; D1 migrations are forward-only",
    "failure-handling":
      "refuses before any mutation on config drift, a different predecessor, a partly opened route, a missing secret, an unexpected schema or an active maintenance fence; after a mutation it reports the exact identities and never retries",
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


const SCRIPT = `/workers/scripts/${AUTH_PRODUCTION_WORKER}`;
/** Versions without that record have only ever served production on v79. */
const UNRECORDED_CONTROL_SCHEMA_MAX = 79;
const SCHEMA_MAX_VAR = "TAKOSUMI_AUTH_CONTROL_SCHEMA_MAX";
/** Written by this command, never read from the config. */
const RECORD_VARS = ["TAKOSUMI_AUTH_ARTIFACT_DIGEST", SCHEMA_MAX_VAR, "TAKOSUMI_AUTH_SOURCE_COMMIT"];
export const AUTH_PRODUCTION_SECRETS = [
  "TAKOSUMI_ACCOUNTS_ES256_PRIVATE_JWK",
  "TAKOSUMI_ACCOUNTS_HOSTED_PROD_CLIENT_SECRET",
  "TAKOSUMI_ACCOUNTS_OIDC_PAIRWISE_SUBJECT_SECRET",
  "TAKOSUMI_ACCOUNTS_SUBJECT_SECRET",
  "TAKOSUMI_ACCOUNTS_UPSTREAM_GOOGLE_CLIENT_SECRET",
  "TAKOSUMI_ACCOUNT_SESSION_HASH_SALT",
  "TAKOSUMI_DEPLOY_CONTROL_TOKEN",
  "TAKOSUMI_SECRET_STORE_PASSPHRASE",
] as const;

type RouteState = "open" | "closed" | "partial";

export interface AuthProductionRuntime {
  readonly request: ProductionRequest;
  /** Read-only: Accounts v5, a complete Control ledger and no active fence. */
  readonly controlSchemaHead: (databases: Readonly<Record<string, string>>) => Promise<number>;
  readonly publicGet: (path: string) => Promise<Response>;
  readonly source: () => Promise<{ readonly commit: string; readonly clean: boolean; readonly merged: boolean }>;
  readonly build: () => Promise<Uint8Array>;
  readonly wait: (milliseconds: number) => Promise<void>;
  readonly ci: boolean;
}

export class AuthProductionIncompleteError extends Error {
  constructor(readonly recovery: Readonly<Record<string, unknown>>) {
    super("auth_production_incomplete_read_provider_state_no_retry");
  }
}

const fail = (code: string): never => {
  throw new Error(`auth_production_${code}`);
};
const digest = (value: string | Uint8Array): string =>
  `sha256:${createHash("sha256").update(value).digest("hex")}`;
const list = (value: unknown): ProductionRecord[] => productionRecords(value, fail);
const routeState = async (runtime: AuthProductionRuntime, wanted?: RouteState): Promise<RouteState> =>
  (await pollProductionRead(() => readRoute(runtime), runtime.wait, ({ state }) => wanted === undefined || state === wanted)).state;
const servingVersion = (runtime: AuthProductionRuntime): Promise<string> =>
  readProductionServingVersion(runtime.request, AUTH_PRODUCTION_WORKER, fail);

async function readVersion(runtime: AuthProductionRuntime, id: string) {
  const value = await runtime.request("GET", `${SCRIPT}/versions/${id}`);
  if (!record(value) || value.id !== id || !record(value.resources) || !record(value.resources.script)) {
    return fail("version_unreadable");
  }
  const bindings = list(value.resources.bindings);
  const names = bindings.map((entry) => String(entry.name));
  if (new Set(names).size !== names.length) return fail("version_unreadable");
  const of = (type: string, field: string): Record<string, string> =>
    Object.fromEntries(bindings.filter((entry) => entry.type === type)
      .map((entry) => [String(entry.name), String(entry[field])]));
  return {
    bindings,
    vars: of("plain_text", "text"),
    databases: of("d1", "id"),
    secrets: bindings.filter((entry) => entry.type === "secret_text").map((entry) => String(entry.name)).sort(),
    script: value.resources.script,
    runtime: value.resources.script_runtime,
  };
}

const readDomains = async (runtime: AuthProductionRuntime): Promise<ProductionRecord[]> =>
  list(await runtime.request("GET", "/workers/domains"));
const hostOwner = (domains: readonly ProductionRecord[]) =>
  productionHostOwner(domains, AUTH_PRODUCTION_HOST, AUTH_PRODUCTION_WORKER, fail);

async function readCrons(runtime: AuthProductionRuntime): Promise<string[]> {
  const value = await runtime.request("GET", `${SCRIPT}/schedules`);
  return record(value) ? list(value.schedules).map((entry) => String(entry.cron)) : fail("provider_response_invalid");
}

/** Hostname, zone routes, cron and workers.dev, in one closed description. */
async function readRoute(runtime: AuthProductionRuntime) {
  const domainList = await readDomains(runtime);
  const crons = await readCrons(runtime);
  const subdomain = await runtime.request("GET", `${SCRIPT}/subdomain`);
  const { service, zone } = hostOwner(domainList);
  const routes = list(await runtime.request("GET", `/zones/${zone}/workers/routes`));
  if (!record(subdomain) || subdomain.enabled !== false || subdomain.previews_enabled !== false ||
      routes.some((entry) => entry.script === AUTH_PRODUCTION_WORKER || String(entry.pattern).startsWith(AUTH_PRODUCTION_HOST)) ||
      domainList.some((entry) => entry.service === AUTH_PRODUCTION_WORKER && entry.hostname !== AUTH_PRODUCTION_HOST)) {
    return fail("unexpected_public_path");
  }
  const cronOn = crons.length === 1 && crons[0] === AUTH_STAGING_RETRY_CRON;
  if (!cronOn && crons.length !== 0) return fail("unexpected_cron");
  const served = service === AUTH_PRODUCTION_WORKER;
  const state: RouteState = served && cronOn ? "open" : !served && !cronOn ? "closed" : "partial";
  return { state, service, crons };
}

async function moveHostname(runtime: AuthProductionRuntime, target: string): Promise<void> {
  const domains = await readDomains(runtime);
  if (hostOwner(domains).service === target) return;
  await moveProductionHostname(runtime.request, { hostname: AUTH_PRODUCTION_HOST, target, domains }, fail);
}

async function verifyPublic(runtime: AuthProductionRuntime, version: string): Promise<void> {
  const check = async (): Promise<string | null> => {
    for (const path of ["/healthz", "/readyz", "/.well-known/openid-configuration", "/oauth/jwks"]) {
      const response = await runtime.publicGet(path);
      const text = await response.text();
      if (response.status !== 200 || response.headers.get("x-takosumi-worker-version") !== version) return path;
      const value: unknown = JSON.parse(text);
      if (!record(value) ||
          (path === "/readyz" && (value.ok !== true || value.accountsSchemaHead !== 5)) ||
          (path === "/.well-known/openid-configuration" &&
            (value.issuer !== AUTH_PRODUCTION_ISSUER || value.jwks_uri !== `${AUTH_PRODUCTION_ISSUER}/oauth/jwks`)) ||
          (path === "/oauth/jwks" && (!Array.isArray(value.keys) || value.keys.length === 0 ||
            value.keys.some((key) => !record(key) || key.kty !== "EC" || Object.hasOwn(key, "d"))))) return path;
    }
    return null;
  };
  let failed: string | null = "unreachable";
  // Moving a hostname takes a few seconds to reach every edge. Reads only.
  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (attempt > 0) await runtime.wait(5_000);
    failed = await check().catch(() => "unreachable");
    if (failed === null) return;
  }
  fail(`public_readback_failed:${failed}`);
}

/** The tracked config carries placeholders; the served Version fills them. */
export function realizeAuthProductionConfig(
  source: string,
  served: { readonly vars: Readonly<Record<string, string>>; readonly databases: Readonly<Record<string, string>> },
): { vars: Record<string, string>; databases: Record<string, string> } {
  const placeholder = /^replace-with-[a-z0-9-]+$/u;
  const parsed = Bun.TOML.parse(source) as Record<string, unknown>;
  const databases: Record<string, string> = {};
  for (const entry of parsed.d1_databases as Record<string, unknown>[]) {
    const name = String(entry.binding);
    const current = served.databases[name];
    if (!current || !UUID.test(current) || Object.keys(served.databases).length !== 2) return fail("served_database_missing");
    if (!placeholder.test(String(entry.database_id)) && entry.database_id !== current) return fail("database_identity_changed");
    databases[name] = current;
  }
  if (databases.TAKOSUMI_ACCOUNTS_DB === databases.TAKOSUMI_CONTROL_DB) return fail("database_identity_changed");
  const vars: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed.vars as Record<string, unknown>)) {
    if (typeof value !== "string" || RECORD_VARS.includes(name)) return fail("variable_invalid");
    vars[name] = value;
  }
  const upstreamName = "TAKOSUMI_ACCOUNTS_UPSTREAM_PROVIDERS";
  const googleClient = (text: string | undefined): string | undefined => {
    const providers: unknown = JSON.parse(text ?? "[]");
    const google = Array.isArray(providers) ? providers.filter((entry) => record(entry) && entry.providerId === "google") : [];
    return google.length === 1 && typeof google[0].clientId === "string" ? google[0].clientId : undefined;
  };
  const wanted = googleClient(vars[upstreamName]);
  const current = googleClient(served.vars[upstreamName]);
  if (!wanted || !current || placeholder.test(current)) return fail("google_client_missing");
  if (placeholder.test(wanted)) vars[upstreamName] = vars[upstreamName]!.replace(wanted, current);
  else if (wanted !== current) return fail("google_client_changed");
  if (Object.values({ ...vars, ...databases }).some((value) => /replace-with-/u.test(value))) return fail("placeholder_left");
  assertAuthTargetVariables(vars);
  return { vars, databases };
}

const options = (argv: readonly string[], allowed: readonly string[], required: readonly string[]) =>
  parseProductionOptions(argv, allowed, required, fail);

export async function applyAuthProduction(
  configSource: string, predecessor: string, confirm: string | undefined, runtime: AuthProductionRuntime, confirmSecrets?: string,
): Promise<Record<string, unknown>> {
  const validated = validateAuthProductionConfig(configSource);
  const source = await runtime.source();
  if (!source.clean || !/^[a-f0-9]{40}$/u.test(source.commit)) return fail("source_not_clean");
  if (confirm !== undefined && runtime.ci) return fail("ci_refused");
  if (confirm !== undefined && !source.merged) return fail("source_not_on_main");
  if (await servingVersion(runtime) !== predecessor) return fail("predecessor_not_serving");
  const served = await readVersion(runtime, predecessor);
  const route = await readRoute(runtime);
  if (route.state === "partial") return fail("route_partly_open");
  if (JSON.stringify(served.secrets) !== JSON.stringify([...AUTH_PRODUCTION_SECRETS])) return fail("secret_set_changed");
  const realized = realizeAuthProductionConfig(configSource, served);
  const dropped = Object.keys(served.vars).filter((name) => !RECORD_VARS.includes(name) && !Object.hasOwn(realized.vars, name));
  if (dropped.length) return fail(`served_variable_missing:${dropped.sort().join(",")}`);
  const artifact = await runtime.build();
  const vars: Record<string, string> = {
    ...realized.vars,
    TAKOSUMI_AUTH_ARTIFACT_DIGEST: digest(artifact),
    [SCHEMA_MAX_VAR]: String(PRODUCTION_CONTROL_SCHEMA_MAX),
    TAKOSUMI_AUTH_SOURCE_COMMIT: source.commit,
  };
  const controlSchemaHead = await runtime.controlSchemaHead(realized.databases);
  const plan = {
    kind: "takosumi.auth-production-plan@v1",
    worker: AUTH_PRODUCTION_WORKER,
    sourceCommit: source.commit,
    configSha256: validated.configSha256,
    artifactDigest: vars.TAKOSUMI_AUTH_ARTIFACT_DIGEST,
    predecessor,
    changedVariables: Object.keys(vars).filter((name) => vars[name] !== served.vars[name]).sort(),
    inheritedSecrets: served.secrets,
    realizedDigest: digest(JSON.stringify([vars, realized.databases])),
    accountsSchemaHead: 5,
    controlSchemaHead,
    route: route.state,
  };
  const confirmation = digest(JSON.stringify(plan));
  if (confirm === undefined) return { ...plan, confirmation, mutation: false };
  if (confirm !== confirmation) return fail("confirmation_mismatch");

  let version: string | undefined;
  try {
    // Only this API accepts the exact source Version of an inherited secret.
    // The script upload API silently follows the latest uploaded Version.
    const uploaded = await runtime.request("POST", `/workers/workers/${AUTH_PRODUCTION_WORKER}/versions`, {
      main_module: "auth.mjs",
      compatibility_date: AUTH_STAGING_COMPATIBILITY_DATE,
      compatibility_flags: ["nodejs_compat"],
      modules: [{ name: "auth.mjs", content_type: "application/javascript+module", content_base64: Buffer.from(artifact).toString("base64") }],
      annotations: { "workers/commit_sha": source.commit, "workers/tag": `auth-production-${confirmation.slice(7, 19)}` },
      bindings: [
        ...Object.entries(realized.databases).map(([name, id]) => ({ name, type: "d1", id })),
        ...Object.entries(vars).map(([name, text]) => ({ name, type: "plain_text", text })),
        { name: "TAKOSUMI_VERSION_METADATA", type: "version_metadata" },
        ...served.secrets.map((name) => ({ name, type: "inherit", version_id: predecessor })),
      ],
      observability: { enabled: true, head_sampling_rate: 1 },
    });
    if (!record(uploaded) || typeof uploaded.id !== "string" || !UUID.test(uploaded.id)) return fail("upload_identity_invalid");
    version = uploaded.id;
    const uploadedId = version;
    const actual = await pollProductionRead(() => readVersion(runtime, uploadedId), runtime.wait);
    const sorted = (value: Record<string, string>) => JSON.stringify(Object.entries(value).sort());
    if (sorted(actual.vars) !== sorted(vars) || sorted(actual.databases) !== sorted(realized.databases) ||
        JSON.stringify(actual.secrets) !== JSON.stringify(served.secrets) ||
        actual.bindings.length !== Object.keys(vars).length + 2 + served.secrets.length + 1 ||
        !actual.bindings.some((entry) => entry.type === "version_metadata" && entry.name === "TAKOSUMI_VERSION_METADATA") ||
        !record(actual.runtime) || actual.runtime.compatibility_date !== AUTH_STAGING_COMPATIBILITY_DATE ||
        JSON.stringify(actual.runtime.compatibility_flags) !== JSON.stringify(["nodejs_compat"]) ||
        !exactHandlerSurface(actual.script)) return fail("uploaded_version_mismatch");
    if (await servingVersion(runtime) !== predecessor) return fail("concurrent_deployment");
    if (await routeState(runtime) !== route.state) return fail("route_changed");
    await activate(runtime, version, predecessor, `apply:${predecessor}`, confirmSecrets);
    if (await routeState(runtime) !== route.state) return fail("route_changed");
    if (route.state === "open") await verifyPublic(runtime, version);
  } catch (error) {
    throw await incomplete(runtime, error, { action: "apply", predecessor, uploadedVersion: version ?? "unknown",
      ...productionSecretRefusal(error, AUTH_PRODUCTION_WORKER, `apply:${predecessor}`) });
  }
  return { ...plan, version, mutation: true };
}

/** One write. The provider may show the previous Version for a moment. */
async function activate(
  runtime: AuthProductionRuntime, version: string, predecessor: string, scope: string, confirmSecrets?: string,
): Promise<void> {
  await deployProductionVersion(runtime.request, { worker: AUTH_PRODUCTION_WORKER, version, scope, confirmSecrets });
  const serving = await pollProductionRead(() => servingVersion(runtime), runtime.wait, (id) => id !== predecessor);
  if (serving !== version) fail("activation_readback_mismatch");
}

async function incomplete(
  runtime: AuthProductionRuntime, error: unknown, recovery: Record<string, unknown>,
): Promise<AuthProductionIncompleteError> {
  const reason = error instanceof ProductionSecretsChangedError ? "auth_production_secrets_changed"
    : error instanceof Error && error.message.startsWith("auth_production_") ? error.message : "auth_production_dependency_failed";
  return new AuthProductionIncompleteError({
    status: "incomplete", ...recovery,
    servingVersion: await servingVersion(runtime).catch(() => "unknown"),
    hostname: await readDomains(runtime).then((domains) => hostOwner(domains).service).catch(() => "unknown"),
    reason,
  });
}

export async function rollbackAuthProduction(
  target: string, predecessor: string, confirm: string | undefined, runtime: AuthProductionRuntime, confirmSecrets?: string,
): Promise<Record<string, unknown>> {
  if (confirm !== undefined && runtime.ci) return fail("ci_refused");
  if (target === predecessor || await servingVersion(runtime) !== predecessor) return fail("predecessor_not_serving");
  if ((await readRoute(runtime)).state !== "closed") return fail("route_must_be_closed");
  const [now, then] = [await readVersion(runtime, predecessor), await readVersion(runtime, target)];
  if (JSON.stringify(Object.entries(now.databases).sort()) !== JSON.stringify(Object.entries(then.databases).sort()) ||
      JSON.stringify(now.secrets) !== JSON.stringify(then.secrets)) return fail("rollback_identity_mismatch");
  const readable = Number(then.vars[SCHEMA_MAX_VAR] ?? UNRECORDED_CONTROL_SCHEMA_MAX);
  const controlSchemaHead = await runtime.controlSchemaHead(now.databases);
  if (!(controlSchemaHead <= readable)) return fail(`rollback_schema_unreadable:v${controlSchemaHead}`);
  const plan = { kind: "takosumi.auth-production-rollback@v1", target, predecessor, controlSchemaHead, readableControlSchema: readable, route: "closed" };
  const confirmation = digest(JSON.stringify(plan));
  if (confirm === undefined) return { ...plan, confirmation, mutation: false };
  if (confirm !== confirmation) return fail("confirmation_mismatch");
  try {
    await activate(runtime, target, predecessor, `rollback:${target}`, confirmSecrets);
    if (await routeState(runtime) !== "closed") return fail("route_changed");
  } catch (error) {
    throw await incomplete(runtime, error, { action: "rollback", predecessor, target,
      ...productionSecretRefusal(error, AUTH_PRODUCTION_WORKER, `rollback:${target}`) });
  }
  return { ...plan, mutation: true };
}

export async function openAuthProduction(
  version: string, confirm: string | undefined, runtime: AuthProductionRuntime,
): Promise<Record<string, unknown>> {
  if (confirm !== undefined && runtime.ci) return fail("ci_refused");
  if (await servingVersion(runtime) !== version) return fail("version_not_serving");
  const served = await readVersion(runtime, version);
  // Only a Version from this command, with the entrypoints Web and Control use.
  if (!exactHandlerSurface(served.script) || !/^[a-f0-9]{40}$/u.test(served.vars.TAKOSUMI_AUTH_SOURCE_COMMIT ?? "")) {
    return fail("version_not_from_this_release");
  }
  const controlSchemaHead = await runtime.controlSchemaHead(served.databases);
  const route = await readRoute(runtime);
  const plan = { kind: "takosumi.auth-production-open@v1", version, hostname: route.service, crons: route.crons, controlSchemaHead, route: route.state };
  const confirmation = `${AUTH_PRODUCTION_WORKER}:open:${version}`;
  if (confirm === undefined) return { ...plan, confirmation, mutation: false };
  if (confirm !== confirmation) return fail("confirmation_mismatch");
  try {
    if (route.crons.length === 0) await runtime.request("PUT", `${SCRIPT}/schedules`, [{ cron: AUTH_STAGING_RETRY_CRON }]);
    await moveHostname(runtime, AUTH_PRODUCTION_WORKER);
    if (await routeState(runtime, "open") !== "open") return fail("route_readback_mismatch");
    await verifyPublic(runtime, version);
  } catch (error) {
    throw await incomplete(runtime, error, { action: "open", version, next: "run close, then read the route again" });
  }
  return { ...plan, hostname: AUTH_PRODUCTION_WORKER, crons: productionCronReport([AUTH_STAGING_RETRY_CRON]), route: "open", mutation: true };
}

/** Works from any checkout and against any serving Version. It reads only the
 * hostname before moving it, so no other problem can keep the issuer open. */
export async function closeAuthProduction(
  confirm: string | undefined, runtime: AuthProductionRuntime,
): Promise<Record<string, unknown>> {
  if (confirm !== undefined && runtime.ci) return fail("ci_refused");
  const plan = { kind: "takosumi.auth-production-close@v1", hostname: hostOwner(await readDomains(runtime)).service };
  const confirmation = `${AUTH_PRODUCTION_WORKER}:close`;
  if (confirm === undefined) {
    return { ...plan, crons: await readCrons(runtime).catch(() => "unreadable"), confirmation, mutation: false };
  }
  if (confirm !== confirmation) return fail("confirmation_mismatch");
  try {
    await moveHostname(runtime, MAINTENANCE_WORKER);
    const owner = await pollProductionRead(async () => hostOwner(await readDomains(runtime)).service, runtime.wait,
      (service) => service === MAINTENANCE_WORKER);
    if (owner !== MAINTENANCE_WORKER) return fail("route_readback_mismatch");
    if ((await pollProductionRead(() => readCrons(runtime), runtime.wait)).length > 0) {
      await runtime.request("PUT", `${SCRIPT}/schedules`, []);
    }
    if ((await pollProductionRead(() => readCrons(runtime), runtime.wait, (crons) => crons.length === 0)).length > 0) {
      return fail("cron_readback_mismatch");
    }
    const served = await pollProductionRead(async () => {
      const response = await runtime.publicGet("/healthz");
      await response.body?.cancel();
      return response.headers.has("x-takosumi-worker-version");
    }, runtime.wait, (value) => !value);
    if (served) return fail("public_close_unconfirmed:still_served");
  } catch (error) {
    throw await incomplete(runtime, error, { action: "close", next: "read the route, then run close again; it skips what is already done" });
  }
  return { ...plan, hostname: MAINTENANCE_WORKER, crons: productionCronReport([]), route: "closed", mutation: true };
}

async function buildArtifact(): Promise<Uint8Array> {
  const build = await buildAuthStagingWorker(ROOT, AUTH_STAGING_WORKER_ENTRY);
  assertAuthStagingWorkerOutput(build, "auth production build failed");
  const bytes = new Uint8Array(await build.outputs[0]!.arrayBuffer());
  const directory = mkdtempSync(join(tmpdir(), "takosumi-auth-plan-"));
  try {
    const outPath = join(directory, "auth.mjs");
    writeFileSync(outPath, bytes);
    const check = Bun.spawn(
      [process.execPath, join(ROOT, "scripts/assert-worker-schema-bundle.ts"), outPath],
      { cwd: ROOT, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    );
    if ((await check.exited) !== 0) throw new Error("auth production schema bundle check failed");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  return bytes;
}

/** The production runtime. The rehearsal wraps the provider it is built from. */
export function authProductionRuntime(provider: ProductionProvider): AuthProductionRuntime {
  return {
    ci: provider.ci,
    request: provider.request,
    controlSchemaHead: provider.controlSchemaHead,
    wait: (milliseconds) => Bun.sleep(milliseconds),
    build: buildArtifact,
    publicGet: (path) => provider.fetch(`${AUTH_PRODUCTION_ISSUER}${path}`, { headers: { "cache-control": "no-cache" } }),
    source: () => readProductionSource(ROOT),
  };
}

const live = (): AuthProductionRuntime => authProductionRuntime(productionProvider(process.env, fail));

const USAGE = `usage: bun run deploy -- takosumi-auth <command>
  validate|plan --config <absolute-path>                     offline
  apply --config <absolute-path> --predecessor <version>     reads; --confirm <digest> uploads and activates, route unchanged
  open --version <version>                                   reads; --confirm <text> gives auth.takos.jp to this Worker
  close                                                      reads; --confirm <text> returns auth.takos.jp to maintenance
  rollback --version <version> --predecessor <version>       reads; --confirm <digest> restores a Version, route must be closed
apply and rollback take --confirm-secrets <text> only after Cloudflare refused a deployment because of changed secrets
`;

export async function runAuthProductionRelease(
  argv: readonly string[], createRuntime: () => AuthProductionRuntime = live,
): Promise<number> {
  const [command, ...rest] = argv;
  const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  const config = (values: Record<string, string>): string => {
    if (!isAbsolute(values["--config"]!)) return fail("config_path_must_be_absolute");
    return readFileSync(values["--config"]!, "utf8");
  };
  try {
    if (command === "validate" || command === "plan") {
      const validated = validateAuthProductionConfig(config(options(rest, ["--config"], ["--config"])));
      if (command === "validate") print({ ok: true, command, ...validated });
      else {
        const bytes = await buildArtifact();
        print({ ok: true, command, ...validated, artifactSha256: digest(bytes), bytes: bytes.byteLength });
      }
    } else if (command === "apply") {
      const values = options(rest, ["--config", "--predecessor", "--confirm", "--confirm-secrets"], ["--config", "--predecessor"]);
      print(await applyAuthProduction(config(values), values["--predecessor"]!, values["--confirm"], createRuntime(), values["--confirm-secrets"]));
    } else if (command === "open") {
      const values = options(rest, ["--version", "--confirm"], ["--version"]);
      print(await openAuthProduction(values["--version"]!, values["--confirm"], createRuntime()));
    } else if (command === "close") {
      const values = options(rest, ["--confirm"], []);
      print(await closeAuthProduction(values["--confirm"], createRuntime()));
    } else if (command === "rollback") {
      const values = options(rest, ["--version", "--predecessor", "--confirm", "--confirm-secrets"], ["--version", "--predecessor"]);
      print(await rollbackAuthProduction(values["--version"]!, values["--predecessor"]!, values["--confirm"], createRuntime(), values["--confirm-secrets"]));
    } else {
      process.stderr.write(USAGE);
      return 1;
    }
    return 0;
  } catch (error) {
    if (error instanceof AuthProductionIncompleteError) print(error.recovery);
    process.stderr.write(`${error instanceof Error ? error.message : "auth_production_failed"}\n`);
    return 1;
  }
}
