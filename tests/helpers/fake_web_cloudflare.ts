import { expect } from "bun:test";
import { WEB_PRODUCTION_SECRETS, type WebProductionRuntime } from "../../scripts/web-production-release.ts";
import { PRODUCTION_CONTROL_SCHEMA_MAX } from "../../scripts/lib/production-worker-provider.ts";

export const OLD = "11111111-1111-4111-8111-111111111111";
export const NEW = "22222222-2222-4222-8222-222222222222";
export const NEXT = "77777777-7777-4777-8777-777777777777";
export const CONTROL = "33333333-3333-4333-8333-333333333333";
export const COMPUTE = "44444444-4444-4444-8444-444444444444";
export const AUTH = "55555555-5555-4555-8555-555555555555";
const ACCOUNTS_DB = "66666666-6666-4666-8666-666666666666";
export const CONTROL_DB = "88888888-8888-4888-8888-888888888888";
export const ZONE = "a".repeat(32);
export const COMMIT = "c".repeat(40);
export const IMAGE = `sha256:${"b".repeat(64)}`;
export const HOST = "app.takosumi.com";
export const CRON = "*/5 * * * *";
export const LEGACY_SECRET = "TAKOSUMI_LEGACY_SECRET";

export type Json = Record<string, any>;

export const CONFIG = `name = "takosumi"
compatibility_date = "2026-04-01"
compatibility_flags = ["nodejs_compat", "enable_request_signal"]
minify = true
workers_dev = false
preview_urls = false

[[routes]]
pattern = "${HOST}"
custom_domain = true

[assets]
binding = "ASSETS"
not_found_handling = "single-page-application"
run_worker_first = true

[observability]
enabled = true
head_sampling_rate = 1

[[d1_databases]]
binding = "TAKOSUMI_ACCOUNTS_DB"
database_name = "accounts"
database_id = "${ACCOUNTS_DB}"

[[d1_databases]]
binding = "TAKOSUMI_CONTROL_DB"
database_name = "control"
database_id = "${CONTROL_DB}"

[[r2_buckets]]
binding = "R2_STATE"
bucket_name = "state"

[[services]]
binding = "TAKOSUMI_CAPSULE_OWNER_SUBJECT"
service = "takosumi-auth"
entrypoint = "CapsuleOwnerSubject"

[[services]]
binding = "TAKOSUMI_FEDERATED_ASSERTION_ISSUER"
service = "takosumi-auth"
entrypoint = "AccountsFederatedAssertion"

[[services]]
binding = "TAKOSUMI_EXECUTION_HOST"
service = "takoserver-control"
entrypoint = "TakosumiExecutionHost"

[[services]]
binding = "TAKOSUMI_WEB_BILLING"
service = "takoserver-control"
entrypoint = "TakosumiWebBilling"

[[durable_objects.bindings]]
name = "RUN_OWNER"
class_name = "OpenTofuRunOwnerObject"

[[migrations]]
tag = "v1"
new_sqlite_classes = ["OpenTofuRunOwnerObject"]

[[migrations]]
tag = "v9"
deleted_classes = ["Retired"]

[triggers]
crons = ["${CRON}"]

[version_metadata]
binding = "TAKOSUMI_VERSION_METADATA"

[vars]
TAKOSUMI_ENVIRONMENT = "production"
TAKOSUMI_PLATFORM_EXTENSIONS = "[]"
TAKOSUMI_TAKOFORM_RUNNER_MODE = "required"
TAKOSUMI_FORBID_LOCAL_EXEC = "true"
TAKOSUMI_TAKOFORM_RUNNER_IMAGE = "ghcr.io/takos-inc/takosumi-runner@${IMAGE}"
TAKOSUMI_WEB_BILLING_CHECKOUT_ORIGIN = "https://pay.example.test"
TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN = "https://account.takoserver.com"
TAKOSUMI_SHARED_AUTH_PROFILE = "shared-account"
TAKOSUMI_SHARED_AUTH_ORIGIN = "https://${HOST}"
TAKOSUMI_SHARED_AUTH_ISSUER = "https://auth.takos.jp"
TAKOSUMI_SHARED_AUTH_CLIENT_ID = "takosumi-hosted-production-v1"

[[ratelimits]]
name = "HOSTED_OIDC_LOGIN_GLOBAL_RATE_LIMITER"
namespace_id = "101"
[ratelimits.simple]
limit = 120
period = 60

[[ratelimits]]
name = "HOSTED_OIDC_LOGIN_IP_RATE_LIMITER"
namespace_id = "102"
[ratelimits.simple]
limit = 20
period = 60
`;

