import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, request, test } from "@playwright/test";
import { validateExpectedWorkerVersionId } from "../../../scripts/dashboard-browser-e2e/live-inputs.ts";

const APP_ORIGIN = "https://app-staging.takosumi.com";
const ISSUER_ORIGIN = "https://auth-staging.takos.jp";
const CLIENT_ID = "takosumi-hosted-staging-v1";
const INSTALL_PATH = "/install?git=https%3A%2F%2Fgithub.com%2Fexample%2Fservice.git" +
  "&ref=0123456789abcdef0123456789abcdef01234567&path=deploy%2Fopentofu";
const RETURN_PATH = INSTALL_PATH.replace(/^\/install/u, "/new");
type PublicResponse = {
  readonly url: string;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
};

function inputs(): { appVersion: string; issuerVersion: string } {
  expect(process.env.TAKOSUMI_E2E_BASE_URL).toBe(APP_ORIGIN);
  expect(process.env.TAKOSUMI_E2E_SHARED_AUTH_ISSUER_ORIGIN).toBe(ISSUER_ORIGIN);
  return {
    appVersion: validateExpectedWorkerVersionId(process.env.TAKOSUMI_E2E_EXPECTED_WORKER_VERSION_ID ?? ""),
    issuerVersion: validateExpectedWorkerVersionId(
      process.env.TAKOSUMI_E2E_EXPECTED_ISSUER_VERSION_ID ?? "",
      "TAKOSUMI_E2E_EXPECTED_ISSUER_VERSION_ID",
    ),
  };
}

/** A fresh cookie-free request context for each explicitly allowlisted GET. */
async function publicGet(input: {
  url: string;
  allowedUrls: ReadonlySet<string>;
  headers?: Record<string, string>;
}): Promise<PublicResponse> {
  if (!input.allowedUrls.has(input.url)) {
    throw new Error(`shared staging public probe denied destination: ${input.url}`);
  }
  const context = await request.newContext({
    storageState: { cookies: [], origins: [] },
    maxRedirects: 0,
  });
  try {
    const response = await context.get(input.url, {
      headers: input.headers,
      maxRedirects: 0,
      maxRetries: 0,
    });
    expect(response.url(), "public GET must not follow a redirect").toBe(input.url);
    expect(response.status() < 300 || response.status() >= 400,
      "public GET must not redirect").toBe(true);
    expect(response.headers()["location"], "public GET must not supply a redirect target").toBeUndefined();
    // Materialize the response before disposing the context.
    const body = await response.body();
    return {
      url: response.url(),
      status: response.status(),
      headers: response.headers(),
      body: new TextDecoder().decode(body),
    };
  } finally {
    await context.dispose();
  }
}

function assertVersion(response: PublicResponse, version: string, header: string): void {
  expect(response.headers[header]).toBe(version);
}

export function assertSharedStagingAuthorize(value: unknown): void {
  expect(typeof value).toBe("string");
  let location: URL;
  try {
    location = new URL(value as string);
  } catch {
    throw new Error("shared staging login destination is not a URL");
  }
  expect(location.origin).toBe(ISSUER_ORIGIN);
  expect(location.username).toBe("");
  expect(location.password).toBe("");
  expect(location.pathname).toBe("/oauth/authorize");
  expect(location.hash).toBe("");
  const params = location.searchParams;
  const expected = [
    "client_id", "code_challenge", "code_challenge_method", "nonce",
    "redirect_uri", "response_type", "scope", "state",
  ];
  expect([...params.keys()].sort()).toEqual(
    params.has("ui_locales") ? [...expected, "ui_locales"].sort() : expected.sort(),
  );
  expect(params.get("client_id")).toBe(CLIENT_ID);
  expect(params.get("redirect_uri")).toBe(`${APP_ORIGIN}/auth/oidc/callback`);
  expect(params.get("response_type")).toBe("code");
  expect(params.get("scope")).toBe("openid email");
  expect(params.get("code_challenge_method")).toBe("S256");
  if (params.has("ui_locales")) expect(params.get("ui_locales")).toBe("ja");
  for (const name of ["state", "nonce", "code_challenge"]) {
    if (!/^[A-Za-z0-9_-]{43}$/u.test(params.get(name) ?? "")) {
      throw new Error(`shared staging login ${name} has invalid encoding or length`);
    }
  }
}

