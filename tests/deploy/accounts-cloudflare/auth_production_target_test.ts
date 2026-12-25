import { expect, test } from "bun:test";
import {
  AUTH_PRODUCTION_CLIENTS,
  AUTH_PRODUCTION_HOSTED_CLIENT,
  AUTH_PRODUCTION_ISSUER,
  AUTH_PRODUCTION_PUBLIC_CLIENTS,
  AUTH_PRODUCTION_WORKER,
  AUTH_PRODUCTION_WORKSPACE_BILLING_AUTHORITY,
  assertAuthTargetVariables,
  resolveAuthTarget,
} from "../../../deploy/accounts-cloudflare/src/staging-target.ts";
import { handleStagingLoginPortal } from "../../../deploy/accounts-cloudflare/src/staging-login-portal.ts";
import { createAuthStagingWorker } from "../../../deploy/accounts-cloudflare/src/staging-worker.ts";
import {
  handleSharedAuthAccountBoundaryRequest,
  sharedStagingAppAuthorizeSessionResolver,
  type SharedAuthEnvironment,
} from "../../../worker/src/shared_auth_rpc.ts";

const productionClientsJson = JSON.stringify([
  {
    ...AUTH_PRODUCTION_HOSTED_CLIENT,
    allowedScopes: ["openid", "email", "offline_access"],
    tokenEndpointAuthMethod: "client_secret_basic",
    enabled: true,
    profile: "shared-account",
  },
  ...AUTH_PRODUCTION_PUBLIC_CLIENTS.map((client) => ({
    ...client,
    tokenEndpointAuthMethod: "none",
    enabled: true,
  })),
]);

const productionUpstreamsJson = JSON.stringify([
  {
    providerId: "google",
    protocol: "oidc",
    verificationProfile: "google-oidc",
    clientSecretEnv: "TAKOSUMI_ACCOUNTS_UPSTREAM_GOOGLE_CLIENT_SECRET",
    redirectUri: `${AUTH_PRODUCTION_ISSUER}/oauth/upstream/callback`,
  },
]);

function productionAuthEnv(overrides: Record<string, unknown> = {}) {
  return {
    TAKOSUMI_ENVIRONMENT: "production",
    TAKOSUMI_AUTH_WORKER_NAME: AUTH_PRODUCTION_WORKER,
    TAKOSUMI_ACCOUNTS_ISSUER: AUTH_PRODUCTION_ISSUER,
    TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE: "predeployed",
    TAKOSUMI_CONTROL_D1_SCHEMA_MODE: "predeployed",
    TAKOSUMI_ACCOUNTS_HOSTED_SESSION_POLICY: "true",
    TAKOSUMI_ACCOUNTS_WORKSPACE_BILLING_AUTHORITY: AUTH_PRODUCTION_WORKSPACE_BILLING_AUTHORITY,
    TAKOSUMI_ACCOUNTS_PLATFORM_ACCESS: "closed",
    TAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST: "operator@example.test",
    TAKOSUMI_ACCOUNTS_CLIENTS: productionClientsJson,
    TAKOSUMI_ACCOUNTS_UPSTREAM_PROVIDERS: productionUpstreamsJson,
    TAKOSUMI_VERSION_METADATA: { id: "fixture-prod-version" },
    ...Object.fromEntries(
      ["TAKOSUMI_ACCOUNTS_DB", "TAKOSUMI_CONTROL_DB", "R2_ARTIFACTS", "R2_SOURCE", "R2_STATE", "R2_BACKUPS", "COORDINATION", "RUN_OWNER", "RUNNER"].map((name) => [name, {}]),
    ),
    ...Object.fromEntries(
      [
        "TAKOSUMI_ACCOUNTS_ES256_PRIVATE_JWK",
        "TAKOSUMI_ACCOUNTS_OIDC_PAIRWISE_SUBJECT_SECRET",
        "TAKOSUMI_ACCOUNT_SESSION_HASH_SALT",
        "TAKOSUMI_ACCOUNTS_HOSTED_PROD_CLIENT_SECRET",
        "TAKOSUMI_ACCOUNTS_SUBJECT_SECRET",
        "TAKOSUMI_ACCOUNTS_UPSTREAM_GOOGLE_CLIENT_SECRET",
        "TAKOSUMI_SECRET_STORE_PASSPHRASE",
        "TAKOSUMI_DEPLOY_CONTROL_TOKEN",
      ].map((name) => [name, "fixture-secret"]),
    ),
    ...overrides,
  };
}

test("production auth target validates exact auth.takos.jp configuration and rejects cross-env mixing", () => {
  const env = productionAuthEnv();
  expect(resolveAuthTarget(env).worker).toBe("takosumi-auth");
  expect(resolveAuthTarget(env).issuer).toBe("https://auth.takos.jp");
  expect(resolveAuthTarget(env).clients).toHaveLength(AUTH_PRODUCTION_CLIENTS.length);
  expect(() => assertAuthTargetVariables(env)).not.toThrow();
  expect(() => assertAuthTargetVariables({ ...env, TAKOSUMI_ACCOUNTS_ISSUER: "https://auth-staging.takos.jp" })).toThrow();
  expect(() => assertAuthTargetVariables({ ...env, TAKOSUMI_AUTH_WORKER_NAME: "takosumi-auth-staging" })).toThrow();
  expect(() => assertAuthTargetVariables({ ...env, TAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST: "" })).toThrow();
  expect(() => assertAuthTargetVariables({
    ...env,
    TAKOSUMI_ACCOUNTS_PLATFORM_ACCESS: "open",
    TAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST: undefined,
  })).not.toThrow();
});

