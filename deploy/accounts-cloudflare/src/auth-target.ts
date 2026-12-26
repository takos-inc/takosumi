import { parsePasswordAuthMode } from "../../../accounts/service/src/password-auth-config.ts";
import { digest as ownerDigest } from "../../../accounts/service/src/owner-operation-evidence.ts";

/** Fixed official rehearsal target. Self-host Accounts keeps its own entry. */
export const AUTH_STAGING_WORKER = "takosumi-auth-staging";
export const AUTH_STAGING_ISSUER = "https://auth-staging.takos.jp";
export const AUTH_STAGING_HOST = "auth-staging.takos.jp";
export const AUTH_PRODUCTION_WORKER = "takosumi-auth";
export const AUTH_PRODUCTION_ISSUER = "https://auth.takos.jp";
export const AUTH_PRODUCTION_HOST = "auth.takos.jp";
export const AUTH_STAGING_RETRY_CRON = "*/1 * * * *";
/** Preserve this existing project's qualified platform runtime policy. */
export const AUTH_STAGING_COMPATIBILITY_DATE = "2026-04-01";
/**
 * The issuer's directory, token and grant paths make many sequential Accounts
 * D1 reads, and that database's primary runs in Singapore. Running the fetch
 * handler near it keeps each read near that database instead of crossing
 * from the caller's colo per query. Placement applies to fetch only, never to RPC or named
 * entrypoints, and is a hint for where Cloudflare runs the Worker, not a pin.
 */
export const AUTH_STAGING_PLACEMENT = { mode: "targeted", region: "aws:ap-southeast-1" } as const;
export const AUTH_STAGING_HOSTED_CLIENT = {
  clientId: "takosumi-hosted-staging-v1",
  redirectUris: ["https://app-staging.takosumi.com/auth/oidc/callback"],
  clientSecretEnv: "TAKOSUMI_ACCOUNTS_HOSTED_STAGE_CLIENT_SECRET",
} as const;

/** Dedicated public clients use authorization-code PKCE without a shared secret. */
export const AUTH_STAGING_PUBLIC_CLIENTS = [
  {
    clientId: "toc_takoserver_account_staging",
    redirectUris: ["https://account-staging.takoserver.com/account/callback"],
    allowedScopes: ["email", "openid", "profile"],
  },
  {
    clientId: "toc_takosumi_store_staging",
    redirectUris: ["https://store-staging.takosumi.com/account/callback"],
    allowedScopes: ["email", "openid", "profile"],
  },
  {
    clientId: "takos-workspace-staging",
    redirectUris: ["takos://oauth/callback"],
    allowedScopes: ["capsules:read", "capsules:write", "offline_access", "openid", "profile"],
  },
] as const;

export const AUTH_STAGING_CLIENTS = [AUTH_STAGING_HOSTED_CLIENT, ...AUTH_STAGING_PUBLIC_CLIENTS] as const;

export const AUTH_PRODUCTION_HOSTED_CLIENT = {
  clientId: "takosumi-hosted-production-v1",
  redirectUris: ["https://app.takosumi.com/auth/oidc/callback"],
  clientSecretEnv: "TAKOSUMI_ACCOUNTS_HOSTED_PROD_CLIENT_SECRET",
} as const;

export const AUTH_PRODUCTION_PUBLIC_CLIENTS = [
  {
    clientId: "toc_takoserver_account",
    redirectUris: ["https://account.takoserver.com/account/callback"],
    allowedScopes: ["email", "openid", "profile"],
  },
  {
    clientId: "toc_takosumi_store",
    redirectUris: ["https://store.takosumi.com/account/callback"],
    allowedScopes: ["email", "openid", "profile"],
  },
  {
    clientId: "takos-workspace-production",
    redirectUris: ["takos://oauth/callback"],
    allowedScopes: ["capsules:read", "capsules:write", "offline_access", "openid", "profile"],
  },
] as const;

export const AUTH_PRODUCTION_CLIENTS = [
  AUTH_PRODUCTION_HOSTED_CLIENT,
  ...AUTH_PRODUCTION_PUBLIC_CLIENTS,
] as const;

