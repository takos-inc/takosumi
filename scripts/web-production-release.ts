import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { AUTH_PRODUCTION_ISSUER, AUTH_PRODUCTION_WORKER } from "../deploy/accounts-cloudflare/src/staging-target.ts";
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
  VERSION_ID,
} from "./lib/production-worker-provider.ts";
import { assertPlatformLoginAdmission } from "./platform-login-admission.ts";
import {
  assertConfigTargetsSource,
  assertPlatformWorkerCodeVersionMatchesConfig,
  assertPublishedVersion,
  executionHostConfigured,
  hasCapsuleOwnerHandler,
  hasComputeDependency,
  hasCorePlatformDiscovery,
  hasExecutionHostEntrypoint,
  hasFederatedAssertionHandler,
  hasWebBillingEntrypoint,
  packageProductionPlatform,
  platformFailureDiagnostic,
  platformTargetForEnvironment,
  platformWorkerCodeEqual as same,
  platformWorkerCodeExpectedBindings,
  type ProductionPlatformPackage,
} from "./platform-worker-release.ts";

const ROOT = resolve(import.meta.dir, "..");
const SURFACE = "takosumi-platform";
const TARGET = platformTargetForEnvironment("production");
const WORKER = TARGET.workerName;
const HOST = new URL(TARGET.origin).host;
const SCRIPT = `/workers/scripts/${WORKER}`;
const CONTROL_WORKER = "takoserver-control";
const COMPUTE_WORKER = "takoserver-compute";
/** The Workers this release binds, plus the one that holds the closed hostname. */
const RELATED_WORKERS: readonly string[] = [CONTROL_WORKER, COMPUTE_WORKER, AUTH_PRODUCTION_WORKER, MAINTENANCE_WORKER];
const CRON = "*/5 * * * *";
const TAG_PREFIX = "web-production-";
const COMMIT_VAR = "TAKOSUMI_WEB_SOURCE_COMMIT";
const SCHEMA_MAX_VAR = "TAKOSUMI_WEB_CONTROL_SCHEMA_MAX";
/** Written by this command, never read from the config. */
const RECORD_VARS = ["TAKOSUMI_WEB_ARTIFACT_DIGEST", SCHEMA_MAX_VAR, COMMIT_VAR];
const STATEFUL_TYPES = new Set(["d1", "r2_bucket", "durable_object_namespace"]);

/** Without these, sign-in, saved connections or app installation cannot work.
 * Every other live secret is kept as well; the plan prints all their names. */
export const WEB_PRODUCTION_SECRETS = [
  "TAKOSUMI_ACCOUNTS_HOSTED_PROD_CLIENT_SECRET",
  "TAKOSUMI_CONNECTION_OAUTH_STATE_SECRET",
  "TAKOSUMI_DEPLOY_CONTROL_TOKEN",
  "TAKOSUMI_RUNTIME_BINDING_DERIVATION_KEY",
  "TAKOSUMI_SECRET_STORE_PASSPHRASE",
  "TAKOSUMI_SHARED_AUTH_SESSION_SECRET",
] as const;

export const WEB_PRODUCTION_RELEASE_SURFACE = {
  surface: SURFACE,
  target: `cloudflare-worker:${WORKER}`,
  lineage: "production-routine",
  triggers: ["authority"],
  requiresScripts: ["deploy"],
  requiresTools: ["bun", "wrangler"],
  requiresEnv: ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"],
  obligations: {
    provenance:
      "builds the Worker and dashboard from a clean checkout whose commit is on origin/main, with CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID, uploads private copies of exactly those bytes and records the source commit and entry digest in the Version",
    "independent-review":
      "review the plan printed without --confirm: predecessor, entry and dashboard digests, added, changed and removed binding names, kept secret names, schema head and route state; the confirmation is the digest of that plan",
    "post-conditions":
      "the uploaded Version alone serves 100 percent with the exact configured bindings, the same Durable Object namespaces and secret names, an unchanged route, cron and settings, and no change to any other Worker; open additionally requires the matching Control D1 schema, the entrypoints served by takoserver-control and takosumi-auth, one runner image across Web, Control and Compute, and then reads the home page, discovery and the sign-in redirect from that Version",
    reversal:
      "close returns app.takosumi.com to takos-maintenance from any checkout without the other checks; rollback restores a recorded Version only while the route is closed and only if it can read the current Control schema; the Version before the launch cannot, so that case is close and repair forward",
    "failure-handling":
      "refuses before any mutation on config drift, a different predecessor, a missing secret, a lost or moved database, bucket or Durable Object, a required migration or a partly opened route; after a mutation it reports the stage and the exact identities and never repeats a write",
  },
} as const;