export const plain = (name: string, text: string) => ({ name, type: "plain_text", text });
const service = (name: string, target: string, entrypoint?: string) => ({
  name, type: "service", service: target, environment: "production", ...(entrypoint ? { entrypoint } : {}),
});

function bindingsOf(source: string): Json[] {
  const config = Bun.TOML.parse(source) as Json;
  return [
    { name: "ASSETS", type: "assets" },
    { name: "TAKOSUMI_VERSION_METADATA", type: "version_metadata" },
    ...config.ratelimits.map((entry: Json) => ({ ...entry, type: "ratelimit" })),
    ...config.d1_databases.map((entry: Json) => ({ name: entry.binding, type: "d1", id: entry.database_id, database_id: entry.database_id })),
    ...config.r2_buckets.map((entry: Json) => ({ name: entry.binding, type: "r2_bucket", bucket_name: entry.bucket_name })),
    ...config.services.map((entry: Json) => service(entry.binding, entry.service, entry.entrypoint)),
    ...config.durable_objects.bindings.map((entry: Json) => ({ ...entry, type: "durable_object_namespace", namespace_id: "d".repeat(32) })),
    ...Object.entries(config.vars).map(([name, text]) => plain(name, String(text))),
  ];
}

/** Provider stand-in. Wrangler's `versions upload` is the `package().upload` seam. */
export class FakeWebCloudflare {
  readonly calls: string[] = [];
  readonly deployed: Record<string, string[]> = {
    takosumi: [OLD], "takoserver-control": [CONTROL], "takoserver-compute": [COMPUTE], "takosumi-auth": [AUTH],
  };
  readonly versions = new Map<string, Json>();
  /** Newest upload first, as the provider lists them. */
  history: Json[] = [{ id: OLD, number: 1, annotations: { "workers/triggered_by": "version_upload" } }];
  domains: Json[] = [HOST, "auth.takos.jp", "store.takosumi.com"].map((hostname) => ({
    hostname, zone_id: ZONE, service: "takos-maintenance", enabled: true, previews_enabled: false,
  }));
  crons: string[] = [];
  zoneRoutes: Json[] = [];
  subdomain = { enabled: false, previews_enabled: false };
  settings: Json = { logpush: false, tags: null };
  scripts: Json[] = ["takosumi", "takosumi-staging", "takoserver-control"].map((id) => ({ id, etag: `${id}-1` }));
  head = PRODUCTION_CONTROL_SCHEMA_MAX;
  readonly source = { commit: COMMIT, clean: true, merged: true };
  ci = false;
  publicStatus = 200;
  nextId = NEW;
  uploads = 0;
  disposed = 0;
  /** How the changeset marks a hostname it leaves alone. Undocumented by Cloudflare. */
  unchangedRow: Json = { modified: false };
  before: (key: string) => void = () => {};
  alterUpload: (bindings: Json[]) => Json[] = (bindings) => bindings;