/** Financial's staging TEST realm billing authority for the Takoserver RP.
 * Workspace billing Organizations are derived under it, never created. */
export const AUTH_STAGING_WORKSPACE_BILLING_AUTHORITY = "takoserver.hosted.staging-test.v1";
export const AUTH_PRODUCTION_WORKSPACE_BILLING_AUTHORITY = "takoserver.hosted.production.v1";

export interface AuthTargetConfig {
  readonly environment: "staging" | "production";
  readonly worker: string;
  readonly issuer: string;
  readonly host: string;
  readonly workspaceBillingAuthority: string;
  readonly hostedClient: {
    readonly clientId: string;
    readonly redirectUris: readonly [string];
    readonly clientSecretEnv: string;
  };
  readonly firstPartyIdentityConsent: {
    readonly kind: "first-party-identity";
    readonly issuer: string;
    readonly clientId: string;
    readonly redirectUri: string;
  };
  readonly clients: readonly {
    readonly clientId: string;
    readonly redirectUris: readonly string[];
  }[];
  readonly requiredClientSecrets: readonly string[];
}

export function resolveAuthTarget(env: Readonly<Record<string, unknown>>): AuthTargetConfig {
  if (env.TAKOSUMI_ENVIRONMENT === "production") {
    return {
      environment: "production",
      worker: AUTH_PRODUCTION_WORKER,
      issuer: AUTH_PRODUCTION_ISSUER,
      host: AUTH_PRODUCTION_HOST,
      workspaceBillingAuthority: AUTH_PRODUCTION_WORKSPACE_BILLING_AUTHORITY,
      hostedClient: AUTH_PRODUCTION_HOSTED_CLIENT,
      firstPartyIdentityConsent: { kind: "first-party-identity", issuer: AUTH_PRODUCTION_ISSUER,
        clientId: AUTH_PRODUCTION_HOSTED_CLIENT.clientId, redirectUri: AUTH_PRODUCTION_HOSTED_CLIENT.redirectUris[0] },
      clients: AUTH_PRODUCTION_CLIENTS,
      requiredClientSecrets: [AUTH_PRODUCTION_HOSTED_CLIENT.clientSecretEnv],
    };
  }
  return {
    environment: "staging",
    worker: AUTH_STAGING_WORKER,
    issuer: AUTH_STAGING_ISSUER,
    host: AUTH_STAGING_HOST,
    workspaceBillingAuthority: AUTH_STAGING_WORKSPACE_BILLING_AUTHORITY,
    hostedClient: AUTH_STAGING_HOSTED_CLIENT,
    firstPartyIdentityConsent: { kind: "first-party-identity", issuer: AUTH_STAGING_ISSUER,
      clientId: AUTH_STAGING_HOSTED_CLIENT.clientId, redirectUri: AUTH_STAGING_HOSTED_CLIENT.redirectUris[0] },
    clients: AUTH_STAGING_CLIENTS,
    requiredClientSecrets: [AUTH_STAGING_HOSTED_CLIENT.clientSecretEnv],
  };
}

/** The lazy in-process Control operations port (directory, identity
 * reconciliation) constructs the canonical Control service, which refuses to
 * start in staging without a secret-store key and an Interface API guard
 * token. Both are the issuer's own: it never reads or writes the platform's
 * encrypted secret blobs, and its Interface API is not reachable over HTTP. */
export const AUTH_STAGING_CONTROL_SECRETS = ["TAKOSUMI_SECRET_STORE_PASSPHRASE", "TAKOSUMI_DEPLOY_CONTROL_TOKEN"] as const;

