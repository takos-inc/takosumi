/**
 * Runs the production release code against disposable Cloudflare resources.
 *
 * The production commands keep their fixed names. This module sits between
 * them and the network: it renames the five Workers and two hostnames on the
 * way out, renames them back on the way in, and refuses everything else. It is
 * an allow list, so a production name cannot pass by being forgotten here.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AUTH_PRODUCTION_HOST, AUTH_PRODUCTION_WORKER } from "../../deploy/accounts-cloudflare/src/auth-target.ts";
import { platformTargetForEnvironment, type PlatformReleaseCommand } from "../platform-worker-release.ts";
import {
  MAINTENANCE_WORKER,
  type ProductionProvider,
  type ProductionRecord,
  type ProductionRequest,
  routePatternCoversHost,
} from "./production-worker-provider.ts";

const WEB = platformTargetForEnvironment("production");
const WEB_HOST = new URL(WEB.origin).host;
const CONTROL_WORKER = "takoserver-control";
const COMPUTE_WORKER = "takoserver-compute";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export interface RehearsalNames {
  /** Starts every disposable Worker, database and bucket name. */
  readonly prefix: string;
  readonly authHostname: string;
  readonly webHostname: string;
  /** Hostnames the disposable maintenance Worker also holds and must keep. */
  readonly otherHostnames: readonly string[];
  readonly accountsDatabaseId: string;
  readonly controlDatabaseId: string;
  /** The production database ids. They are not in this repository, so the operator lists them. */
  readonly refusedDatabaseIds: readonly string[];
}

/** Rate-limit counters are shared by namespace across the account. */
const RATE_LIMIT_NAMESPACE = /^9900\d\d$/u;
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export class RehearsalRefusal extends Error {
  constructor(code: string) {
    super(`rehearsal_${code}`);
  }
}
const refuse = (code: string): never => {
  throw new RehearsalRefusal(code);
};

export function parseRehearsalNames(text: string): RehearsalNames {
  const value: unknown = JSON.parse(text);
  const keys = ["prefix", "authHostname", "webHostname", "otherHostnames", "accountsDatabaseId", "controlDatabaseId",
    "refusedDatabaseIds"];
  if (!record(value) || Object.keys(value).some((key) => !keys.includes(key)) ||
      !keys.every((key) => Object.hasOwn(value, key)) || !Array.isArray(value.otherHostnames) ||
      !Array.isArray(value.refusedDatabaseIds)) return refuse("names_invalid");
  if (typeof value.prefix !== "string" || !/^rehearsal-[a-z0-9]{1,16}$/u.test(value.prefix)) return refuse("prefix_invalid");
  const hostnames = [value.authHostname, value.webHostname, ...value.otherHostnames];
  // No production hostname has a first label that starts with "rehearsal-".
  for (const hostname of hostnames) {
    if (typeof hostname !== "string" || hostname.length > 253 ||
        !/^rehearsal-[a-z0-9-]{1,50}(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?){2,}$/u.test(hostname)) {
      return refuse(`hostname_invalid:${String(hostname)}`);
    }
  }
  if (new Set(hostnames).size !== hostnames.length) return refuse("hostname_repeated");
  const databases = [value.accountsDatabaseId, value.controlDatabaseId, ...value.refusedDatabaseIds];
  if (value.refusedDatabaseIds.length < 2 || !databases.every((id) => typeof id === "string" && UUID.test(id)) ||
      databases[0] === databases[1]) return refuse("database_id_invalid");
  if (databases.slice(0, 2).some((id) => (value.refusedDatabaseIds as unknown[]).includes(id))) return refuse("production_database_id");
  return value as unknown as RehearsalNames;
}

/** Production name to disposable name. */
export function rehearsalWorkers(names: RehearsalNames): ReadonlyMap<string, string> {
  return new Map([
    [AUTH_PRODUCTION_WORKER, `${names.prefix}-auth`],
    [WEB.workerName, `${names.prefix}-web`],
    [MAINTENANCE_WORKER, `${names.prefix}-maintenance`],
    [CONTROL_WORKER, `${names.prefix}-control`],
    [COMPUTE_WORKER, `${names.prefix}-compute`],
  ]);
}
const rehearsalHosts = (names: RehearsalNames): ReadonlyMap<string, string> =>
  new Map([[AUTH_PRODUCTION_HOST, names.authHostname], [WEB_HOST, names.webHostname]]);
