/** Provider reads and the one hostname move shared by the production lanes. */
import { ensureAccountsD1WorkerSchema } from "../../deploy/accounts-cloudflare/src/d1-schema-gate.ts";
import { CloudflareD1RestTransport } from "../../deploy/cloudflare/d1-rest-transport.ts";
import { assertControlD1MaintenanceInactive } from "../../core/adapters/storage/control-d1/maintenance.ts";
import { verifyD1OpenTofuLedgerSchemaPredeployed } from "../../core/adapters/storage/control-d1/store.ts";

export const MAINTENANCE_WORKER = "takos-maintenance";
/** Newest Control schema this source can read. Recorded in every production
 * Version so a later rollback can refuse one that would fail on the live D1. */
export const PRODUCTION_CONTROL_SCHEMA_MAX = 85;
export const VERSION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

/** Each lane reports failures under its own prefix. */
export type ProductionFail = (code: string) => never;
export type ProductionRequest = (method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown) => Promise<unknown>;
export type ProductionRecord = Readonly<Record<string, unknown>>;

export interface ProductionProvider {
  readonly request: ProductionRequest;
  readonly fetch: typeof fetch;
  /** Read-only: Accounts v5, a complete Control ledger and no active fence. */
  readonly controlSchemaHead: (databases: Readonly<Record<string, string>>) => Promise<number>;
  readonly ci: boolean;
}

/** Cloudflare refused a deployment with error 10220: a secret changed after the
 * selected Version was uploaded. Nothing was deployed. `names` is empty when
 * the response did not list them in the form Wrangler reads. */
export class ProductionSecretsChangedError extends Error {
  constructor(readonly names: readonly string[]) {
    super("production_secrets_changed");
  }
}

function changedSecretNames(message: string): string[] {
  const names = /The following secrets have changed:\s*([^\n]+)/u.exec(message)?.[1]
    ?.replace(/\s*\[code: \d+\]\s*$/u, "").replace(/\.\s*$/u, "").split(",").map((name) => name.trim()) ?? [];
  return names.every((name) => /^[A-Za-z_][\w.-]{0,254}$/u.test(name)) ? [...new Set(names)].sort() : [];
}

/** The exact text an operator must pass to deploy over these changed secrets. */
export function productionSecretConfirmation(worker: string, scope: string, names: readonly string[]): string {
  return `${worker}:force-secrets:${scope}:${names.join(",")}`;
}

/** What a 10220 refusal adds to the report of the command that received it. */
export function productionSecretRefusal(error: unknown, worker: string, scope: string): Record<string, unknown> {
  if (!(error instanceof ProductionSecretsChangedError)) return {};
  return {
    changedSecrets: error.names,
    ...(error.names.length ? {
      secretConfirmation: productionSecretConfirmation(worker, scope, error.names),
      next: "the selected Version serves the secret values it was uploaded with; to accept that, run the same command again and add --confirm-secrets",
    } : { next: "Cloudflare did not list the secrets in a readable form; forcing is refused" }),
  };
}

/**
 * Serves one Version. Wrangler answers error 10220 by asking and then sending
 * the request again with `?force=true`. Here the forced request needs the
 * confirmation text that names exactly the secrets Cloudflare lists now.
 */
export async function deployProductionVersion(
  request: ProductionRequest,
  input: { readonly worker: string; readonly version: string; readonly scope: string; readonly confirmSecrets?: string },
): Promise<void> {
  const path = `/workers/scripts/${input.worker}/deployments`;
  const body = { strategy: "percentage", versions: [{ version_id: input.version, percentage: 100 }] };
  try {
    await request("POST", path, body);
    return;
  } catch (error) {
    if (!(error instanceof ProductionSecretsChangedError) || error.names.length === 0 ||
        input.confirmSecrets !== productionSecretConfirmation(input.worker, input.scope, error.names)) throw error;
  }
  await request("POST", `${path}?force=true`, body);
}

const READ_ATTEMPTS = 12;
const READ_INTERVAL_MS = 5_000;

/** A coded refusal is final; a 404, a server error or a lost connection is not. */
function transientRead(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /_provider_get_failed:(?:404|408|429|5\d\d)(?::|$)/u.test(message) || !/^[a-z0-9]+(?:_[a-z0-9]+)+(?::|$)/u.test(message);
}

/** Repeats a read, never a write, for about one minute. Returns the last value
 * when it did not settle, so the caller names the mismatch. */
