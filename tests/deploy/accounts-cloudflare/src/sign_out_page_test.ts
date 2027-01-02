import { expect, test } from "bun:test";
import { HOSTED_ACCOUNT_SESSION_COOKIE_NAME, rotateAccountSession } from "../../../../accounts/service/src/account-session.ts";
import { base64UrlEncodeBytes } from "../../../../accounts/service/src/encoding.ts";
import { createEphemeralAccountsHandler } from "../../../../accounts/service/src/mod.ts";
import { InMemoryAccountsStore } from "../../../../accounts/service/src/store.ts";
import {
  AUTH_PRODUCTION_CLIENTS,
  AUTH_PRODUCTION_ISSUER,
  AUTH_PRODUCTION_WORKER,
  AUTH_PRODUCTION_WORKSPACE_BILLING_AUTHORITY,
  AUTH_STAGING_CLIENTS,
  AUTH_STAGING_ISSUER,
  AUTH_STAGING_WORKER,
  AUTH_STAGING_WORKSPACE_BILLING_AUTHORITY,
} from "../../../../deploy/accounts-cloudflare/src/auth-target.ts";
import { createAuthWorker } from "../../../../deploy/accounts-cloudflare/src/auth-worker.ts";

type Env = Parameters<ReturnType<typeof createAuthWorker>["fetch"]>[1];
const subject = "tsub_sign_out_page" as const;
const secrets = Object.fromEntries([
  "TAKOSUMI_ACCOUNTS_ES256_PRIVATE_JWK", "TAKOSUMI_ACCOUNTS_OIDC_PAIRWISE_SUBJECT_SECRET",
  "TAKOSUMI_ACCOUNT_SESSION_HASH_SALT", "TAKOSUMI_ACCOUNTS_HOSTED_STAGE_CLIENT_SECRET",
  "TAKOSUMI_ACCOUNTS_HOSTED_PROD_CLIENT_SECRET", "TAKOSUMI_ACCOUNTS_SUBJECT_SECRET",
  "TAKOSUMI_ACCOUNTS_UPSTREAM_GOOGLE_CLIENT_SECRET", "TAKOSUMI_ACCOUNTS_UPSTREAM_GITHUB_CLIENT_SECRET",
  "TAKOSUMI_SECRET_STORE_PASSPHRASE", "TAKOSUMI_DEPLOY_CONTROL_TOKEN",
].map((name) => [name, "fixture-secret"]));

function registrations(production: boolean) {
  return (production ? AUTH_PRODUCTION_CLIENTS : AUTH_STAGING_CLIENTS).map((client) => "clientSecretEnv" in client
    ? { ...client, allowedScopes: ["openid", "email", "offline_access"], tokenEndpointAuthMethod: "client_secret_basic" as const, enabled: true, profile: "shared-account" as const }
    : { ...client, allowedScopes: [...client.allowedScopes], tokenEndpointAuthMethod: "none" as const, enabled: true });
}

function environment(production: boolean): Env {
  const issuer = production ? AUTH_PRODUCTION_ISSUER : AUTH_STAGING_ISSUER;
  const upstream = (providerId: string, protocol: string, verificationProfile: string) => ({
    providerId, protocol, verificationProfile, redirectUri: `${issuer}/oauth/upstream/callback`,
    clientSecretEnv: `TAKOSUMI_ACCOUNTS_UPSTREAM_${providerId.toUpperCase()}_CLIENT_SECRET`,
  });
  return {
    TAKOSUMI_ENVIRONMENT: production ? "production" : "staging",
    TAKOSUMI_AUTH_WORKER_NAME: production ? AUTH_PRODUCTION_WORKER : AUTH_STAGING_WORKER,
    TAKOSUMI_ACCOUNTS_ISSUER: issuer,
    TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE: "predeployed", TAKOSUMI_CONTROL_D1_SCHEMA_MODE: "predeployed",
    TAKOSUMI_ACCOUNTS_HOSTED_SESSION_POLICY: "true",
    TAKOSUMI_ACCOUNTS_WORKSPACE_BILLING_AUTHORITY: production
      ? AUTH_PRODUCTION_WORKSPACE_BILLING_AUTHORITY : AUTH_STAGING_WORKSPACE_BILLING_AUTHORITY,
    TAKOSUMI_ACCOUNTS_CLIENTS: JSON.stringify(registrations(production)),
    TAKOSUMI_ACCOUNTS_UPSTREAM_PROVIDERS: JSON.stringify([
      upstream("google", "oidc", "google-oidc"), upstream("github", "oauth2", "github-oauth"),
    ]),
    TAKOSUMI_VERSION_METADATA: { id: "fixture-version" },
    TAKOSUMI_ACCOUNTS_DB: {}, TAKOSUMI_CONTROL_DB: {},
    ...secrets,
  } as unknown as Env;
}