export interface WebProductionRuntime {
  readonly request: ProductionRequest;
  readonly controlSchemaHead: (databases: Readonly<Record<string, string>>) => Promise<number>;
  readonly publicGet: (path: string) => Promise<Response>;
  readonly source: () => Promise<{ readonly commit: string; readonly clean: boolean; readonly merged: boolean }>;
  readonly package: (configSource: string) => Promise<ProductionPlatformPackage>;
  readonly wait: (milliseconds: number) => Promise<void>;
  readonly ci: boolean;
}

export class WebProductionIncompleteError extends Error {
  constructor(readonly recovery: Readonly<Record<string, unknown>>) {
    super("web_production_incomplete_read_provider_state_no_retry");
  }
}

const fail = (code: string): never => {
  throw new Error(`web_production_${code}`);
};
const digest = (value: string): string => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const list = (value: unknown): ProductionRecord[] => productionRecords(value, fail);
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const servingVersion = (runtime: WebProductionRuntime, worker = WORKER): Promise<string> =>
  readProductionServingVersion(runtime.request, worker, fail);

/** The config names the target; anything that would change routing is fixed here. */
function validateConfig(source: string): Record<string, unknown> {
  try {
    assertConfigTargetsSource(source, "production");
    const config = Bun.TOML.parse(source) as Record<string, unknown>;
    const vars = record(config.vars) ? config.vars : {};
    if (config.account_id !== undefined || config.workers_dev !== false || config.preview_urls !== false ||
        config.containers !== undefined || config.route !== undefined ||
        !same(config.routes, [{ pattern: HOST, custom_domain: true }]) || !same(config.triggers, { crons: [CRON] }) ||
        !executionHostConfigured(config, "production") || !assertPlatformLoginAdmission(source) ||
        RECORD_VARS.some((name) => Object.hasOwn(vars, name))) {
      return fail("target_mismatch");
    }
    platformWorkerCodeExpectedBindings(config);
    return config;
  } catch (error) {
    return fail(`config_invalid:${error instanceof Error ? error.message : "unknown"}`);
  }
}

function withRecordVariables(source: string, values: Readonly<Record<string, string>>): string {
  const heading = /^\[vars\]\s*$/mu.exec(source);
  if (!heading) return fail("config_invalid:vars_section_required");
  const at = heading.index + heading[0].length;
  const lines = Object.entries(values).map(([name, value]) => `${name} = ${JSON.stringify(value)}`).join("\n");
  return `${source.slice(0, at)}\n${lines}\n${source.slice(at)}`;
}

async function readVersion(runtime: WebProductionRuntime, worker: string, id: string) {
  const value = await runtime.request("GET", `/workers/scripts/${worker}/versions/${id}`);
  if (!record(value) || value.id !== id || !record(value.resources) || !record(value.resources.script)) {
    return fail("version_unreadable");
  }
  const bindings = new Map(list(value.resources.bindings).map((entry) => [String(entry.name), entry]));
  if (bindings.size !== list(value.resources.bindings).length) return fail("version_unreadable");
  const runtimeSettings = value.resources.script_runtime;
  const text = (name: string): string | undefined => {
    const entry = bindings.get(name);
    return entry?.type === "plain_text" && typeof entry.text === "string" ? entry.text : undefined;
  };
  const named = (wanted: (entry: ProductionRecord) => boolean): string[] =>
    [...bindings.values()].filter(wanted).map((entry) => String(entry.name)).sort();
  return {
    value,
    bindings,
    text,
    secrets: named((entry) => entry.type === "secret_text"),
    stateful: [...bindings.values()].filter((entry) => STATEFUL_TYPES.has(String(entry.type)))
      .sort((left, right) => String(left.name) < String(right.name) ? -1 : 1),
    databases: Object.fromEntries([...bindings.values()].filter((entry) => entry.type === "d1")
      .map((entry) => [String(entry.name), String(entry.id ?? entry.database_id)])),
    migrationTag: record(runtimeSettings) ? runtimeSettings.migration_tag : undefined,
  };
}

