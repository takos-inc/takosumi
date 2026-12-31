import { describe, expect, test } from "bun:test";
import {
  applyAuthProduction,
  AUTH_PRODUCTION_SECRETS,
  AuthProductionIncompleteError,
  type AuthProductionRuntime,
  closeAuthProduction,
  openAuthProduction,
  realizeAuthProductionConfig,
  rollbackAuthProduction,
  validateAuthProductionConfig,
} from "../../scripts/auth-production-release.ts";
import { PRODUCTION_CONTROL_SCHEMA_MAX } from "../../scripts/lib/production-worker-provider.ts";
import { AUTH_STAGING_NAMED_HANDLERS } from "../../scripts/auth-staging-release.ts";
import { buildControlD1SchemaPlan } from "../../deploy/platform/control_d1_schema.ts";
import { AUTH_PRODUCTION_CLIENTS } from "../../deploy/accounts-cloudflare/src/auth-target.ts";

function validConfig(): string {
  const clientsJson = JSON.stringify([
    {
      clientId: AUTH_PRODUCTION_CLIENTS[0].clientId,
      profile: "shared-account",
      enabled: true,
      redirectUris: AUTH_PRODUCTION_CLIENTS[0].redirectUris,
      tokenEndpointAuthMethod: "client_secret_basic",
      clientSecretEnv: AUTH_PRODUCTION_CLIENTS[0].clientSecretEnv,
      allowedScopes: ["email", "offline_access", "openid"],
    },
    ...AUTH_PRODUCTION_CLIENTS.slice(1).map((client) => ({
      clientId: client.clientId,
      enabled: true,
      redirectUris: client.redirectUris,
      tokenEndpointAuthMethod: "none",
      allowedScopes: [...client.allowedScopes],
    })),
  ]);
  const upstreamsJson = JSON.stringify([
    {
      providerId: "google",
      label: "Google",
      protocol: "oidc",
      issuer: "https://accounts.google.com",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      userInfoEndpoint: "https://openidconnect.googleapis.com/v1/userinfo",
      clientId: "replace-with-google-oauth-client-id",
      clientSecretEnv: "TAKOSUMI_ACCOUNTS_UPSTREAM_GOOGLE_CLIENT_SECRET",
      redirectUri: "https://auth.takos.jp/oauth/upstream/callback",
      scopes: ["openid", "profile", "email"],
      verificationProfile: "google-oidc",
      subjectClaim: "sub",
    },
  ]);
  return `name = "takosumi-auth"
compatibility_date = "2026-04-01"
compatibility_flags = ["nodejs_compat"]
workers_dev = false
preview_urls = false

[[routes]]
pattern = "auth.takos.jp"
custom_domain = true

[version_metadata]
binding = "TAKOSUMI_VERSION_METADATA"

[[d1_databases]]
binding = "TAKOSUMI_ACCOUNTS_DB"
database_name = "takosumi-accounts-prod"
database_id = "replace-with-accounts-d1-id"

[[d1_databases]]
binding = "TAKOSUMI_CONTROL_DB"
database_name = "takosumi-control-prod"
database_id = "replace-with-control-d1-id"

[vars]
TAKOSUMI_ENVIRONMENT = "production"
TAKOSUMI_AUTH_WORKER_NAME = "takosumi-auth"
TAKOSUMI_ACCOUNTS_ISSUER = "https://auth.takos.jp"
TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE = "predeployed"
TAKOSUMI_CONTROL_D1_SCHEMA_MODE = "predeployed"
TAKOSUMI_ACCOUNTS_HOSTED_SESSION_POLICY = "true"
TAKOSUMI_ACCOUNTS_WORKSPACE_BILLING_AUTHORITY = "takoserver.hosted.production.v1"
TAKOSUMI_ACCOUNTS_PLATFORM_ACCESS = "open"
TAKOSUMI_ACCOUNTS_UPSTREAM_PROVIDERS = '''${upstreamsJson}'''
TAKOSUMI_ACCOUNTS_CLIENTS = '''${clientsJson}'''
`;
}

