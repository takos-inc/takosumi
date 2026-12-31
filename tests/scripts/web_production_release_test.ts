import { describe, expect, test } from "bun:test";
import {
  applyWebProduction,
  closeWebProduction,
  openWebProduction,
  rollbackWebProduction,
  WEB_PRODUCTION_SECRETS,
  WebProductionIncompleteError,
  type WebProductionRuntime,
} from "../../scripts/web-production-release.ts";
import { PRODUCTION_CONTROL_SCHEMA_MAX } from "../../scripts/lib/production-worker-provider.ts";

const OLD = "11111111-1111-4111-8111-111111111111";
const NEW = "22222222-2222-4222-8222-222222222222";
const NEXT = "77777777-7777-4777-8777-777777777777";
const CONTROL = "33333333-3333-4333-8333-333333333333";
const COMPUTE = "44444444-4444-4444-8444-444444444444";
const AUTH = "55555555-5555-4555-8555-555555555555";
const ACCOUNTS_DB = "66666666-6666-4666-8666-666666666666";
const CONTROL_DB = "88888888-8888-4888-8888-888888888888";
const ZONE = "a".repeat(32);
const COMMIT = "c".repeat(40);
const IMAGE = `sha256:${"b".repeat(64)}`;
const HOST = "app.takosumi.com";
const CRON = "*/5 * * * *";
const LEGACY_SECRET = "TAKOSUMI_LEGACY_SECRET";

type Json = Record<string, any>;