/** Everything about the Worker that publication must leave as it is. */
async function readRoute(runtime: WebProductionRuntime) {
  const domains = list(await runtime.request("GET", "/workers/domains"));
  const { service, zone } = hostOwner(domains);
  const crons = await readCrons(runtime);
  const subdomain = await runtime.request("GET", `${SCRIPT}/subdomain`);
  const settings = await runtime.request("GET", `${SCRIPT}/script-settings`);
  const routes = list(await runtime.request("GET", `/zones/${zone}/workers/routes`));
  if (!record(subdomain) || subdomain.enabled !== false || subdomain.previews_enabled !== false ||
      routes.some((entry) => entry.script === WORKER || String(entry.pattern).startsWith(HOST)) ||
      domains.some((entry) => entry.service === WORKER && entry.hostname !== HOST)) {
    return fail("unexpected_public_path");
  }
  if (crons.length !== 0 && !same(crons, [CRON])) return fail("unexpected_cron");
  const served = service === WORKER;
  const state = served && crons.length ? "open" : !served && !crons.length ? "closed" : "partial";
  return { state, service, crons, fixed: {
    // Only what can change the Web itself. Another product may attach its own hostname at any time.
    domains: domains.filter((entry) => entry.service === WORKER || entry.hostname === HOST),
    routes: routes.filter((entry) => entry.script === WORKER || routeCoversHost(entry.pattern)),
    crons, subdomain, settings,
  } };
}

const hostOwner = (domains: readonly ProductionRecord[]) => productionHostOwner(domains, HOST, WORKER, fail);

/** A zone route overrides a custom domain, so a pattern that matches the Web
 * hostname matters even when another Worker owns it. */
function routeCoversHost(pattern: unknown): boolean {
  const host = String(pattern).replace(/^[a-z*]+:\/\//u, "").split("/")[0]!;
  return new RegExp(`^${host.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&")).join(".*")}$`, "u").test(HOST);
}

async function readCrons(runtime: WebProductionRuntime): Promise<string[]> {
  const value = await runtime.request("GET", `${SCRIPT}/schedules`);
  return record(value) ? list(value.schedules).map((entry) => String(entry.cron)) : fail("provider_response_invalid");
}

async function moveHostname(runtime: WebProductionRuntime, target: string): Promise<void> {
  const domains = list(await runtime.request("GET", "/workers/domains"));
  if (hostOwner(domains).service === target) return;
  await moveProductionHostname(runtime.request, { hostname: HOST, target, domains }, fail);
}

async function readOtherWorkers(runtime: WebProductionRuntime): Promise<Map<string, string>> {
  return new Map(list(await runtime.request("GET", "/workers/scripts")).filter((entry) => entry.id !== WORKER)
    .map((entry) => [String(entry.id), JSON.stringify(entry)]));
}

/** Fails when a Worker the Web depends on changed; names the other changes. */
async function assertDependencyWorkersUnchanged(
  runtime: WebProductionRuntime, before: ReadonlyMap<string, string>, unrelated: Set<string>,
): Promise<void> {
  const after = await pollProductionRead(() => readOtherWorkers(runtime), runtime.wait);
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter((id) => before.get(id) !== after.get(id)).sort();
  const related = changed.filter((id) => RELATED_WORKERS.includes(id));
  for (const id of changed) if (!related.includes(id)) unrelated.add(id);
  if (related.length) fail(`dependency_workers_changed:${related.join(",")}`);
}

/** Wrangler copies secrets from the newest upload. Every upload after the
 * serving Version must therefore be one of this command's own, unserved ones. */
async function readUploadHistory(runtime: WebProductionRuntime, serving: string, newest?: string): Promise<ProductionRecord[]> {
  const value = await runtime.request("GET", `${SCRIPT}/versions?page=1&per_page=20`);
  const items = record(value) ? list(value.items) : [];
  const position = items.findIndex((entry) => entry.id === serving);
  const later = items.slice(0, Math.max(position, 0));
  const ours = (entry: ProductionRecord): boolean => {
    const notes = entry.annotations;
    return record(notes) && String(notes["workers/tag"] ?? "").startsWith(TAG_PREFIX) &&
      notes["workers/triggered_by"] !== "secret";
  };
  if (position < 0 || !later.every(ours) || (newest !== undefined && later[0]?.id !== newest)) return fail("unserved_upload");
  return later;
}

/** The next upload inherits the newest upload's secrets, even from one of this
 * command's own that was refused. Checked before uploading, not only after. */
async function assertInheritedSecrets(
  runtime: WebProductionRuntime, serving: string, secrets: readonly string[],
): Promise<void> {
  const newest = (await readUploadHistory(runtime, serving))[0]?.id;
  if (newest === undefined) return;
  const inherited = (await readVersion(runtime, WORKER, String(newest))).secrets;
  if (!same(inherited, secrets)) {
    const different = [...new Set([...secrets, ...inherited])].filter((name) => secrets.includes(name) !== inherited.includes(name));
    fail(`newest_upload_secrets_differ:${String(newest)}:${different.sort().join(",")}`);
  }
}

/** The Workers behind the Web's service bindings, as they serve right now. */
async function assertDependencies(
  runtime: WebProductionRuntime, bindings: ReadonlyMap<string, ProductionRecord>,
): Promise<void> {
  const served = async (worker: string): Promise<Record<string, unknown>> => {
    try {
      return (await readVersion(runtime, worker, await servingVersion(runtime, worker))).value;
    } catch (error) {
      return fail(`dependency_unreadable:${worker}:${reasonOf(error)}`);
    }
  };
  const [control, compute, auth] = [await served(CONTROL_WORKER), await served(COMPUTE_WORKER), await served(AUTH_PRODUCTION_WORKER)];
  const entrypoints: Record<string, readonly [string, string, Record<string, unknown>, (value: unknown, id: string) => boolean]> = {
    TAKOSUMI_CAPSULE_OWNER_SUBJECT: [AUTH_PRODUCTION_WORKER, "CapsuleOwnerSubject", auth, hasCapsuleOwnerHandler],
    TAKOSUMI_FEDERATED_ASSERTION_ISSUER: [AUTH_PRODUCTION_WORKER, "AccountsFederatedAssertion", auth, hasFederatedAssertionHandler],
    TAKOSUMI_EXECUTION_HOST: [CONTROL_WORKER, "TakosumiExecutionHost", control, hasExecutionHostEntrypoint],
    TAKOSUMI_WEB_BILLING: [CONTROL_WORKER, "TakosumiWebBilling", control, hasWebBillingEntrypoint],
  };
  const services = [...bindings.values()].filter((entry) => entry.type === "service");
  if (!services.some((entry) => entry.name === "TAKOSUMI_EXECUTION_HOST")) fail("entrypoint_missing:TAKOSUMI_EXECUTION_HOST");
  for (const entry of services) {
    const [worker, entrypoint, value, serves] = entrypoints[String(entry.name)] ?? fail(`service_unknown:${String(entry.name)}`);
    if (entry.service !== worker || entry.entrypoint !== entrypoint || !serves(value, String(value.id))) {
      fail(`entrypoint_missing:${String(entry.name)}`);
    }
  }
  const image = bindings.get("TAKOSUMI_TAKOFORM_RUNNER_IMAGE")?.text;
  if (!hasComputeDependency("production", control, String(control.id), compute, String(compute.id),
    typeof image === "string" ? image : undefined)) fail("runner_image_mismatch");
}

async function readPublic(runtime: WebProductionRuntime, check: () => Promise<string | null>, code: string): Promise<void> {
  let failed: string | null = "unreachable";
  // Moving a hostname takes a few seconds to reach every edge. Reads only.
  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (attempt > 0) await runtime.wait(5_000);
    failed = await check().catch(() => "unreachable");
    if (failed === null) return;
  }
  fail(`${code}:${failed}`);
}