export function registerSharedStagingSignedOutCase(mode: string): void {
  if (mode !== "public-live" || process.env.TAKOSUMI_E2E_SHARED_STAGING_SIGNED_OUT_PROFILE !== "1") return;
  // Apply only to the dedicated one-test run. OAuth URLs must stay out of traces.
  test.use({
    trace: "off",
    screenshot: "off",
    launchOptions: async ({ launchOptions }, use) => {
      if (process.platform !== "linux") return use(launchOptions);
      // An empty cookie jar alone can still expose a host client-certificate
      // picker. This public probe must not use an operator's browser identity.
      const home = await mkdtemp(join(tmpdir(), "takosumi-signed-out-"));
      try {
        const env: Record<string, string> = {};
        for (const key of ["PATH", "TMPDIR", "LANG", "LC_ALL", "TZ", "LD_LIBRARY_PATH", "FONTCONFIG_PATH", "FONTCONFIG_FILE"]) {
          const value = process.env[key];
          if (value !== undefined) env[key] = value;
        }
        await use({ ...launchOptions, env: {
          ...env, HOME: home,
          XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"),
        } });
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  });
  test.describe("shared staging identity", () => {

    test("shared staging signed-out public OIDC handoff", async ({ browser }) => {
      const { appVersion, issuerVersion } = inputs();
      const appUrls = new Set([
        `${APP_ORIGIN}/`,
        `${APP_ORIGIN}/settings`,
        `${APP_ORIGIN}/new`,
        `${APP_ORIGIN}${INSTALL_PATH}`,
        `${APP_ORIGIN}${RETURN_PATH}`,
        `${APP_ORIGIN}/__takosumi/platform/dashboard-session`,
      ]);
      for (const url of [
        `${APP_ORIGIN}/`, `${APP_ORIGIN}/settings`, `${APP_ORIGIN}/new`,
        `${APP_ORIGIN}${INSTALL_PATH}`, `${APP_ORIGIN}${RETURN_PATH}`,
      ]) {
        const response = await publicGet({ url, allowedUrls: appUrls });
        expect(response.status, url).toBe(200);
        expect(response.headers["content-type"], url).toMatch(/^text\/html(?:;|$)/u);
        assertVersion(response, appVersion, "x-takosumi-version-id");
        expect(response.body, url).toMatch(/<!doctype html|<html/iu);
      }

      const session = await publicGet({
        url: `${APP_ORIGIN}/__takosumi/platform/dashboard-session`, allowedUrls: appUrls,
        headers: { accept: "application/json" },
      });
      expect(session.status).toBe(401);
      assertVersion(session, appVersion, "x-takosumi-version-id");
      expect(session.headers["content-type"]).toMatch(/^application\/json(?:;|$)/u);
      expect(session.headers["cache-control"]).toContain("no-store");
      expect(session.headers["x-takosumi-shared-dashboard-session"]).toBe("1");
      expect(JSON.parse(session.body)).toEqual({ error: "unauthenticated" });

      const issuerUrls = new Set([
        `${ISSUER_ORIGIN}/.well-known/openid-configuration`,
        `${ISSUER_ORIGIN}/oauth/jwks`,
      ]);
      const discovery = await publicGet({
        url: `${ISSUER_ORIGIN}/.well-known/openid-configuration`, allowedUrls: issuerUrls,
        headers: { accept: "application/json" },
      });
      expect(discovery.status).toBe(200);
      assertVersion(discovery, issuerVersion, "x-takosumi-worker-version");
      expect(discovery.headers["content-type"]).toMatch(/^application\/json(?:;|$)/u);
      expect(JSON.parse(discovery.body)).toMatchObject({
        issuer: ISSUER_ORIGIN,
        authorization_endpoint: `${ISSUER_ORIGIN}/oauth/authorize`,
        jwks_uri: `${ISSUER_ORIGIN}/oauth/jwks`,
      });
      const jwks = await publicGet({
        url: `${ISSUER_ORIGIN}/oauth/jwks`, allowedUrls: issuerUrls,
        headers: { accept: "application/json" },
      });
      expect(jwks.status).toBe(200);
      assertVersion(jwks, issuerVersion, "x-takosumi-worker-version");
      expect(jwks.headers["content-type"]).toMatch(/^application\/json(?:;|$)/u);
      const jwksBody = JSON.parse(jwks.body) as { keys?: unknown };
      expect(Array.isArray(jwksBody.keys)).toBe(true);
      expect((jwksBody.keys as unknown[]).length).toBeGreaterThan(0);

      // A Playwright API re-fetch omits Chromium's Fetch Metadata. Only the SPA's
      // exact redirect:error login fetch goes out natively. Match its reply
      // against the issuer navigation, which always terminates locally.
      const context = await browser.newContext({
        baseURL: APP_ORIGIN, serviceWorkers: "block", storageState: { cookies: [], origins: [] },
      });
      try {
        const page = await context.newPage();
        const failures: string[] = [];
        const loginUrl = `${APP_ORIGIN}/auth/oidc/login?return=${encodeURIComponent(RETURN_PATH)}`;
        const documents = new Set([INSTALL_PATH, RETURN_PATH]);
        const reads = new Set([
          "/.well-known/takosumi", "/.well-known/takosumi?include=capabilities",
          "/__takosumi/platform/dashboard-session", "/auth/oidc/session",
          "/api/v1/dashboard/bootstrap?includeWorkspaces=false",
          "/api/v1/dashboard/bootstrap?includeWorkspaces=true&workspaceLimit=50",
          "/api/v1/capabilities", "/api/v1/account/session/me", "/api/v1/auth/providers",
        ]);
        let starts = 0, navigations = 0, checkedSession = false;
        let loginReply: Promise<string | undefined> | undefined;
        let navigated: string | undefined;
        await context.routeWebSocket("**/*", async (socket) => {
          failures.push("unexpected socket");
          await socket.close();
        });
        await context.route("**/*", async (route) => {
          const outgoing = route.request();
          const url = new URL(outgoing.url());
          const path = url.pathname + url.search;
          const reject = (why: string) => {
            failures.push(why);
            return route.abort("blockedbyclient");
          };
          if (url.origin === APP_ORIGIN && path === "/cdn-cgi/rum") return route.fulfill({ status: 204 });
          if (outgoing.method() !== "GET" || url.username || url.password) return reject("unexpected method or credentials");
          if (url.origin === "https://static.cloudflareinsights.com" && outgoing.resourceType() === "script" &&
            /^\/beacon\.min\.js\/[A-Za-z0-9_-]+$/u.test(path)) {
            return route.fulfill({ status: 200, contentType: "application/javascript", body: "" });
          }
          if (url.origin === ISSUER_ORIGIN && url.pathname === "/oauth/authorize") {
            if (!outgoing.isNavigationRequest() || outgoing.frame() !== page.mainFrame() ||
              !loginReply || ++navigations !== 1) return reject("issuer handoff mismatch");
            // A local 204 retains the app document so Chromium can still
            // return its JSON login response for the exact URL comparison.
            navigated = url.href;
            return route.fulfill({ status: 204 });
          }
          if (url.origin !== APP_ORIGIN) return reject("unexpected origin");
          if (url.href === loginUrl) {
            if (outgoing.resourceType() !== "fetch" || ++starts !== 1 || !checkedSession ||
              outgoing.headers().accept !== "application/vnd.takosumi.hosted-browser-login+json") {
              return reject("unexpected login start");
            }
            loginReply = page.waitForResponse((reply) => reply.request() === outgoing).then(async (reply) => {
              if (!reply || reply.status() !== 200 || reply.url() !== loginUrl) throw new Error();
              const h = reply.headers();
              if (h.location !== undefined || h["x-takosumi-version-id"] !== appVersion ||
                !/^application\/json(?:;|$)/u.test(h["content-type"] ?? "") || !h["cache-control"]?.includes("no-store")) throw new Error();
              const body = await reply.json() as { location?: unknown };
              if (Object.keys(body).join(",") !== "location") throw new Error();
              assertSharedStagingAuthorize(body.location);
              return body.location as string;
            }).catch(() => { failures.push("invalid browser login reply"); return undefined; });
            return route.continue();
          }
          const isAsset = /^\/(?:assets|brand|icons)\//u.test(path) ||
            ["/manifest.webmanifest", "/tako.png", "/favicon.ico"].includes(path);
          if (!(documents.has(path) || reads.has(path) || isAsset)) return reject("unexpected app request");
          try {
            // Firefox can advertise zstd. The Playwright API client cannot
            // decode it and would pass compressed HTML to route.fulfill.
            // Only negotiate identity on the probe's intercepted reads.
            const response = await route.fetch({
              headers: { "accept-encoding": "identity" }, maxRedirects: 0, maxRetries: 0,
            });
            const h = response.headers();
            if (response.url() !== url.href || h.location !== undefined || h["x-takosumi-version-id"] !== appVersion) {
              return reject("app destination or version mismatch");
            }
            if (path === "/__takosumi/platform/dashboard-session") {
              const body = await response.json();
              if (response.status() !== 401 || h["x-takosumi-shared-dashboard-session"] !== "1" ||
                !h["cache-control"]?.includes("no-store") || body?.error !== "unauthenticated" ||
                Object.keys(body).length !== 1) return reject("unexpected dashboard session");
              checkedSession = true;
            } else if (response.status() !== 200) return reject("unexpected read status");
            return route.fulfill({ response });
          } catch {
            return reject("app read failed");
          }
        });
        const response = await page.goto(INSTALL_PATH, { waitUntil: "domcontentloaded" });
        expect(response?.status()).toBe(200);
        await expect.poll(() => failures.length > 0 || (!!navigated && page.url() === APP_ORIGIN + RETURN_PATH),
          { timeout: 30_000 }).toBe(true);
        const target = await loginReply;
        expect(failures).toEqual([]);
        expect(!!target && target === navigated, "the SPA must navigate to the exact issued destination").toBe(true);
        expect(checkedSession).toBe(true);
        expect(starts).toBe(1);
        expect(navigations).toBe(1);
      } finally {
        await context.close();
      }
    });
  });
}