export function assertAuthTargetVariables(env: Readonly<Record<string, unknown>>): void {
  if (env.TAKOSUMI_ENVIRONMENT !== "production") {
    assertAuthStagingVariables(env);
    return;
  }
  const passwordMode = env.TAKOSUMI_ACCOUNTS_PASSWORD_AUTH;
  if (passwordMode !== undefined && typeof passwordMode !== "string") throw new Error("auth_production_password_mode_invalid");
  parsePasswordAuthMode(passwordMode);
  const access = env.TAKOSUMI_ACCOUNTS_PLATFORM_ACCESS;
  if (access !== undefined && access !== "open" && access !== "closed") {
    throw new Error("auth_production_platform_access_invalid");
  }
  if (access === "closed" && (typeof env.TAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST !== "string" || !env.TAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST.trim())) {
    throw new Error("auth_production_allowlist_required");
  }
  const ownerTarget = env.TAKOSUMI_ACCOUNTS_OWNER_TARGET_BINDING_DIGEST;
  const ownerClientId = env.TAKOSUMI_ACCOUNTS_OWNER_CLIENT_ID;
  if ((ownerTarget !== undefined || ownerClientId !== undefined) &&
    (!ownerDigest(ownerTarget) || typeof ownerClientId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(ownerClientId) ||
     AUTH_PRODUCTION_CLIENTS.some((client) => client.clientId === ownerClientId))) {
    throw new Error("auth_production_owner_target_invalid");
  }
  if (
    env.TAKOSUMI_ENVIRONMENT !== "production" ||
    env.TAKOSUMI_AUTH_WORKER_NAME !== AUTH_PRODUCTION_WORKER ||
    env.TAKOSUMI_ACCOUNTS_ISSUER !== AUTH_PRODUCTION_ISSUER ||
    env.TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE !== "predeployed" ||
    env.TAKOSUMI_CONTROL_D1_SCHEMA_MODE !== "predeployed" ||
    env.TAKOSUMI_ACCOUNTS_HOSTED_SESSION_POLICY !== "true" ||
    env.TAKOSUMI_ACCOUNTS_WORKSPACE_BILLING_AUTHORITY !== AUTH_PRODUCTION_WORKSPACE_BILLING_AUTHORITY ||
    env.LOCAL_SUBSTRATE_TEST_BED !== undefined ||
    env.TAKOSUMI_EXPOSE_INTERNAL_EDGE !== undefined ||
    env.TAKOSUMI_BILLING_REQUIRED !== undefined ||
    env.TAKOSUMI_ACCOUNTS_CLIENT_SECRET !== undefined ||
    env.TAKOSUMI_ACCOUNTS_CLIENT_ID !== undefined
  ) {
    throw new Error("auth_production_variables_invalid");
  }
  assertAuthProductionClients(env.TAKOSUMI_ACCOUNTS_CLIENTS);
  assertAuthTargetUpstreams(env.TAKOSUMI_ACCOUNTS_UPSTREAM_PROVIDERS, AUTH_PRODUCTION_ISSUER);
  if ((env.TAKOSUMI_ACCOUNTS_PASSKEY_RP_ID !== undefined && env.TAKOSUMI_ACCOUNTS_PASSKEY_RP_ID !== AUTH_PRODUCTION_HOST) ||
      (env.TAKOSUMI_ACCOUNTS_PASSKEY_ORIGIN !== undefined && env.TAKOSUMI_ACCOUNTS_PASSKEY_ORIGIN !== AUTH_PRODUCTION_ISSUER)) {
    throw new Error("auth_production_passkey_target_invalid");
  }
  if ([env.TAKOSUMI_ACCOUNTS_PASSKEY_RP_ID, env.TAKOSUMI_ACCOUNTS_PASSKEY_RP_NAME, env.TAKOSUMI_ACCOUNTS_PASSKEY_ORIGIN].some((value) => value !== undefined) &&
      (env.TAKOSUMI_ACCOUNTS_PASSKEY_RP_ID !== AUTH_PRODUCTION_HOST || env.TAKOSUMI_ACCOUNTS_PASSKEY_ORIGIN !== AUTH_PRODUCTION_ISSUER ||
       typeof env.TAKOSUMI_ACCOUNTS_PASSKEY_RP_NAME !== "string" || !env.TAKOSUMI_ACCOUNTS_PASSKEY_RP_NAME.trim())) throw new Error("auth_production_passkey_target_invalid");
}