const verifyPublic = (runtime: WebProductionRuntime, version: string): Promise<void> => readPublic(runtime, async () => {
  for (const path of ["/", "/.well-known/takosumi", "/auth/oidc/login?return=%2F"]) {
    const response = await runtime.publicGet(path);
    const text = await response.text();
    if (response.headers.get("x-takosumi-version-id") !== version) return path;
    if (path.startsWith("/auth/")) {
      const target = URL.parse(response.headers.get("location") ?? "");
      if ((response.status !== 302 && response.status !== 303) || target?.origin !== AUTH_PRODUCTION_ISSUER ||
          target.pathname !== "/oauth/authorize") return path;
    } else if (response.status !== 200 ||
        (path !== "/" && !hasCorePlatformDiscovery(JSON.parse(text), TARGET.origin))) return path;
  }
  return null;
}, "public_readback_failed");

function reasonOf(error: unknown): string {
  if (error instanceof ProductionSecretsChangedError) return "web_production_secrets_changed";
  return error instanceof Error && error.message.startsWith("web_production_") ? error.message : "web_production_dependency_failed";
}

async function incomplete(
  runtime: WebProductionRuntime, error: unknown, recovery: Record<string, unknown>,
): Promise<WebProductionIncompleteError> {
  const reason = reasonOf(error);
  return new WebProductionIncompleteError({
    status: "incomplete", ...recovery,
    servingVersion: await servingVersion(runtime).catch(() => "unknown"),
    hostname: await runtime.request("GET", "/workers/domains").then((value) => hostOwner(list(value)).service).catch(() => "unknown"),
    reason,
    ...(reason === "web_production_dependency_failed" ? { diagnostic: platformFailureDiagnostic(error) } : {}),
  });
}