describe("validateAuthProductionConfig", () => {
  test("accepts minimal-privilege declarative production config", () => {
    const result = validateAuthProductionConfig(validConfig());
    expect(result.worker).toBe("takosumi-auth");
    expect(result.issuer).toBe("https://auth.takos.jp");
    expect(result.d1Bindings).toEqual(["TAKOSUMI_ACCOUNTS_DB", "TAKOSUMI_CONTROL_DB"]);
  });

  test("rejects forbidden bindings, account_id, main path, email, local paths, and preview URLs", () => {
    expect(() => validateAuthProductionConfig(`account_id = "abc"\n${validConfig()}`)).toThrow("account_id");
    expect(() => validateAuthProductionConfig(`main = "src/index.ts"\n${validConfig()}`)).toThrow("main_path");
    expect(() => validateAuthProductionConfig(`${validConfig()}\n# ops@example.com\n`)).toThrow("email");
    expect(() => validateAuthProductionConfig(`${validConfig()}\n# /home/dev/file\n`)).toThrow("local_path");
    expect(() => validateAuthProductionConfig(validConfig().replace("workers_dev = false", "workers_dev = true"))).toThrow("preview_urls");
    expect(() => validateAuthProductionConfig(`${validConfig()}\n[[r2_buckets]]\nbinding = "R2_STATE"\nbucket_name = "x"\n`)).toThrow("r2_buckets");
    expect(() => validateAuthProductionConfig(`${validConfig()}\n[[durable_objects.bindings]]\nname = "RUNNER"\nclass_name = "OpenTofuRunnerObject"\n`)).toThrow("durable_objects");
    expect(() => validateAuthProductionConfig(`${validConfig()}\n[[containers]]\nclass_name = "X"\n`)).toThrow("containers");
    expect(() => validateAuthProductionConfig(`${validConfig()}\n[[services]]\nbinding = "HOSTED"\nservice = "takosumi-hosted"\n`)).toThrow("services");
    expect(() => validateAuthProductionConfig(`${validConfig()}\nTAKOSUMI_FAKE_SECRET = "nope"\n`)).toThrow("secret_var");
  });
});

const OLD = "11111111-1111-4111-8111-111111111111";
const NEW = "22222222-2222-4222-8222-222222222222";
const ZONE = "a".repeat(32);
const COMMIT = "c".repeat(40);
const ACCOUNTS = "33333333-3333-4333-8333-333333333333";
const CONTROL = "44444444-4444-4444-8444-444444444444";
const OTHER_HOSTS = ["app.takosumi.com", "store.takosumi.com"];

type Json = Record<string, any>;

/** A Cloudflare stand-in with the two behaviours that matter here: inherited
 * secrets need an exact Version, and moving a hostname needs the changeset. */
class FakeCloudflare {
  readonly calls: string[] = [];
  readonly deployments = [OLD];
  readonly versions = new Map<string, Json>();
  domains: Json[] = ["auth.takos.jp", ...OTHER_HOSTS].map((hostname) => ({
    hostname, zone_id: ZONE, service: "takos-maintenance", enabled: true, previews_enabled: false,
  }));
  crons: string[] = [];
  head = 79;
  readonly source = { commit: COMMIT, clean: true, merged: true };
  ci = false;
  publicStatus = 200;
  before: (key: string) => void = () => {};

  constructor() {
    const parsed = Bun.TOML.parse(validConfig()) as Json;
    const vars: Json = { ...parsed.vars };
    vars.TAKOSUMI_ACCOUNTS_UPSTREAM_PROVIDERS = vars.TAKOSUMI_ACCOUNTS_UPSTREAM_PROVIDERS
      .replace("replace-with-google-oauth-client-id", "google-client");
    this.versions.set(OLD, this.version(OLD, [
      { name: "TAKOSUMI_ACCOUNTS_DB", type: "d1", id: ACCOUNTS },
      { name: "TAKOSUMI_CONTROL_DB", type: "d1", id: CONTROL },
      ...Object.entries(vars).map(([name, text]) => ({ name, type: "plain_text", text })),
      ...AUTH_PRODUCTION_SECRETS.map((name) => ({ name, type: "secret_text" })),
      { name: "TAKOSUMI_VERSION_METADATA", type: "version_metadata" },
    ], []));
  }