test("production auth worker serves healthz and refuses staging host", async () => {
  const worker = createAuthStagingWorker({
    accounts: { async fetch() { return Response.json({ ok: true }); } },
    verifySchema: async () => {},
  });
  const env = productionAuthEnv() as Parameters<typeof worker.fetch>[1];
  const health = await worker.fetch(new Request(`${AUTH_PRODUCTION_ISSUER}/healthz`), env);
  expect(health.status).toBe(200);
  expect(await health.json()).toEqual({ service: "takosumi-auth", issuer: "https://auth.takos.jp" });
  expect((await worker.fetch(new Request("https://auth-staging.takos.jp/healthz"), env)).status).toBe(404);
  expect((await worker.fetch(new Request(`${AUTH_PRODUCTION_ISSUER}/healthz`), { ...env, TAKOSUMI_ACCOUNTS_HOSTED_PROD_CLIENT_SECRET: "" })).status).toBe(503);
});

test("production login portal labels Takosumi and Takoserver without any staging badge", async () => {
  for (const [clientId, redirectUri, expectedTitle] of [
    ["takosumi-hosted-production-v1", "https://app.takosumi.com/auth/oidc/callback", "Sign in to Takosumi"],
    ["toc_takoserver_account", "https://account.takoserver.com/account/callback", "Sign in to Takoserver"],
    ["toc_takosumi_store", "https://store.takosumi.com/account/callback", "Sign in to Takosumi Store"],
    ["takos-workspace-production", "takos://oauth/callback", "Sign in to Takos"],
  ] as const) {
    const continuation = `/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=state-1`;
    const url = new URL("/sign-in", AUTH_PRODUCTION_ISSUER);
    url.searchParams.set("return", continuation);
    const response = await handleStagingLoginPortal({
      request: new Request(url),
      issuer: AUTH_PRODUCTION_ISSUER,
      accountsHandler: () => Response.json({
        providers: [{ id: "google", label: "Google", protocol: "oidc", enabled: true }],
      }),
    });
    expect(response?.status).toBe(200);
    const html = await response!.text();
    expect(html).toContain(expectedTitle);
    expect(html).not.toContain("Staging");
    expect(html).not.toContain("ステージング");
  }
});

test("production shared auth accepts exact app.takosumi.com tuple and rejects staging origin", async () => {
  const prodOrigin = "https://app.takosumi.com";
  const sharedEnv: SharedAuthEnvironment = {
    TAKOSUMI_ENVIRONMENT: "production",
    TAKOSUMI_SHARED_AUTH_PROFILE: "shared-account",
    TAKOSUMI_SHARED_AUTH_ORIGIN: prodOrigin,
    TAKOSUMI_ACCOUNTS_ISSUER: prodOrigin,
    HOSTED: {
      fetchSharedAuth: async () => new Response(null, { status: 204 }),
      authenticateSharedAuth: async () => ({ kind: "unauthenticated" }),
      resolveSharedAuthWorkspace: async () => ({ kind: "forbidden" }),
      authenticateAppAuthorization: async () => ({
        kind: "authenticated",
        subject: "tsub_prod_user",
        issuer: AUTH_PRODUCTION_ISSUER,
        clientId: AUTH_PRODUCTION_HOSTED_CLIENT.clientId,
        sessionId: "hsid_prod_1",
        identityGeneration: 1,
        expiresAt: Date.now() + 60_000,
      }),
    },
  };
  const signIn = await handleSharedAuthAccountBoundaryRequest(
    new Request(`${prodOrigin}/sign-in?return=%2Fapps`),
    sharedEnv,
  );
  expect(signIn?.status).toBe(302);
  expect(signIn?.headers.get("location")).toBe(`${prodOrigin}/auth/oidc/login?return=%2Fapps`);

  const wrongOrigin = await handleSharedAuthAccountBoundaryRequest(
    new Request("https://app-staging.takosumi.com/sign-in?return=%2Fapps"),
    { ...sharedEnv, TAKOSUMI_SHARED_AUTH_ORIGIN: "https://app-staging.takosumi.com", TAKOSUMI_ACCOUNTS_ISSUER: "https://app-staging.takosumi.com" },
  );
  expect(wrongOrigin?.status).toBe(503);

  const resolver = sharedStagingAppAuthorizeSessionResolver(sharedEnv);
  expect(resolver).toBeDefined();
  const proof = await resolver!(new Request(`${prodOrigin}/oauth/authorize?client_id=toc_takoserver_account`));
  expect(proof).toMatchObject({
    kind: "authenticated",
    subject: "tsub_prod_user",
    issuer: AUTH_PRODUCTION_ISSUER,
    clientId: AUTH_PRODUCTION_HOSTED_CLIENT.clientId,
    sessionId: "hsid_prod_1",
    identityGeneration: 1,
  });
  expect(proof.kind === "authenticated" && typeof proof.expiresAt).toBe("number");
});