export function assertAuthTargetUpstreams(value: unknown, issuer: string): readonly string[] {
  if (issuer === AUTH_STAGING_ISSUER) return assertAuthStagingUpstreams(value);
  if (issuer !== AUTH_PRODUCTION_ISSUER) throw new Error("auth_production_upstreams_invalid");
  let providers: unknown;
  try { if (typeof value !== "string") throw new Error(); providers = JSON.parse(value); }
  catch { throw new Error("auth_production_upstreams_invalid"); }
  if (!Array.isArray(providers) || providers.length < 1 || providers.length > 2) throw new Error("auth_production_upstreams_invalid");
  const secrets = ["TAKOSUMI_ACCOUNTS_SUBJECT_SECRET"];
  const allowed = [
    ["google", "oidc", "google-oidc", true],
    ["github", "oauth2", "github-oauth", false],
  ] as const;
  let seen = 0;
  for (const [providerId, protocol, verificationProfile, required] of allowed) {
    const matches = providers.filter((provider) => record(provider) && provider.providerId === providerId);
    if (matches.length === 0) {
      if (required) throw new Error("auth_production_upstreams_invalid");
      continue;
    }
    const provider = matches[0];
    if (matches.length !== 1 || !record(provider) || provider.protocol !== protocol ||
        provider.verificationProfile !== verificationProfile ||
        typeof provider.clientSecretEnv !== "string" || provider.clientSecretEnv.length > 128 ||
        !/^TAKOSUMI_ACCOUNTS_UPSTREAM_[A-Z][A-Z0-9_]*_SECRET$/u.test(provider.clientSecretEnv) ||
        secrets.includes(provider.clientSecretEnv) ||
        provider.redirectUri !== `${AUTH_PRODUCTION_ISSUER}/oauth/upstream/callback` ||
        Object.hasOwn(provider, "clientSecret") || Object.hasOwn(provider, "clientSecretValue")) throw new Error("auth_production_upstreams_invalid");
    secrets.push(provider.clientSecretEnv);
    seen++;
  }
  if (seen !== providers.length) throw new Error("auth_production_upstreams_invalid");
  return secrets;
}

export function assertAuthProductionClients(value: unknown): void {
  let clients: unknown;
  try {
    if (typeof value !== "string") throw new Error();
    clients = JSON.parse(value);
  } catch {
    throw new Error("auth_production_clients_invalid");
  }
  if (!Array.isArray(clients) || clients.length !== AUTH_PRODUCTION_CLIENTS.length) {
    throw new Error("auth_production_clients_invalid");
  }
  const hostedMatches = clients.filter((client) => record(client) && client.clientId === AUTH_PRODUCTION_HOSTED_CLIENT.clientId);
  const hosted = hostedMatches[0];
  if (
    hostedMatches.length !== 1 || !record(hosted) ||
    Object.keys(hosted).sort().join(",") !== "allowedScopes,clientId,clientSecretEnv,enabled,profile,redirectUris,tokenEndpointAuthMethod" ||
    hosted.profile !== "shared-account" || hosted.enabled !== true ||
    hosted.tokenEndpointAuthMethod !== "client_secret_basic" ||
    hosted.clientSecretEnv !== AUTH_PRODUCTION_HOSTED_CLIENT.clientSecretEnv ||
    JSON.stringify(hosted.redirectUris) !== JSON.stringify(AUTH_PRODUCTION_HOSTED_CLIENT.redirectUris) ||
    !Array.isArray(hosted.allowedScopes) ||
    JSON.stringify([...hosted.allowedScopes].sort()) !== JSON.stringify(["email", "offline_access", "openid"])
  ) throw new Error("auth_production_clients_invalid");
  for (const expected of AUTH_PRODUCTION_PUBLIC_CLIENTS) {
    const matches = clients.filter((client) => record(client) && client.clientId === expected.clientId);
    const client = matches[0];
    if (
      matches.length !== 1 || !record(client) ||
      Object.keys(client).sort().join(",") !== "allowedScopes,clientId,enabled,redirectUris,tokenEndpointAuthMethod" ||
      client.enabled !== true ||
      client.tokenEndpointAuthMethod !== "none" ||
      JSON.stringify(client.redirectUris) !== JSON.stringify(expected.redirectUris) ||
      !Array.isArray(client.allowedScopes) ||
      JSON.stringify([...client.allowedScopes].sort()) !== JSON.stringify([...expected.allowedScopes].sort())
    ) throw new Error("auth_production_clients_invalid");
  }
}