const inverse = (map: ReadonlyMap<string, string>): ReadonlyMap<string, string> =>
  new Map([...map].map(([key, value]) => [value, key]));

/** The Compute Worker needs a Container image that a rehearsal does not have.
 * Its two reads are answered here; the deployed one is an empty stub. */
export const REHEARSAL_IMAGE_DIGEST = `sha256:${"0".repeat(64)}`;
const COMPUTE_VERSION = "00000000-0000-4000-8000-000000000000";
const hex = "0".repeat(32);
const plain = (name: string, text: string) => ({ name, type: "plain_text", text });
const COMPUTE_STAND_IN = {
  id: COMPUTE_VERSION,
  resources: {
    script: { handlers: ["fetch"], named_handlers: [] },
    script_runtime: { containers: [{ class_name: "TakoserverComputeContainerObject", name: COMPUTE_WORKER,
      images: { runner: `registry.cloudflare.com/${hex}/takoserver-production-runner@${REHEARSAL_IMAGE_DIGEST}` } }] },
    bindings: [
      { name: "COMPUTE_CONTAINER_DO", type: "durable_object_namespace", class_name: "TakoserverComputeContainerObject", namespace_id: hex },
      { name: "COMPUTE_FUNDED_HOST", type: "service", service: CONTROL_WORKER, environment: "production", entrypoint: "ComputeFundedHost" },
      plain("DEPLOY_ENVIRONMENT", "production"), plain("WORKER_SURFACE", COMPUTE_WORKER), plain("COMPUTE_IMAGE_NAME", "runner"),
      plain("COMPUTE_IMAGE_DIGEST", REHEARSAL_IMAGE_DIGEST), plain("COMPUTE_INSTANCE", "basic"), plain("COMPUTE_ENABLE_INTERNET", "true"),
    ],
  },
};

const READS = /^(?:subdomain|script-settings|schedules|deployments|versions\?page=1&per_page=20|versions\/[0-9a-f-]{36})$/u;
const RELEASED = [AUTH_PRODUCTION_WORKER, WEB.workerName];

/** Reads the name behind each listed id, so that a real database cannot pass as a disposable one. */
export async function verifyRehearsalDatabases(provider: ProductionProvider, names: RehearsalNames): Promise<void> {
  for (const id of [names.accountsDatabaseId, names.controlDatabaseId]) {
    const value = await provider.request("GET", `/d1/database/${id}`);
    if (!record(value) || value.uuid !== id || typeof value.name !== "string" || !value.name.startsWith(`${names.prefix}-`)) {
      return refuse(`database_name_not_disposable:${id}`);
    }
  }
}