  constructor() {
    const old = bindingsOf(CONFIG).filter((entry) => !["TAKOSUMI_EXECUTION_HOST", "TAKOSUMI_FEDERATED_ASSERTION_ISSUER",
      "TAKOSUMI_WEB_BILLING", "TAKOSUMI_WEB_BILLING_CHECKOUT_ORIGIN"].includes(entry.name))
      .map((entry) => entry.name === "TAKOSUMI_TAKOFORM_RUNNER_IMAGE" ? { ...entry, text: "older" } : entry);
    this.versions.set(OLD, this.web(OLD, [...old, plain("TAKOSUMI_ALLOWED_PROVIDERS", "*"),
      ...[...WEB_PRODUCTION_SECRETS, LEGACY_SECRET].map((name) => ({ name, type: "secret_text" }))], {}));
    this.versions.set(CONTROL, { id: CONTROL, resources: {
      script: { handlers: ["fetch"], named_handlers: [
        { name: "TakosumiExecutionHost", handlers: ["fetch"] },
        { name: "TakosumiWebBilling", handlers: ["fetch", "webBilling"] },
        { name: "ComputeFundedHost", handlers: ["fetch"] },
      ] },
      bindings: [service("COMPUTE_CONTAINER", "takoserver-compute"), plain("DEPLOY_ENVIRONMENT", "production"),
        plain("WORKER_SURFACE", "takoserver-control"), plain("COMPUTE_RUNNER_DIGEST", IMAGE),
        plain("COMPUTE_IMAGE_DIGEST", IMAGE), plain("COMPUTE_INSTANCE", "basic"), plain("COMPUTE_ENABLE_INTERNET", "true")],
    } });
    this.versions.set(COMPUTE, { id: COMPUTE, resources: {
      script: { handlers: ["fetch"], named_handlers: [] },
      script_runtime: { containers: [{ class_name: "TakoserverComputeContainerObject", name: "takoserver-compute",
        images: { runner: `registry.cloudflare.com/${ZONE}/takoserver-production-runner@${IMAGE}` } }] },
      bindings: [{ name: "COMPUTE_CONTAINER_DO", type: "durable_object_namespace", class_name: "TakoserverComputeContainerObject", namespace_id: ZONE },
        service("COMPUTE_FUNDED_HOST", "takoserver-control", "ComputeFundedHost"), plain("DEPLOY_ENVIRONMENT", "production"),
        plain("WORKER_SURFACE", "takoserver-compute"), plain("COMPUTE_IMAGE_NAME", "runner"), plain("COMPUTE_IMAGE_DIGEST", IMAGE),
        plain("COMPUTE_INSTANCE", "basic"), plain("COMPUTE_ENABLE_INTERNET", "true")],
    } });
    this.versions.set(AUTH, { id: AUTH, resources: { bindings: [], script: { handlers: ["fetch"], named_handlers: [
      { name: "CapsuleOwnerSubject", handlers: ["ownerSubject"] },
      { name: "AccountsFederatedAssertion", handlers: ["issueForHostedSession", "isHostedGrantCurrent", "revokeHostedGrantForSession"] },
    ] } } });
  }

  web(id: string, bindings: Json[], annotations: Json): Json {
    return { id, annotations, resources: {
      bindings,
      script: { etag: "e", handlers: ["fetch", "scheduled"], last_deployed_from: "wrangler",
        named_handlers: [{ name: "OpenTofuRunOwnerObject", handlers: ["class"] }] },
      script_runtime: { compatibility_date: "2026-04-01", compatibility_flags: ["nodejs_compat", "enable_request_signal"],
        migration_tag: "v9", usage_model: "standard",
        assets: { not_found_handling: "single-page-application", serve_directly: false, raw_run_worker_first: true } },
    } };
  }

  get writes(): string[] {
    return this.calls.filter((call) => !call.startsWith("GET "));
  }