export function assertAuthStagingVariables(env: Readonly<Record<string, unknown>>): void {
  const passwordMode = env.TAKOSUMI_ACCOUNTS_PASSWORD_AUTH;
  if (passwordMode !== undefined && typeof passwordMode !== "string") throw new Error("auth_staging_password_mode_invalid");
  parsePasswordAuthMode(passwordMode);
  const ownerTarget = env.TAKOSUMI_ACCOUNTS_OWNER_TARGET_BINDING_DIGEST;
  const ownerClientId = env.TAKOSUMI_ACCOUNTS_OWNER_CLIENT_ID;
  if ((ownerTarget !== undefined || ownerClientId !== undefined) &&
    (!ownerDigest(ownerTarget) || typeof ownerClientId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(ownerClientId) ||
     AUTH_STAGING_CLIENTS.some((client) => client.clientId === ownerClientId))) {
    throw new Error("auth_staging_owner_target_invalid");
  }
  if (
    env.TAKOSUMI_ENVIRONMENT !== "staging" ||
    env.TAKOSUMI_AUTH_WORKER_NAME !== AUTH_STAGING_WORKER ||
    env.TAKOSUMI_ACCOUNTS_ISSUER !== AUTH_STAGING_ISSUER ||
    env.TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE !== "predeployed" ||
    env.TAKOSUMI_CONTROL_D1_SCHEMA_MODE !== "predeployed" ||
    env.TAKOSUMI_ACCOUNTS_HOSTED_SESSION_POLICY !== "true" ||
    env.TAKOSUMI_ACCOUNTS_WORKSPACE_BILLING_AUTHORITY !== AUTH_STAGING_WORKSPACE_BILLING_AUTHORITY ||
    env.LOCAL_SUBSTRATE_TEST_BED !== undefined ||
    env.TAKOSUMI_EXPOSE_INTERNAL_EDGE !== undefined ||
    env.TAKOSUMI_BILLING_REQUIRED !== undefined ||
    env.TAKOSUMI_ACCOUNTS_CLIENT_SECRET !== undefined ||
    env.TAKOSUMI_ACCOUNTS_CLIENT_ID !== undefined
  ) {
    throw new Error("auth_staging_variables_invalid");
  }
  assertAuthStagingClients(env.TAKOSUMI_ACCOUNTS_CLIENTS);
  assertAuthStagingUpstreams(env.TAKOSUMI_ACCOUNTS_UPSTREAM_PROVIDERS);
  if ((env.TAKOSUMI_ACCOUNTS_PASSKEY_RP_ID !== undefined && env.TAKOSUMI_ACCOUNTS_PASSKEY_RP_ID !== AUTH_STAGING_HOST) ||
      (env.TAKOSUMI_ACCOUNTS_PASSKEY_ORIGIN !== undefined && env.TAKOSUMI_ACCOUNTS_PASSKEY_ORIGIN !== AUTH_STAGING_ISSUER)) {
    throw new Error("auth_staging_passkey_target_invalid");
  }
  if ([env.TAKOSUMI_ACCOUNTS_PASSKEY_RP_ID, env.TAKOSUMI_ACCOUNTS_PASSKEY_RP_NAME, env.TAKOSUMI_ACCOUNTS_PASSKEY_ORIGIN].some((value) => value !== undefined) &&
      (env.TAKOSUMI_ACCOUNTS_PASSKEY_RP_ID !== AUTH_STAGING_HOST || env.TAKOSUMI_ACCOUNTS_PASSKEY_ORIGIN !== AUTH_STAGING_ISSUER ||
       typeof env.TAKOSUMI_ACCOUNTS_PASSKEY_RP_NAME !== "string" || !env.TAKOSUMI_ACCOUNTS_PASSKEY_RP_NAME.trim())) throw new Error("auth_staging_passkey_target_invalid");
}