/** One write. The provider may show the previous Version for a moment. */
async function activate(
  runtime: WebProductionRuntime, version: string, predecessor: string, scope: string, confirmSecrets?: string,
): Promise<void> {
  await deployProductionVersion(runtime.request, { worker: WORKER, version, scope, confirmSecrets });
  const serving = await pollProductionRead(() => servingVersion(runtime), runtime.wait, (id) => id !== predecessor);
  if (serving !== version) fail("activation_readback_mismatch");
}

export async function applyWebProduction(
  configSource: string, predecessor: string, confirm: string | undefined, runtime: WebProductionRuntime, confirmSecrets?: string,
): Promise<Record<string, unknown>> {
  const config = validateConfig(configSource);
  const source = await runtime.source();
  if (!source.clean || !/^[a-f0-9]{40}$/u.test(source.commit)) return fail("source_not_clean");
  if (confirm !== undefined && runtime.ci) return fail("ci_refused");
  if (confirm !== undefined && !source.merged) return fail("source_not_on_main");
  if (await servingVersion(runtime) !== predecessor) return fail("predecessor_not_serving");
  const served = await readVersion(runtime, WORKER, predecessor);
  const route = await readRoute(runtime);
  if (route.state === "partial") return fail("route_partly_open");
  await assertInheritedSecrets(runtime, predecessor, served.secrets);

  const missing = WEB_PRODUCTION_SECRETS.filter((name) => !served.secrets.includes(name));
  if (missing.length) return fail(`secret_missing:${missing.join(",")}`);
  if (list(config.migrations).at(-1)?.tag !== served.migrationTag) return fail("durable_object_migration_required");
  const wanted = platformWorkerCodeExpectedBindings(config);
  const replaced = served.secrets.filter((name) => wanted.has(name) || RECORD_VARS.includes(name));
  if (replaced.length) return fail(`secret_replaced:${replaced.join(",")}`);
  const differs = (name: string): boolean => Object.entries(wanted.get(name) ?? {}).some(([key, value]) =>
    // The provider lists a database under `id`; older reads omit the alias.
    !(key === "database_id" && served.bindings.get(name)?.database_id === undefined) && !same(served.bindings.get(name)?.[key], value));
  const moved = served.stateful.map((entry) => String(entry.name)).filter((name) => !wanted.has(name) || differs(name));
  if (moved.length) return fail(`stateful_binding_changed:${moved.join(",")}`);
  const controlSchemaHead = await runtime.controlSchemaHead(served.databases);
  if (!(controlSchemaHead <= PRODUCTION_CONTROL_SCHEMA_MAX)) return fail(`control_schema_unsupported:v${controlSchemaHead}`);
  const openCheck = await assertDependencies(runtime, wanted).then(() => "ready", reasonOf);
  if (route.state === "open" && openCheck !== "ready") throw new Error(openCheck);

  const packaged = await runtime.package(configSource);
  try {
    const records: Record<string, string> = {
      TAKOSUMI_WEB_ARTIFACT_DIGEST: packaged.entryDigest,
      [SCHEMA_MAX_VAR]: String(PRODUCTION_CONTROL_SCHEMA_MAX),
      [COMMIT_VAR]: source.commit,
    };
    for (const [name, text] of Object.entries(records)) wanted.set(name, { name, text, type: "plain_text" });
    const names = [...wanted.keys()].sort();
    const plan = {
      kind: "takosumi.web-production-plan@v1",
      worker: WORKER,
      sourceCommit: source.commit,
      configSha256: digest(configSource),
      entryDigest: packaged.entryDigest,
      dashboardDigest: packaged.dashboardDigest,
      predecessor,
      addedBindings: names.filter((name) => !served.bindings.has(name)),
      changedBindings: names.filter((name) => served.bindings.has(name) && differs(name)),
      removedBindings: [...served.bindings.values()].filter((entry) => entry.type !== "secret_text")
        .map((entry) => String(entry.name)).filter((name) => !wanted.has(name)).sort(),
      keptSecrets: served.secrets,
      controlSchemaHead,
      route: route.state,
    };
    const confirmation = digest(JSON.stringify(plan));
    if (confirm === undefined) return { ...plan, openCheck, confirmation, mutation: false };
    if (confirm !== confirmation) return fail("confirmation_mismatch");

    const others = await readOtherWorkers(runtime);
    const unrelated = new Set<string>();
    const assertFixed = async (): Promise<void> => {
      if (!same((await pollProductionRead(() => readRoute(runtime), runtime.wait)).fixed, route.fixed)) fail("route_changed");
      await assertDependencyWorkersUnchanged(runtime, others, unrelated);
    };
    // The build above takes minutes. Read the inherited state again just before the upload.
    await assertInheritedSecrets(runtime, predecessor, served.secrets);
    if (await servingVersion(runtime) !== predecessor) return fail("predecessor_not_serving");
    const tag = `${TAG_PREFIX}${confirmation.slice(7, 19)}`;
    const message = `takosumi-web ${source.commit}`;
    const finalSource = withRecordVariables(configSource, records);
    let stage = "upload";
    let version: string | undefined;
    try {
      const uploaded = await packaged.upload(finalSource, tag, message);
      if (!VERSION_ID.test(uploaded)) return fail("upload_identity_invalid");
      version = uploaded;
      stage = "uploaded";
      const uploadedId = version;
      const actual = await pollProductionRead(() => readVersion(runtime, WORKER, uploadedId), runtime.wait);
      const text = JSON.stringify(actual.value);
      try {
        assertPublishedVersion(text, TARGET.hostedService, version, tag, message);
        const authority = assertPlatformWorkerCodeVersionMatchesConfig(text, finalSource, TARGET.hostedService, served.secrets);
        if (!same([...authority.handlers].sort(), ["fetch", "scheduled"]) ||
            !same(actual.stateful, served.stateful)) throw new Error("identity");
      } catch (error) {
        return fail(`uploaded_version_mismatch:${error instanceof Error ? error.message : "unknown"}`);
      }
      if (await servingVersion(runtime) !== predecessor) return fail("concurrent_deployment");
      await readUploadHistory(runtime, predecessor, version);
      await assertFixed();
      stage = "activate";
      await activate(runtime, version, predecessor, `apply:${predecessor}`, confirmSecrets);
      stage = "activated";
      await assertFixed();
      if (route.state === "open") await verifyPublic(runtime, version);
    } catch (error) {
      throw await incomplete(runtime, error, { action: "apply", stage, predecessor, uploadedVersion: version ?? "unknown", tag,
        unrelatedWorkerChanges: [...unrelated].sort(), ...productionSecretRefusal(error, WORKER, `apply:${predecessor}`) });
    }
    return { ...plan, openCheck, version, unrelatedWorkerChanges: [...unrelated].sort(), mutation: true };
  } finally {
    packaged.dispose();
  }
}