const CONFIG = `name = "takosumi"
compatibility_date = "2026-04-01"
compatibility_flags = ["nodejs_compat", "enable_request_signal"]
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

const plain = (name: string, text: string) => ({ name, type: "plain_text", text });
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
class FakeCloudflare {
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
            return { added: [], conflicting: [],
              removed: this.domains.filter((entry) => entry.service === domain[1] && !names.includes(entry.hostname)),
              updated: moving.map((entry) => ({ hostname: entry.hostname, modified: entry.service !== domain[1] })) };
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
        const deployments = /^\/workers\/scripts\/([a-z-]+)\/deployments$/u.exec(path);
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

const plan = (cloud: FakeCloudflare, config = CONFIG, predecessor = OLD) =>
  applyWebProduction(config, predecessor, undefined, cloud.runtime);
const apply = async (cloud: FakeCloudflare, config = CONFIG, predecessor = OLD) =>
  applyWebProduction(config, predecessor, String((await plan(cloud, config, predecessor)).confirmation), cloud.runtime);
const open = (cloud: FakeCloudflare, version = NEW) =>
  openWebProduction(version, `takosumi-platform:open:${version}`, cloud.runtime);
const close = (cloud: FakeCloudflare) => closeWebProduction("takosumi-platform:close", cloud.runtime);
const caught = async (work: Promise<unknown>): Promise<WebProductionIncompleteError> => {
  const error = await work.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(WebProductionIncompleteError);
  return error as WebProductionIncompleteError;
};

describe("takosumi-platform production apply", () => {
  test("the plan writes nothing and names every added, changed and removed binding", async () => {
    const cloud = new FakeCloudflare();
    const result = await plan(cloud);
    expect(cloud.writes).toEqual([]);
    expect(cloud.disposed).toBe(1);
    expect(result).toMatchObject({
      mutation: false, route: "closed", controlSchemaHead: PRODUCTION_CONTROL_SCHEMA_MAX, openCheck: "ready",
      addedBindings: ["TAKOSUMI_EXECUTION_HOST", "TAKOSUMI_FEDERATED_ASSERTION_ISSUER", "TAKOSUMI_WEB_ARTIFACT_DIGEST",
        "TAKOSUMI_WEB_BILLING", "TAKOSUMI_WEB_BILLING_CHECKOUT_ORIGIN", "TAKOSUMI_WEB_CONTROL_SCHEMA_MAX", "TAKOSUMI_WEB_SOURCE_COMMIT"],
      changedBindings: ["TAKOSUMI_TAKOFORM_RUNNER_IMAGE"],
      removedBindings: ["TAKOSUMI_ALLOWED_PROVIDERS"],
      keptSecrets: [...WEB_PRODUCTION_SECRETS, LEGACY_SECRET].sort(),
    });
  });

  test("an apply uploads and activates once and never touches the domain, cron or workers.dev", async () => {
    const cloud = new FakeCloudflare();
    expect(await apply(cloud)).toMatchObject({ version: NEW, mutation: true, route: "closed" });
    expect(cloud.writes).toEqual(["UPLOAD", "POST /workers/scripts/takosumi/deployments"]);
    expect(cloud.owner()).toBe("takos-maintenance");
    expect(cloud.crons).toEqual([]);
    expect(cloud.deployed.takosumi![0]).toBe(NEW);
  });

  test("an apply refuses before any write", async () => {
    const served = (cloud: FakeCloudflare): Json[] => cloud.versions.get(OLD)!.resources.bindings;
    const drop = (cloud: FakeCloudflare, name: string) => {
      const list = served(cloud);
      list.splice(list.findIndex((entry) => entry.name === name), 1);
    };
    const cases: [string, (cloud: FakeCloudflare) => string | void, string][] = [
      ["another predecessor", (cloud) => { cloud.deployed.takosumi!.unshift(NEXT); }, "predecessor_not_serving"],
      ["a dirty checkout", (cloud) => { cloud.source.clean = false; }, "source_not_clean"],
      ["an unmerged commit", (cloud) => { cloud.source.merged = false; }, "source_not_on_main"],
      ["CI", (cloud) => { cloud.ci = true; }, "ci_refused"],
      ["a missing secret", (cloud) => drop(cloud, "TAKOSUMI_SECRET_STORE_PASSPHRASE"), "secret_missing:TAKOSUMI_SECRET_STORE_PASSPHRASE"],
      ["a variable that replaces a secret", () => CONFIG.replace("[vars]\n", `[vars]\n${LEGACY_SECRET} = "x"\n`), `secret_replaced:${LEGACY_SECRET}`],
      ["a lost bucket", (cloud) => { served(cloud).push({ name: "R2_EXTRA", type: "r2_bucket", bucket_name: "x" }); }, "stateful_binding_changed:R2_EXTRA"],
      ["another database", () => CONFIG.replace(CONTROL_DB, NEXT), "stateful_binding_changed:TAKOSUMI_CONTROL_DB"],
      ["a new Durable Object migration", () => CONFIG.replace("[triggers]", '[[migrations]]\ntag = "v10"\nnew_sqlite_classes = ["X"]\n\n[triggers]'), "durable_object_migration_required"],
      ["another cron", () => CONFIG.replace(CRON, "* * * * *"), "config_invalid"],
      ["another hostname", () => CONFIG.replace(`pattern = "${HOST}"`, 'pattern = "takosumi.com"'), "config_invalid"],
      ["a Container section", () => `${CONFIG}\n[[containers]]\nclass_name = "OpenTofuRunnerObject"\n`, "config_invalid"],
      ["a config without the execution host", () => CONFIG.replace(/\[\[services\]\]\nbinding = "TAKOSUMI_EXECUTION_HOST"\n.*\n.*\n/u, ""), "config_invalid"],
      ["a schema newer than this source", (cloud) => { cloud.head = PRODUCTION_CONTROL_SCHEMA_MAX + 1; }, "control_schema_unsupported"],
      ["a hostname owned by another Worker", (cloud) => { cloud.domains[0]!.service = "other"; }, "hostname_owned_by_another_worker"],
      ["workers.dev on", (cloud) => { cloud.subdomain.enabled = true; }, "unexpected_public_path"],
      ["preview URLs on", (cloud) => { cloud.subdomain.previews_enabled = true; }, "unexpected_public_path"],
      ["a partly opened route", (cloud) => { cloud.crons = [CRON]; }, "route_partly_open"],
      ["an unserved secret upload", (cloud) => { cloud.history.unshift({ id: NEXT, number: 2, annotations: { "workers/triggered_by": "secret" } }); }, "unserved_upload"],
    ];
    for (const [name, change, code] of cases) {
      const cloud = new FakeCloudflare();
      const config = change(cloud) ?? CONFIG;
      await expect(applyWebProduction(config, OLD, "sha256:any", cloud.runtime), name).rejects.toThrow(code);
      expect(cloud.writes, name).toEqual([]);
    }
    const cloud = new FakeCloudflare();
    await expect(applyWebProduction(CONFIG, OLD, "sha256:any", cloud.runtime)).rejects.toThrow("confirmation_mismatch");
    expect(cloud.writes).toEqual([]);
  });

  test("an uploaded Version that lost a secret or binding is not activated", async () => {
    for (const name of [LEGACY_SECRET, "TAKOSUMI_EXECUTION_HOST", "RUN_OWNER"]) {
      const cloud = new FakeCloudflare();
      cloud.alterUpload = (bindings) => bindings.filter((entry) => entry.name !== name);
      const error = await caught(apply(cloud));
      expect(error.recovery).toMatchObject({ uploadedVersion: NEW, servingVersion: OLD,
        reason: expect.stringContaining("web_production_uploaded_version_mismatch:") });
      expect(cloud.writes).toEqual(["UPLOAD"]);
    }
    const cloud = new FakeCloudflare();
    cloud.alterUpload = (bindings) => bindings.map((entry) => entry.name === "RUN_OWNER" ? { ...entry, namespace_id: "e".repeat(32) } : entry);
    expect((await caught(apply(cloud))).recovery.reason).toBe("web_production_uploaded_version_mismatch:identity");
  });

  test("a change to another Worker or a concurrent deployment stops the activation", async () => {
    const other = new FakeCloudflare();
    other.before = (key) => { if (key === "UPLOAD") other.scripts[1]!.etag = "changed"; };
    expect((await caught(apply(other))).recovery.reason).toBe("web_production_other_workers_changed:takosumi-staging");
    expect(other.writes).toEqual(["UPLOAD"]);
    const concurrent = new FakeCloudflare();
    concurrent.before = (key) => { if (key === "UPLOAD") concurrent.deployed.takosumi!.unshift(NEXT); };
    expect((await caught(apply(concurrent))).recovery).toMatchObject({ servingVersion: NEXT, reason: "web_production_concurrent_deployment" });
    expect(concurrent.writes).toEqual(["UPLOAD"]);
  });

  test("an unknown upload or activation outcome is reported and never repeated", async () => {
    const upload = new FakeCloudflare();
    upload.before = (key) => { if (key === "UPLOAD") throw new Error("socket closed"); };
    expect((await caught(apply(upload))).recovery).toMatchObject({ stage: "upload", uploadedVersion: "unknown", servingVersion: OLD });
    expect(upload.writes).toEqual(["UPLOAD"]);
    const activate = new FakeCloudflare();
    activate.before = (key) => { if (key.startsWith("POST ")) throw new Error("socket closed"); };
    expect((await caught(apply(activate))).recovery).toMatchObject({ stage: "activate", uploadedVersion: NEW, servingVersion: OLD });
    expect(activate.writes).toEqual(["UPLOAD", "POST /workers/scripts/takosumi/deployments"]);
    // This command's own unserved upload does not block the next reviewed attempt.
    activate.before = () => {};
    activate.nextId = NEXT;
    expect(await apply(activate)).toMatchObject({ version: NEXT, mutation: true });
  });

  test("an update of an open Web also needs its dependencies and is read back publicly", async () => {
    const cloud = new FakeCloudflare();
    await apply(cloud);
    await open(cloud);
    cloud.nextId = NEXT;
    cloud.set(COMPUTE, "COMPUTE_IMAGE_DIGEST", { text: `sha256:${"9".repeat(64)}` });
    await expect(plan(cloud, CONFIG, NEW)).rejects.toThrow("runner_image_mismatch");
    cloud.set(COMPUTE, "COMPUTE_IMAGE_DIGEST", { text: IMAGE });
    cloud.calls.length = 0;
    expect(await apply(cloud, CONFIG, NEW)).toMatchObject({ version: NEXT, route: "open" });
    expect(cloud.writes).toEqual(["UPLOAD", "POST /workers/scripts/takosumi/deployments"]);
    expect(cloud.owner()).toBe("takosumi");
  });
});

describe("takosumi-platform production open and close", () => {
  test("open starts the cron, moves only the Web hostname and reads it back", async () => {
    const cloud = new FakeCloudflare();
    await apply(cloud);
    cloud.calls.length = 0;
    expect(await openWebProduction(NEW, undefined, cloud.runtime)).toMatchObject({
      mutation: false, route: "closed", confirmation: `takosumi-platform:open:${NEW}` });
    expect(cloud.writes).toEqual([]);
    expect(await open(cloud)).toMatchObject({ route: "open", mutation: true });
    expect(cloud.writes).toEqual([
      "PUT /workers/scripts/takosumi/schedules",
      "POST /workers/scripts/takosumi/domains/changeset?replace_state=true",
      "PUT /workers/scripts/takosumi/domains/records",
    ]);
    expect(cloud.crons).toEqual([CRON]);
    expect(cloud.domains.map((entry) => entry.service)).toEqual(["takosumi", "takos-maintenance", "takos-maintenance"]);
  });

  test("open refuses a Version, schema, entrypoint or runner mismatch before any write", async () => {
    const named = (cloud: FakeCloudflare, id: string, name: string) => {
      const list: Json[] = cloud.versions.get(id)!.resources.script.named_handlers;
      list.splice(list.findIndex((entry) => entry.name === name), 1);
    };
    const cases: [(cloud: FakeCloudflare) => void, string][] = [
      [(cloud) => { cloud.deployed.takosumi!.unshift(OLD); }, "version_not_serving"],
      [(cloud) => { cloud.head = PRODUCTION_CONTROL_SCHEMA_MAX - 1; }, `control_schema_mismatch:v${PRODUCTION_CONTROL_SCHEMA_MAX - 1}`],
      [(cloud) => named(cloud, CONTROL, "TakosumiExecutionHost"), "entrypoint_missing:TAKOSUMI_EXECUTION_HOST"],
      [(cloud) => named(cloud, CONTROL, "TakosumiWebBilling"), "entrypoint_missing:TAKOSUMI_WEB_BILLING"],
      [(cloud) => named(cloud, AUTH, "AccountsFederatedAssertion"), "entrypoint_missing:TAKOSUMI_FEDERATED_ASSERTION_ISSUER"],
      [(cloud) => named(cloud, AUTH, "CapsuleOwnerSubject"), "entrypoint_missing:TAKOSUMI_CAPSULE_OWNER_SUBJECT"],
      [(cloud) => cloud.set(CONTROL, "COMPUTE_RUNNER_DIGEST", { text: `sha256:${"9".repeat(64)}` }), "runner_image_mismatch"],
      [(cloud) => cloud.set(COMPUTE, "COMPUTE_IMAGE_DIGEST", { text: `sha256:${"9".repeat(64)}` }), "runner_image_mismatch"],
      [(cloud) => { delete cloud.deployed["takoserver-compute"]; }, "dependency_unreadable:takoserver-compute:"],
      [(cloud) => { cloud.zoneRoutes = [{ pattern: `${HOST}/*`, script: "other" }]; }, "unexpected_public_path"],
      [(cloud) => { cloud.ci = true; }, "ci_refused"],
    ];
    for (const [change, code] of cases) {
      const cloud = new FakeCloudflare();
      await apply(cloud);
      cloud.calls.length = 0;
      change(cloud);
      await expect(open(cloud), code).rejects.toThrow(code);
      expect(cloud.writes, code).toEqual([]);
    }
    const cloud = new FakeCloudflare();
    await expect(open(cloud, OLD)).rejects.toThrow("version_not_from_this_release");
    expect(cloud.writes).toEqual([]);
  });

  test("a failed public readback is reported and close still returns the hostname", async () => {
    const cloud = new FakeCloudflare();
    await apply(cloud);
    cloud.publicStatus = 500;
    expect((await caught(open(cloud))).recovery).toMatchObject({ action: "open", reason: "web_production_public_readback_failed:/" });
    cloud.publicStatus = 503;
    expect(await close(cloud)).toMatchObject({ route: "closed", mutation: true });
    expect(cloud.domains.map((entry) => entry.service)).toEqual(Array(3).fill("takos-maintenance"));
    expect(cloud.crons).toEqual([]);
  });

  test("close needs neither the source, the schema, the serving Version nor the dependencies", async () => {
    const cloud = new FakeCloudflare();
    await apply(cloud);
    await open(cloud);
    cloud.source.clean = false;
    cloud.source.merged = false;
    cloud.subdomain.enabled = true;
    cloud.deployed.takosumi = [];
    cloud.versions.clear();
    cloud.calls.length = 0;
    const refuse = async (): Promise<never> => { throw new Error("close must not need this"); };
    const runtime = { ...cloud.runtime, source: refuse, controlSchemaHead: refuse, package: refuse };
    expect(await closeWebProduction(undefined, runtime)).toMatchObject({ mutation: false, confirmation: "takosumi-platform:close" });
    expect(cloud.writes).toEqual([]);
    expect(await closeWebProduction("takosumi-platform:close", runtime)).toMatchObject({ route: "closed" });
    expect(cloud.owner()).toBe("takos-maintenance");
    expect(cloud.crons).toEqual([]);
    expect(new Set(cloud.calls.filter((call) => call.startsWith("GET ")))).toEqual(
      new Set(["GET /workers/domains", "GET /workers/scripts/takosumi/schedules"]));
  });

  test("close moves the hostname before the cron and reports a cron that would not stop", async () => {
    const cloud = new FakeCloudflare();
    await apply(cloud);
    await open(cloud);
    cloud.calls.length = 0;
    cloud.before = (key) => { if (key.endsWith("/schedules")) throw new Error("socket closed"); };
    expect((await caught(close(cloud))).recovery).toMatchObject({ action: "close", hostname: "takos-maintenance" });
    expect(cloud.owner()).toBe("takos-maintenance");
    cloud.before = () => {};
    expect(await close(cloud)).toMatchObject({ route: "closed" });
    expect(cloud.crons).toEqual([]);
  });
});

describe("takosumi-platform production rollback", () => {
  test("the Version before the launch cannot be restored", async () => {
    const cloud = new FakeCloudflare();
    await apply(cloud);
    await expect(rollbackWebProduction(OLD, NEW, undefined, cloud.runtime)).rejects.toThrow("rollback_incompatible:close_and_repair_forward");
  });

  test("a compatible Version is restored only while the Web is closed", async () => {
    const cloud = new FakeCloudflare();
    await apply(cloud);
    cloud.nextId = NEXT;
    await apply(cloud, CONFIG, NEW);
    await open(cloud, NEXT);
    await expect(rollbackWebProduction(NEW, NEXT, undefined, cloud.runtime)).rejects.toThrow("route_must_be_closed");
    await close(cloud);
    cloud.head = PRODUCTION_CONTROL_SCHEMA_MAX + 1;
    await expect(rollbackWebProduction(NEW, NEXT, undefined, cloud.runtime)).rejects.toThrow("rollback_incompatible:close_and_repair_forward");
    cloud.head = PRODUCTION_CONTROL_SCHEMA_MAX;
    const result = await rollbackWebProduction(NEW, NEXT, undefined, cloud.runtime);
    cloud.calls.length = 0;
    expect(await rollbackWebProduction(NEW, NEXT, String(result.confirmation), cloud.runtime)).toMatchObject({ mutation: true });
    expect(cloud.writes).toEqual(["POST /workers/scripts/takosumi/deployments"]);
    expect(cloud.deployed.takosumi![0]).toBe(NEW);
  });
});