export function assertAuthStagingUpstreams(value: unknown): readonly string[] {
  let providers: unknown;
  try { if (typeof value !== "string") throw new Error(); providers = JSON.parse(value); }
  catch { throw new Error("auth_staging_upstreams_invalid"); }
  if (!Array.isArray(providers) || providers.length !== 2) throw new Error("auth_staging_upstreams_invalid");
  const secrets = ["TAKOSUMI_ACCOUNTS_SUBJECT_SECRET"];
  // Provider selection is this dedicated target's contract; secret lookup is
  // still an explicit operator descriptor, never a fixed global provider slot.
  for (const [providerId, protocol, verificationProfile] of [
    ["google", "oidc", "google-oidc"],
    ["github", "oauth2", "github-oauth"],
  ]) {
    const matches = providers.filter((provider) => record(provider) && provider.providerId === providerId);
    const provider = matches[0];
    if (matches.length !== 1 || !record(provider) || provider.protocol !== protocol ||
        provider.verificationProfile !== verificationProfile ||
        typeof provider.clientSecretEnv !== "string" || provider.clientSecretEnv.length > 128 ||
        !/^TAKOSUMI_ACCOUNTS_UPSTREAM_[A-Z][A-Z0-9_]*_SECRET$/u.test(provider.clientSecretEnv) ||
        secrets.includes(provider.clientSecretEnv) ||
        provider.redirectUri !== `${AUTH_STAGING_ISSUER}/oauth/upstream/callback` ||
        Object.hasOwn(provider, "clientSecret") || Object.hasOwn(provider, "clientSecretValue")) throw new Error("auth_staging_upstreams_invalid");
    secrets.push(provider.clientSecretEnv);
  }
  return secrets;
}

/** Metadata only: values always arrive through separate secret bindings. */
export function assertAuthStagingClients(value: unknown): void {
  let clients: unknown;
  try {
    if (typeof value !== "string") throw new Error();
    clients = JSON.parse(value);
  } catch {
    throw new Error("auth_staging_clients_invalid");
  }
  if (!Array.isArray(clients) || clients.length !== AUTH_STAGING_CLIENTS.length) {
    throw new Error("auth_staging_clients_invalid");
  }
  const hostedMatches = clients.filter((client) => record(client) && client.clientId === AUTH_STAGING_HOSTED_CLIENT.clientId);
  const hosted = hostedMatches[0];
  if (
    hostedMatches.length !== 1 || !record(hosted) ||
    Object.keys(hosted).sort().join(",") !== "allowedScopes,clientId,clientSecretEnv,enabled,profile,redirectUris,tokenEndpointAuthMethod" ||
    hosted.profile !== "shared-account" || hosted.enabled !== true ||
    hosted.tokenEndpointAuthMethod !== "client_secret_basic" ||
    hosted.clientSecretEnv !== AUTH_STAGING_HOSTED_CLIENT.clientSecretEnv ||
    JSON.stringify(hosted.redirectUris) !== JSON.stringify(AUTH_STAGING_HOSTED_CLIENT.redirectUris) ||
    !Array.isArray(hosted.allowedScopes) ||
    JSON.stringify([...hosted.allowedScopes].sort()) !== JSON.stringify(["email", "offline_access", "openid"])
  ) throw new Error("auth_staging_clients_invalid");
  for (const expected of AUTH_STAGING_PUBLIC_CLIENTS) {
    const matches = clients.filter((client) => record(client) && client.clientId === expected.clientId);
    const client = matches[0];
    if (
      matches.length !== 1 || !record(client) ||
      Object.keys(client).sort().join(",") !== "allowedScopes,clientId,enabled,redirectUris,tokenEndpointAuthMethod" ||
      client.enabled !== true || client.tokenEndpointAuthMethod !== "none" ||
      JSON.stringify(client.redirectUris) !== JSON.stringify(expected.redirectUris) ||
      !Array.isArray(client.allowedScopes) ||
      JSON.stringify([...client.allowedScopes].sort()) !== JSON.stringify([...expected.allowedScopes].sort())
    ) throw new Error("auth_staging_clients_invalid");
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
