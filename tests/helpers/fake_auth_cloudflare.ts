import { expect } from "bun:test";
import { AUTH_PRODUCTION_SECRETS, type AuthProductionRuntime } from "../../scripts/auth-production-release.ts";
import { AUTH_STAGING_NAMED_HANDLERS } from "../../scripts/auth-staging-release.ts";
import { AUTH_PRODUCTION_CLIENTS } from "../../deploy/accounts-cloudflare/src/auth-target.ts";

export function validConfig(): string {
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

export const OLD = "11111111-1111-4111-8111-111111111111";
export const NEW = "22222222-2222-4222-8222-222222222222";
export const ZONE = "a".repeat(32);
const COMMIT = "c".repeat(40);
export const ACCOUNTS = "33333333-3333-4333-8333-333333333333";
export const CONTROL = "44444444-4444-4444-8444-444444444444";
const OTHER_HOSTS = ["app.takosumi.com", "store.takosumi.com"];

export type Json = Record<string, any>;

/** A Cloudflare stand-in with the two behaviours that matter here: inherited
 * secrets need an exact Version, and moving a hostname needs the changeset. */
export class FakeAuthCloudflare {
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
  /** How the changeset marks a hostname it leaves alone. Undocumented by Cloudflare. */
  unchangedRow: Json = { modified: false };
  subdomain = { enabled: false, previews_enabled: false };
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
      publicGet: async (path) => this.owner() !== "takosumi-auth" ? new Response("maintenance", { status: 503 }) : Response.json(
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
            return { added: [], conflicting: [], affected_zones: ["0".repeat(32)],
              removed: this.domains.filter((entry) => entry.service === domain[1] && !names.includes(entry.hostname)),
              updated: moving.map((entry) => entry.service !== domain[1] ? { hostname: entry.hostname, modified: true }
                : { hostname: entry.hostname, ...this.unchangedRow }) };
          }
          expect(value).toMatchObject({ override_scope: true, override_existing_origin: true, override_existing_dns_record: false });
          for (const entry of moving) entry.service = domain[1];
          return {};
        }
        if (key === "GET /workers/domains") return structuredClone(this.domains);
        if (key === `GET /zones/${ZONE}/workers/routes`) return [];
        if (path === "/workers/scripts/takosumi-auth/subdomain") return { ...this.subdomain };
        if (path === "/workers/scripts/takosumi-auth/schedules") {
          if (method === "PUT") this.crons = (body as Json[]).map((entry) => entry.cron);
          return { schedules: this.crons.map((cron) => ({ cron })) };
        }
        if (path.replace("?force=true", "") === "/workers/scripts/takosumi-auth/deployments") {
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

  owner(): string {
    return this.domains.find((entry) => entry.hostname === "auth.takos.jp")!.service;
  }
}