/** A Version this command published, with the Control schema it needs. */
function recordedSchema(version: Awaited<ReturnType<typeof readVersion>>): number | undefined {
  const schema = Number(version.text(SCHEMA_MAX_VAR));
  return /^[a-f0-9]{40}$/u.test(version.text(COMMIT_VAR) ?? "") && Number.isSafeInteger(schema) ? schema : undefined;
}

export async function openWebProduction(
  version: string, confirm: string | undefined, runtime: WebProductionRuntime,
): Promise<Record<string, unknown>> {
  if (confirm !== undefined && runtime.ci) return fail("ci_refused");
  if (await servingVersion(runtime) !== version) return fail("version_not_serving");
  const served = await readVersion(runtime, WORKER, version);
  const schema = recordedSchema(served);
  if (schema === undefined) return fail("version_not_from_this_release");
  const route = await readRoute(runtime);
  const controlSchemaHead = await runtime.controlSchemaHead(served.databases);
  if (controlSchemaHead !== schema) return fail(`control_schema_mismatch:v${controlSchemaHead}`);
  await assertDependencies(runtime, served.bindings);
  const plan = { kind: "takosumi.web-production-open@v1", version, hostname: route.service, crons: route.crons, controlSchemaHead, route: route.state };
  const confirmation = `${SURFACE}:open:${version}`;
  if (confirm === undefined) return { ...plan, confirmation, mutation: false };
  if (confirm !== confirmation) return fail("confirmation_mismatch");
  try {
    if (route.crons.length === 0) await runtime.request("PUT", `${SCRIPT}/schedules`, [{ cron: CRON }]);
    await moveHostname(runtime, WORKER);
    const opened = await pollProductionRead(() => readRoute(runtime), runtime.wait, ({ state }) => state === "open");
    if (opened.state !== "open") return fail("route_readback_mismatch");
    if (await servingVersion(runtime) !== version) return fail("concurrent_deployment");
    await verifyPublic(runtime, version);
  } catch (error) {
    throw await incomplete(runtime, error, { action: "open", version, next: "run close, then read the route again" });
  }
  return { ...plan, hostname: WORKER, crons: productionCronReport([CRON]), route: "open", mutation: true };
}

/** Works from any checkout and against any serving Version. It reads only the
 * hostname before moving it, so no other problem can keep the Web open. */