  get runtime(): WebProductionRuntime {
    return {
      ci: this.ci,
      wait: async () => {},
      source: async () => this.source,
      controlSchemaHead: async (databases) => {
        expect(databases).toEqual({ TAKOSUMI_ACCOUNTS_DB: ACCOUNTS_DB, TAKOSUMI_CONTROL_DB: CONTROL_DB });
        return this.head;
      },
      package: async () => ({
        entryDigest: `sha256:${"1".repeat(64)}`,
        dashboardDigest: `sha256:${"2".repeat(64)}`,
        dispose: () => { this.disposed += 1; },
        upload: async (source, tag, message) => {
          this.calls.push("UPLOAD");
          this.uploads += 1;
          this.before("UPLOAD");
          const id = this.nextId;
          const latest = this.versions.get(this.history[0]!.id)!;
          const secrets = latest.resources.bindings.filter((entry: Json) => entry.type === "secret_text");
          const annotations = { "workers/tag": tag, "workers/message": message, "workers/triggered_by": "version_upload" };
          this.versions.set(id, this.web(id, this.alterUpload([...bindingsOf(source), ...secrets]), annotations));
          this.history.unshift({ id, number: this.history[0]!.number + 1, annotations });
          return id;
        },
      }),
      publicGet: async (path) => {
        const headers = { "x-takosumi-version-id": this.owner() === "takosumi" ? this.deployed.takosumi![0]! : "" };
        if (this.publicStatus !== 200) return new Response(null, { status: this.publicStatus, headers });
        if (path.startsWith("/auth/oidc/login")) {
          return new Response(null, { status: 302, headers: { ...headers, location: "https://auth.takos.jp/oauth/authorize?x=1" } });
        }
        return Response.json({ product: "takosumi", endpoints: { api: `https://${HOST}/api/v1`,
          capabilities: `https://${HOST}/api/v1/capabilities` } }, { headers });
      },
      request: async (method, path, body) => {
        const key = `${method} ${path}`;
        this.calls.push(key);
        this.before(key);
        const value = body as Json;
        const domain = /^\/workers\/scripts\/([a-z-]+)\/domains\/(changeset|records)/u.exec(path);
        if (domain) {
          const origins = (domain[2] === "changeset" ? value : value.origins) as Json[];
          const names = origins.map((entry) => entry.hostname);
          const moving = this.domains.filter((entry) => names.includes(entry.hostname));
          if (domain[2] === "changeset") {
            return { added: [], conflicting: [], affected_zones: ["0".repeat(32)],
              removed: this.domains.filter((entry) => entry.service === domain[1] && !names.includes(entry.hostname)),
              updated: moving.map((entry) => entry.service !== domain[1] ? { hostname: entry.hostname, modified: true }
                : { hostname: entry.hostname, ...this.unchangedRow }) };
          }
          for (const entry of moving) entry.service = domain[1];
          return {};
        }
        if (key === "GET /workers/domains") return structuredClone(this.domains);
        if (key === "GET /workers/scripts") return structuredClone(this.scripts);
        if (key === `GET /zones/${ZONE}/workers/routes`) return structuredClone(this.zoneRoutes);
        if (key === "GET /workers/scripts/takosumi/subdomain") return { ...this.subdomain };
        if (key === "GET /workers/scripts/takosumi/script-settings") return structuredClone(this.settings);
        if (path === "/workers/scripts/takosumi/schedules") {
          if (method === "PUT") this.crons = (body as Json[]).map((entry) => entry.cron);
          return { schedules: this.crons.map((cron) => ({ cron })) };
        }
        if (key.startsWith("GET /workers/scripts/takosumi/versions?")) return { items: structuredClone(this.history) };
        const deployments = /^\/workers\/scripts\/([a-z-]+)\/deployments(?:\?force=true)?$/u.exec(path);
        if (deployments) {
          const list = this.deployed[deployments[1]!];
          if (!list) throw new Error("web_production_provider_get_failed:404");
          if (method === "POST") {
            expect(deployments[1]).toBe("takosumi");
            list.unshift(value.versions[0].version_id);
          }
          return { deployments: list.map((id) => ({ versions: [{ version_id: id, percentage: 100 }] })) };
        }
        const version = /\/versions\/([a-f0-9-]+)$/u.exec(path);
        if (version && method === "DELETE") {
          this.history = this.history.filter((entry) => entry.id !== version[1]);
          this.versions.delete(version[1]!);
          return null;
        }
        if (version && this.versions.has(version[1]!)) return structuredClone(this.versions.get(version[1]!));
        throw new Error(`unexpected ${key}`);
      },
    };
  }

  owner(): string {
    return this.domains.find((entry) => entry.hostname === HOST)!.service;
  }
  /** Change a served binding of a dependency. */
  set(id: string, name: string, change: Json): void {
    Object.assign(this.versions.get(id)!.resources.bindings.find((entry: Json) => entry.name === name), change);
  }
}