  version(id: string, bindings: Json[], named: Json[]): Json {
    return { id, resources: { bindings, script: { handlers: ["fetch", "scheduled"], named_handlers: named },
      script_runtime: { compatibility_date: "2026-04-01", compatibility_flags: ["nodejs_compat"] } } };
  }

  get writes(): string[] {
    return this.calls.filter((call) => !call.startsWith("GET "));
  }

  get runtime(): AuthProductionRuntime {
    return {
      ci: this.ci,
      wait: async () => {},
      build: async () => new TextEncoder().encode("export default {}"),
      source: async () => this.source,
      controlSchemaHead: async () => this.head,
      publicGet: async (path) => Response.json(
        path === "/readyz" ? { ok: true, accountsSchemaHead: 5 }
          : path === "/oauth/jwks" ? { keys: [{ kty: "EC", crv: "P-256" }] }
          : { issuer: "https://auth.takos.jp", jwks_uri: "https://auth.takos.jp/oauth/jwks" },
        { status: this.publicStatus, headers: { "x-takosumi-worker-version": this.deployments[0]! } },
      ),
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
          expect(value).toMatchObject({ override_scope: true, override_existing_origin: true, override_existing_dns_record: false });
          for (const entry of moving) entry.service = domain[1];
          return {};
        }
        if (key === "GET /workers/domains") return structuredClone(this.domains);
        if (key === `GET /zones/${ZONE}/workers/routes`) return [];
        if (path === "/workers/scripts/takosumi-auth/subdomain") return { enabled: false, previews_enabled: false };
        if (path === "/workers/scripts/takosumi-auth/schedules") {
          if (method === "PUT") this.crons = (body as Json[]).map((entry) => entry.cron);
          return { schedules: this.crons.map((cron) => ({ cron })) };
        }
        if (path === "/workers/scripts/takosumi-auth/deployments") {
          if (method === "POST") this.deployments.unshift(value.versions[0].version_id);
          return { deployments: this.deployments.map((id) => ({ versions: [{ version_id: id, percentage: 100 }] })) };
        }
        if (key === "POST /workers/workers/takosumi-auth/versions") {
          const bindings = (value.bindings as Json[]).map((entry) => {
            if (entry.type !== "inherit") return entry;
            expect(entry.version_id).toBe(OLD);
            return { name: entry.name, type: "secret_text" };
          });
          this.versions.set(NEW, this.version(NEW, bindings,
            Object.entries(AUTH_STAGING_NAMED_HANDLERS).map(([name, handlers]) => ({ name, handlers }))));
          return { id: NEW };
        }
        const version = /\/versions\/([a-f0-9-]+)$/u.exec(path);
        if (version && this.versions.has(version[1]!)) return structuredClone(this.versions.get(version[1]!));
        throw new Error(`unexpected ${key}`);
      },
    };
  }
}

const apply = async (cloud: FakeCloudflare) => {
  const plan = await applyAuthProduction(validConfig(), OLD, undefined, cloud.runtime);
  return applyAuthProduction(validConfig(), OLD, String(plan.confirmation), cloud.runtime);
};
const open = (cloud: FakeCloudflare, version = NEW) =>
  openAuthProduction(version, `takosumi-auth:open:${version}`, cloud.runtime);
const close = (cloud: FakeCloudflare) => closeAuthProduction("takosumi-auth:close", cloud.runtime);
const owner = (cloud: FakeCloudflare) => cloud.domains.find((entry) => entry.hostname === "auth.takos.jp")!.service;