export async function pollProductionRead<T>(
  read: () => Promise<T>, wait: (milliseconds: number) => Promise<void>, settled: (value: T) => boolean = () => true,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const value = await read();
      if (settled(value) || attempt >= READ_ATTEMPTS) return value;
    } catch (error) {
      if (attempt >= READ_ATTEMPTS || !transientRead(error)) throw error;
    }
    await wait(READ_INTERVAL_MS);
  }
}

/** The schedule API returns the configuration, not what the edge runs. */
export function productionCronReport(configured: readonly string[]): Record<string, unknown> {
  return {
    configured,
    observed: "not_checked",
    propagation: "Cloudflare may take up to 15 minutes to start or stop scheduled runs after a change",
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function productionRecords(value: unknown, fail: ProductionFail): ProductionRecord[] {
  if (!Array.isArray(value) || value.some((entry) => !record(entry))) return fail("provider_response_invalid");
  return value as ProductionRecord[];
}

/** The one Version that serves every request of a Worker. */
export async function readProductionServingVersion(
  request: ProductionRequest, worker: string, fail: ProductionFail,
): Promise<string> {
  const value = await request("GET", `/workers/scripts/${worker}/deployments`);
  const latest = record(value) ? productionRecords(value.deployments, fail)[0] : undefined;
  const versions = latest ? productionRecords(latest.versions, fail) : [];
  const id = versions[0]?.version_id;
  if (versions.length !== 1 || versions[0]!.percentage !== 100 || typeof id !== "string" || !VERSION_ID.test(id)) {
    return fail("serving_version_invalid");
  }
  return id;
}

/** A zone route overrides a custom domain, so a pattern that matches a hostname
 * matters even when another Worker owns it. */
export function routePatternCoversHost(pattern: unknown, hostname: string): boolean {
  const host = String(pattern).replace(/^[a-z*]+:\/\//u, "").split("/")[0]!;
  return new RegExp(`^${host.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/gu, "\\$&")).join(".*")}$`, "u").test(hostname);
}

/** The Worker that holds a public hostname: the lane's own or maintenance. */
export function productionHostOwner(
  domains: readonly ProductionRecord[], hostname: string, worker: string, fail: ProductionFail,
): { readonly service: string; readonly zone: string } {
  const hosts = domains.filter((entry) => entry.hostname === hostname);
  const zone = hosts[0]?.zone_id;
  const service = hosts[0]?.service;
  if (hosts.length !== 1 || typeof zone !== "string" || !/^[a-f0-9]{32}$/u.test(zone)) return fail("hostname_unavailable");
  if (service !== MAINTENANCE_WORKER && service !== worker) return fail("hostname_owned_by_another_worker");
  return { service, zone };
}

/**
 * Moves the hostname with the two requests Wrangler uses. A plain
 * PUT /workers/domains refuses a hostname another Worker already holds. The
 * target's other hostnames must be resent, because the request replaces its
 * whole set; the changeset must leave each of them as it is.
 */
export async function moveProductionHostname(
  request: ProductionRequest,
  input: { readonly hostname: string; readonly target: string; readonly domains: readonly ProductionRecord[] },
  fail: ProductionFail,
): Promise<void> {
  const origins = input.domains
    .filter((entry) => entry.service === input.target || entry.hostname === input.hostname)
    .map((entry) => ({
      hostname: entry.hostname,
      zone_id: entry.zone_id,
      enabled: entry.enabled ?? true,
      previews_enabled: entry.previews_enabled ?? false,
    }));
  const path = `/workers/scripts/${input.target}/domains`;
  const changes = await request("POST", `${path}/changeset?replace_state=true`, origins);
  if (!record(changes)) return fail("hostname_changeset_invalid");
  const updated = productionRecords(changes.updated, fail);
  // Wrangler treats only a truthy `modified` as a change. A row without it is
  // an unchanged hostname, which the target must already hold.
  const unchanged = (entry: ProductionRecord): boolean => {
    const held = origins.find((origin) => origin.hostname === entry.hostname);
    return held !== undefined && entry.hostname !== input.hostname &&
      (entry.modified === undefined || entry.modified === null || entry.modified === false) &&
      (entry.service === undefined || entry.service === input.target) &&
      (["zone_id", "enabled", "previews_enabled"] as const).every((name) =>
        entry[name] === undefined || entry[name] === held[name]);
  };
  const moved = updated.filter((entry) => entry.modified === true);
  if (productionRecords(changes.added, fail).length || productionRecords(changes.removed, fail).length ||
      productionRecords(changes.conflicting, fail).length ||
      new Set(updated.map((entry) => entry.hostname)).size !== updated.length ||
      moved.length !== 1 || moved[0]!.hostname !== input.hostname ||
      !updated.every((entry) => entry === moved[0] || unchanged(entry))) {
    return fail("hostname_changeset_unexpected");
  }
  await request("PUT", `${path}/records`, {
    override_scope: true,
    override_existing_origin: true,
    override_existing_dns_record: false,
    origins,
  });
}

export function parseProductionOptions(
  argv: readonly string[], allowed: readonly string[], required: readonly string[], fail: ProductionFail,
): Record<string, string> {
  const values: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index]!;
    const value = argv[index + 1];
    if (!allowed.includes(name) || !value || value.startsWith("--") || Object.hasOwn(values, name)) return fail("arguments_invalid");
    values[name] = value;
  }
  if (required.some((name) => !Object.hasOwn(values, name))) return fail("arguments_invalid");
  for (const name of ["--predecessor", "--version"]) {
    if (values[name] !== undefined && !VERSION_ID.test(values[name]!)) return fail("arguments_invalid");
  }
  return values;
}

export async function readProductionSource(root: string): Promise<{ commit: string; clean: boolean; merged: boolean }> {
  const { inspectAccountsD1SourceCheckout } = await import("../../cli/src/cli-accounts-commands.ts");
  const source = await inspectAccountsD1SourceCheckout({ sourceRoot: root });
  const merged = Bun.spawnSync(["git", "-C", root, "merge-base", "--is-ancestor", source.commit, "origin/main"], { stdout: "ignore", stderr: "ignore" });
  return { commit: source.commit, clean: !source.status, merged: merged.exitCode === 0 };
}

/** The fixed code of a failure, or undefined for any other error text. */
export function productionFailureCode(error: unknown): string | undefined {
  return error instanceof Error && /^[a-z0-9]+(?:_[a-z0-9]+)+(?::[A-Za-z0-9_./:-]{1,100})?$/u.test(error.message)
    ? error.message : undefined;
}

export function productionProvider(env: NodeJS.ProcessEnv, fail: ProductionFail): ProductionProvider {
  const token = env.CLOUDFLARE_API_TOKEN;
  const account = env.CLOUDFLARE_ACCOUNT_ID ?? "";
  if (!token || !/^[a-f0-9]{32}$/u.test(account)) return fail("credentials_required");
  const bounded = Object.assign(
    (url: RequestInfo | URL, init?: RequestInit) =>
      fetch(url, { redirect: "error", ...init, signal: AbortSignal.timeout(20_000) }),
    { preconnect: fetch.preconnect },
  );
  return {
    ci: Boolean(env.CI && env.CI !== "false" && env.CI !== "0") || Boolean(env.GITHUB_ACTIONS),
    fetch: bounded,
    async request(method, path, body) {
      const prefix = path.startsWith("/zones/") ? "" : `/accounts/${account}`;
      const response = await bounded(`https://api.cloudflare.com/client/v4${prefix}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const value: unknown = await response.json().catch(() => null);
      const errors = record(value) && Array.isArray(value.errors) ? value.errors.filter(record) : [];
      const changed = errors.find((entry) => entry.code === 10220);
      if (method === "POST" && /\/deployments(?:\?force=true)?$/u.test(path) && changed) {
        throw new ProductionSecretsChangedError(changedSecretNames(String(changed.message)));
      }
      if (method === "DELETE" && response.ok && record(value) && value.success === true) return null;
      if (!response.ok || !record(value) || value.success !== true || !Object.hasOwn(value, "result")) {
        // Codes name the cause. Messages can contain account data.
        const codes = errors.map((entry) => entry.code).filter((code) => Number.isSafeInteger(code)).slice(0, 4);
        return fail(`provider_${method.toLowerCase()}_failed:${[response.status, ...codes].join(":")}`);
      }
      return value.result;
    },
    async controlSchemaHead(databases) {
      const database = (name: string) =>
        new CloudflareD1RestTransport({ accountId: account, databaseId: databases[name]!, apiToken: token, fetch: bounded });
      if ((await ensureAccountsD1WorkerSchema(database("TAKOSUMI_ACCOUNTS_DB"))).headVersion !== 5) return fail("accounts_v5_required");
      const control = database("TAKOSUMI_CONTROL_DB");
      await verifyD1OpenTofuLedgerSchemaPredeployed(control);
      await assertControlD1MaintenanceInactive(control);
      const row = await control.prepare("select max(version) as head from schema_migrations").first<{ head: number }>();
      return typeof row?.head === "number" ? row.head : fail("control_schema_unreadable");
    },
  };
}