/** The production provider with its requests renamed and limited. */
export function rehearsalProvider(provider: ProductionProvider, names: RehearsalNames): ProductionProvider {
  const workers = rehearsalWorkers(names);
  const hosts = rehearsalHosts(names);
  const workerBack = inverse(workers);
  const hostBack = inverse(hosts);
  const zones = new Set<string>();
  const databases = [names.accountsDatabaseId, names.controlDatabaseId];
  let verified: Promise<void> | undefined;

  const verifyDatabases = (): Promise<void> => verified ??= verifyRehearsalDatabases(provider, names);
  const assertDatabases = (ids: readonly unknown[]): void => {
    for (const id of ids) if (!databases.includes(String(id))) refuse(`database_not_listed:${String(id)}`);
  };
  const host = (value: unknown): string => {
    const name = String(value);
    return hosts.get(name) ?? (names.otherHostnames.includes(name) ? name : refuse(`hostname_not_listed:${name}`));
  };
  const workerRead = (value: unknown): string => {
    const name = String(value);
    return workerBack.get(name) ?? (workers.has(name) ? refuse(`production_worker_found:${name}`) : name);
  };
  const rows = (value: unknown): ProductionRecord[] =>
    Array.isArray(value) && value.every(record) ? value : refuse("response_invalid");
  /** Account-wide lists also hold the real Workers; the rehearsed code must not see them. */
  const readDomains = (value: unknown) => rows(value)
    .filter((entry) => workerBack.has(String(entry.service)) || hostBack.has(String(entry.hostname)) || names.otherHostnames.includes(String(entry.hostname)))
    .map((entry) => {
      const hostname = String(entry.hostname);
      if (!hostBack.has(hostname) && !names.otherHostnames.includes(hostname)) return refuse(`hostname_not_listed:${hostname}`);
      zones.add(String(entry.zone_id));
      return { ...entry, hostname: hostBack.get(hostname) ?? hostname, service: workerRead(entry.service) };
    });
  const readVersion = (value: unknown): unknown => {
    if (!record(value) || !record(value.resources)) return value;
    const bindings = rows(value.resources.bindings).map((entry) => {
      if (entry.type === "d1") assertDatabases([entry.id ?? entry.database_id]);
      if (entry.type === "r2_bucket" && !String(entry.bucket_name).startsWith(`${names.prefix}-`)) {
        return refuse(`bucket_not_disposable:${String(entry.bucket_name)}`);
      }
      return entry.type === "service" ? { ...entry, service: workerRead(entry.service) } : entry;
    });
    return { ...value, resources: { ...value.resources, bindings } };
  };
  const readChanges = (value: unknown): unknown => !record(value) ? value : Object.fromEntries(
    // `affected_zones` lists plain zone IDs.
    Object.entries(value).map(([key, entries]) => [key, !Array.isArray(entries) || key === "affected_zones" ? entries : rows(entries).map((entry) => ({
      ...entry,
      hostname: hostBack.get(String(entry.hostname)) ?? entry.hostname,
      ...(entry.service === undefined ? {} : { service: workerRead(entry.service) }),
    }))]));
  const origins = (value: unknown) => rows(value).map((entry) => ({ ...entry, hostname: host(entry.hostname) }));

  const request: ProductionRequest = async (method, path, body) => {
    if (method === "GET" && path === "/workers/domains") return readDomains(await provider.request(method, path));
    if (method === "GET" && path === "/workers/scripts") {
      return rows(await provider.request(method, path)).filter((entry) => !workers.has(String(entry.id)))
        .map((entry) => ({ ...entry, id: workerBack.get(String(entry.id)) ?? entry.id }));
    }
    const zone = /^\/zones\/([a-f0-9]{32})\/workers\/routes$/u.exec(path)?.[1];
    if (method === "GET" && zone) {
      if (!zones.has(zone)) return refuse("zone_not_listed");
      return rows(await provider.request(method, path)).flatMap((entry) => {
        const own = workerBack.get(String(entry.script));
        // A route of another product says nothing about the disposable hostnames.
        const script = own ?? (workers.has(String(entry.script)) ? `production:${String(entry.script)}` : entry.script);
        const covered = [...hosts].filter(([, disposable]) => routePatternCoversHost(entry.pattern, disposable));
        return covered.length ? covered.map(([name]) => ({ ...entry, script, pattern: `${name}/*` })) : own ? [{ ...entry, script }] : [];
      });
    }
    const [, api, worker, rest] = /^\/workers\/(scripts|workers)\/([a-z0-9-]+)\/(.+)$/u.exec(path) ?? [];
    const target = workers.get(worker ?? "");
    if (!target || !rest) return refuse(`request_not_listed:${method} ${path}`);
    const mapped = `/workers/${api}/${target}/${rest}`;
    if (api === "scripts" && method === "GET" && READS.test(rest)) {
      if (worker === COMPUTE_WORKER) {
        if (rest === "deployments") return { deployments: [{ versions: [{ version_id: COMPUTE_VERSION, percentage: 100 }] }] };
        if (rest === `versions/${COMPUTE_VERSION}`) return structuredClone(COMPUTE_STAND_IN);
        return refuse(`request_not_listed:${method} ${path}`);
      }
      const value = await provider.request(method, mapped);
      return rest.startsWith("versions/") ? readVersion(value) : value;
    }
    if (api === "scripts" && (RELEASED.includes(worker!) || worker === MAINTENANCE_WORKER)) {
      if (method === "POST" && rest === "domains/changeset?replace_state=true") {
        return readChanges(await provider.request(method, mapped, origins(body)));
      }
      if (method === "PUT" && rest === "domains/records" && record(body)) {
        return await provider.request(method, mapped, { ...body, origins: origins(body.origins) });
      }
    }
    if (api === "scripts" && RELEASED.includes(worker!) &&
        ((method === "PUT" && rest === "schedules") || (method === "POST" && /^deployments(?:\?force=true)?$/u.test(rest)))) {
      return await provider.request(method, mapped, body);
    }
    if (api === "workers" && worker === AUTH_PRODUCTION_WORKER && method === "POST" && rest === "versions") {
      await verifyDatabases();
      return await provider.request(method, mapped, authUpload(body));
    }
    if (api === "workers" && worker === WEB.workerName && method === "DELETE" && /^versions\/[0-9a-f-]{36}$/u.test(rest)) {
      return await provider.request(method, mapped);
    }
    return refuse(`request_not_listed:${method} ${path}`);
  };

  const authUpload = (body: unknown): unknown => {
    if (!record(body)) return refuse("upload_invalid");
    for (const entry of rows(body.bindings)) {
      if (entry.type === "d1") assertDatabases([entry.id]);
      // Variables keep the production values that the Worker checks. They are data, not targets.
      else if (!["plain_text", "version_metadata", "inherit"].includes(String(entry.type))) return refuse(`binding_not_listed:${String(entry.type)}`);
    }
    return { ...body, modules: rows(body.modules).map((entry) => ({ ...entry,
      content_base64: Buffer.from(rehearsalModule(Buffer.from(String(entry.content_base64), "base64").toString("utf8"), names)).toString("base64") })) };
  };

  return {
    ci: provider.ci,
    request,
    async controlSchemaHead(selected) {
      assertDatabases(Object.values(selected));
      await verifyDatabases();
      return await provider.controlSchemaHead(selected);
    },
    fetch: Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const disposable = hosts.get(url.host);
      if (url.protocol !== "https:" || !disposable) return refuse(`hostname_not_listed:${url.host}`);
      url.host = disposable;
      return await provider.fetch(url, init);
    }, { preconnect: fetch.preconnect }),
  };
}