describe("takosumi-auth production release", () => {
  test("records this source's newest Control schema", async () => {
    expect((await buildControlD1SchemaPlan()).migrations.at(-1)!.version).toBe(PRODUCTION_CONTROL_SCHEMA_MAX);
  });

  test("a plan writes nothing and an apply leaves the route in maintenance", async () => {
    const cloud = new FakeCloudflare();
    const plan = await applyAuthProduction(validConfig(), OLD, undefined, cloud.runtime);
    expect(cloud.writes).toEqual([]);
    expect(plan).toMatchObject({ mutation: false, route: "closed", controlSchemaHead: 79, inheritedSecrets: [...AUTH_PRODUCTION_SECRETS] });
    expect(plan.changedVariables).toEqual(["TAKOSUMI_AUTH_ARTIFACT_DIGEST", "TAKOSUMI_AUTH_CONTROL_SCHEMA_MAX", "TAKOSUMI_AUTH_SOURCE_COMMIT"]);
    expect(await applyAuthProduction(validConfig(), OLD, String(plan.confirmation), cloud.runtime)).toMatchObject({ version: NEW, mutation: true });
    expect(cloud.writes).toEqual(["POST /workers/workers/takosumi-auth/versions", "POST /workers/scripts/takosumi-auth/deployments"]);
    expect(owner(cloud)).toBe("takos-maintenance");
    expect(cloud.crons).toEqual([]);
    expect(JSON.stringify(cloud.versions.get(NEW))).not.toContain("replace-with-");
  });

  test("an apply refuses before any write", async () => {
    const cases: [string, (cloud: FakeCloudflare) => void, string][] = [
      ["another predecessor", (cloud) => { cloud.deployments.unshift(NEW); }, "predecessor_not_serving"],
      ["a dirty checkout", (cloud) => { cloud.source.clean = false; }, "source_not_clean"],
      ["an unmerged commit", (cloud) => { cloud.source.merged = false; }, "source_not_on_main"],
      ["CI", (cloud) => { cloud.ci = true; }, "ci_refused"],
      ["a missing secret", (cloud) => { cloud.versions.get(OLD)!.resources.bindings.splice(-2, 1); }, "secret_set_changed"],
      ["a served variable the config lost", (cloud) => { cloud.versions.get(OLD)!.resources.bindings.push({ name: "TAKOSUMI_EXTRA", type: "plain_text", text: "x" }); }, "served_variable_missing:TAKOSUMI_EXTRA"],
      ["a hostname owned by another Worker", (cloud) => { cloud.domains[0]!.service = "other"; }, "hostname_owned_by_another_worker"],
      ["a partly opened route", (cloud) => { cloud.crons = ["*/1 * * * *"]; }, "route_partly_open"],
    ];
    for (const [, change, code] of cases) {
      const cloud = new FakeCloudflare();
      change(cloud);
      await expect(applyAuthProduction(validConfig(), OLD, "sha256:any", cloud.runtime)).rejects.toThrow(code);
      expect(cloud.writes).toEqual([]);
    }
    const cloud = new FakeCloudflare();
    await expect(applyAuthProduction(validConfig(), OLD, "sha256:any", cloud.runtime)).rejects.toThrow("confirmation_mismatch");
    expect(cloud.writes).toEqual([]);
  });

  test("the config may not move the databases or the Google client", () => {
    const served = { databases: { TAKOSUMI_ACCOUNTS_DB: ACCOUNTS, TAKOSUMI_CONTROL_DB: CONTROL },
      vars: { TAKOSUMI_ACCOUNTS_UPSTREAM_PROVIDERS: '[{"providerId":"google","clientId":"google-client"}]' } };
    expect(realizeAuthProductionConfig(validConfig(), served).databases).toEqual(served.databases);
    expect(() => realizeAuthProductionConfig(validConfig().replace("replace-with-control-d1-id", ACCOUNTS), served)).toThrow("database_identity_changed");
    expect(() => realizeAuthProductionConfig(validConfig().replace("replace-with-google-oauth-client-id", "another"), served)).toThrow("google_client_changed");
  });

  test("a deployment that appears during the upload is not replaced", async () => {
    const cloud = new FakeCloudflare();
    cloud.before = (key) => { if (key.startsWith("POST /workers/workers/")) cloud.deployments.unshift(CONTROL); };
    const error = await apply(cloud).catch((caught) => caught);
    expect(error).toBeInstanceOf(AuthProductionIncompleteError);
    expect(error.recovery).toMatchObject({ uploadedVersion: NEW, reason: "auth_production_concurrent_deployment" });
    expect(cloud.writes).toHaveLength(1);
  });

  test("open moves only the auth hostname, starts the cron first and reads the public issuer", async () => {
    const cloud = new FakeCloudflare();
    await expect(open(cloud, OLD)).rejects.toThrow("version_not_from_this_release");
    expect(cloud.writes).toEqual([]);
    await apply(cloud);
    cloud.calls.length = 0;
    expect(await openAuthProduction(NEW, undefined, cloud.runtime)).toMatchObject({ mutation: false, route: "closed" });
    expect(cloud.writes).toEqual([]);
    expect(await open(cloud)).toMatchObject({ route: "open", mutation: true });
    expect(cloud.writes).toEqual([
      "PUT /workers/scripts/takosumi-auth/schedules",
      "POST /workers/scripts/takosumi-auth/domains/changeset?replace_state=true",
      "PUT /workers/scripts/takosumi-auth/domains/records",
    ]);
    expect(cloud.domains.map((entry) => entry.service)).toEqual(["takosumi-auth", "takos-maintenance", "takos-maintenance"]);
  });

  test("a failed public readback is reported, and close returns the hostname while keeping the others", async () => {
    const cloud = new FakeCloudflare();
    await apply(cloud);
    cloud.publicStatus = 503;
    const error = await open(cloud).catch((caught) => caught);
    expect(error.recovery).toMatchObject({ action: "open", reason: "auth_production_public_readback_failed:/healthz" });
    expect(await close(cloud)).toMatchObject({ route: "closed", mutation: true });
    expect(cloud.domains.map((entry) => entry.service)).toEqual(Array(3).fill("takos-maintenance"));
    expect(cloud.crons).toEqual([]);
  });

  test("a changeset with any other effect stops before the hostname moves", async () => {
    const cloud = new FakeCloudflare();
    await apply(cloud);
    const runtime = cloud.runtime;
    const wrapped: AuthProductionRuntime = { ...runtime, request: async (method, path, body) => {
      const value = await runtime.request(method, path, body);
      return path.includes("changeset") ? { ...(value as Json), removed: [{ hostname: "app.takosumi.com" }] } : value;
    } };
    await expect(openAuthProduction(NEW, `takosumi-auth:open:${NEW}`, wrapped)).rejects.toBeInstanceOf(AuthProductionIncompleteError);
    expect(owner(cloud)).toBe("takos-maintenance");
  });

  test("rollback needs a closed route and a Version that can read the current schema", async () => {
    const cloud = new FakeCloudflare();
    await apply(cloud);
    await open(cloud);
    await expect(rollbackAuthProduction(OLD, NEW, undefined, cloud.runtime)).rejects.toThrow("route_must_be_closed");
    await close(cloud);
    cloud.head = 85;
    await expect(rollbackAuthProduction(OLD, NEW, undefined, cloud.runtime)).rejects.toThrow("rollback_schema_unreadable:v85");
    cloud.head = 79;
    const plan = await rollbackAuthProduction(OLD, NEW, undefined, cloud.runtime);
    expect(await rollbackAuthProduction(OLD, NEW, String(plan.confirmation), cloud.runtime)).toMatchObject({ mutation: true });
    expect(cloud.deployments[0]).toBe(OLD);
    expect(owner(cloud)).toBe("takos-maintenance");
  });
});