/** The sign-in Worker over the real Accounts routes, with one signed-in browser. */
async function browserAtIssuer(production = false) {
  const issuer = production ? AUTH_PRODUCTION_ISSUER : AUTH_STAGING_ISSUER;
  const store = new InMemoryAccountsStore();
  const now = Date.now();
  await store.saveAccount({ subject, email: "person@example.test", emailVerified: true, createdAt: now, updatedAt: now });
  const session = await rotateAccountSession({
    store, subject, now, ttlMs: 999_999, hostedPolicy: true, freshlyAuthenticatedAt: Math.floor(now / 1000),
  });
  const accounts = await createEphemeralAccountsHandler({
    issuer, store, clients: registrations(production).map((client) => ({
      ...client, redirectUris: [...client.redirectUris],
      ...("clientSecretEnv" in client ? { clientSecret: "fixture-secret" } : {}),
    })), hostedSessionPolicy: true, allowEphemeralKeyOnHttpsIssuer: true,
  });
  let available = true;
  let schema = true;
  const worker = createAuthWorker({
    accounts: { async fetch(request) { return available ? await accounts(request) : new Response(null, { status: 503 }); } },
    verifySchema: async () => { if (!schema) throw new Error("fixture-schema"); },
  });
  const env = environment(production);
  const cookie = `${HOSTED_ACCOUNT_SESSION_COOKIE_NAME}=${session.sessionId}`;
  const visit = (path: string, init: RequestInit = {}) => worker.fetch(new Request(issuer + path, init), env);
  const challenge = base64UrlEncodeBytes(new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode("v".repeat(43)))));
  return {
    issuer, cookie, visit,
    open: (path = "/sign-out", headers: Record<string, string> = {}) => visit(path, { headers: { cookie, ...headers } }),
    press: (path = "/sign-out", headers: Record<string, string> = { origin: issuer }) =>
      visit(path, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded", ...headers } }),
    /** Whether Takoserver's account pages would still get a code without a prompt. */
    async signedIn() {
      const url = new URL("/oauth/authorize", issuer);
      url.search = new URLSearchParams({
        response_type: "code", client_id: production ? "toc_takoserver_account" : "toc_takoserver_account_staging",
        redirect_uri: `https://account${production ? "" : "-staging"}.takoserver.com/account/callback`,
        scope: "openid profile email", state: "state", code_challenge: challenge, code_challenge_method: "S256",
      }).toString();
      const response = await visit(url.pathname + url.search, { headers: { cookie } });
      expect(response.status).toBe(302);
      return new URL(response.headers.get("location")!, issuer).searchParams.has("code");
    },
    stopAccounts() { available = false; },
    startAccounts() { available = true; },
    stopSchema() { schema = false; },
  };
}

const buttons = (html: string) => html.match(/<button/gu)?.length ?? 0;
const links = (html: string) => [...html.matchAll(/<a [^>]*href="([^"]*)"/gu)].map((match) => match[1]);

test("opening the sign-out page asks first and signs nobody out", async () => {
  const browser = await browserAtIssuer();
  for (const method of ["GET", "HEAD"]) {
    const page = await browser.visit("/sign-out", { method, headers: { cookie: browser.cookie } });
    expect(page.status).toBe(200);
    expect(page.headers.getSetCookie()).toEqual([]);
    expect(page.headers.get("cache-control")).toBe("no-store");
  }
  const page = await browser.open();
  const html = await page.text();
  expect(html).toContain("<h1>Sign out</h1>");
  expect(html).toContain("This browser is still signed in");
  expect(html).toContain('<form method="post" action="/sign-out">');
  expect(buttons(html)).toBe(1);
  // Without JavaScript, and with the Origin header that the POST needs.
  expect(html).not.toContain("<script");
  expect(page.headers.get("referrer-policy")).toBe("same-origin");
  const policy = page.headers.get("content-security-policy")!;
  expect(policy).toContain("form-action 'self'");
  expect(policy).toContain("frame-ancestors 'none'");
  expect(policy).not.toContain("script-src");
  expect(await browser.signedIn()).toBe(true);

  const japanese = await (await browser.open("/sign-out", { "accept-language": "ja" })).text();
  expect(japanese).toContain('lang="ja"');
  expect(japanese).toContain("<h1>サインアウト</h1>");
});