export async function closeWebProduction(
  confirm: string | undefined, runtime: WebProductionRuntime,
): Promise<Record<string, unknown>> {
  if (confirm !== undefined && runtime.ci) return fail("ci_refused");
  const owner = hostOwner(list(await runtime.request("GET", "/workers/domains"))).service;
  const plan = { kind: "takosumi.web-production-close@v1", hostname: owner };
  const confirmation = `${SURFACE}:close`;
  if (confirm === undefined) {
    return { ...plan, crons: await readCrons(runtime).catch(() => "unreadable"), confirmation, mutation: false };
  }
  if (confirm !== confirmation) return fail("confirmation_mismatch");
  try {
    await moveHostname(runtime, MAINTENANCE_WORKER);
    const now = await pollProductionRead(async () => hostOwner(list(await runtime.request("GET", "/workers/domains"))).service,
      runtime.wait, (service) => service === MAINTENANCE_WORKER);
    if (now !== MAINTENANCE_WORKER) return fail("route_readback_mismatch");
    if ((await pollProductionRead(() => readCrons(runtime), runtime.wait)).length > 0) {
      await runtime.request("PUT", `${SCRIPT}/schedules`, []);
    }
    if ((await pollProductionRead(() => readCrons(runtime), runtime.wait, (crons) => crons.length === 0)).length > 0) {
      return fail("cron_readback_mismatch");
    }
    await readPublic(runtime, async () => {
      const response = await runtime.publicGet("/");
      await response.body?.cancel();
      return response.headers.get("x-takosumi-version-id") ? "still_served" : null;
    }, "public_close_unconfirmed");
  } catch (error) {
    throw await incomplete(runtime, error, { action: "close", next: "read the route, then run close again; it skips what is already done" });
  }
  return { ...plan, hostname: MAINTENANCE_WORKER, crons: productionCronReport([]), route: "closed", mutation: true };
}

export async function rollbackWebProduction(
  target: string, predecessor: string, confirm: string | undefined, runtime: WebProductionRuntime, confirmSecrets?: string,
): Promise<Record<string, unknown>> {
  if (confirm !== undefined && runtime.ci) return fail("ci_refused");
  if (target === predecessor || await servingVersion(runtime) !== predecessor) return fail("predecessor_not_serving");
  const route = await readRoute(runtime);
  if (route.state !== "closed") return fail("route_must_be_closed");
  const [now, then] = [await readVersion(runtime, WORKER, predecessor), await readVersion(runtime, WORKER, target)];
  const controlSchemaHead = await runtime.controlSchemaHead(now.databases);
  const readable = recordedSchema(then);
  if (readable === undefined || !(controlSchemaHead <= readable) || !same(now.stateful, then.stateful) ||
      !same(now.secrets, then.secrets) || now.migrationTag !== then.migrationTag) {
    return fail("rollback_incompatible:close_and_repair_forward");
  }
  const plan = { kind: "takosumi.web-production-rollback@v1", target, predecessor, controlSchemaHead, readableControlSchema: readable, route: "closed" };
  const confirmation = digest(JSON.stringify(plan));
  if (confirm === undefined) return { ...plan, confirmation, mutation: false };
  if (confirm !== confirmation) return fail("confirmation_mismatch");
  try {
    await activate(runtime, target, predecessor, `rollback:${target}`, confirmSecrets);
    if (!same((await pollProductionRead(() => readRoute(runtime), runtime.wait)).fixed, route.fixed)) return fail("route_changed");
  } catch (error) {
    throw await incomplete(runtime, error, { action: "rollback", predecessor, target,
      ...productionSecretRefusal(error, WORKER, `rollback:${target}`) });
  }
  return { ...plan, mutation: true };
}

/**
 * Deletes this command's newest upload when it was never deployed, so that the
 * next upload inherits from the one before it. The only way to repair a lost
 * secret here without handling its value.
 */
