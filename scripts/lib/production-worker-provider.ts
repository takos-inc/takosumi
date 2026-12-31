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
export type ProductionRequest = (method: "GET" | "POST" | "PUT", path: string, body?: unknown) => Promise<unknown>;
export type ProductionRecord = Readonly<Record<string, unknown>>;

export interface ProductionProvider {
  readonly request: ProductionRequest;
  readonly fetch: typeof fetch;
  /** Read-only: Accounts v5, a complete Control ledger and no active fence. */
  readonly controlSchemaHead: (databases: Readonly<Record<string, string>>) => Promise<number>;
  readonly ci: boolean;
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

/**
 * Moves the hostname with the two requests Wrangler uses. A plain
 * PUT /workers/domains refuses a hostname another Worker already holds. The
 * changeset must be exactly this one move before anything is written.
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
  const updated = productionRecords(changes.updated, fail).filter((entry) => entry.modified !== false);
  if (productionRecords(changes.added, fail).length || productionRecords(changes.removed, fail).length ||
      productionRecords(changes.conflicting, fail).length ||
      updated.length !== 1 || updated[0]!.hostname !== input.hostname) {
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
      if (!response.ok || !record(value) || value.success !== true || !Object.hasOwn(value, "result")) {
        return fail(`provider_${method.toLowerCase()}_failed:${response.status}`);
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