/**
 * The Workers answer only for their production origin. The uploaded copy gets a
 * few lines that turn the disposable hostnames into the production ones for
 * incoming requests, and back for outgoing fetches, so that it neither needs
 * nor contacts the production hostnames. Everything else is the built file.
 * A minified file has its export in the middle of a line.
 */
export function rehearsalModule(source: string, names: RehearsalNames): string {
  const blocks = [...source.matchAll(/(?<![\w$.])export\s*\{[^}]*\};?/gu)].filter((block) => /\sas\s+default\b/u.test(block[0]));
  const main = /([A-Za-z_$][\w$]*)\s+as\s+default\b/u.exec(blocks[0]?.[0] ?? "")?.[1];
  if (blocks.length !== 1 || !main) return refuse("module_default_export_not_found");
  const hosts = Object.fromEntries(rehearsalHosts(names));
  const head = `const __rehearsalOut = ${JSON.stringify(hosts)};
const __rehearsalIn = Object.fromEntries(Object.entries(__rehearsalOut).map(([a, b]) => [b, a]));
const __rehearsalMove = (request, hosts) => {
  const url = new URL(request.url);
  if (!Object.hasOwn(hosts, url.hostname)) return request;
  url.hostname = hosts[url.hostname];
  const moved = new Request(url, request);
  if (moved.headers.has("host")) moved.headers.set("host", url.host);
  return moved;
};
const __rehearsalFetch = globalThis.fetch;
globalThis.fetch = (input, init) => Object.hasOwn(__rehearsalOut, new URL(input.url ?? input).hostname)
  ? __rehearsalFetch.call(globalThis, __rehearsalMove(new Request(input, init), __rehearsalOut))
  : __rehearsalFetch.call(globalThis, input, init);
`;
  const tail = `const __rehearsalDefault = Object.fromEntries(Object.keys(${main}).map((key) => [key, (...args) => ${main}[key](...args)]));
__rehearsalDefault.fetch = (request, ...rest) => ${main}.fetch(__rehearsalMove(request, __rehearsalIn), ...rest);
`;
  const at = blocks[0]!.index;
  const exports = blocks[0]![0].replace(/[A-Za-z_$][\w$]*(\s+as\s+default\b)/u, "__rehearsalDefault$1");
  return `${head}${source.slice(0, at)}${tail}${exports}${source.slice(at + blocks[0]![0].length)}`;
}