export async function discardWebProductionUpload(
  version: string, confirm: string | undefined, runtime: WebProductionRuntime,
): Promise<Record<string, unknown>> {
  if (confirm !== undefined && runtime.ci) return fail("ci_refused");
  const serving = await servingVersion(runtime);
  if (version === serving) return fail("version_is_serving");
  await readUploadHistory(runtime, serving, version);
  const deployments = await runtime.request("GET", `${SCRIPT}/deployments`);
  if (!record(deployments) || list(deployments.deployments).some((entry) =>
    list(entry.versions).some((item) => item.version_id === version))) return fail("version_was_deployed");
  const [now, unserved] = [await readVersion(runtime, WORKER, serving), await readVersion(runtime, WORKER, version)];
  // An upload that keeps every secret does not block the next one.
  if (same(now.secrets, unserved.secrets)) return fail("upload_keeps_secrets");
  const plan = {
    kind: "takosumi.web-production-discard-upload@v1", version, serving,
    missingSecrets: now.secrets.filter((name) => !unserved.secrets.includes(name)),
  };
  const confirmation = `${SURFACE}:discard-upload:${version}`;
  if (confirm === undefined) return { ...plan, confirmation, mutation: false };
  if (confirm !== confirmation) return fail("confirmation_mismatch");
  let newest: unknown;
  try {
    await runtime.request("DELETE", `/workers/workers/${WORKER}/versions/${version}`);
    const later = await pollProductionRead(() => readUploadHistory(runtime, serving), runtime.wait,
      (entries) => entries.every((entry) => entry.id !== version));
    if (later.some((entry) => entry.id === version)) return fail("discard_readback_mismatch");
    newest = later[0]?.id ?? serving;
  } catch (error) {
    throw await incomplete(runtime, error, { action: "discard-upload", version, next: "plan discard-upload again; it reads which upload is the newest" });
  }
  return { ...plan, newestUpload: newest, mutation: true };
}

/** The production runtime. The rehearsal wraps the provider and the package. */
export function webProductionRuntime(provider: ProductionProvider, configPath?: string): WebProductionRuntime {
  return {
    ci: provider.ci,
    request: provider.request,
    controlSchemaHead: provider.controlSchemaHead,
    wait: (milliseconds) => Bun.sleep(milliseconds),
    source: () => readProductionSource(ROOT),
    package: (configSource) => packageProductionPlatform(configSource, configPath ?? fail("arguments_invalid")),
    publicGet: (path) => provider.fetch(`${TARGET.origin}${path}`, { headers: { "cache-control": "no-cache" }, redirect: "manual" }),
  };
}

const live = (configPath?: string): WebProductionRuntime =>
  webProductionRuntime(productionProvider(process.env, fail), configPath);

const USAGE = `usage: bun run deploy -- takosumi-platform <command>
  apply --config <absolute-path> --predecessor <version>     reads and builds; --confirm <digest> uploads and activates, route unchanged
  open --version <version>                                   reads; --confirm <text> gives app.takosumi.com to this Worker
  close                                                      reads; --confirm <text> returns app.takosumi.com to maintenance
  rollback --version <version> --predecessor <version>       reads; --confirm <digest> restores a Version, route must be closed
  discard-upload --version <version>                         reads; --confirm <text> deletes this command's newest, never deployed upload that lost a secret
apply and rollback take --confirm-secrets <text> only after Cloudflare refused a deployment because of changed secrets
The former plan, execute, recover, restore and status commands needed a local
runner Container, which production no longer has. Use apply instead.
`;

export async function runWebProductionRelease(
  argv: readonly string[], createRuntime: (configPath?: string) => WebProductionRuntime = live,
): Promise<number> {
  const [command, ...rest] = argv;
  const print = (value: unknown) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
  const options = (allowed: readonly string[], required: readonly string[]) => parseProductionOptions(rest, allowed, required, fail);
  try {
    if (command === "apply") {
      const values = options(["--config", "--predecessor", "--confirm", "--confirm-secrets"], ["--config", "--predecessor"]);
      const path = values["--config"]!;
      if (!isAbsolute(path)) return fail("config_path_must_be_absolute");
      print(await applyWebProduction(readFileSync(path, "utf8"), values["--predecessor"]!, values["--confirm"], createRuntime(path), values["--confirm-secrets"]));
    } else if (command === "open") {
      const values = options(["--version", "--confirm"], ["--version"]);
      print(await openWebProduction(values["--version"]!, values["--confirm"], createRuntime()));
    } else if (command === "close") {
      print(await closeWebProduction(options(["--confirm"], [])["--confirm"], createRuntime()));
    } else if (command === "discard-upload") {
      const values = options(["--version", "--confirm"], ["--version"]);
      print(await discardWebProductionUpload(values["--version"]!, values["--confirm"], createRuntime()));
    } else if (command === "rollback") {
      const values = options(["--version", "--predecessor", "--confirm", "--confirm-secrets"], ["--version", "--predecessor"]);
      print(await rollbackWebProduction(values["--version"]!, values["--predecessor"]!, values["--confirm"], createRuntime(), values["--confirm-secrets"]));
    } else {
      process.stderr.write(USAGE);
      return 1;
    }
    return 0;
  } catch (error) {
    if (error instanceof WebProductionIncompleteError) print(error.recovery);
    process.stderr.write(`${error instanceof Error ? error.message : "web_production_failed"}\n`);
    return 1;
  }
}