test("the button ends the issuer session and every product needs a sign-in again", async () => {
  for (const production of [false, true]) {
    const browser = await browserAtIssuer(production);
    expect(await browser.signedIn()).toBe(true);
    const result = await browser.press();
    expect(result.status).toBe(200);
    expect(result.headers.getSetCookie().join()).toMatch(/^__Host-takosumi_session=;.*Max-Age=0/u);
    const html = await result.text();
    expect(html).toContain("You are signed out");
    expect(buttons(html)).toBe(0);
    expect(await browser.signedIn()).toBe(false);
    // The dead cookie, a second press and a browser without any cookie.
    for (const again of [await browser.open(), await browser.press(), await browser.visit("/sign-out")]) {
      expect(again.status).toBe(200);
      expect(await again.text()).toContain("You are signed out");
    }
  }
});

test("only the issuer's own form signs out", async () => {
  const browser = await browserAtIssuer();
  for (const headers of [
    {}, { origin: "null" }, { origin: "https://account-staging.takoserver.com" }, { origin: "https://evil.example" },
    { origin: `${browser.issuer}.evil.example` }, { origin: browser.issuer.replace("https", "http") },
  ] as Record<string, string>[]) {
    const refused = await browser.press("/sign-out", headers);
    expect(refused.status).toBe(403);
    expect(refused.headers.getSetCookie()).toEqual([]);
    const html = await refused.text();
    expect(html).toContain("Nothing was changed");
    expect(buttons(html)).toBe(1);
    expect(await browser.signedIn()).toBe(true);
  }
  for (const method of ["DELETE", "PUT"]) {
    const refused = await browser.visit("/sign-out", { method, headers: { cookie: browser.cookie, origin: browser.issuer } });
    expect([refused.status, refused.headers.get("allow")]).toEqual([405, "GET, HEAD, POST"]);
  }
  expect(await browser.signedIn()).toBe(true);
});

test("the way back is a link to a product of this environment and nothing else", async () => {
  const staging = await browserAtIssuer();
  const production = await browserAtIssuer(true);
  const path = (value: string) => `/sign-out?return=${encodeURIComponent(value)}`;
  for (const [browser, origin, product] of [
    [staging, "https://account-staging.takoserver.com", "Takoserver"],
    [staging, "https://app-staging.takosumi.com", "Takosumi"],
    [production, "https://account.takoserver.com", "Takoserver"],
    [production, "https://store.takosumi.com", "Takosumi Store"],
  ] as const) {
    const asked = await (await browser.open(path(origin))).text();
    // The page keeps the way back for its own form and does not offer it as done.
    expect(asked).toContain(`action="/sign-out?return=${encodeURIComponent(origin)}"`);
    const page = await browser.visit(path(origin));
    expect(page.status).toBe(200);
    expect(page.headers.get("location")).toBeNull();
    const html = await page.text();
    expect(links(html)).toEqual([origin]);
    expect(html).toContain(`Back to ${product}</a>`);
  }
  for (const value of [
    "https://evil.example", "//evil.example", "//account-staging.takoserver.com", "\\\\evil.example", "/\\evil.example",
    "https:\\\\evil.example", "https://account-staging.takoserver.com\\@evil.example",
    "https://account-staging.takoserver.com@evil.example", "https://account-staging.takoserver.com.evil.example",
    "https://account-staging.takoserver.com%2eevil.example", "https://%61ccount-staging.takoserver.com",
    "https%3A%2F%2Faccount-staging.takoserver.com", "http://account-staging.takoserver.com",
    "javascript:alert(1)", "data:text/html,x", "takos://oauth", "takos://oauth/callback", "/account", "",
    " https://account-staging.takoserver.com", "https://account-staging.takoserver.com:8443",
    "https://account.takoserver.com", '"><script>alert(1)</script>',
  ]) {
    const page = await staging.visit(path(value));
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(links(html)).toEqual([]);
    expect(html).not.toContain("evil.example");
    expect(html).not.toContain("<script");
    expect(await (await staging.open(path(value))).text()).toContain('action="/sign-out"');
  }
  const twice = `${path("https://account-staging.takoserver.com")}&return=https%3A%2F%2Fapp-staging.takosumi.com`;
  expect(links(await (await staging.visit(twice)).text())).toEqual([]);
});

test("a sign-out that could not be confirmed is never shown as done", async () => {
  for (const stop of ["stopAccounts", "stopSchema"] as const) {
    const browser = await browserAtIssuer();
    browser[stop]();
    const page = await browser.open();
    expect(page.status).toBe(200);
    expect(buttons(await page.text())).toBe(1);
    const result = await browser.press();
    expect(result.status).toBe(503);
    expect(result.headers.getSetCookie()).toEqual([]);
    const html = await result.text();
    expect(html).toContain("confirm the sign-out. You may still be signed in");
    expect(html).not.toContain("You are signed out");
    expect(buttons(html)).toBe(1);
  }
  const browser = await browserAtIssuer();
  browser.stopAccounts();
  await browser.press();
  browser.startAccounts();
  expect(await browser.signedIn()).toBe(true);
});
