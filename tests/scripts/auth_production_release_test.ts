import { describe, expect, test } from "bun:test";
import { validateAuthProductionConfig } from "../../scripts/auth-production-release.ts";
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