const CONFIG_KEYS = ["name", "main", "minify", "compatibility_date", "compatibility_flags", "workers_dev", "preview_urls", "routes", "assets",
  "version_metadata", "observability", "ratelimits", "d1_databases", "r2_buckets", "services", "durable_objects", "triggers", "vars", "logpush", "placement", "limits"];

/** The Web upload config, renamed and then checked as Wrangler will read it. */
export function rehearsalWebConfig(source: string, names: RehearsalNames): string {
  const workers = rehearsalWorkers(names);
  const output = source
    .replace(/^name = "([^"]+)"$/mu, (_, name: string) => `name = ${JSON.stringify(workers.get(name) ?? refuse("config_name_invalid"))}`)
    .replace(/^service = "([^"]+)"$/gmu, (_, name: string) => `service = ${JSON.stringify(workers.get(name) ?? refuse(`service_not_listed:${name}`))}`)
    .replace(/^pattern = "([^"]+)"$/gmu, (_, name: string) => `pattern = ${JSON.stringify(rehearsalHosts(names).get(name) ?? refuse(`hostname_not_listed:${name}`))}`);
  const config = Bun.TOML.parse(output) as Record<string, unknown>;
  const list = (value: unknown): ProductionRecord[] => value === undefined ? [] : Array.isArray(value) && value.every(record) ? value : refuse("config_invalid");
  const unknown = Object.keys(config).filter((key) => !CONFIG_KEYS.includes(key));
  if (unknown.length) return refuse(`config_section_not_listed:${unknown.join(",")}`);
  const disposable = [...workers.values()];
  if (config.name !== workers.get(WEB.workerName) || config.workers_dev !== false || config.preview_urls !== false ||
      !list(config.services).every((entry) => disposable.includes(String(entry.service))) ||
      !list(config.routes).every((entry) => entry.pattern === names.webHostname) ||
      !list(config.d1_databases).every((entry) => [names.accountsDatabaseId, names.controlDatabaseId].includes(String(entry.database_id))) ||
      !list(config.r2_buckets).every((entry) => String(entry.bucket_name).startsWith(`${names.prefix}-`)) ||
      !list(config.ratelimits).every((entry) => RATE_LIMIT_NAMESPACE.test(String(entry.namespace_id))) ||
      !record(config.durable_objects) || !list(config.durable_objects.bindings).every((entry) => entry.script_name === undefined)) {
    return refuse("config_not_disposable");
  }
  return output;
}

/** Runs the release's own commands; only the upload gets renamed copies. */
export function rehearsalCommand(command: PlatformReleaseCommand, provider: ProductionProvider, names: RehearsalNames): PlatformReleaseCommand {
  return async (argv, stdin, cwd, environment) => {
    // The other commands build and check locally.
    if (!argv.some((value) => value.endsWith("wrangler")) || argv.includes("--dry-run")) return await command(argv, stdin, cwd, environment);
    const upload = argv.indexOf("upload");
    const config = argv.indexOf("--config") + 1;
    if (upload < 1 || argv[upload - 1] !== "versions" || argv[upload + 2] !== "--no-bundle" || config === 0) return refuse("upload_command_invalid");
    // The same database check as for every other write.
    await provider.controlSchemaHead({ TAKOSUMI_ACCOUNTS_DB: names.accountsDatabaseId, TAKOSUMI_CONTROL_DB: names.controlDatabaseId });
    const directory = mkdtempSync(join(tmpdir(), "takosumi-rehearsal-"));
    try {
      const entry = join(directory, "entry-worker.js");
      const path = join(directory, "wrangler.toml");
      writeFileSync(entry, rehearsalModule(readFileSync(argv[upload + 1]!, "utf8"), names), { mode: 0o600 });
      const source = rehearsalWebConfig(readFileSync(argv[config]!, "utf8"), names);
      writeFileSync(path, source, { mode: 0o600 });
      return await command(argv.map((value, index) => index === upload + 1 ? entry : index === config ? path : value), stdin, cwd, environment);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
}
