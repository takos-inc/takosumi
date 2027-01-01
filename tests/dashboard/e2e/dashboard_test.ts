import { createTakosumiWellKnownDocument } from "../../../contract/capabilities.ts";
import { registerStoreReturnCases } from "./store_return_case.ts";
import { registerHomeSearchCases } from "./home_search_case.ts";
import { registerConnectionUsageCase } from "./connection_usage_case.ts";
import { REFERENCE_CREDENTIAL_RECIPES } from "../../../providers/credential-recipes.generated.ts";
import { INSTALLED_APP_PROJECTION } from "../../../contract/installed-apps.ts";
import { registerInstallDetailCases } from "./install_detail_case.ts";
import { registerAppPageCases } from "./app_page_case.ts";
import { registerInterfaceLinksCases } from "./interface_links_case.ts";
import { registerInstalledAppsCases } from "./installed_apps_case.ts";
import {
  expect,
  request as apiRequest,
  test,
  type Locator,
  type Page,
  type Route,
} from "@playwright/test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createInstallAttemptFixture,
  PORTABLE_CUSTOMER_EXECUTION,
  PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS,
  PORTABLE_EXPECTATIONS,
  PORTABLE_SOURCE_COMMIT,
  type InstallAttemptFixture,
  type InstallAttemptFixtureConnection,
  type InstallAttemptFixtureOptions,
} from "./fixture-data.ts";
import { monitorDashboardTraffic } from "./traffic-monitor.ts";
import { resolvePortableOrigin } from "./portable-origin.ts";
import {
  shouldRecordControlPlaneMutation,
  type DashboardE2EMode,
} from "./traffic-policy.ts";
import { validateExpectedWorkerVersionId } from "../../../scripts/dashboard-browser-e2e/live-inputs.ts";
import { assertExpectedResponseUrl } from "../../../scripts/dashboard-browser-e2e/version-contract.ts";
import { registerInstallAuthReturnCase } from "./install_auth_return_case.ts";
import { registerNavigationAccountCases } from "./navigation_account_case.ts";
import { registerAppSharingCases } from "./app_sharing_case.ts";
import { registerInstallReopenCases } from "./install_reopen_case.ts";
import { registerRunDetailCases } from "./run_detail_case.ts";
import { registerSessionIdentityCases } from "./session_identity_case.ts";
import { registerSharedSignInCases } from "./shared_sign_in_case.ts";
import { registerPasswordAuthCases } from "./password_auth_case.ts";
import { registerInstallPublicUrlCases } from "./install_public_url_case.ts";
import { registerWebBillingCase } from "./web_billing_case.ts";
import { registerSharedStagingSignedOutCase } from "./shared_staging_signed_out_case.ts";

type Expectations = {
  readonly appName: string;
  readonly appUrl: string;
};

const rawMode = process.env.TAKOSUMI_E2E_MODE ?? "portable";
if (rawMode !== "portable" && rawMode !== "live" && rawMode !== "public-live") {
  throw new Error(
    "TAKOSUMI_E2E_MODE must be portable, live, or public-live",
  );
}
const mode: DashboardE2EMode = rawMode;
registerHomeSearchCases(mode);
registerStoreReturnCases(mode);
registerConnectionUsageCase(mode);
registerInstallAuthReturnCase(mode);
registerNavigationAccountCases(mode);
registerAppSharingCases(mode);
registerRunDetailCases(mode);
registerSessionIdentityCases(mode);
registerSharedSignInCases(mode);
registerPasswordAuthCases(mode);
registerInstallPublicUrlCases(mode);
registerWebBillingCase(mode);
registerSharedStagingSignedOutCase(mode);

const expectedWorkerVersionId =
  mode === "live" || mode === "public-live"
    ? validateExpectedWorkerVersionId(
        process.env.TAKOSUMI_E2E_EXPECTED_WORKER_VERSION_ID ?? "",
      )
    : undefined;

function requiredLive(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`live dashboard E2E requires ${name}`);
  return value;
}

const mutationOrigin =
  mode === "portable"
    ? resolvePortableOrigin()
    : (process.env.TAKOSUMI_E2E_BASE_URL?.trim() ?? "");

const expectations: Expectations =
  mode === "portable"
    ? PORTABLE_EXPECTATIONS
    : mode === "live"
      ? {
          appName: requiredLive("TAKOSUMI_E2E_APP_NAME"),
          appUrl: requiredLive("TAKOSUMI_E2E_APP_URL"),
        }
      : {
          appName: "",
          appUrl: "",
        };

function pageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.stack ?? error.message));
  return errors;
}

async function assertNoPageErrors(errors: readonly string[]): Promise<void> {
  expect(errors, "dashboard page raised a browser runtime error").toEqual([]);
}

const EMPTY_API_STORAGE_STATE = { cookies: [], origins: [] };
const PUBLIC_LIVE_BOOTSTRAP_REQUEST_PATH = "/api/v1/dashboard/bootstrap";

type PublicLiveBootstrapResponseFailure =
  | "upstream"
  | "url"
  | "method"
  | "status"
  | "content_type"
  | "worker_version"
  | "body"
  | "dispose"
  | "forward"
  | "abort";

async function publicLiveBootstrapResponseFailure(
  response: Awaited<ReturnType<Route["fetch"]>>,
  expectedUrl: string,
  expectedWorkerVersionId: string,
): Promise<PublicLiveBootstrapResponseFailure | undefined> {
  try {
    assertExpectedResponseUrl({
      route: "public-live dashboard bootstrap",
      expectedUrl,
      observedUrl: response.url(),
    });
  } catch {
    return "url";
  }
  if (response.status() !== 401) return "status";

  const headers = response.headers();
  if (!/^application\/json(?:;|$)/u.test(headers["content-type"] ?? "")) {
    return "content_type";
  }
  if (headers["x-takosumi-version-id"]?.trim() !== expectedWorkerVersionId) {
    return "worker_version";
  }

  try {
    const body = await response.json();
    if (
      typeof body !== "object" ||
      body === null ||
      Array.isArray(body) ||
      !("error" in body) ||
      body.error !== "invalid_token"
    ) {
      return "body";
    }
  } catch {
    return "body";
  }
  return undefined;
}

async function abortPublicLiveBootstrapRoute(
  route: Route,
  failures: PublicLiveBootstrapResponseFailure[],
): Promise<void> {
  try {
    await route.abort("blockedbyresponse");
  } catch {
    failures.push("abort");
  }
}

async function handlePublicLiveBootstrapRoute(
  route: Route,
  expectedOrigin: string,
  expectedWorkerVersionId: string,
  failures: PublicLiveBootstrapResponseFailure[],
  verifiedRequestUrls: string[],
): Promise<boolean> {
  const request = route.request();
  let requestUrl: URL;
  try {
    requestUrl = new URL(request.url());
  } catch {
    return false;
  }
  if (
    request.method() !== "GET" ||
    requestUrl.origin !== expectedOrigin ||
    requestUrl.pathname !== PUBLIC_LIVE_BOOTSTRAP_REQUEST_PATH
  ) {
    return false;
  }

  let response: Awaited<ReturnType<Route["fetch"]>>;
  try {
    response = await route.fetch({ maxRedirects: 0, maxRetries: 0 });
  } catch {
    failures.push("upstream");
    await abortPublicLiveBootstrapRoute(route, failures);
    return true;
  }

  const failure = await publicLiveBootstrapResponseFailure(
    response,
    request.url(),
    expectedWorkerVersionId,
  );
  if (failure) {
    failures.push(failure);
    try {
      await response.dispose();
    } catch {
      failures.push("dispose");
    }
    await abortPublicLiveBootstrapRoute(route, failures);
    return true;
  }

  try {
    await route.fulfill({ response });
    verifiedRequestUrls.push(request.url());
  } catch {
    failures.push("forward");
    await abortPublicLiveBootstrapRoute(route, failures);
  }
  return true;
}

function routePath(value: string): string {
  const url = new URL(value);
  return `${url.pathname}${url.search}`;
}

// Firefox's automation changes navigator.onLine without emitting the native
// events. Exercise the recovery control's real keyboard path in that context.
async function setRecoveryNetwork(page: Page, offline: boolean) {
  await page.context().setOffline(offline);
  await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(!offline);
  if (page.context().browser()?.browserType().name() === "firefox") await page.keyboard.press("Tab");
}

async function gotoDashboardDocument(
  page: Page,
  path: string,
  expectedPagePath = path,
): Promise<void> {
  const requestedUrl = new URL(path, mutationOrigin);
  const expectedPageUrl = new URL(expectedPagePath, requestedUrl.origin);
  const response = await page.goto(path, { waitUntil: "domcontentloaded" });
  expect(response, `${path} must return a top-level document`).not.toBeNull();
  if (!response) return;
  expect(
    response.request().redirectedFrom(),
    `${path} must not redirect`,
  ).toBeNull();
  assertExpectedResponseUrl({
    route: path,
    expectedUrl: requestedUrl.toString(),
    observedUrl: response.url(),
  });
  expect(response.status(), path).toBe(200);
  expect(response.headers()["content-type"], path).toMatch(/text\/html/u);
  await expect
    .poll(() => page.url(), `${path} must finish on the expected SPA route`)
    .toBe(expectedPageUrl.toString());
  expect(routePath(page.url()), path).toBe(
    routePath(expectedPageUrl.toString()),
  );
}

/**
 * Public-live only: a signed-out document must be served directly, then the
 * SPA must preserve the requested deep link in its expected sign-in return.
 * This distinguishes an intentional client route from an HTTP redirect.
 */
async function gotoPublicDocument(
  page: Page,
  path: string,
  expectedReturnPath = path,
): Promise<void> {
  const requestedUrl = new URL(path, mutationOrigin);
  const expectedReturn = encodeURIComponent(expectedReturnPath);
  const expectedPageUrl = new URL(
    `/sign-in?return=${expectedReturn}`,
    requestedUrl.origin,
  );
  const response = await page.goto(path, { waitUntil: "domcontentloaded" });
  expect(response, `${path} must return a top-level document`).not.toBeNull();
  if (!response) return;
  expect(
    response.request().redirectedFrom(),
    `${path} must not HTTP redirect`,
  ).toBeNull();
  assertExpectedResponseUrl({
    route: path,
    expectedUrl: requestedUrl.toString(),
    observedUrl: response.url(),
  });
  expect(response.status(), path).toBe(200);
  expect(response.headers()["content-type"], path).toMatch(
    /^text\/html(?:;|$)/u,
  );
  await expect
    .poll(() => page.url(), `${path} must preserve its sign-in return`)
    .toBe(expectedPageUrl.toString());
}

async function fetchLiveEndpoint(
  page: Page,
  traffic: ReturnType<typeof monitorDashboardTraffic>,
  path: string,
  expectedStatus: number,
): Promise<{
  readonly body: unknown;
  readonly headers: Readonly<Record<string, string>>;
  readonly status: number;
  readonly url: string;
}> {
  const pageUrl = new URL(page.url());
  const requestedUrl = new URL(path, pageUrl);
  expect(requestedUrl.origin, path).toBe(pageUrl.origin);
  const context = await apiRequest.newContext({
    baseURL: requestedUrl.origin,
    storageState: EMPTY_API_STORAGE_STATE,
    maxRedirects: 0,
  });
  try {
    const response = await context.get(requestedUrl.toString(), {
      headers: {
        accept: "application/json",
      },
      maxRedirects: 0,
    });
    assertExpectedResponseUrl({
      route: path,
      expectedUrl: requestedUrl.toString(),
      observedUrl: response.url(),
    });
    expect(response.status(), path).toBe(expectedStatus);
    const headers = response.headers();
    expect(headers["content-type"], `${path} must return JSON`).toMatch(
      /^application\/json(?:;|$)/u,
    );
    traffic.recordVersionedResponse(path, response.status(), headers);
    return {
      body: await response.json(),
      headers,
      status: response.status(),
      url: response.url(),
    };
  } finally {
    await context.dispose();
  }
}

interface ProviderDestinationFixtureState {
  readonly mutations: string[];
  /** The scripted install-plan coordinator behind the install page. */
  readonly attempts: InstallAttemptFixture;
  /** The confirming answer (`continue: true`), once the page sent it. */
  readonly continued: () => {
    readonly variables?: Readonly<Record<string, unknown>>;
    readonly capsuleName?: string;
  } | undefined;
}

interface ProviderDestinationFixtureCoordinates {
  /** Resource types the analysis previews before any Plan. */
  readonly resources?: readonly { readonly type: string; readonly count?: number; readonly allowed: boolean }[];
  readonly variables?: InstallAttemptFixtureOptions["variables"];
}

/**
 * One app behind the scripted install-plan coordinator: Install starts an
 * attempt, the sheet answers it, Review confirms it and its Plan Run
 * (`run_provider_plan_e2e`) is the review. Nothing applies before the
 * review's explicit click.
 */
async function stubProviderDestinationFixture(
  page: Page,
  providerConnections: readonly InstallAttemptFixtureConnection[] = PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS,
  compatibilityProviders: readonly Record<string, unknown>[] = [
    {
      source: "registry.opentofu.org/cloudflare/cloudflare",
      moduleLocalName: "cloudflare",
      allowed: true,
      credentialRequired: true,
    },
  ],
  coordinates: ProviderDestinationFixtureCoordinates = {},
): Promise<ProviderDestinationFixtureState> {
  const planRunId = "run_provider_plan_e2e";
  const attempts = createInstallAttemptFixture({
    ...PORTABLE_CUSTOMER_EXECUTION,
    capsuleId: "cap_provider_destination_e2e",
    planRunId,
    resources: coordinates.resources ?? [],
    requirements: compatibilityProviders
      .filter((provider) => provider.credentialRequired === true && typeof provider.source === "string")
      .map((provider) => ({
        provider: provider.source as string,
        moduleLocalName: String(provider.moduleLocalName ?? ""),
        ...(typeof provider.childAlias === "string" ? { childAlias: provider.childAlias } : {}),
      })),
    connections: () => providerConnections,
    variables: coordinates.variables ?? [],
  });
  const state: ProviderDestinationFixtureState = {
    mutations: [],
    attempts,
    continued: () => attempts.log.answers.find((answer) =>
      (answer as { continue?: boolean } | undefined)?.continue === true
    ) as ReturnType<ProviderDestinationFixtureState["continued"]>,
  };
  // Whatever route answers it, an Apply posted for the reviewed Plan makes
  // the app's own view report it applied.
  let applied = false;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === `/api/v1/runs/${planRunId}/apply`) {
      applied = true;
    }
  });
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (request.method() !== "GET") {
      state.mutations.push(`${request.method()} ${path}`);
    }
    const attempt = attempts.handle({
      method: request.method(),
      path,
      search: url.search,
      body: request.postData() ? request.postDataJSON() : undefined,
      idempotencyKey: request.headers()["idempotency-key"],
    });
    if (attempt) return route.fulfill({ status: attempt.status, json: attempt.json });
    if (path === "/api/v1/credential-recipes") return route.fulfill({ json: { recipes: REFERENCE_CREDENTIAL_RECIPES } });
    if (path === "/api/v1/apps") return route.fulfill({ json: { apps: [{
      capsuleId: "cap_provider_destination_e2e",
      name: "cloudflare-service",
      role: "owner",
      ownerDisplayName: "Portable E2E",
      state: applied ? "installed" : "installing",
      primaryAction: applied ? "view_resources" : "review",
    }] } });
    if (path === "/api/v1/capsules/cap_provider_destination_e2e/members") return route.fulfill({ json: { owner: { accountId: "sub_portable_e2e", displayName: "Portable E2E", email: "portable-e2e@example.test" }, members: [] } });
    if (path === "/api/v1/connections" && request.method() === "GET") return route.fulfill({ json: { connections: providerConnections.filter((c) => c.scope === "workspace") } });
    if (path === "/api/v1/provider-connections") {
      return route.fulfill({ json: { providerConnections } });
    }
    if (path === "/api/v1/capsules/cap_provider_destination_e2e/runs") return route.fulfill({ json: { runs: [] } });
    if (path === "/api/v1/source-ref-resolutions" && request.method() === "POST") {
      return route.fulfill({ json: { tag: "v1.0.0", commit: PORTABLE_SOURCE_COMMIT } });
    }
    // The installed app's own reads (`/app`, `/runs`) once an install
    // finishes: installed, with no screen unless a case adds one.
    if (path === "/api/v1/capsules/cap_provider_destination_e2e/app") return route.fulfill({ json: { app: {
      kind: "takosumi.capsule-app@v1", capsuleId: "cap_provider_destination_e2e", workspaceId: "ws_alpha",
      projectId: "prj_alpha", name: "cloudflare-service", environment: "production",
      // Not applied until the review's Install posted its Apply.
      status: applied ? "active" : "pending", applied,
      state: applied ? "installed" : "installing", primaryAction: applied ? "view_resources" : "review", problems: [], screens: [],
      version: { updateAvailable: false, stale: false, autoUpdate: false },
      links: { uses: [], usedBy: [] }, progress: { revisionPreparing: false }, uninstall: { mode: "scheduled", graceDays: 7, impact: { usedBy: [] } },
      observedAt: "2026-08-01T00:00:00Z",
    } } });
    if (path === "/api/v1/capsules/cap_provider_destination_e2e") return route.fulfill({ json: { capsule: {
      id: "cap_provider_destination_e2e", workspaceId: "ws_alpha", sourceId: "src_provider_destination_e2e",
      installConfigId: "cfg-default-opentofu-capsule", name: "cloudflare-service", slug: "cloudflare-service",
      environment: "production", currentStateGeneration: 1,
      currentStateVersionId: "sv_provider_apply_e2e", status: "active",
      createdAt: "2026-08-01T00:00:00Z", updatedAt: "2026-08-01T00:00:00Z",
    }, installConfigReAdoption: { authorityGuard: `sha256:${"d".repeat(64)}` } } });
    if (path === "/api/v1/capsule-configs/cfg-default-opentofu-capsule") {
      return route.fulfill({
        json: {
          installConfig: {
            id: "cfg-default-opentofu-capsule",
            name: "default-opentofu-capsule",
            sourceSelector: { url: "https://github.com/example/cloudflare-service.git", path: "." },
            modulePath: ".",
            policy: {},
            variableMapping: {},
            variablePresentation: [],
            outputAllowlist: {},
            createdAt: "2026-08-01T00:00:00.000Z",
            updatedAt: "2026-08-01T00:00:00.000Z",
          },
        },
      });
    }
    if (path === `/api/v1/runs/${planRunId}`) {
      return route.fulfill({
        json: {
          run: {
            id: planRunId,
            workspaceId: "ws_alpha",
            capsuleId: "cap_provider_destination_e2e",
            type: "plan",
            status: "succeeded",
            summary: { add: 1, change: 0, destroy: 0 },
            requiresApproval: true,
            policyStatus: "pass",
            createdBy: "portable-e2e",
            createdAt: "2026-08-01T00:00:00.000Z",
          },
        },
      });
    }
    if (path === `/api/v1/runs/${planRunId}/stream`) {
      return route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body: "",
      });
    }
    if (path === `/api/v1/runs/${planRunId}/cost`) {
      // Billing is disabled in this Workspace: the review explains provider
      // pricing instead of showing a rated $0.00 estimate.
      return route.fulfill({
        json: {
          cost: {
            runId: planRunId,
            billingMode: "disabled",
            estimatedUsdMicros: 0,
            ratingStatus: "not_applicable",
            blocked: false,
            reasons: [],
          },
        },
      });
    }
    return route.fallback();
  });
  return state;
}

/** Provider rows in the install sheet's connection block. */
function installConnectionRows(page: Page) {
  return page.getByTestId("install-connections").getByTestId("install-required-connection");
}

/**
 * Press Install and wait for the install screen.
 */
async function prepareInlineFixture(page: Page): Promise<void> {
  await page.getByRole("button", { name: /^(Install|インストール)$/u }).click();
  await expect.poll(async () =>
    await page.getByTestId("install-configuration").isVisible() ||
    await page.locator(".iv-error, .iv-compat-warning").count() > 0,
  ).toBe(true);
}

/** The Plan the screen made on its own once nothing was missing. */
function installReview(page: Page) {
  return page.getByTestId("install-review").locator(".iv-execution");
}

type ReadinessRouteHandler = (route: Route) => Promise<void>;

interface ReadinessBrowserFixture {
  readonly applyPosts: string[];
  readonly readinessRequests: string[];
  readonly startApply: () => Promise<string>;
}

/** Drive the real InstallExecution route with synthetic external API replies. */
async function startReadinessBrowserFixture(
  page: Page,
  onReadinessRead: ReadinessRouteHandler,
  onActivityRead?: ReadinessRouteHandler,
  applyErrorCode?: "apply_failed" | "runner_mutation_indeterminate" | "runner_mutation_not_dispatched",
  committedStateVersionId?: string,
): Promise<ReadinessBrowserFixture> {
  const applyPosts: string[] = [];
  const readinessRequests: string[] = [];
  const applyRun = {
    id: "run_provider_apply_e2e",
    workspaceId: "ws_alpha",
    capsuleId: "cap_provider_destination_e2e",
    planRunId: "run_provider_plan_e2e",
    type: "apply",
    status: applyErrorCode ? "failed" : "succeeded",
    ...(applyErrorCode ? { errorCode: applyErrorCode } : {}),
    ...(applyErrorCode === "runner_mutation_not_dispatched" ? {
      sourceSnapshotId: "snapshot_in_sheet", compatibilityReportId: "report_in_sheet",
    } : {}),
    ...(committedStateVersionId ? { executionEvidence: {
      runId: "run_provider_apply_e2e", planRunId: "run_provider_plan_e2e",
      action: "apply", outcome: "committed", commit: { stateVersionId: committedStateVersionId },
    } } : {}),
    createdBy: "portable-e2e",
    createdAt: "2026-08-01T00:00:00.000Z",
  };
  await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
  await stubProviderDestinationFixture(page, [], []);
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    if (path === "/api/v1/apps" && url.searchParams.get("projection") === INSTALLED_APP_PROJECTION) {
      return route.fulfill({ json: { projection: INSTALLED_APP_PROJECTION, installedApps: [], complete: true } });
    }
    if (
      path === "/api/v1/runs/run_provider_plan_e2e/apply" &&
      request.method() === "POST"
    ) {
      applyPosts.push(path);
      return route.fulfill({ json: { run: applyRun } });
    }
    if (path === "/api/v1/runs/run_provider_apply_e2e") {
      return route.fulfill({ json: { run: applyRun } });
    }
    if (path === "/api/v1/runs/run_provider_apply_e2e/stream") {
      return route.fulfill({
        status: 200,
        contentType: "text/event-stream",
        body: "",
      });
    }
    if (path === "/api/v1/capsules/cap_provider_destination_e2e/state-versions" ||
        (committedStateVersionId && path === `/api/v1/state-versions/${committedStateVersionId}`)) {
      readinessRequests.push(`${request.method()} ${path}`);
      return onReadinessRead(route);
    }
    if (path === "/api/v1/workspaces/ws_alpha/activity" || path === "/api/v1/capsules/cap_provider_destination_e2e/activity") {
      if (onActivityRead) {
        return onActivityRead(route);
      }
      return route.fulfill({ json: { events: [] } });
    }
    return route.fallback();
  });
  return {
    applyPosts,
    readinessRequests,
    startApply: async () => {
      await page.goto(
        `/new?git=${encodeURIComponent("https://github.com/example/cloudflare-service.git")}` +
          `&ref=${PORTABLE_SOURCE_COMMIT}&path=.&name=cloudflare-service`,
        { waitUntil: "domcontentloaded" },
      );
      await prepareInlineFixture(page);
      await expect(installReview(page)).toBeVisible();
      const installUrl = new URL(page.url());
      const originatingInstallPath = `${installUrl.pathname}${installUrl.search}`;
      const allow = installReview(page).getByRole("button", { name: "Install", exact: true });
      await expect(allow).toBeVisible();
      // A reviewed Plan never applies on its own.
      expect(applyPosts).toEqual([]);
      const confirmation = page.getByRole("checkbox", { name: "I reviewed these changes" });
      if (await confirmation.isVisible()) await confirmation.check();
      await allow.click();
      await expect.poll(() => applyPosts.length).toBe(1);
      return originatingInstallPath;
    },
  };
}
test.describe("Takosumi dashboard browser surface", () => {
  test.skip(
    mode === "public-live",
    "public-live is an unauthenticated read-only profile",
  );

  test("Store install shows each verified Host origin before selection and at Plan review", async ({ page }) => {
    test.skip(mode !== "portable", "synthetic Host connections are portable-only");
    const errors = pageErrors(page);
    const providerSource = "custom.example/acme/host";
    const hosts = [
      { id: "host-old", displayName: "Takoserver Rehearsal", endpoint: "https://rehearsal.example.test" },
      { id: "host-current", displayName: "Takoserver", endpoint: "https://api-staging.example.test" },
    ].map((host) => ({
      id: host.id, displayName: host.displayName, providerSource,
      ownerAccountId: "sub_portable_e2e", workspaceId: "ws_alpha", scope: "workspace", status: "verified",
      credentialRecipe: { id: "takoform-v1", authMode: "direct_login", secretPartition: "fixture" },
      scopeHints: { providerSettings: { endpoint: host.endpoint } },
    }));
    await page.addInitScript(() => {
      localStorage.setItem("tg_lang", "en");
      localStorage.setItem("tcs.stores", JSON.stringify(["https://store.example.test"]));
    });
    const listing = {
      id: "fixtures/host-service", source: { git: "https://github.com/example/host-service.git" },
      suggestedName: "host-service", name: { ja: "Host Service", en: "Host Service" },
      description: { ja: "Host fixture.", en: "Host fixture." },
      badge: { ja: "Add", en: "Add" },
      createdAt: "2026-08-04T00:00:00.000Z", updatedAt: "2026-08-04T00:00:00.000Z",
    };
    await page.route("https://store.example.test/**", async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/tcs/v2/listings") return route.fulfill({ json: { items: [listing] } });
      if (path === "/tcs/v2/listings/fixtures/host-service") return route.fulfill({ json: listing });
      if (path === "/tcs/v2/listings/fixtures/host-service/reviews") return route.fulfill({ json: { items: [] } });
      return route.fulfill({ status: 404 });
    });
    await stubProviderDestinationFixture(page, hosts, [{ source: providerSource, moduleLocalName: "host",
      credentialRequired: true }]);
    await page.goto("/new", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Host Service", exact: true }).click();
    await prepareInlineFixture(page);
    const choice = page.getByTestId("install-connections").getByRole("combobox", { name: "Host / account" });
    await expect(choice.locator("option[value=host-old]")).toHaveText("Takoserver Rehearsal · https://rehearsal.example.test");
    await expect(choice.locator("option[value=host-current]")).toHaveText("Takoserver · https://api-staging.example.test");
    // Choosing advances the plan, which reads the connections again. The
    // address must stay on screen during that read.
    let rereads = 0;
    await page.route("**/connections**", async (route) => {
      if (route.request().method() === "GET") {
        rereads++;
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      await route.fallback();
    });
    await page.evaluate(() => {
      const seen = new Set<string>();
      const read = () => document.querySelectorAll("option[value=host-current]")
        .forEach((option) => seen.add(option.textContent!.trim()));
      new MutationObserver(read).observe(document.body, { subtree: true, childList: true, characterData: true });
      read();
      Object.assign(window, { hostLabels: seen });
    });
    await choice.selectOption("host-current");
    await expect.poll(() => rereads).toBeGreaterThan(0);
    await expect(page.getByTestId("install-required-connection").first()).toContainText("https://api-staging.example.test");
    await expect(page.getByTestId("install-plan-target")).toContainText("Takoserver · https://api-staging.example.test");
    await expect(page.getByTestId("install-plan-target")).not.toContainText("rehearsal.example.test");
    expect(await page.evaluate(() => [...(window as unknown as { hostLabels: Set<string> }).hostLabels]))
      .toEqual(["Takoserver · https://api-staging.example.test"]);
    await assertNoPageErrors(errors);
  });

  for (const errorCode of ["runner_mutation_indeterminate", "apply_failed"] as const) {
    const unknown = errorCode === "runner_mutation_indeterminate";
    test(`install review ${unknown ? "holds an unknown Apply outcome" : "offers retry after a definite Apply failure"}`, async ({ page }) => {
      test.skip(mode !== "portable", "synthetic install Run results are portable-only");
      const errors = pageErrors(page);
      const fixture = await startReadinessBrowserFixture(
        page, (route) => route.fulfill({ json: { stateVersions: [] } }), undefined, errorCode,
      );
      await fixture.startApply();
      const status = page.getByTestId("install-live-status");
      await expect(status.getByRole("alert").filter({ hasText: unknown ? "operation's outcome is unknown" : "Check the logs and cloud resources before retrying" })).toBeVisible();
      await expect(status.getByRole("link", { name: "Technical details" })).toHaveAttribute("href", "/runs/run_provider_apply_e2e");
      const retry = page.getByRole("button", { name: "Retry installation", exact: true });
      if (unknown) await expect(retry).toHaveCount(0);
      else await expect(retry).toBeVisible();
      expect(fixture.applyPosts).toHaveLength(1);
      expect(fixture.readinessRequests).toEqual([]);
      await assertNoPageErrors(errors);
    });
  }

  test("the install sheet recovers a stopped Apply with one fresh review and no extra dialog", async ({ page }) => {
    test.skip(mode !== "portable", "isolated first install retry");
    const errors = pageErrors(page);
    const fixture = await startReadinessBrowserFixture(
      page, (route) => route.fulfill({ json: { stateVersions: [] } }), undefined, "runner_mutation_not_dispatched",
    );
    const capsuleId = "cap_provider_destination_e2e";
    const reviewId = `aer_1766800000000_${"a".repeat(32)}_${"c".repeat(64)}`;
    const capture: string[] = [];
    const installPath = `/api/v1/capsules/${capsuleId}`;
    const time = "2026-08-01T00:00:00.000Z";
    await page.route("**/api/v1/**", async route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      if (path === installPath) {
        return route.fulfill({ json: { capsule: { id: capsuleId, workspaceId: "ws_alpha",
          name: "cloudflare-service", slug: "cloudflare-service", status: "pending", environment: "staging",
          installConfigId: "config_in_sheet", currentStateGeneration: 0, compatibilityReportId: "report_in_sheet",
          createdAt: time, updatedAt: time }, operatorApprovalRequired: true, customerApprovalRequired: false } });
      }
      if (path.startsWith(installPath + "/retry-initial-plan")) {
        expect(request.headers()["idempotency-key"]).toBe("install-retry:run_provider_apply_e2e");
        expect(request.postDataJSON()).toEqual({ compatibilityReportId: "report_in_sheet" });
        const approval = request.headers()["x-takosumi-execution-approval"];
        if (path.endsWith("-review")) {
          expect(approval).toBeUndefined();
          capture.push("read");
          return route.fulfill({ json: { executionReview: { reviewId, action: "retry-initial", capsuleId,
            runnerProfileId: "verified", computeProvider: "operator", destinationLabel: "Takoserver" } } });
        }
        capture.push(approval ?? "no-token");
        return route.fulfill({ status: 201, json: { run: { id: "run_retry_shown" } } });
      }
      if (fixture.applyPosts.length && path === "/api/v1/runs/run_provider_plan_e2e") {
        return route.fulfill({ json: { run: {
          id: "run_provider_plan_e2e", capsuleId, workspaceId: "ws_alpha", type: "plan", status: "succeeded",
          sourceSnapshotId: "snapshot_in_sheet", compatibilityReportId: "report_in_sheet", baseStateGeneration: 0,
          createdAt: time, createdBy: "portable-e2e",
        } } });
      }
      if (path === "/api/v1/runs/run_retry_shown") {
        return route.fulfill({ json: { run: { id: "run_retry_shown", capsuleId, workspaceId: "ws_alpha",
          type: "plan", status: "running", createdAt: time, createdBy: "portable-e2e" } } });
      }
      return route.fallback();
    });
    await fixture.startApply();
    const offer = page.getByTestId("initial-retry-offer");
    await expect(offer).toContainText("Takoserver");
    expect(capture).toEqual(["read"]);
    expect(await offer.textContent()).not.toMatch(/\$\s?\d|\bcharges?\b/iu);
    await offer.getByRole("button", { name: "Resume", exact: true }).click();
    await expect.poll(() => capture).toEqual(["read", "confirm:" + reviewId]);
    await expect(offer).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(fixture.applyPosts).toHaveLength(1);
    await assertNoPageErrors(errors);
  });

  for (const stalledAt of ["fetch", "body"] as const) {
    test(`Install review keeps one Run read in flight through ${stalledAt} stalls`, async ({ page }) => {
      test.skip(mode !== "portable", "synthetic install Run reads are portable-only");
      const errors = pageErrors(page);
      await page.clock.install();
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await page.addInitScript((mode) => {
        const probe = { requests: 0, replyStatus: "" };
        (window as typeof window & { __installRunReadProbe?: typeof probe })
          .__installRunReadProbe = probe;
        const realFetch = window.fetch.bind(window);
        window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const target =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          const path = new URL(target, location.href).pathname;
          const method = init?.method ?? (input instanceof Request ? input.method : "GET");
          if (path !== "/api/v1/runs/run_provider_plan_e2e" || method !== "GET") {
            return realFetch(input, init);
          }
          probe.requests += 1;
          if (probe.replyStatus) {
            return new Response(JSON.stringify({ run: {
              id: "run_provider_plan_e2e",
              workspaceId: "ws_alpha",
              capsuleId: "cap_provider_destination_e2e",
              type: "plan",
              status: probe.replyStatus,
              summary: { add: 1, change: 0, destroy: 0 },
              policyStatus: "pass",
              createdBy: "portable-e2e",
              createdAt: "2026-08-01T00:00:00.000Z",
            } }), { status: 200, headers: { "content-type": "application/json" } });
          }
          if (mode === "fetch") {
            return new Promise<Response>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () =>
                reject(new DOMException("fixture aborted", "AbortError")), { once: true });
            });
          }
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"run":'));
              init?.signal?.addEventListener("abort", () =>
                controller.error(new DOMException("fixture aborted", "AbortError")), { once: true });
            },
          }), { status: 200, headers: { "content-type": "application/json" } });
        }) as typeof fetch;
      }, stalledAt);
      await stubProviderDestinationFixture(page, [], []);

      await page.goto(
        `/new?git=${encodeURIComponent("https://github.com/example/cloudflare-service.git")}` +
          `&ref=${PORTABLE_SOURCE_COMMIT}&path=.&name=cloudflare-service`,
        { waitUntil: "domcontentloaded" },
      );
      await prepareInlineFixture(page);
      const readCount = () => page.evaluate(() =>
        (window as typeof window & { __installRunReadProbe?: { requests: number } })
          .__installRunReadProbe?.requests ?? 0);
      await expect.poll(readCount).toBe(1);

      await page.clock.runFor(9_100);
      expect(await readCount()).toBe(1);
      await page.clock.runFor(21_100);
      await expect(page.getByTestId("install-live-status").getByRole("alert")).toContainText(
        "Couldn't load this run",
      );
      expect(await readCount()).toBe(1);

      await page.evaluate(() => {
        const probe = (window as typeof window & {
          __installRunReadProbe?: { replyStatus: string };
        }).__installRunReadProbe;
        if (probe) probe.replyStatus = "running";
      });
      await page.getByTestId("install-live-status").getByRole("button", { name: "Retry" }).click();
      await expect.poll(readCount).toBe(2);
      await page.clock.runFor(3_100);
      await expect.poll(readCount).toBe(3);
      await page.evaluate(() => {
        const probe = (window as typeof window & {
          __installRunReadProbe?: { replyStatus: string };
        }).__installRunReadProbe;
        if (probe) probe.replyStatus = "";
      });
      await page.clock.runFor(3_100);
      await expect.poll(readCount).toBe(4);
      await page.clock.runFor(9_100);
      expect(await readCount()).toBe(4);
      await page.evaluate(() => {
        const probe = (window as typeof window & {
          __installRunReadProbe?: { replyStatus: string };
        }).__installRunReadProbe;
        if (probe) probe.replyStatus = "succeeded";
      });
      await page.clock.runFor(24_100);
      await expect.poll(readCount).toBe(5);
      await page.clock.runFor(9_100);
      expect(await readCount()).toBe(5);
      await assertNoPageErrors(errors);
    });
  }

  test("readiness 401 follows sign-in return without reopening Apply", async ({ page }) => {
    test.skip(mode !== "portable", "synthetic readiness auth is portable-only");
    const errors = pageErrors(page);
    const fixture = await startReadinessBrowserFixture(page, async (route) =>
      route.fulfill({ status: 401, json: { error: "unauthorized" } }),
    );
    const originatingInstallPath = await fixture.startApply();

    await expect(page.locator(".sign-in-return-context")).toHaveCount(0);
    await expect(page).toHaveURL(/\/sign-in\?return=/u);
    expect(new URL(page.url()).searchParams.get("return")).toBe(
      originatingInstallPath,
    );
    await expect(page.getByRole("link", { name: "Open", exact: true })).toHaveCount(0);
    await expect(page.locator(".iv-execution")).toHaveCount(0);
    expect(fixture.applyPosts).toHaveLength(1);
    expect(fixture.readinessRequests).toContain(
      "GET /api/v1/capsules/cap_provider_destination_e2e/state-versions",
    );
    await assertNoPageErrors(errors);
  });

  test("a signed-out Store link names the pending app before sign-in", async ({ browser, baseURL }) => {
    test.skip(mode !== "portable", "signed-out Store return is portable-only");
    const context = await browser.newContext({
      baseURL, storageState: { cookies: [], origins: [] }, viewport: { width: 390, height: 844 },
    });
    try {
      const page = await context.newPage();
      const git = "https://github.com/takos-inc/takos-storage";
      const path = "deploy/takoform-edge-v1";
      const tcsBase = "https://store-staging.takosumi.com";
      const tcsListing = "tako/takos-storage";
      const unexpected: string[] = [];
      page.on("request", (request) => {
        if (request.url().startsWith(tcsBase) || !["GET", "HEAD"].includes(request.method())) {
          unexpected.push(new URL(request.url()).pathname);
        }
      });
      await page.goto(`/install?${new URLSearchParams({ git, path, name: "storage" })}#${new URLSearchParams({ tcsBase, tcsListing })}`);
      await expect(page).toHaveURL(/\/sign-in\?return=/u);
      await expect(page.locator(".sign-in-return-context")).toContainText("storage");
      const target = new URL(page.url()).searchParams.get("return")!;
      const params = new URL(target, baseURL).searchParams;
      expect(Object.fromEntries(params)).toEqual({ git, path, name: "storage", entry: "git", tcsBase, tcsListing });
      expect(unexpected).toEqual([]);
    } finally {
      await context.close();
    }
  });

  test("a signed-out install link keeps the chosen app through sign-in", async ({ browser, baseURL }) => {
    test.skip(mode !== "portable", "signed-out install return is portable-only");
    const context = await browser.newContext({
      baseURL,
      storageState: { cookies: [], origins: [] },
    });
    try {
      const page = await context.newPage();
      const errors = pageErrors(page);
      const writes: string[] = [];
      page.on("request", (request) => {
        if (request.method() !== "GET" && request.method() !== "HEAD") {
          writes.push(`${request.method()} ${new URL(request.url()).pathname}`);
        }
      });
      const git = "https://github.com/example/cloudflare-service.git";
      await page.goto(
        `/install?git=${encodeURIComponent(git)}&ref=${PORTABLE_SOURCE_COMMIT}` +
          "&path=.&name=cloudflare-service",
        { waitUntil: "domcontentloaded" },
      );

      // The public alias normalizes onto /new before authentication, so the
      // sign-in screen can show what the visitor is about to add.
      await expect(page).toHaveURL(/\/sign-in\?return=/u);
      const returnTo = new URL(page.url()).searchParams.get("return") ?? "";
      expect(returnTo.startsWith("/new?")).toBe(true);
      await expect(
        page.getByRole("heading", { name: "Sign in to continue installing" }),
      ).toBeVisible();
      await expect(page.locator(".sign-in-return-context")).toContainText(
        "cloudflare-service",
      );
      await expect(page.locator(".sign-in-return-context")).toContainText("App to install");

      await context.addCookies([
        {
          name: "takosumi_session",
          value: "portable-e2e",
          domain: new URL(baseURL!).hostname,
          path: "/",
          httpOnly: true,
          sameSite: "Lax",
        },
      ]);
      await page.goto(returnTo, { waitUntil: "domcontentloaded" });
      await expect(page).toHaveURL(/\/new\?/u);
      await expect(
        page.getByRole("heading", { level: 1, name: "cloudflare-service" }),
      ).toBeVisible();
      await expect(page.getByTestId("install-provenance")).toContainText(
        "github.com/example/cloudflare-service",
      );
      await expect(page.getByTestId("install-source-fields").locator("input").first()).toHaveValue(
        PORTABLE_SOURCE_COMMIT,
      );
      // Showing the context is read-only: nothing is registered or planned yet.
      expect(writes).toEqual([]);
      await assertNoPageErrors(errors);
    } finally {
      await context.close();
    }
  });

  test("unexpected readiness errors fail closed without showing Open", async ({ page }) => {
    test.skip(mode !== "portable", "synthetic readiness errors are portable-only");
    const errors = pageErrors(page);
    await page.addInitScript(() => {
      const fetchNative = window.fetch.bind(window);
      Object.defineProperty(window, "fetch", {
        configurable: true,
        value: (input: RequestInfo | URL, init?: RequestInit) =>
          String(input).includes(
            "/capsules/cap_provider_destination_e2e/state-versions",
          )
            ? Promise.reject(
                new Error("synthetic unexpected readiness failure"),
              )
            : fetchNative(input, init),
      });
    });
    const fixture = await startReadinessBrowserFixture(page, async (route) =>
      route.fulfill({ json: { stateVersions: [] } }),
    );
    await fixture.startApply();

    // Fails closed at the page boundary: no Open, no readiness Retry — and
    // the rest of the dashboard (nav) stays usable instead of the whole app
    // being replaced by the root card.
    await expect(
      page.getByRole("heading", { name: "This page couldn't be shown" }),
    ).toBeVisible();
    await expect(page.getByRole("heading", { name: "Something went wrong" })).toHaveCount(0);
    await expect(
      page.locator(".sidebar-nav").getByRole("link", { name: "Home", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: "Open", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
    expect(fixture.applyPosts).toHaveLength(1);
    expect(fixture.readinessRequests).toHaveLength(0);
    await assertNoPageErrors(errors);
  });

  test("install readiness reads the committed version and app Activity without scanning history", async ({ page }) => {
    test.skip(mode !== "portable", "controlled app readiness fixture only");
    const errors = pageErrors(page);
    const activityReads: string[] = [];
    let versionReads = 0;
    let firstVersionReadDone!: () => void;
    const firstVersionRead = new Promise<void>((resolve) => { firstVersionReadDone = resolve; });
    const fixture = await startReadinessBrowserFixture(page, async (route) => {
      if (++versionReads === 1) {
        await route.fulfill({
          status: 404,
          json: { error: { code: "not_found", message: "StateVersion was not found." } },
        });
        firstVersionReadDone();
        return;
      }
      return route.fulfill({ json: { stateVersion: {
        id: "sv_provider_apply_e2e", workspaceId: "ws_alpha",
        capsuleId: "cap_provider_destination_e2e", environment: "production", generation: 1,
        createdByRunId: "run_provider_apply_e2e",
      } } });
    }, async (route) => {
        const url = new URL(route.request().url());
        activityReads.push(`${url.pathname}${url.search}`);
        if (versionReads < 2) {
          return route.fulfill({ status: 503, json: { error: "activity_not_ready" } });
        }
        if (url.pathname.startsWith("/api/v1/workspaces/")) {
          return route.fulfill({ status: 403, json: { error: "forbidden" } });
        }
        return route.fulfill({ json: url.searchParams.has("cursor") ? { events: [{
          id: "act_pending", workspaceId: "ws_alpha", action: "release_activation.pending",
          metadata: { capsuleId: "cap_provider_destination_e2e", stateVersionId: "sv_provider_apply_e2e" },
          createdAt: "2026-11-04T00:00:00Z",
        }] } : { events: [], nextCursor: "hidden_rows" } });
      },
      undefined,
      "sv_provider_apply_e2e",
    );
    await fixture.startApply();
    await firstVersionRead;
    expect(activityReads).toEqual([]);
    await expect(page.getByTestId("install-apply-progress").getByText("Almost ready to open…", { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Open", exact: true })).toHaveCount(0);
    await expect.poll(() => versionReads).toBeGreaterThanOrEqual(2);
    await expect.poll(() => activityReads.slice(0, 2)).toEqual([
      "/api/v1/capsules/cap_provider_destination_e2e/activity?limit=100&stateVersionId=sv_provider_apply_e2e",
      "/api/v1/capsules/cap_provider_destination_e2e/activity?limit=100&stateVersionId=sv_provider_apply_e2e&cursor=hidden_rows",
    ]);
    expect(activityReads.some((path) => path.startsWith("/api/v1/workspaces/"))).toBe(false);
    expect([...new Set(fixture.readinessRequests)]).toEqual([
      "GET /api/v1/state-versions/sv_provider_apply_e2e",
    ]);
    expect(fixture.applyPosts).toHaveLength(1);
    await assertNoPageErrors(errors);
  });

  test("readiness requests abort on navigation without stale failure or Open", async ({ page }) => {
    test.skip(mode !== "portable", "synthetic readiness cancellation is portable-only");
    const errors = pageErrors(page);
    let markReadsStarted!: () => void;
    const readsStarted = new Promise<void>((resolve) => {
      markReadsStarted = resolve;
    });
    let releaseInterceptions!: () => void;
    const releaseSignal = new Promise<void>((resolve) => {
      releaseInterceptions = resolve;
    });
    let activityReads = 0;
    const holdRead = async (route: Route) => {
      markReadsStarted();
      await releaseSignal;
      await route.abort("failed").catch(() => undefined);
    };
    const failedReadErrors = new Map<string, string | undefined>();
    const failedReads = new Promise<void>((resolve) => {
      page.on("requestfailed", (request) => {
        const path = new URL(request.url()).pathname;
        if (path === "/api/v1/capsules/cap_provider_destination_e2e/state-versions") {
          failedReadErrors.set(path, request.failure()?.errorText);
          resolve();
        }
      });
    });
    const fixture = await startReadinessBrowserFixture(page, holdRead, async (route) => {
      activityReads += 1;
      return route.fulfill({ json: { events: [] } });
    });
    await fixture.startApply();
    await readsStarted;
    await expect(page.getByRole("link", { name: "Open", exact: true })).toHaveCount(0);

    await page.locator('a[href="/account"]').first().click();
    await expect(page).toHaveURL(/\/account$/u);
    await expect(page.getByRole("heading", { name: "Account" })).toBeVisible();
    await failedReads;
    releaseInterceptions();
    expect([...failedReadErrors.keys()]).toEqual([
      "/api/v1/capsules/cap_provider_destination_e2e/state-versions",
    ]);
    expect(activityReads).toBe(0);
    for (const failure of failedReadErrors.values()) {
      expect(failure).toMatch(/ERR_ABORTED/u);
    }

    await expect(page.locator(".iv-execution")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Something went wrong" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Open", exact: true })).toHaveCount(0);
    expect(fixture.applyPosts).toHaveLength(1);
    await assertNoPageErrors(errors);
  });

  test("a stalled install readiness read can be checked again without repeating Apply", async ({ page }) => {
    test.skip(mode !== "portable", "synthetic readiness deadline is portable-only");
    await page.clock.install();
    const errors = pageErrors(page);
    const versionsPath = "/api/v1/capsules/cap_provider_destination_e2e/state-versions";
    const failures: string[] = [];
    page.on("requestfailed", (request) => {
      if (new URL(request.url()).pathname === versionsPath) {
        failures.push(request.failure()?.errorText ?? "");
      }
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let releaseRead!: () => void;
    const held = new Promise<void>((resolve) => { releaseRead = resolve; });
    let first = true;
    const fixture = await startReadinessBrowserFixture(page, async (route) => {
      if (first) {
        first = false;
        markStarted();
        await held;
        return route.abort().catch(() => undefined);
      }
      return route.fulfill({ json: { stateVersions: [{
        id: "sv_provider_apply_e2e", capsuleId: "cap_provider_destination_e2e",
        workspaceId: "ws_alpha", environment: "production", generation: 1,
        createdByRunId: "run_provider_apply_e2e",
      }] } });
    });
    try {
      await fixture.startApply();
      await started;
      const writes: string[] = [];
      page.on("request", (request) => {
        if (shouldRecordControlPlaneMutation(mode, new URL(page.url()).origin, request.url(), request.method())) {
          writes.push(request.method());
        }
      });
      const status = page.getByTestId("install-live-status");
      await expect(status.getByText("Almost ready to open…", { exact: true })).toBeVisible();
      await page.clock.fastForward(31_000);
      await expect(status.getByText("The change was applied. App readiness hasn't been confirmed yet.")).toBeVisible();
      await expect.poll(() => failures).toEqual([expect.stringMatching(/ERR_ABORTED/u)]);
      await expect(status.getByRole("link", { name: "Technical details" })).toHaveAttribute("href", "/runs/run_provider_apply_e2e");
      await expect(page.getByRole("link", { name: "Open", exact: true })).toHaveCount(0);
      await page.clock.fastForward(31_000);
      expect(fixture.readinessRequests).toHaveLength(1);

      await status.getByRole("button", { name: "Check again" }).click();
      await expect(page.getByTestId("install-complete")).toBeVisible();
      expect(fixture.readinessRequests).toHaveLength(2);
      expect(fixture.applyPosts).toHaveLength(1);
      expect(writes).toEqual([]);
      await assertNoPageErrors(errors);
    } finally {
      releaseRead();
    }
  });

  test("Store install waits for apply-linked readiness before opening", async ({ page }) => {
    test.skip(mode !== "portable", "synthetic install lifecycle is portable-only");
    await page.clock.install();
    const errors = pageErrors(page);
    const requests: string[] = [];
    const applyPosts: string[] = [];
    const versionsPath = "/api/v1/capsules/cap_provider_destination_e2e/state-versions";
    const versionsResponse = (status: number) => page.waitForResponse((response) =>
      routePath(response.url()) === versionsPath && response.request().method() === "GET" &&
      response.status() === status
    );
    let readinessReadFailures = 3;
    let activationAction = "release_activation.pending";
    page.on("request", (request) => {
      const url = new URL(request.url());
      requests.push(`${request.method()} ${url.origin}${url.pathname}${url.search}`);
    });
    await page.addInitScript(() => {
      localStorage.setItem("tg_lang", "en");
      localStorage.setItem("tcs.stores", JSON.stringify(["https://store.example.test"]));
    });
    const listings = [
      {
        id: "fixtures/noise-service",
        source: { git: "https://github.com/example/noise-service.git" },
        suggestedName: "noise-service",
        name: { ja: "Noise Service", en: "Noise Service" },
        description: { ja: "Not the selected fixture.", en: "Not the selected fixture." },
        badge: { ja: "Add", en: "Add" },
        createdAt: "2026-08-04T00:00:00.000Z",
        updatedAt: "2026-08-04T00:00:00.000Z",
      },
      {
        id: "fixtures/readiness-service",
        source: { git: "https://github.com/example/cloudflare-service.git" },
        suggestedName: "readiness-service",
        name: { ja: "Readiness Service", en: "Readiness Service" },
        description: { ja: "Synthetic fixture: input and activation gated.", en: "Synthetic fixture: input and activation gated." },
        badge: { ja: "Add", en: "Add" },
        createdAt: "2026-08-04T00:00:00.000Z",
        updatedAt: "2026-08-04T00:00:00.000Z",
      },
    ];
    const listingPath = "/tcs/v2/listings/fixtures/readiness-service";
    await page.route("https://store.example.test/**", async (route) => {
      const request = route.request();
      const path = new URL(request.url()).pathname;
      if (request.method() === "POST" && path === `${listingPath}/events`) return route.fulfill({ status: 204 });
      if (request.method() !== "GET") return route.abort();
      if (path === "/tcs/v2/listings") return route.fulfill({ json: { items: listings } });
      if (path === listingPath) return route.fulfill({ json: listings[1] });
      if (path === `${listingPath}/reviews`) return route.fulfill({ json: { items: [] } });
      return route.fulfill({ status: 404 });
    });
    const install = await stubProviderDestinationFixture(page, undefined, undefined, {
      variables: [{ name: "region", type: "string", required: true, sensitive: false, label: { en: "Region", ja: "Region" } }],
    });
    await page.route("**/api/v1/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname;
      // A legacy /apps row without its Source means incomplete inventory.
      // This case starts from known inventory and exercises activation retries.
      if (request.method() === "GET" && path === "/api/v1/apps" &&
        url.searchParams.get("projection") === INSTALLED_APP_PROJECTION) {
        return route.fulfill({ json: {
          projection: INSTALLED_APP_PROJECTION, complete: true,
          installedApps: applyPosts.length ? [{
            capsuleId: "cap_provider_destination_e2e", name: "cloudflare-service", state: "installed",
            installedFrom: { url: "https://github.com/example/cloudflare-service.git", path: "." },
          }] : [],
        } });
      }
      if (path === "/api/v1/capsule-configs/cfg-default-opentofu-capsule") {
        return route.fulfill({ json: { installConfig: {
          id: "cfg-default-opentofu-capsule",
          name: "readiness-service",
          policy: {},
          variableMapping: {},
          variablePresentation: [{
            name: "region", type: "string", required: true,
            label: { en: "Region", ja: "Region" }, defaultValue: "fixture-default",
          }],
          outputAllowlist: {},
          interfaceBlueprints: [{
            key: "launcher", name: "app.launcher",
            spec: {
              type: "interface.ui.surface", version: "1",
              document: { launcher: true, display: { title: "Synthetic readiness service" } },
              inputs: { url: { source: "capsule_output", capsuleId: "cap_provider_destination_e2e", outputName: "url" } },
              access: { visibility: "workspace" },
            },
            bindings: [{ key: "launcher.installer", subject: { source: "installing_principal" }, permissions: ["ui.open"], delivery: { type: "none" } }],
          }],
          createdAt: "2026-08-01T00:00:00.000Z", updatedAt: "2026-08-01T00:00:00.000Z",
        } } });
      }
      if (path === "/api/v1/runs/run_provider_plan_e2e") {
        return route.fulfill({ json: { run: {
          id: "run_provider_plan_e2e", workspaceId: "ws_alpha",
          capsuleId: "cap_provider_destination_e2e", type: "plan", status: "succeeded",
          summary: { add: 1, change: 0, destroy: 1 }, policyStatus: "pass",
          requiresApproval: false, createdBy: "portable-e2e", createdAt: "2026-08-01T00:00:00.000Z",
        } } });
      }
      if (path === "/api/v1/runs/run_provider_plan_e2e/apply" && request.method() === "POST") {
        applyPosts.push(path);
        return route.fulfill({ json: { run: {
          id: "run_provider_apply_e2e", workspaceId: "ws_alpha",
          capsuleId: "cap_provider_destination_e2e", type: "apply", status: "succeeded",
          planRunId: "run_provider_plan_e2e",
          createdBy: "portable-e2e", createdAt: "2026-08-01T00:00:00.000Z",
        } } });
      }
      if (path === "/api/v1/runs/run_provider_apply_e2e") {
        return route.fulfill({ json: { run: {
          id: "run_provider_apply_e2e", workspaceId: "ws_alpha",
          capsuleId: "cap_provider_destination_e2e", type: "apply", status: "succeeded",
          planRunId: "run_provider_plan_e2e",
          createdBy: "portable-e2e", createdAt: "2026-08-01T00:00:00.000Z",
        } } });
      }
      if (path === "/api/v1/runs/run_provider_apply_e2e/stream") {
        return route.fulfill({ status: 200, contentType: "text/event-stream", body: "" });
      }
      if (path === versionsPath) {
        if (readinessReadFailures > 0) {
          readinessReadFailures -= 1;
          return route.fulfill({ status: 503, json: { error: "synthetic_readback_unavailable" } });
        }
        return route.fulfill({ json: { stateVersions: [{
          id: "sv_provider_apply_e2e", workspaceId: "ws_alpha",
          capsuleId: "cap_provider_destination_e2e", environment: "production",
          generation: 1, createdByRunId: "run_provider_apply_e2e",
          createdAt: "2026-08-01T00:00:00.000Z",
        }] } });
      }
      if (path === "/api/v1/workspaces/ws_alpha/activity" || path === "/api/v1/capsules/cap_provider_destination_e2e/activity") {
        return route.fulfill({ json: { events: [{
          id: "activity_provider_activation_e2e", workspaceId: "ws_alpha",
          action: activationAction, targetType: "Capsule", targetId: "cap_provider_destination_e2e",
          runId: "run_provider_apply_e2e",
          metadata: { applyRunId: "run_provider_apply_e2e", stateVersionId: "sv_provider_apply_e2e", capsuleId: "cap_provider_destination_e2e" },
          createdAt: activationAction === "release_activation.succeeded" ? "2026-08-01T00:00:02.000Z" : "2026-08-01T00:00:01.000Z",
        }] } });
      }
      if (path === "/api/v1/capsules/cap_provider_destination_e2e/app" && applyPosts.length > 0) {
        // The installed app's page opens the screen the server lists.
        return route.fulfill({ json: { app: {
          kind: "takosumi.capsule-app@v1", capsuleId: "cap_provider_destination_e2e", workspaceId: "ws_alpha",
          projectId: "prj_alpha", name: "readiness-service", environment: "production", status: "active",
          applied: true, state: "installed", primaryAction: "open", problems: [],
          screens: [{ interfaceId: "if_provider_readiness_e2e", name: "app.launcher", title: "Synthetic readiness service", url: "https://service.example.test/fixture" }],
          version: { updateAvailable: false, stale: false, autoUpdate: false },
          links: { uses: [], usedBy: [] }, progress: { revisionPreparing: false }, uninstall: { mode: "scheduled", graceDays: 7, impact: { usedBy: [] } },
          observedAt: "2026-08-01T00:00:00.000Z",
        } } });
      }
      if (path === "/api/v1/workspaces/ws_alpha/ui-surfaces" || path === "/api/v1/ui-surfaces") {
        return route.fulfill({ json: { interfaces: [{
          apiVersion: "takosumi.dev/v1alpha1", kind: "Interface",
          metadata: {
            id: "if_provider_readiness_e2e", workspaceId: "ws_alpha", name: "app.launcher",
            ownerRef: { kind: "Capsule", id: "cap_provider_destination_e2e" }, generation: 1,
            createdAt: "2026-08-01T00:00:00.000Z", updatedAt: "2026-08-01T00:00:00.000Z",
          },
          spec: {
            type: "interface.ui.surface", version: "1",
            document: { launcher: true, display: { title: "Synthetic readiness service" } },
            inputs: { url: { source: "capsule_output", capsuleId: "cap_provider_destination_e2e", outputName: "url" } },
            access: { visibility: "workspace" },
          },
          status: { phase: "Resolved", observedGeneration: 1, resolvedRevision: 1, resolvedInputs: { url: "https://service.example.test/fixture" } },
        }] } });
      }
      return route.fallback();
    });
    await page.context().route("https://service.example.test/**", async (route) => {
      await route.fulfill({ contentType: "text/html", body: "<main>Synthetic app fixture</main>" });
    });

    await page.goto("/new", { waitUntil: "domcontentloaded" });
    const search = page.getByRole("searchbox", { name: "Search apps…" });
    await expect(search).toBeVisible();
    await search.fill("Readiness");
    await expect(page.getByRole("heading", { name: "Readiness Service" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Noise Service" })).toHaveCount(0);
    await page.getByRole("button", { name: "Readiness Service", exact: true }).click();
    await expect(page.locator(".iv-app-summary")).toContainText("Synthetic fixture: input and activation gated.");
    const sourceSettings = page.getByTestId("install-source-fields");
    const sourceSummary = sourceSettings.locator(":scope > summary");
    const sourceRef = sourceSettings.locator("input");
    const latest = sourceSettings.locator("button").filter({ hasText: /^Latest$/u });
    await expect(sourceSummary).toContainText("Install settings");
    await expect(sourceSettings).not.toHaveAttribute("open", "");
    await expect(sourceRef).not.toBeVisible();
    await sourceSummary.click();
    await expect(sourceRef).toBeVisible();
    await expect(sourceRef).toHaveValue("");
    await expect(latest).toHaveAttribute("aria-pressed", "true");
    await sourceSummary.click();
    await expect(sourceRef).not.toBeVisible();
    await expect(sourceRef).toHaveValue("");
    await expect(latest).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("button", { name: "Install", exact: true })).toBeEnabled();
    await expect(page.getByRole("button", { name: "Retry Store details" })).toHaveCount(0);
    await prepareInlineFixture(page);
    const sheet = page.getByTestId("install-configuration");
    await expect(sheet.getByTestId("install-version-choice")).not.toBeVisible();
    const connectionDetails = sheet.getByTestId("install-connections");
    await expect(connectionDetails).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    // Two candidates: the row asks for a choice and the Plan waits for it.
    await expect(sheet).toHaveAttribute("data-install-state", "connections");
    await expect(page.getByTestId("install-apply-reason")).toHaveText("Choose a connection to continue.");
    await sheet.getByRole("combobox", { name: "Host / account" }).selectOption("pc_takosumi_cloud");
    await expect(installConnectionRows(page)).toHaveAttribute("data-connection-state", "connected");
    await expect(sheet.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
    await expect(sheet).toHaveAttribute("data-install-state", "settings");
    await page.getByLabel("Region").fill("us-west-2");
    await page.getByLabel("Region").press("Enter");
    // Nothing else to press: the Plan is made once the setting is in.
    await expect(installReview(page).getByRole("button", { name: "Install", exact: true })).toBeVisible();
    const addButton = page.getByRole("button", { name: "Install", exact: true });
    await expect(addButton).toBeDisabled();
    // The connection choice is an answer; the setting travels only with the
    // confirmation that made the Plan.
    expect(install.attempts.log.answers).toContainEqual(expect.objectContaining({
      providerBindings: [expect.objectContaining({
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        connectionId: "pc_takosumi_cloud",
      })],
    }));
    expect(install.continued()).toMatchObject({ continue: true, variables: { region: "us-west-2" } });
    // A Store listing installs its newest released version unless one is chosen.
    expect(install.attempts.log.creates).toEqual([expect.objectContaining({
      source: {
        url: expect.stringMatching(/^https:\/\/github\.com\/example\/cloudflare-service(?:\.git)?$/u),
        ref: PORTABLE_SOURCE_COMMIT,
      },
    })]);

    // An app action never shows a price or a cost disclaimer.
    await expect(page.locator("body")).not.toContainText("No estimate.");
    await expect(page.locator("body")).not.toContainText("$0.00");

    await page.getByRole("checkbox", { name: "I reviewed these changes" }).check();
    await expect(addButton).toBeEnabled();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
    // Receiving the response does not guarantee the page has scheduled its retry yet.
    const readinessTimers = await page.evaluateHandle(() => {
      const scheduled = { retries: [] as number[], refetches: 0 };
      const setTimer = globalThis.setTimeout;
      globalThis.setTimeout = new Proxy(setTimer, {
        apply(target, receiver, args) {
          const timer = Reflect.apply(target, receiver, args);
          if (args[1] === 2_000 || args[1] === 4_000) scheduled.retries.push(args[1] as number);
          if (args[1] === 3_000) scheduled.refetches += 1;
          return timer;
        },
      });
      return { scheduled, restore: () => { globalThis.setTimeout = setTimer; } };
    });
    await Promise.all([versionsResponse(503), addButton.click()]);
    await expect.poll(() => applyPosts.length).toBe(1);
    await assertNoPageErrors(errors);
    for (const [index, delayMs] of ([2_000, 4_000] as const).entries()) {
      await expect.poll(() => readinessTimers.evaluate(({ scheduled }) => scheduled.retries.length)).toBe(index + 1);
      expect(await readinessTimers.evaluate(({ scheduled }) => scheduled.retries[scheduled.retries.length - 1])).toBe(delayMs);
      await Promise.all([versionsResponse(503), page.clock.runFor(delayMs)]);
    }
    await expect(page.getByRole("alert")).toContainText(/Your changes were applied\. Check again to see if the app is ready to open\./u);
    await expect(page.getByRole("button", { name: "Check again", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Technical details" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Open", exact: true })).toHaveCount(0);

    await Promise.all([
      versionsResponse(200),
      page.getByRole("button", { name: "Check again", exact: true }).click(),
    ]);
    await expect(page.getByTestId("install-apply-progress").getByText("Almost ready to open…", { exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Open", exact: true })).toHaveCount(0);
    await expect.poll(() => readinessTimers.evaluate(({ scheduled }) => scheduled.refetches)).toBe(1);
    activationAction = "release_activation.succeeded";
    await Promise.all([versionsResponse(200), page.clock.runFor(3_000)]);
    const openService = page.getByRole("link", { name: "Open", exact: true });
    await expect(openService).toBeVisible({ timeout: 15_000 });
    await expect(openService).toHaveAttribute("href", "https://service.example.test/fixture");
    await readinessTimers.evaluate(({ restore }) => restore());
    await page.clock.resume();
    expect(requests).toContain(`GET ${mutationOrigin}/api/v1/capsules/cap_provider_destination_e2e/state-versions`);
    expect(requests).toContain(`GET ${mutationOrigin}/api/v1/capsules/cap_provider_destination_e2e/activity?limit=100&stateVersionId=sv_provider_apply_e2e`);
    expect(requests.filter((entry) => entry === `POST ${mutationOrigin}/api/v1/runs/run_provider_plan_e2e/apply`)).toHaveLength(1);

    const popupPromise = page.waitForEvent("popup");
    await openService.click();
    const popup = await popupPromise;
    await expect(popup).toHaveURL("https://service.example.test/fixture");
    await expect(popup.getByText("Synthetic app fixture")).toBeVisible();
    await popup.close();
    await assertNoPageErrors(errors);
    // Every change the page made was an answer to its own install attempt.
    expect(requests.filter((entry) => entry.startsWith("PATCH ")).every((entry) =>
      entry.startsWith(`PATCH ${mutationOrigin}/api/v1/install-plans/gip_`))).toBe(true);
    expect(requests.every((entry) =>
      entry.startsWith(`GET ${mutationOrigin}/`) ||
      entry.startsWith(`POST ${mutationOrigin}/`) ||
      entry.startsWith(`PATCH ${mutationOrigin}/api/v1/install-plans/gip_`) ||
      entry.startsWith("GET https://store.example.test/") ||
      /^POST https:\/\/store\.example\.test\/tcs\/v2\/listings\/[^/]+\/[^/]+\/events$/u.test(entry) ||
      entry.startsWith("GET https://service.example.test/"),
    )).toBe(true);
  });

  for (const change of ["none", "review", "applied", "approval", "declined", "inline", "updated", "existing", "apply", "wrongPlan"] as const) {
    const applyFailed = change === "apply" || change === "wrongPlan";
    const inline = applyFailed || change === "inline" || change === "updated" || change === "existing";
    const title = change === "apply"
      ? "shows the failed initial Plan action on Takoserver after an Apply stopped before dispatch"
      : change === "wrongPlan"
      ? "a failed initial Plan action cannot run a different Apply snapshot"
      : change === "inline"
      ? "shows one action without an extra modal for a failed initial Plan on Takoserver"
      : change === "updated"
      ? "a failed initial Plan on Takoserver rechecks the pinned source before the single action"
      : change === "existing"
      ? "a failed initial Plan on Takoserver can open the already accepted review without a second submission"
      : change === "applied"
      ? "refuses a failed initial Plan retry when another Apply commits before the click"
      : change === "review"
      ? "refuses a failed initial Plan retry when its reviewed source changes before the click"
      : change === "approval"
      ? "echoes the exact Takoserver review once when retrying a failed initial Plan"
      : change === "declined"
      ? "keeps the failed initial Plan without resending when a customer cloud is declined"
      : "retries a failed initial Plan with the same reviewed source without abandoning the Capsule";
    test(title, async ({ page }) => {
      test.skip(
        mode !== "portable",
        "the retained initial Plan fixture is portable-only",
      );
      const errors = pageErrors(page);
      const traffic = monitorDashboardTraffic(page, mode);
      const capsuleId = "cap_retry_initial";
      const oldRunId = "run_initial_failed";
      const nextRunId = change === "existing" ? "plan_" + "c".repeat(64) : "run_initial_retried";
      let previews = 0;
      const compatibilityReportId = "report_initial_reviewed";
      let currentReportId = compatibilityReportId;
      let currentStateGeneration = 0;
      let currentStateVersionId: string | undefined;
      const mutations: { path: string; body: unknown; approval?: string }[] = [];
      const executionReviewId = `aer_1766800000000_${"a".repeat(32)}_${"b".repeat(64)}`;
      const now = "2026-09-06T00:00:00.000Z";
      await page.route("**/api/v1/**", async (route) => {
        const request = route.request();
        const path = new URL(request.url()).pathname;
        if (path === `/api/v1/capsules/${capsuleId}/retry-initial-plan-review`) {
          expect(inline).toBe(true);
          expect(request.method()).toBe("POST");
          expect(request.headers()["x-takosumi-execution-approval"]).toBeUndefined();
          expect(request.headers()["idempotency-key"]).toBe(`install-retry:${oldRunId}`);
          expect(request.postDataJSON()).toEqual({ compatibilityReportId });
          previews++;
          return route.fulfill({ json: change === "existing" ? { existingPlanRunId: nextRunId } : {
            executionReview: {
              reviewId: executionReviewId, action: "retry-initial", capsuleId, runnerProfileId: "runner_1",
              computeProvider: "operator", destinationLabel: "Takoserver",
            },
          } });
        }
        if (request.method() !== "GET") {
          const approval = request.headers()["x-takosumi-execution-approval"];
          mutations.push({ path, body: request.postDataJSON(), ...(approval ? { approval } : {}) });
        }
        if (path === `/api/v1/capsules/${capsuleId}`) {
          return route.fulfill({
            json: {
              ...(inline ? { operatorApprovalRequired: true, customerApprovalRequired: false } : {}),
              capsule: {
                id: capsuleId,
                workspaceId: "ws_alpha",
                name: "Retained service",
                slug: "retained-service",
                sourceId: "source_retained",
                installConfigId: "config_retained",
                environment: "staging",
                currentStateGeneration,
                currentStateVersionId,
                status: "pending",
                compatibilityReportId: currentReportId,
                createdAt: now,
                updatedAt: now,
              },
            },
          });
        }
        if (path === `/api/v1/capsules/${capsuleId}/retry-initial-plan`) {
          if ((change === "approval" || change === "declined") &&
            !request.headers()["x-takosumi-execution-approval"]) {
            return route.fulfill({ status: 409, json: { error: {
              code: "app_execution_review_required", details: { executionReview: {
                reviewId: executionReviewId, action: "retry-initial", capsuleId,
                runnerProfileId: "runner_1", computeProvider: change === "declined" ? "customer" : "operator",
                destinationLabel: change === "declined" ? "My Cloud" : "Takoserver",
              } },
            } } });
          }
          return route.fulfill({
            status: 201,
            json: { run: { id: nextRunId } },
          });
        }
        const reviewedId = "plan_before_failed_apply";
        const runId = [oldRunId, nextRunId, reviewedId].find((id) =>
          path.startsWith(`/api/v1/runs/${id}`)
        );
        if (runId && path === `/api/v1/runs/${runId}`) {
          return route.fulfill({
            json: {
              run: {
                id: runId,
                workspaceId: "ws_alpha",
                capsuleId,
                ...(applyFailed && runId === oldRunId
                  ? { type: "apply", planRunId: reviewedId, errorCode: "runner_mutation_not_dispatched" }
                  : { type: "plan", baseStateGeneration: 0 }),
                status: runId === oldRunId ? "failed" : runId === reviewedId ? "succeeded" : "running",
                policyStatus: "pass",
                sourceSnapshotId: change === "wrongPlan" && runId === reviewedId ? "other_snapshot" : "snapshot_retained",
                compatibilityReportId,
                createdBy: "portable-e2e",
                createdAt: now,
              },
            },
          });
        }
        if (runId && path.endsWith("/logs")) {
          return route.fulfill({ json: { diagnostics: applyFailed && runId === oldRunId ? [
            { severity: "error", code: "runner_mutation_not_dispatched", message: "technical-detail-for-support" },
          ] : [], auditEvents: [] } });
        }
        if (runId && path.endsWith("/cost")) {
          return route.fulfill({
            json: {
              cost: {
                runId,
                billingMode: "disabled",
                estimatedUsdMicros: 0,
                ratingStatus: "not_applicable",
                blocked: false,
                reasons: [],
              },
            },
          });
        }
        if (runId && path.endsWith("/stream")) {
          return route.fulfill({
            status: 200,
            contentType: "text/event-stream",
            body: "",
          });
        }
        if (path === "/api/v1/workspaces/ws_alpha/runs" || path === `/api/v1/capsules/${capsuleId}/runs`) {
          return route.fulfill({ json: { runs: [] } });
        }
        return route.fallback();
      });
      await gotoDashboardDocument(page, `/runs/${oldRunId}`);
      const retry = page.getByRole("button", {
        name: change === "existing" ? /続きから開く|Open existing review/u
          : inline ? /^(?:続きから再開|Resume)$/u
          : /もう一度変更を確認|Review changes again/u,
      });
      await expect(retry).toBeVisible();
      if (inline) {
        expect(mutations).toEqual([]);
        expect(previews).toBe(1);
        await expect(page.getByRole("dialog")).toHaveCount(0);
        if (change !== "existing") {
          const offer = page.getByTestId("initial-retry-offer");
          await expect(offer).toContainText("Takoserver");
          await expect(offer.locator("details")).toHaveCount(0);
          expect(await offer.textContent()).not.toMatch(/\$\s?\d|charges?|料金/iu);
        }
      }
      await expect(page.getByRole("button", {
        name: /最新のソースで最初からやり直す|latest source/u,
      })).toBeVisible({ visible: !applyFailed });
      if (applyFailed) {
        await expect(page.getByText(/クラウドに変更を送信する前に停止|stopped before sending any changes/u).first()).toBeVisible();
        const details = page.getByTestId("run-diagnostics-disclosure");
        await expect(details).toBeVisible();
        await expect(details).not.toHaveAttribute("open", "");
        await expect(page.getByText("technical-detail-for-support")).toHaveCount(0);
        await details.locator("summary").click();
        await expect(page.getByText("technical-detail-for-support")).toBeVisible();
        await details.locator("summary").click();
      }
      if (change === "review" || change === "updated") {
        currentReportId = "report_replaced_after_page_load";
      } else if (change === "applied") {
        currentStateGeneration = 1;
        currentStateVersionId = "state_committed_after_page_load";
      }
      await retry.click();
      if (change === "declined") {
        const dialog = page.getByRole("dialog");
        await expect(dialog).toContainText("My Cloud");
        expect(await dialog.textContent()).not.toMatch(/\$\s?\d|料金|bills? you/u);
        expect(mutations).toEqual([{ path: `/api/v1/capsules/${capsuleId}/retry-initial-plan`,
          body: { compatibilityReportId } }]);
        await dialog.getByRole("button", { name: /Cancel|キャンセル/u }).click();
        await expect(dialog).toHaveCount(0);
        await expect(page).toHaveURL(new RegExp(`/runs/${oldRunId}$`, "u"));
        expect(mutations).toHaveLength(1);
      }
      if (change === "wrongPlan") {
        await expect(page.getByRole("alert")).toBeVisible();
        await expect(page).toHaveURL(new RegExp(`/runs/${oldRunId}$`, "u"));
        expect(mutations).toEqual([]);
      } else if (change === "review" || change === "applied" || change === "updated") {
        await expect(page.getByRole("alert")).toContainText(
          /確認結果が古くなりました|The check result is out of date/u,
        );
        await expect(page).toHaveURL(new RegExp(`/runs/${oldRunId}$`, "u"));
        expect(mutations).toEqual([]);
      } else if (change === "inline" || change === "apply" || change === "existing") {
        await expect(page).toHaveURL(new RegExp(`/runs/${nextRunId}$`, "u"));
        await expect(page.getByRole("dialog")).toHaveCount(0);
        expect(mutations).toEqual(change === "existing" ? [] : [{
          path: `/api/v1/capsules/${capsuleId}/retry-initial-plan`,
          body: { compatibilityReportId }, approval: `confirm:${executionReviewId}`,
        }]);
      } else if (change === "approval" || change === "none") {
        await expect(page).toHaveURL(new RegExp(`/runs/${nextRunId}$`, "u"));
        expect(mutations).toEqual([{
          path: `/api/v1/capsules/${capsuleId}/retry-initial-plan`,
          body: { compatibilityReportId },
        }, ...(change === "approval" ? [{
          path: `/api/v1/capsules/${capsuleId}/retry-initial-plan`,
          body: { compatibilityReportId }, approval: `confirm:${executionReviewId}`,
        }] : [])]);
      }
      await assertNoPageErrors(errors);
      if (change === "approval" || change === "declined") {
        expect(traffic.failures.filter((failure) =>
          failure.kind !== "response" || failure.status !== 409 ||
          new URL(failure.url).pathname !== `/api/v1/capsules/${capsuleId}/retry-initial-plan`)).toEqual([]);
      } else traffic.assertNoFailures();
    });
  }

  test("authenticates through dashboard bootstrap and lists owner/member apps", async ({
    page,
  }) => {
    const errors = pageErrors(page);
    const traffic = monitorDashboardTraffic(page, mode);
    const legacyReads: string[] = [];
    if (mode === "portable") {
      await page.route("**/api/v1/**", async (route) => {
        const url = new URL(route.request().url());
        if (url.pathname === "/api/v1/dashboard/bootstrap" &&
            url.searchParams.get("includeWorkspaces") === "false") {
          const response = await route.fetch();
          const { session } = await response.json();
          return route.fulfill({ response, json: { session } });
        }
        if (url.pathname.startsWith("/api/v1/workspaces") ||
            (url.pathname === "/api/v1/dashboard/bootstrap" &&
             url.searchParams.get("includeWorkspaces") !== "false")) {
          legacyReads.push(url.pathname + url.search);
          return route.fulfill({ status: 503, json: { error: "workspace_listing_unavailable" } });
        }
        return route.continue();
      });
    }
    const ordinaryPreflight = mode === "portable"
      ? page.waitForResponse((response) => {
          const url = new URL(response.url());
          return url.pathname === "/auth/oidc/session" && url.search === "";
        })
      : undefined;
    const bootstrap = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        url.pathname === "/api/v1/dashboard/bootstrap" &&
        response.status() === 200
      );
    });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    if (ordinaryPreflight) {
      const response = await ordinaryPreflight;
      const headers = response.headers();
      expect(response.status()).toBe(404);
      expect(headers["content-type"]).toMatch(/^application\/json(?:;|$)/u);
      expect(headers["cache-control"]).toBe("no-store");
      expect(headers["x-takosumi-shared-auth-absent"]).toBe("1");
      expect(await response.json()).toEqual({ error: "not_found" });
    }
    await expect((await bootstrap).status()).toBe(200);
    expect(new URL((await bootstrap).url()).searchParams.get("includeWorkspaces")).toBe("false");
    const home = page.getByTestId("home-apps");
    await expect(home.getByTestId("home-app").filter({ hasText: expectations.appName }).first()).toBeVisible();
    await expect(home.getByTestId("home-app").filter({ hasText: "Beta Office" }).first()).toBeVisible();
    await expect(page.locator('[data-testid="workspace-switcher"]')).toHaveCount(0);
    expect(legacyReads).toEqual([]);
    await assertNoPageErrors(errors);
    traffic.assertNoFailures();
  });

  for (const hint of ["late", "unavailable"] as const) {
    test(`Home owns one public read when the optional startup script is ${hint}`, async ({ page }) => {
      test.skip(mode !== "portable", "uses the isolated discovery fixture");
      const release = Promise.withResolvers<void>();
      const reads: string[] = [];
      let requested = false;
      await page.addInitScript(() => {
        document.addEventListener("load", (event) => {
          if (event.target instanceof HTMLScriptElement && event.target.src.includes("/assets/preload-session-")) {
            document.documentElement.dataset.hintReady = "true";
          }
        }, true);
      });
      await page.route("**/assets/preload-session-*.js", async route => {
        requested = true;
        if (hint === "unavailable") return route.abort();
        await release.promise;
        return route.continue();
      });
      await page.route(url => url.pathname === "/.well-known/takosumi", (route) => {
        const url = new URL(route.request().url());
        reads.push(url.pathname + url.search);
        return route.fulfill({ json: createTakosumiWellKnownDocument({ origin: url.origin }, true) });
      });
      try {
        await page.goto("/", { waitUntil: "domcontentloaded" });
        await expect(page.getByTestId("home-app").first()).toBeVisible();
        expect(requested).toBe(true);
      } finally {
        release.resolve();
      }
      if (hint === "late") await expect(page.locator("html")).toHaveAttribute("data-hint-ready", "true");
      expect(reads).toEqual(["/.well-known/takosumi?include=capabilities"]);
    });
  }

  test("Home starts with one public read when discovery includes capabilities", async ({ page }) => {
    test.skip(mode !== "portable", "uses the isolated discovery fixture");
    const publicReads: string[] = [];
    page.on("request", (request) => {
      const { pathname, search } = new URL(request.url());
      if (pathname === "/.well-known/takosumi" || pathname === "/api/v1/capabilities") {
        publicReads.push(pathname + search);
      }
    });
    await page.route(url => url.pathname === "/.well-known/takosumi", (route) =>
      route.fulfill({
        json: createTakosumiWellKnownDocument(
          { origin: new URL(route.request().url()).origin },
          true,
        ),
      }));
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("home-app").first()).toBeVisible();
    expect(publicReads).toEqual(["/.well-known/takosumi?include=capabilities"]);
  });

  for (const path of ["/", "/legal/privacy-policy"]) {
    test(`session code hints stay on signed-in routes before the entry module runs on ${path}`, async ({ page }) => {
      test.skip(mode !== "portable", "uses the built entry with a held application module");
      const entry = Promise.withResolvers<void>();
      const reads: string[] = [];
      const discovery: string[] = [];
      page.on("request", (request) => {
        const { pathname, search } = new URL(request.url());
        if (pathname === "/.well-known/takosumi") discovery.push(pathname + search);
        if (pathname.startsWith("/api/") || pathname.startsWith("/auth/") || pathname.startsWith("/__takosumi/")) {
          reads.push(pathname);
        }
      });
      await page.route(/\/assets\/(?:index|startup)-[^/]+\.js$/u, async (route) => {
        await entry.promise;
        await route.continue();
      });
      try {
        await page.goto(path, { waitUntil: "commit" });
        // Observe the script's actual work even if it ran before a load listener.
        await expect.poll(() => discovery).toEqual(["/.well-known/takosumi?include=capabilities"]);
        const hints = page.locator('link[rel="modulepreload"][href^="/assets/session-"]');
        await expect(hints).toHaveCount(path === "/" ? 1 : 0);
        // The static session client should arrive with the session hint,
        // without another request per control or interface helper.
        await expect(page.locator('link[rel="modulepreload"][href^="/assets/control-api-"], link[rel="modulepreload"][href^="/assets/interface-display-"]')).toHaveCount(0);
        expect(reads).toEqual([]);
      } finally {
        entry.resolve();
      }
      await expect(page.locator("#dashboard-boot-loading")).toHaveCount(0);
      if (path === "/") await expect(page.getByTestId("home-app").first()).toBeVisible();
      else expect(reads.filter((path) => path !== "/api/v1/capabilities")).toEqual([]);
    });
  }

  test("during translation loading the app prefetch yields to session startup, never to its reply", async ({ page }) => {
    test.skip(mode !== "portable", "uses isolated startup requests and build chunks");
    // Once the dictionary is ready, the router can load a matched route
    // directly. Hold it to observe only the speculative startup queue.
    await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
    const language = Promise.withResolvers<void>();
    await page.route(/\/assets\/en-[^/]+\.js$/u, async route => {
      await language.promise;
      await route.continue();
    });
    const sessionCode = Promise.withResolvers<void>();
    const sessionReply = Promise.withResolvers<void>();
    let codePaused = false;
    let shellDownloaded = false;
    let bootstrapReads = 0;
    let appBundle = false;
    let appReads = 0;
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (/^\/assets\/AppPage-[^/]+\.js$/u.test(pathname)) appBundle = true;
      if (pathname === "/api/v1/apps" || pathname.startsWith("/api/v1/capsules/")) appReads++;
    });
    page.on("requestfinished", (request) => {
      if (/^\/assets\/ShellLayout-[^/]+\.js$/u.test(new URL(request.url()).pathname)) shellDownloaded = true;
    });
    await page.route(/\/assets\/session-[^/]+\.js$/u, async (route) => {
      codePaused = true;
      await sessionCode.promise;
      await route.continue();
    });
    await page.route(url => url.pathname === "/api/v1/dashboard/bootstrap", async (route) => {
      bootstrapReads++;
      await sessionReply.promise;
      await route.continue();
    });
    try {
      await page.goto("/apps/cap_repository_office", { waitUntil: "domcontentloaded" });
      await expect.poll(() => codePaused && shellDownloaded).toBe(true);
      expect(appBundle).toBe(false);
      expect(bootstrapReads).toBe(0);
      sessionCode.resolve();
      await expect.poll(() => [appBundle, bootstrapReads]).toEqual([true, 1]);
      expect(appReads).toBe(0);
      await expect(page.getByTestId("app-management")).toHaveCount(0);
    } finally {
      sessionCode.resolve();
      sessionReply.resolve();
      language.resolve();
    }
    await expect(page.getByTestId("app-management")).toBeVisible();
    expect(bootstrapReads).toBe(1);
    expect(appReads).toBeGreaterThan(0);
  });

  test("Home downloads its code during discovery and waits to read private apps", async ({ page }) => {
    test.skip(mode !== "portable", "uses the isolated discovery fixture");
    let release!: () => void;
    const discovery = new Promise<void>((resolve) => { release = resolve; });
    let appReads = 0;
    let sessionReads = 0;
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());
      if (pathname === "/api/v1/apps") appReads++;
      if (pathname === "/api/v1/dashboard/bootstrap" || pathname === "/auth/oidc/session") sessionReads++;
    });
    await page.route("**/api/v1/capabilities", async (route) => {
      await discovery;
      await route.continue();
    });
    const downloads = page.waitForRequest((request) =>
      /\/assets\/AppListView-[^/]+\.js$/u.test(new URL(request.url()).pathname)
    );
    try {
      await page.goto("/", { waitUntil: "domcontentloaded" });
      await downloads;
      await expect(page.locator("#dashboard-boot-loading")).toBeVisible();
      await expect(page.getByRole("navigation")).toHaveCount(0);
      expect(appReads).toBe(0);
      expect(sessionReads).toBe(0);
    } finally {
      release();
    }
    await expect(page.getByTestId("home-app").first()).toBeVisible();
    expect(appReads).toBe(1);
  });

  for (const [path, contentSelector] of [
    ["/", "[data-testid='home-app']"],
    ["/new", "main h1"],
    ["/apps/cap_repository_office", "[data-testid='app-primary']"],
    ["/runs/run_startup_fixture", "main a[href='/apps/cap_repository_office']"],
    ["/account", "main .acct-account"],
    ["/connections", "main .conn-list"],
    ["/notifications", "main h1"],
  ] as const) {
    test(`startup overlaps the session read with language loading on ${path}`, async ({ page }) => {
      test.skip(mode !== "portable", "uses the isolated startup fixture");
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const language = Promise.withResolvers<void>();
      const requestedLanguage = Promise.withResolvers<void>();
      const sessionPath = "/api/v1/dashboard/bootstrap?includeWorkspaces=false";
      if (path === "/runs/run_startup_fixture") {
        await page.route("**/api/v1/runs/run_startup_fixture", route => route.fulfill({
          json: { run: {
            id: "run_startup_fixture", capsuleId: "cap_repository_office", workspaceId: "ws_alpha",
            type: "apply", status: "succeeded", createdBy: "portable-e2e",
            createdAt: "2026-12-09T00:00:00.000Z", finishedAt: "2026-12-09T00:00:01.000Z",
          } },
        }));
        await page.route("**/api/v1/runs/run_startup_fixture/logs", route => route.fulfill({
          json: { diagnostics: [], auditEvents: [] },
        }));
      }
      let sessionReads = 0;
      let appReads = 0;
      const writes: string[] = [];
      page.on("request", (request) => {
        const { pathname, search } = new URL(request.url());
        if (pathname + search === sessionPath) sessionReads++;
        if (pathname === "/api/v1/apps") appReads++;
        if (pathname.startsWith("/api/v1/") && request.method() !== "GET") writes.push(pathname);
      });
      await page.route(/\/assets\/en-[^/]+\.js$/u, async (route) => {
        requestedLanguage.resolve();
        await language.promise;
        await route.continue();
      });
      try {
        const authenticated = page.waitForResponse(
          (response) => {
            const { pathname, search } = new URL(response.url());
            return pathname + search === sessionPath && response.status() === 200;
          },
          { timeout: 3_000 },
        );
        await page.goto(path, { waitUntil: "domcontentloaded" });
        await requestedLanguage.promise;
        await authenticated;
        await expect(page.getByRole("navigation")).toHaveCount(0);
        expect(appReads).toBe(0);
      } finally {
        language.resolve();
      }
      await expect(page.locator(contentSelector).first()).toBeVisible();
      await expect(page.locator("#dashboard-boot-loading, .auth-loading")).toHaveCount(0);
      if (path === "/" || path === "/new") {
        // Portable production build, fresh context. Bound work, not elapsed
        // time on a shared CI runner. The budget leaves room for small UI
        // changes but catches re-introducing a full language or install flow.
        const scripts = await page.evaluate(() => {
          const assets = (performance.getEntriesByType("resource") as PerformanceResourceTiming[]).filter((entry) => {
            const url = new URL(entry.name);
            return url.origin === location.origin && url.pathname.startsWith("/assets/") && url.pathname.endsWith(".js");
          });
          return {
            requests: assets.length,
            bytes: assets.reduce((total, entry) => total + entry.decodedBodySize, 0),
            premature: assets.map((asset) => new URL(asset.name).pathname).filter((file) =>
              /\/(?:AppInstallPage|InstallSheet|InstallExecution|AppPhoneSection|install-attempt)-[^/]+\.js$/u.test(file)),
          };
        });
        expect(scripts.premature).toEqual([]);
        expect(scripts.requests).toBeGreaterThan(0);
        expect(scripts.bytes).toBeGreaterThan(0);
        expect(scripts.requests).toBeLessThanOrEqual(path === "/" ? 35 : 40);
        expect(scripts.bytes).toBeLessThanOrEqual((path === "/" ? 340 : 390) * 1024);
      }
      expect(sessionReads).toBe(1);
      expect(writes).toEqual([]);
    });
  }

  test("the public sign-in entry does not start a dashboard session read", async ({ page }) => {
    test.skip(mode !== "portable", "isolated public route fixture");
    let sessionReads = 0;
    page.on("request", request => {
      if (new URL(request.url()).pathname === "/api/v1/dashboard/bootstrap") sessionReads++;
    });
    await page.goto("/sign-in", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#dashboard-boot-loading")).toHaveCount(0);
    expect(sessionReads).toBe(0);
  });

  for (const invalidation of ["tab hiding", "a long startup"]) {
    test(`Home discards a startup session after ${invalidation} before mounting`, async ({ page }) => {
      test.skip(mode !== "portable", "uses the isolated startup fixture");
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const originalTime = Date.parse("2026-12-09T00:00:00Z");
      await page.clock.setFixedTime(originalTime);
      const language = Promise.withResolvers<void>();
      const requestedLanguage = Promise.withResolvers<void>();
      const releaseAgain = Promise.withResolvers<void>();
      const sessionPath = "/api/v1/dashboard/bootstrap?includeWorkspaces=false";
      let reads = 0;
      let appReads = 0;
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === "/api/v1/apps") appReads++;
      });
      await page.route(/\/assets\/en-[^/]+\.js$/u, async (route) => {
        requestedLanguage.resolve();
        await language.promise;
        await route.continue();
      });
      await page.route(url => url.pathname + url.search === sessionPath, async route => {
        if (++reads === 1) return route.fulfill({ json: { session: { subject: "previous" } } });
        await releaseAgain.promise;
        return route.fulfill({ json: { session: { subject: "current" } } });
      });
      try {
        const firstRead = page.waitForResponse(response => {
          const { pathname, search } = new URL(response.url());
          return pathname + search === sessionPath && response.status() === 200;
        });
        await page.goto("/", { waitUntil: "domcontentloaded" });
        await requestedLanguage.promise;
        await (await firstRead).finished();
        if (invalidation === "tab hiding") {
          await page.evaluate(() => {
            for (const visibilityState of ["hidden", "visible"]) {
              Object.defineProperty(document, "visibilityState", { configurable: true, value: visibilityState });
              document.dispatchEvent(new Event("visibilitychange"));
            }
            Reflect.deleteProperty(document, "visibilityState");
          });
        } else {
          await page.clock.setFixedTime(originalTime + 31_000);
        }
        language.resolve();
        await expect.poll(() => reads, { timeout: 4_000 }).toBe(2);
        expect(appReads).toBe(0);
        await expect(page.getByRole("navigation")).toHaveCount(0);
      } finally {
        language.resolve();
        releaseAgain.resolve();
      }
      await expect(page.getByTestId("home-app").first()).toBeVisible();
      expect(reads).toBe(2);
    });
  }

  for (const [module, reload] of [
    ["session", false], ["session", true], ["en", false], ["ConnectionsView", false], ["SignInView", false],
  ] as const) {
    test(`a stalled ${module} load offers one recovery action and ${reload ? "reloads only on request" : "can finish without reloading"}`, async ({ page }) => {
      test.skip(mode !== "portable", "uses a held local startup module");
      const signIn = module === "SignInView";
      const path = signIn ? "/sign-in" : "/connections";
      const language = reload ? "ja" : "en";
      await page.addInitScript(lang => localStorage.setItem("tg_lang", lang), language);
      const start = Date.parse("2026-12-09T00:00:00Z");
      await page.clock.install({ time: start });
      await page.clock.pauseAt(start + 30_000);
      const held = Promise.withResolvers<void>();
      // Spend part of the initial wait before ShellLayout can mount. The
      // fallback for the first screen must not restart the ten-second wait.
      const languageGate = Promise.withResolvers<void>();
      const waitBeforeShell = module === "ConnectionsView" ? 6_000 : 0;
      if (waitBeforeShell) {
        await page.route(/\/assets\/en-[^/]+\.js$/u, async route => {
          await languageGate.promise;
          await route.continue();
        });
      }
      let documents = 0;
      let writes = 0;
      let blocked = false;
      page.on("request", request => {
        if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents++;
        if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/")) writes++;
      });
      await page.route(url => url.pathname.startsWith(`/assets/${module}-`) && url.pathname.endsWith(".js"), async route => {
        // Keep interception installed across the requested reload. Only the
        // first document is held, even if its request is still being cleared.
        if (!blocked) {
          blocked = true;
          await held.promise;
        }
        await route.continue();
      });
      const boot = page.locator("#dashboard-boot-loading");
      const pending = module === "ConnectionsView" ? page.locator("[data-route-pending]") : boot;
      const button = pending.getByRole("button", { name: reload ? "再読み込み" : "Reload", exact: true });
      try {
        await page.goto(path, { waitUntil: "domcontentloaded" });
        await expect.poll(() => blocked).toBe(true);
        if (waitBeforeShell) {
          await expect(boot.getByRole("status")).toHaveText("Loading…");
          await page.clock.fastForward(waitBeforeShell);
          languageGate.resolve();
        }
        await expect(pending.getByRole("status")).toHaveText(reload ? "読み込み中…" : "Loading…");
        await expect(page.getByRole("status")).toHaveCount(1);
        await page.clock.fastForward(9_999 - waitBeforeShell);
        await expect(button).toHaveCount(0);
        await page.clock.fastForward(1);
        await expect(button).toBeEnabled();
        await expect(page.getByRole("status")).toHaveText(reload ? "読み込みに時間がかかっています。" : "Loading is taking longer than usual.");
        // The deadline has been checked. Let real connectivity events run.
        await page.clock.resume();
        await setRecoveryNetwork(page, true);
        await expect(button).toBeDisabled();
        await expect(page.getByRole("status")).toContainText(reload ? "オフライン" : "offline");
        await setRecoveryNetwork(page, false);
        await expect(button).toBeEnabled();
        expect(documents).toBe(1);
        if (reload) {
          await Promise.all([page.waitForEvent("domcontentloaded"), button.press("Enter")]);
        }
      } finally {
        languageGate.resolve();
        held.resolve();
        await page.context().setOffline(false);
      }
      await expect(page.locator(signIn ? ".sign-in-panel" : "main .conn-list")).toBeVisible();
      await expect(button).toHaveCount(0);
      await expect(boot).toHaveCount(0);
      expect(new URL(page.url()).pathname).toBe(path);
      expect(documents).toBe(reload ? 2 : 1);
      expect(writes).toBe(0);
    });
  }

  for (const language of ["ja", "en"] as const) {
    test(`lost language downloads leave a usable offline screen in ${language}`, async ({ page }) => {
      test.skip(mode !== "portable", "blocks the local dictionary modules");
      await page.setViewportSize({ width: 320, height: 640 });
      await page.addInitScript(lang => {
        localStorage.setItem("tg_lang", lang);
        document.addEventListener("DOMContentLoaded", () => document.documentElement.style.fontSize = "200%");
      }, language);
      let documents = 0;
      let writes = 0;
      const attempted = new Set<string>();
      const failed = new Set<string>();
      const release = Promise.withResolvers<void>();
      // Offline browsers may reject a request before the route handler runs.
      page.on("requestfailed", (request) => {
        const match = /^\/assets\/(en|ja)-[^/]+\.js$/u.exec(new URL(request.url()).pathname);
        if (match) failed.add(match[1]!);
      });
      page.on("request", request => {
        if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents++;
        if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/")) writes++;
      });
      await page.route(/\/assets\/(?:en|ja)-[^/]+\.js$/u, async route => {
        if (documents !== 1) return route.continue();
        attempted.add(new URL(route.request().url()).pathname.split("-")[0]);
        await release.promise;
        await route.abort();
      });
      const retry = page.getByRole("button", { name: language === "ja" ? "再読み込み" : "Reload", exact: true });
      try {
        await page.goto("/new", { waitUntil: "domcontentloaded" });
        await expect.poll(() => [...attempted]).toEqual(["/assets/" + language]);
        await setRecoveryNetwork(page, true);
        release.resolve();
        await expect(page.getByRole("heading", {
          name: language === "ja" ? "読み込めません" : "Couldn't open this screen",
        })).toBeVisible();
        await expect(retry).toBeDisabled();
        await expect(retry).toBeInViewport({ ratio: 1 });
        await expect(page.getByRole("status")).toContainText(language === "ja" ? "オフライン" : "offline");
        await expect(page.locator("#dashboard-boot-loading")).toHaveCount(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
        await expect.poll(() => [...failed].sort()).toEqual(["en", "ja"]);
        expect(documents).toBe(1);
      } finally {
        release.resolve();
        await setRecoveryNetwork(page, false);
      }
      await expect(retry).toBeEnabled();
      await retry.click();
      await expect(page.getByRole("heading", { name: language === "ja" ? "ストア" : "Store", exact: true })).toBeVisible();
      expect(documents).toBe(2);
      expect(writes).toBe(0);
    });
  }

  test("Home keeps one startup indicator from discovery through the initial session", async ({ page }) => {
    test.skip(mode !== "portable", "uses the isolated startup fixture");
    const discovery = Promise.withResolvers<void>();
    const session = Promise.withResolvers<void>();
    await page.route("**/api/v1/capabilities", async (route) => {
      await discovery.promise;
      await route.continue();
    });
    await page.route("**/api/v1/dashboard/bootstrap?**", async (route) => {
      await session.promise;
      await route.continue();
    });
    const sessionRequest = page.waitForRequest((request) =>
      new URL(request.url()).pathname === "/api/v1/dashboard/bootstrap"
    );
    const boot = page.locator("#dashboard-boot-loading");
    try {
      await page.goto("/", { waitUntil: "domcontentloaded" });
      await expect(boot).toBeVisible();
      expect(await boot.evaluate(element => {
        const [reveal] = element.getAnimations();
        if (!reveal?.effect) return [];
        const { delay } = reveal.effect.getTiming();
        reveal.pause();
        reveal.currentTime = 0;
        const beforeDelay = getComputedStyle(element).opacity;
        reveal.currentTime = delay;
        const afterDelay = getComputedStyle(element).opacity;
        reveal.play();
        return [beforeDelay, afterDelay];
      })).toEqual(["0", "1"]);
      await boot.evaluate((element) => element.setAttribute("data-fixture-original", "true"));
      discovery.resolve();
      await sessionRequest;
      await expect(boot).toHaveAttribute("data-fixture-original", "true");
      await expect(boot).toBeVisible();
      await expect(page.locator(".auth-loading")).toHaveCount(0);
      await expect(page.getByRole("navigation")).toHaveCount(0);
    } finally {
      discovery.resolve();
      session.resolve();
    }
    await expect(page.getByTestId("home-app").first()).toBeVisible();
    await expect(boot).toHaveCount(0);
  });

  test("Home uses the legacy app projection only when /api/v1/apps returns 404", async ({ page }) => {
    test.skip(mode !== "portable", "legacy route compatibility is exercised only against the local fixture");
    const errors = pageErrors(page);
    const reads: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "GET") reads.push(new URL(request.url()).pathname);
    });
    await page.route("**/api/v1/apps**", (route) => route.fulfill({ status: 404, json: { error: "not_found" } }));
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("home-app").filter({ hasText: PORTABLE_EXPECTATIONS.appName }).first()).toBeVisible();
    expect(reads).toContain("/api/v1/apps");
    expect(reads.some((path) => path === "/api/v1/workspaces" || path.startsWith("/api/v1/workspaces/"))).toBe(true);
    await expect(page.locator('[data-testid="workspace-switcher"]')).toHaveCount(0);
    await assertNoPageErrors(errors);
  });

  test("live probes keep OIDC, unauthenticated API, and SPA documents on one Version", async ({
    page,
  }) => {
    test.skip(mode !== "live", "immutable Version probes are live-only");
    const errors = pageErrors(page);
    const traffic = monitorDashboardTraffic(page, mode);
    const mutations: string[] = [];
    page.on("request", (request) => {
      if (
        shouldRecordControlPlaneMutation(
          mode,
          mutationOrigin,
          request.url(),
          request.method(),
        )
      ) {
        mutations.push(`${request.method()} ${new URL(request.url()).pathname}`);
      }
    });

    await gotoDashboardDocument(page, "/");

    const discovery = await fetchLiveEndpoint(
      page,
      traffic,
      "/.well-known/openid-configuration",
      200,
    );
    const discoveryBody = discovery.body as {
      readonly issuer?: unknown;
      readonly jwks_uri?: unknown;
    };
    const origin = new URL(page.url()).origin;
    expect(discoveryBody.issuer).toBe(origin);
    expect(discoveryBody.jwks_uri).toBe(`${origin}/oauth/jwks`);

    const jwks = await fetchLiveEndpoint(page, traffic, "/oauth/jwks", 200);
    const jwksBody = jwks.body as { readonly keys?: unknown };
    expect(Array.isArray(jwksBody.keys)).toBe(true);
    expect((jwksBody.keys as readonly unknown[]).length).toBeGreaterThan(0);

    const unauthenticated = await fetchLiveEndpoint(
      page,
      traffic,
      "/api/v1/dashboard/bootstrap",
      401,
    );
    expect(unauthenticated.body).toMatchObject({
      error: "invalid_token",
    });

    for (const path of ["/account", "/connections", "/account/workspace", "/new"]) {
      await gotoDashboardDocument(page, path);
      await expect(page.locator("body")).not.toContainText("undefined.trim");
    }

    const installPath =
      "/install?git=https%3A%2F%2Fgithub.com%2Fexample%2Fservice.git" +
      "&ref=0123456789abcdef0123456789abcdef01234567&path=deploy%2Fopentofu";
    const installTargetPath =
      "/new?git=https%3A%2F%2Fgithub.com%2Fexample%2Fservice.git" +
      "&ref=0123456789abcdef0123456789abcdef01234567&path=deploy%2Fopentofu";
    await gotoDashboardDocument(page, installPath, installTargetPath);
    // The link names the app and its version; opening it starts nothing.
    await expect(page.getByTestId("install-provenance")).toContainText(
      "github.com/example/service",
    );
    await expect(page.getByLabel(/^Version \(optional\)|^バージョン（省略可）/u)).toHaveValue(
      "0123456789abcdef0123456789abcdef01234567",
    );

    expect(
      mutations,
      "live browser discovery and navigation must not mutate the control plane",
    ).toEqual([]);
    await assertNoPageErrors(errors);
    traffic.assertNoFailures();
    expect(expectedWorkerVersionId).toMatch(
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u,
    );
  });

  test("Home keeps owned and shared apps usable without workspace chrome at compact widths", async ({
    page,
  }) => {
    test.skip(mode !== "portable", "deterministic owned/shared app fixture is portable-only");
    const errors = pageErrors(page);
    const traffic = monitorDashboardTraffic(page, mode);
    await page.goto("/", { waitUntil: "domcontentloaded" });

    for (const width of [320, 390, 880, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(page.getByTestId("workspace-switcher")).toHaveCount(0);
      await expect(page.getByTestId("home-app").filter({ hasText: expectations.appName }).first()).toBeVisible();
      await expect(page.getByTestId("home-app").filter({ hasText: "Beta Office" }).first()).toBeVisible();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        ),
        `Home must not overflow a ${width}px viewport`,
      ).toBeLessThanOrEqual(1);
    }
    await assertNoPageErrors(errors);
    traffic.assertNoFailures();
  });

  test("a launcher touch hold leads through app settings and back without launching on release", async ({ page, context }) => {
    test.skip(mode !== "portable", "uses the isolated touch launcher fixture");
    const appUrl = PORTABLE_EXPECTATIONS.appUrl;
    const appPath = "/apps/cap_repository_office";
    await context.route(appUrl, (route) => route.fulfill({ body: PORTABLE_EXPECTATIONS.appName }));
    await page.route("**/api/v1/capsules/cap_repository_office/provider-bindings", (route) =>
      route.fulfill({ json: { providerBindingSet: null } }));
    await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const tile = page.getByTestId("home-app").filter({ hasText: PORTABLE_EXPECTATIONS.appName });
    const launch = tile.locator(".av-tile");
    await expect(launch).toHaveAttribute("href", appUrl);
    const cdp = await context.newCDPSession(page);
    try {
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
      const box = await launch.boundingBox();
      if (!box) throw new Error("Launcher tile has no touch target");
      const point = { x: box.x + box.width / 2, y: box.y + 24 };
      const tap = async (target: { x: number; y: number }) => {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [target] });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      };
      const tapOn = async (target: Locator) => {
        await target.scrollIntoViewIfNeeded();
        const bounds = await target.boundingBox();
        if (!bounds) throw new Error("Element has no touch target");
        await tap({ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 });
      };
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
      const menu = tile.getByRole("menuitem", { name: "Manage & settings", exact: true });
      await expect(menu).toHaveAttribute("href", appPath);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await expect(menu).toBeVisible();
      await expect(page).toHaveURL(/\/$/u);
      expect(context.pages()).toEqual([page]);

      await tapOn(menu);
      await expect(page).toHaveURL((url) => url.pathname === appPath && !url.hash);
      const app = page.getByTestId("app-page");
      await expect(app).toHaveAttribute("data-app-section", "overview");
      await tapOn(app.locator('[data-app-section-link="settings"]'));
      await expect(app).toHaveAttribute("data-app-section", "settings");
      await page.goBack();
      await expect(app).toHaveAttribute("data-app-section", "overview");
      await page.goBack();
      await expect(page).toHaveURL(/\/$/u);
      await expect(launch).toBeFocused();
      const popup = context.waitForEvent("page");
      await tapOn(launch);
      const opened = await popup;
      await expect(opened).toHaveURL(appUrl);
      await opened.close();
    } finally {
      await cdp.detach();
    }
  });

  test("embedded Store failure leaves direct Git install usable", async ({ page }) => {
    test.skip(mode !== "portable", "Store outage is mocked only in portable mode");
    const mutations: string[] = [];
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.startsWith("/api/v1/") && request.method() !== "GET") {
        mutations.push(`${request.method()} ${new URL(request.url()).pathname}`);
      }
    });
    await page.addInitScript(() => {
      localStorage.setItem("tg_lang", "en");
      localStorage.setItem("tcs.stores", JSON.stringify(["https://store.example.test"]));
    });
    let catalogReadable = false;
    const releaseCatalog = Promise.withResolvers<void>();
    await page.route("https://store.example.test/**", async (route) => {
      await releaseCatalog.promise;
      return route.fulfill(catalogReadable ? { json: { items: [] } } : { status: 503 });
    });
    await page.goto("/new");
    const catalog = page.getByRole("region", { name: "Find apps" });
    const catalogStatus = catalog.getByRole("status");
    const directGit = page.getByRole("link", { name: "Install from Git", exact: true });
    try {
      await expect(catalogStatus.filter({ hasText: "Loading…" })).toHaveCount(1);
      await expect(directGit).toBeVisible();
    } finally {
      releaseCatalog.resolve();
    }
    await expect(catalog.locator(".tcs-empty")).toContainText("The store could not be reached.");
    // One failure is one notice, for reading and for announcing.
    await expect(catalog.getByText("The store could not be reached.")).toHaveCount(1);
    await expect(catalog.getByRole("alert")).toHaveText("The store could not be reached.");
    await expect(catalogStatus.filter({ hasText: "No matching apps" })).toHaveCount(0);
    await expect(directGit).toBeVisible();
    catalogReadable = true;
    await catalog.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(catalogStatus.filter({ hasText: "No matching apps" })).toHaveCount(1);
    await directGit.click();
    await expect(page).toHaveURL(/\/new\?entry=git$/u);
    await page.getByRole("textbox", { name: /Git URL/u }).fill("https://github.com/example/direct-service.git");
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toContainText("direct-service");
    await expect(page.getByRole("button", { name: "Install", exact: true })).toBeEnabled();
    const back = page.getByRole("link", { name: "Back to Git", exact: true });
    await expect(back).toHaveAttribute("href", "/new?entry=git");
    await back.click();
    await expect(page.getByRole("textbox", { name: /Git URL/u })).toHaveValue("https://github.com/example/direct-service.git");
    expect(mutations).toEqual([]);
  });

  test("the selected Store keeps its own listing and module for a shared repository", async ({ page }) => {
    test.skip(mode !== "portable", "controlled catalogs");
    const first = "https://first-store.example.test";
    const second = "https://second-store.example.test";
    const git = "https://github.com/example/shared-repo.git";
    const items = new Map([
      [first, { id: "first/repo", name: { en: "First listing" }, source: { git, path: "deploy/first" }, updatedAt: "2026-12-11T00:00:00Z" }],
      [second, { id: "second/repo", name: { en: "Second listing" }, source: { git, path: "deploy/second" }, updatedAt: "2026-12-10T00:00:00Z" }],
    ]);
    const controlWrites: string[] = [];
    const detailRequests: string[] = [];
    await page.addInitScript(({ first, second }) => {
      localStorage.setItem("tg_lang", "en");
      localStorage.setItem("tcs.stores", JSON.stringify([first, second]));
    }, { first, second });
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const item = items.get(url.origin);
      if (url.hostname === "127.0.0.1") {
        if (request.method() === "GET") return route.continue();
        controlWrites.push(request.method());
      }
      if (!item || request.method() !== "GET") return route.abort();
      if (url.pathname.endsWith("/reviews")) return route.fulfill({ json: { items: [] } });
      const listing = { ...item, createdAt: "2026-12-01T00:00:00Z", suggestedName: "shared-repo" };
      if (url.pathname === "/tcs/v2/listings") return route.fulfill({ json: { items: [listing] } });
      detailRequests.push(url.origin + url.pathname);
      if (url.pathname !== `/tcs/v2/listings/${item.id}`) return route.fulfill({ status: 404 });
      return route.fulfill({ json: listing });
    });
    await page.goto("/new", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("button", { name: "First listing", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Second listing", exact: true })).toHaveCount(0);
    await page.locator(".tcs-display-options").click();
    await page.locator('select[name="storeSource"]').selectOption(second);
    await page.getByRole("button", { name: "Second listing", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Second listing", exact: true })).toBeVisible();
    const detail = new URL(page.url()).searchParams;
    expect(detail.get("tcsBase")).toBe(second);
    expect(detail.get("tcsListing")).toBe("second/repo");
    expect(detail.get("path")).toBe("deploy/second");
    await expect.poll(() => detailRequests).toEqual([second + "/tcs/v2/listings/second/repo"]);
    await expect(page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true })).toBeEnabled();
    expect(detailRequests).toHaveLength(1);
    expect(controlWrites).toEqual([]);
  });

  test("renders the single Store install view on desktop and mobile", async ({
    page,
  }) => {
    const errors = pageErrors(page);
    const traffic = monitorDashboardTraffic(page, mode);
    if (mode === "portable") {
      await page.addInitScript(() => {
        localStorage.setItem("tg_lang", "ja");
        localStorage.setItem("tcs.stores", JSON.stringify(["https://store.example.test"]));
      });
      await page.route("https://store.example.test/tcs/v2/listings?**", async (route) => {
        await route.fulfill({
          json: {
            items: [{
              id: "example/service",
              source: { git: "https://github.com/example/service.git" },
              suggestedName: "example-service",
              name: { ja: "Example Service", en: "Example Service" },
              description: { ja: "サービスの説明", en: "Service description" },
              badge: { ja: "追加", en: "Add" },
              createdAt: "2026-08-04T00:00:00.000Z",
              updatedAt: "2026-08-04T00:00:00.000Z",
            }],
          },
        });
      });
      await page.route("https://store.example.test/tcs/v2/listings/example/service", (route) =>
        route.fulfill({ json: {
          id: "example/service",
          source: { git: "https://github.com/example/service.git" },
          suggestedName: "example-service",
          name: { ja: "Example Service", en: "Example Service" },
          description: { ja: "サービスの説明", en: "Service description" },
          badge: { ja: "追加", en: "Add" },
          createdAt: "2026-08-04T00:00:00.000Z",
          updatedAt: "2026-08-04T00:00:00.000Z",
        } })
      );
      await page.route("https://store.example.test/tcs/v2/listings/example/service/reviews**", async (route) => {
        await route.fulfill({ json: { items: [] } });
      });
      await page.route("https://store.example.test/tcs/v2/listings/example/service/events", async (route) => {
        // The Store accepts a signal with a 202 JSON receipt. 204 is its
        // preflight reply, which Chromium treats as an aborted POST in mocks.
        expect(route.request().method()).toBe("POST");
        expect(route.request().postDataJSON()).toEqual({ event: "view" });
        await route.fulfill({ status: 202, json: { ok: true, recorded: true } });
      });
    }
    await page.setViewportSize({ width: 1180, height: 757 });
    await page.goto("/new", { waitUntil: "domcontentloaded" });
    await expect(
      page.getByRole("heading", {
        level: 1,
        name: /ストア|Store/u,
      }),
    ).toBeVisible();
    await expect(page.getByRole("region", { name: /アプリを探す|Find apps/u })).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
    await expect(page.getByTestId("install-steps")).toHaveCount(0);
    const search = page.locator('input[name="storeSearch"]');
    await expect(search).toBeVisible();
    const searchBox = await search.boundingBox();
    expect(searchBox, "Store search must have a visible layout box").not.toBeNull();
    expect(searchBox!.y, "search belongs near the title at 1180 × 757").toBeLessThan(300);
    if (mode === "portable") {
      await expect(page.getByRole("heading", { name: "Example Service" })).toBeVisible();
    }
    await page.screenshot({ path: test.info().outputPath("new-1180.png") });
    await expect(page.locator("body")).not.toContainText("undefined.trim");
    for (const width of [320, 375, 414, 768]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(search).toBeVisible();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        ),
        `the install view must not overflow at ${width}px`,
      ).toBeLessThanOrEqual(1);
    }
    await page.setViewportSize({ width: 375, height: 844 });
    await page.screenshot({ path: test.info().outputPath("new-375.png") });
    await expect(page.getByRole("link", { name: "Gitからインストール", exact: true }))
      .toHaveAttribute("href", "/new?entry=git");
    if (mode === "portable") {
      await page.getByRole("button", { name: "Example Service", exact: true }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText("Example Service");
      await expect(page.locator(".iv-app-summary")).toContainText("サービスの説明");
      const versionChoice = page.getByTestId("install-source-fields");
      const versionSummary = versionChoice.locator(":scope > summary");
      const versionInput = versionChoice.locator("input[name=ref]");
      const latest = versionChoice.locator("button").filter({ hasText: /^最新$/u });
      await expect(versionSummary).toContainText("インストール設定");
      await expect(versionChoice).not.toHaveAttribute("open", "");
      await expect(page.getByRole("heading", { level: 2, name: "Example Service" })).toHaveCount(0);
      await expect(page.getByTestId("install-steps")).toHaveCount(0);
      // Direct Google Play-simple CTA: Install (never Review settings / 設定を確認).
      await expect(page.getByRole("button", { name: "インストール", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "設定を確認", exact: true })).toHaveCount(0);
      await expect(page.getByRole("link", { name: "ストアに戻る", exact: true })).toBeVisible();
      await expect(page.getByTestId("install-provenance")).toContainText("github.com/example/service");
      await expect(page.getByTestId("install-configuration")).toHaveCount(0);
      // Technical details live inside one collapsed footer disclosure.
      await expect(page.getByTestId("install-source-fields").locator("input")).toHaveCount(1);
      await expect(page.getByTestId("install-source-fields").locator("input")).not.toBeVisible();
      await expect(page.getByTestId("install-source-fields")).not.toHaveAttribute("open");
      await versionSummary.click();
      await expect(versionInput).toBeVisible();
      await expect(versionInput).toHaveValue("");
      await expect(latest).toHaveAttribute("aria-pressed", "true");
      await versionSummary.click();
      await expect(versionInput).not.toBeVisible();
      await expect(versionInput).toHaveValue("");
      await expect(latest).toHaveAttribute("aria-pressed", "true");
      await page.screenshot({ path: test.info().outputPath("selected-375.png") });
      await versionChoice.locator(":scope > summary").focus();
      await page.keyboard.press("Enter");
      await expect(versionInput).toBeVisible();
      await versionChoice.getByRole("button", { name: "開発版" }).click();
      await expect(versionInput).toHaveValue("HEAD");
      await expect(versionChoice.getByRole("button", { name: "開発版" })).toHaveAttribute("aria-pressed", "true");
      await expect(versionSummary).toContainText("インストール設定");
      await latest.click();
      await expect(versionInput).toHaveValue("");
      await expect(latest).toHaveAttribute("aria-pressed", "true");
      await versionChoice.locator(":scope > summary").click();
      await expect(versionInput).not.toBeVisible();
      await expect(versionInput).toHaveValue("");
      await expect(latest).toHaveAttribute("aria-pressed", "true");
      await expect(versionSummary).toContainText("インストール設定");
      for (const width of [320, 375, 390, 414, 768, 1440]) {
        await page.setViewportSize({ width, height: 844 });
        await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
          `the app page must not overflow at ${width}px`,
        ).toBeLessThanOrEqual(1);
      }
    }
    await assertNoPageErrors(errors);
    traffic.assertNoFailures();
  });

  test("shows the repository-owned installed app and its launch URL", async ({
    page,
  }) => {
    const errors = pageErrors(page);
    const traffic = monitorDashboardTraffic(page, mode);
    await page.goto("/", { waitUntil: "domcontentloaded" });
    const card = page.getByTestId("home-app").filter({ hasText: expectations.appName }).first();
    await expect(card).toBeVisible();
    const app = card.getByRole("link", { name: `Open ${expectations.appName} in a new tab` });
    await expect(app).toHaveAttribute("href", expectations.appUrl);
    await expect(app).toHaveAttribute("target", "_blank");
    await assertNoPageErrors(errors);
    traffic.assertNoFailures();
  });

  // A failed read on one page must stay on that page: before the per-page
  // boundary and the throw-free resource reads, each of these replaced the
  // whole app — sidebar included — with the root "Something went wrong" card.
  const rootReloadCard = /Something went wrong|問題が発生しました/u;
  const homeLink = (page: Page) =>
    page
      .getByRole("navigation", { name: /^(Main menu|主なメニュー)$/u })
      .getByRole("link", { name: /^(Home|ホーム)$/u });
  const activateHomeLink = async (page: Page, touch: boolean) => {
    const link = homeLink(page);
    await expect(link).toBeVisible();
    if (touch) {
      await expect(link).toBeInViewport({ ratio: 0.8 });
      await link.tap();
    } else {
      await link.click();
    }
  };

  test("an unreadable run keeps the shell and shows its own recovery", async ({
    page,
  }) => {
    test.skip(mode !== "portable", "synthetic run failures are portable-only");
    const errors = pageErrors(page);
    await page.route("**/api/v1/runs/run_broken_e2e", (route) =>
      route.fulfill({ status: 500, json: { error: "synthetic_failure" } }),
    );

    // The fixture answers unknown run ids with 404.
    await gotoDashboardDocument(page, "/runs/run_missing_e2e");
    await expect(
      page.getByRole("heading", {
        name: /This run was not found|この実行は見つかりませんでした/u,
      }),
    ).toBeVisible();
    await expect(homeLink(page)).toBeVisible();
    await expect(page.getByText(rootReloadCard)).toHaveCount(0);

    await gotoDashboardDocument(page, "/runs/run_broken_e2e");
    await expect(
      page.getByRole("heading", {
        name: /Couldn't load this run|実行を読み込めませんでした/u,
      }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: /^(Retry|再試行)$/u }),
    ).toBeVisible();
    await expect(homeLink(page)).toBeVisible();
    await expect(page.getByText(rootReloadCard)).toHaveCount(0);
    await assertNoPageErrors(errors);
  });

  test("a failed run poll keeps the last good run and keeps polling", async ({
    page,
  }) => {
    test.skip(mode !== "portable", "synthetic poll failures are portable-only");
    const errors = pageErrors(page);
    await page.clock.install();
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
    const runPath = "/api/v1/runs/run_poll_e2e";
    let runReads = 0;
    // A non-200 stream fails EventSource for good (no auto-reconnect), so the
    // 3s fallback poll alone drives updates — the path under test.
    await page.route(`**${runPath}/stream`, (route) =>
      route.fulfill({ status: 503, json: { error: "stream_unavailable" } }),
    );
    await page.route(`**${runPath}`, (route) => {
      runReads += 1;
      if (runReads === 2) {
        return route.fulfill({ status: 503, json: { error: "synthetic_blip" } });
      }
      return route.fulfill({
        json: {
          run: {
            id: "run_poll_e2e",
            workspaceId: "ws_alpha",
            capsuleId: "cap_poll_e2e",
            type: "plan",
            status: "running",
            createdBy: "portable-e2e",
            createdAt: "2026-08-01T00:00:00.000Z",
          },
        },
      });
    });
    const refreshFailed =
      /Couldn't fetch the latest status|最新の状態を取得できませんでした/u;

    await Promise.all([
      page.waitForResponse((response) =>
        routePath(response.url()) === `${runPath}/stream` && response.status() === 503
      ),
      gotoDashboardDocument(page, "/runs/run_poll_e2e"),
    ]);
    const lastGoodRun = page.getByRole("heading", { name: /Review changes|変更の確認/u });
    await expect(lastGoodRun).toBeVisible();
    expect(runReads).toBe(1);
    // The 3s fallback poll hits the synthetic failure: the run stays on
    // screen with a quiet notice instead of the whole app going away.
    await page.clock.runFor(3_000);
    await expect(page.getByText(refreshFailed)).toBeVisible({ timeout: 10_000 });
    expect(runReads).toBe(2);
    await expect(lastGoodRun).toBeVisible();
    await expect(
      page.getByRole("heading", {
        name: /Couldn't load this run|実行を読み込めませんでした/u,
      }),
    ).toHaveCount(0);
    await expect(page.getByText(rootReloadCard)).toHaveCount(0);
    await expect(homeLink(page)).toBeVisible();

    // Polling continues after the failure and the next good read clears it.
    await page.clock.runFor(3_000);
    await expect(page.getByText(refreshFailed)).toHaveCount(0, {
      timeout: 10_000,
    });
    expect(runReads).toBeGreaterThanOrEqual(3);
    await assertNoPageErrors(errors);
  });

  for (const variant of ["advertised heartbeats stop", "legacy stays quiet", "initial snapshot is missing"] as const) {
    test(`an open Run stream recovers safely when ${variant}`, async ({ page }) => {
      test.skip(mode !== "portable", "controlled stream; no live mutations");
      await page.clock.install();
      const id = "run_poll_e2e";
      const run = {
        id, workspaceId: "ws_alpha", capsuleId: "cap_poll_e2e", type: "plan", status: "running",
        createdBy: "portable-e2e", createdAt: "2026-08-01T00:00:00.000Z",
      };
      let reads = 0;
      const writes: string[] = [];
      page.on("request", (request) => {
        if (request.method() !== "GET" && routePath(request.url()).startsWith("/api/v1/")) {
          writes.push(request.method());
        }
      });
      await page.addInitScript(({ snapshot, variant }) => {
        const native = window.EventSource;
        function controlled(url: string | URL, init?: EventSourceInit) {
          if (!String(url).endsWith(`/runs/${snapshot.id}/stream`)) return new native(url, init);
          const transport = new EventTarget();
          const receiveHeartbeat = () => transport.dispatchEvent(new MessageEvent("run-heartbeat", { data: "{}" }));
          window.addEventListener("fixture-run-heartbeat", receiveHeartbeat);
          const source = Object.assign(transport, {
            onopen: undefined as ((event: Event) => void) | undefined,
            onmessage: undefined as ((event: MessageEvent) => void) | undefined,
            close() {
              window.removeEventListener("fixture-run-heartbeat", receiveHeartbeat);
              document.documentElement.dataset.runStreamClosed = "true";
            },
          });
          queueMicrotask(() => {
            source.onopen?.(new Event("open"));
            if (variant !== "initial snapshot is missing") {
              source.onmessage?.(new MessageEvent("message", {
                data: JSON.stringify({ run: snapshot, ...(variant === "advertised heartbeats stop" ? { heartbeat: true } : {}) }),
              }));
            }
            document.documentElement.dataset.runStreamReady = "true";
          });
          return source;
        }
        Object.defineProperty(window, "EventSource", { value: controlled, configurable: true });
      }, { snapshot: run, variant });
      await page.route(`**/api/v1/runs/${id}`, (route) => {
        reads += 1;
        return route.fulfill({ json: { run: { ...run, status: reads === 1 ? "running" : "cancelled" } } });
      });
      await gotoDashboardDocument(page, `/runs/${id}`);
      const root = page.locator("html");
      await expect(root).toHaveAttribute("data-run-stream-ready", "true");
      if (variant !== "initial snapshot is missing") {
        await page.clock.runFor(20_000);
        if (variant === "advertised heartbeats stop") {
          await page.evaluate(() => window.dispatchEvent(new Event("fixture-run-heartbeat")));
        }
        await page.clock.runFor(20_000);
        expect(reads).toBe(1);
        await expect(root).not.toHaveAttribute("data-run-stream-closed", "true");
        if (variant === "legacy stays quiet") {
          expect(writes).toEqual([]);
          return;
        }
        await page.clock.runFor(14_000);
      } else {
        await page.clock.runFor(34_000);
      }
      await expect(root).toHaveAttribute("data-run-stream-closed", "true");
      await expect(page.getByText(/^(Cancelled|取り消し済み|キャンセル済み)$/u).first()).toBeVisible();
      expect(reads).toBe(2);
      await page.clock.runFor(10_000);
      expect(reads).toBe(2);
      expect(writes).toEqual([]);
    });
  }

  test("an unreadable service keeps the shell and shows not found", async ({
    page,
  }) => {
    test.skip(mode !== "portable", "synthetic service failures are portable-only");
    const errors = pageErrors(page);
    await gotoDashboardDocument(page, "/workloads/cap_missing_e2e", "/apps/cap_missing_e2e");
    await expect(
      page.getByRole("heading", {
        name: /App not found|アプリが見つかりません/u,
      }),
    ).toBeVisible();
    await expect(homeLink(page)).toBeVisible();
    await expect(page.getByText(rootReloadCard)).toHaveCount(0);
    await assertNoPageErrors(errors);
  });

  test("a language fallback shares the shell stylesheet retry on first load", async ({ page }) => {
    test.skip(mode !== "portable", "interrupts local entry assets");
    await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
    const retry = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let styles = 0, documents = 0, writes = 0;
    page.on("request", request => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents++;
      if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/")) writes++;
    });
    await page.route("**/assets/ShellLayout-*.css", async route => {
      if (++styles === 1) return route.abort();
      retry.resolve();
      await release.promise;
      return route.continue();
    });
    // Failing the first locale also rejects the speculative shell preload.
    // Mount the fallback while the replacement stylesheet is still pending.
    await page.route("**/assets/en-home-*.js", async route => {
      await retry.promise;
      return route.abort();
    });
    try {
      await page.goto("/", { waitUntil: "domcontentloaded" });
      await expect.poll(() => styles).toBe(2);
      await expect(page.locator("html")).toHaveAttribute("lang", "ja");
      await expect(page.locator(".app-shell")).toHaveCount(0);
    } finally {
      retry.resolve();
      release.resolve();
    }
    await expect(page.getByTestId("home-app").first()).toBeVisible();
    await expect(page.getByText(rootReloadCard)).toHaveCount(0);
    expect(await page.evaluate(() => [...document.styleSheets].filter(sheet =>
      sheet.href && new URL(sheet.href).pathname.startsWith("/assets/ShellLayout-") && sheet.cssRules.length > 0,
    ).length)).toBe(1);
    expect({ styles, documents, writes }).toEqual({ styles: 2, documents: 1, writes: 0 });
  });

  for (const failure of ["one", "both", "persistent", "retry"] as const) {
    test(`a Store stylesheet interruption stays on the same document (${failure})`, async ({ page }) => {
      test.skip(mode !== "portable", "interrupts local CSS requests");
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const errors = pageErrors(page);
      const requests = new Map<string, number>();
      const release = Promise.withResolvers<void>();
      const retryResponse = Promise.withResolvers<void>();
      let documents = 0;
      let writes = 0;
      page.on("request", request => {
        if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents++;
        if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/")) writes++;
      });
      await page.route(/\/assets\/(?:StorePage|InstallView|install-browse)-[^/]+\.css$/u, async route => {
        const path = new URL(route.request().url()).pathname;
        const count = (requests.get(path) ?? 0) + 1;
        requests.set(path, count);
        if (failure === "one" && path.includes("/install-browse-")) return route.continue();
        if (count === 1) return route.abort();
        await release.promise;
        if (count === 2 && (failure === "persistent" || (failure === "retry" && path.includes("/install-browse-")))) {
          return route.abort();
        }
        if (failure === "retry" && count === 3) await retryResponse.promise;
        await route.continue();
      });
      const home = page.getByTestId("home-app").first();
      const store = page.getByRole("heading", { name: "Store", exact: true });
      const search = page.getByRole("searchbox", { name: "Search apps…" });
      const counts = () => [...requests.values()].sort();
      const expected = failure === "one" ? [1, 2] : [2, 2];
      await page.goto("/", { waitUntil: "domcontentloaded" });
      await expect(home).toBeVisible();
      const shell = await page.evaluateHandle(() => document.querySelector(".app-shell"));
      try {
        await page.locator('.sidebar-nav a[href="/new"]').click();
        await expect.poll(counts).toEqual(expected);
        // The previous screen remains usable until all its replacement's
        // styles are available. No flash of the unstyled destination.
        await expect(home).toBeVisible();
        await expect(store).toHaveCount(0);
        expect(documents).toBe(1);
      } finally {
        release.resolve();
      }
      if (failure === "persistent" || failure === "retry") {
        await expect(page.getByRole("heading", { name: "This page couldn't be shown" })).toBeVisible();
        await expect(page.getByText(rootReloadCard)).toHaveCount(0);
        expect(counts()).toEqual([2, 2]);
        if (failure === "persistent") {
          // Vite has seen both URLs. A fresh visit still needs both.
          await homeLink(page).click();
          await expect(home).toBeVisible();
          await page.locator('.sidebar-nav a[href="/new"]').click();
        } else {
          // Only the remaining failed stylesheet needs a third request.
          try {
            await page.getByRole("button", { name: "Try again", exact: true }).click();
            await expect.poll(counts).toEqual([2, 3]);
            // The shell can show the destination title while the remaining
            // stylesheet is still pending. No unstyled controls may appear.
            await expect(page.locator("[data-route-pending]")).toBeVisible();
            await expect(search).toHaveCount(0);
          } finally {
            retryResponse.resolve();
          }
        }
      }
      await expect(search).toBeVisible();
      await expect(store).toBeVisible();
      await expect(page.locator("[data-route-pending]")).toHaveCount(0);
      expect(counts()).toEqual(failure === "persistent" ? [3, 3] : failure === "retry" ? [2, 3] : expected);
      expect(await page.evaluate(paths => paths.every(path => {
        const sheets = [...document.styleSheets].filter(sheet => sheet.href && new URL(sheet.href).pathname === path);
        return sheets.length === 1 && sheets[0].cssRules.length > 0;
      }), [...requests.keys()])).toBe(true);
      expect(await shell.evaluate(node => node?.isConnected)).toBe(true);
      expect(documents).toBe(1);
      expect(writes).toBe(0);
      await assertNoPageErrors(errors);
    });
  }

  test("a page that fails to load keeps the nav and recovers on navigation", async ({
    page, hasTouch,
  }) => {
    test.skip(mode !== "portable", "blocking a route chunk is portable-only");
    const errors = pageErrors(page);
    let blockedChunkRequests = 0;
    await page.route("**/assets/AccountView-*.js", (route) => {
      blockedChunkRequests += 1;
      return route.abort();
    });

    // A network failure is rechecked without leaving the current document.
    // The menu still works even if the recheck also fails.
    await gotoDashboardDocument(page, "/account");
    // Observe the asset recheck before checking the final error card.
    await expect.poll(() => blockedChunkRequests).toBeGreaterThanOrEqual(2);
    await expect(
      page.getByRole("heading", {
        name: /This page couldn't be shown|この画面を表示できませんでした/u,
      }),
    ).toBeVisible();
    await expect(page.getByText(rootReloadCard)).toHaveCount(0);

    // The chrome stays usable: leaving the broken page clears the error.
    await activateHomeLink(page, hasTouch);
    await expect(page).toHaveURL(/\/$/u);
    await expect(
      page.getByRole("heading", {
        name: /This page couldn't be shown|この画面を表示できませんでした/u,
      }),
    ).toHaveCount(0);
    await expect(
      page.getByTestId("home-app").filter({ hasText: expectations.appName }).first(),
    ).toBeVisible();
    await assertNoPageErrors(errors);
  });

  for (const failure of ["missing", "unavailable", "html", "late-link"] as const) {
    test(`an unrecovered screen keeps the current document and menu: ${failure}`, async ({ page }) => {
      test.skip(mode !== "portable", "isolated dashboard build transition");
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      if (failure === "late-link") await page.addInitScript(() => {
        // Deliver the actual preload notification after the import rejects.
        // WebKit has no URL in its import error, so needs the late event.
        const delayed = new WeakSet<HTMLLinkElement>();
        window.addEventListener("error", event => {
          const link = event.target;
          if (!(link instanceof HTMLLinkElement) || delayed.has(link) ||
            link.rel !== "modulepreload" || !link.href.includes("/assets/AccountView-")) return;
          delayed.add(link);
          event.stopImmediatePropagation();
          setTimeout(() => link.dispatchEvent(new Event("error")), 90);
        }, true);
      });
      await gotoDashboardDocument(page, "/");
      await expect(page.getByTestId("home-app").first()).toBeVisible();
      const shell = await page.locator("main").elementHandle();
      const documents: string[] = [];
      const writes: string[] = [];
      const checks: string[] = [];
      const scripts: string[] = [];
      let ready = false;
      page.on("request", request => {
        if (request.isNavigationRequest()) documents.push(routePath(request.url()));
        else if (new URL(request.url()).pathname === "/") checks.push(request.resourceType());
        if (request.method() !== "GET") writes.push(request.method());
      });
      await page.route("**/assets/AccountView-*.js", route => {
        scripts.push(route.request().resourceType());
        if (ready) return route.continue();
        if (failure === "html" && route.request().resourceType() === "fetch") {
          return route.fulfill({ status: 200, contentType: "text/html", body: "<h1>unavailable</h1>" });
        }
        return route.fulfill({ status: failure === "unavailable" ? 503 : 404, body: "" });
      });
      await page.locator('a[href="/account"]').first().evaluate((a: HTMLAnchorElement) => a.click());
      await expect.poll(() => scripts.length).toBeGreaterThanOrEqual(2);
      const reload = page.getByRole("alert").getByRole("button", { name: "Reload", exact: true });
      await expect(reload).toBeEnabled();
      await expect(homeLink(page)).toBeVisible();
      // Wait for any mistaken automatic navigation to commit, even if a
      // second copy of the same error screen would look identical.
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      if (failure !== "unavailable") await expect.poll(() => checks.length).toBe(1);
      await expect(reload).not.toHaveAttribute("aria-busy", "true");
      expect(scripts).toEqual(["script", "fetch"]);
      expect(documents).toEqual([]);
      expect(checks).toEqual(failure === "unavailable" ? [] : ["fetch"]);
      expect(await shell!.evaluate(node => node.isConnected)).toBe(true);
      expect(await page.evaluate(() => sessionStorage.getItem("takosumi.dashboard.stale-asset-reload@v1"))).toBeNull();
      ready = true;
      await reload.click();
      await expect(page.getByRole("heading", { name: "Account", exact: true })).toBeVisible();
      await expect(page).toHaveURL(/\/account$/u);
      expect(documents).toEqual(["/account"]);
      expect(writes).toEqual([]);
    });
  }

  for (const withQuery of [false, true]) {
    test(`a retired initial shell ${withQuery ? "leaves parameterized navigation to the user" : "recovers once from a verified new entry"}`, async ({ page }) => {
      test.skip(mode !== "portable", "uses an isolated dashboard build transition");
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const destination = withQuery ? "/account?from=review" : "/account";
      const documents: string[] = [];
      const writes: string[] = [];
      let inspected = 0;
      let verified = false;
      let rechecked = 0;
      page.on("request", request => {
        if (request.isNavigationRequest()) documents.push(new URL(request.url()).pathname);
        if (request.method() !== "GET") writes.push(request.method());
      });
      await page.route("**/assets/ShellLayout-*.js", route => {
        if (verified) return route.continue();
        if (route.request().resourceType() === "fetch") rechecked++;
        return route.fulfill({ status: 404, body: "" });
      });
      await page.route(url => url.pathname === "/", async route => {
        if (route.request().resourceType() !== "fetch") return route.continue();
        inspected++;
        const source = await route.fetch();
        const html = await source.text();
        const old = html.match(/\/assets\/startup-[\w-]{8}\.js/u)?.[0];
        expect(old).toBeTruthy();
        return route.fulfill({
          status: 200, contentType: "text/html",
          body: html.replace(old!, "/assets/startup-next1234.js"),
        });
      });
      await page.route("**/assets/startup-next1234.js", route => {
        expect(route.request().resourceType()).toBe("fetch");
        verified = true;
        return route.fulfill({ status: 200, contentType: "application/javascript", body: "throw Error('probe executed')" });
      });
      await page.goto(destination, { waitUntil: "domcontentloaded" });
      if (withQuery) {
        const reload = page.getByRole("button", { name: "Reload", exact: true });
        await expect(reload).toBeVisible();
        await expect(reload).not.toHaveAttribute("aria-busy", "true");
        expect(verified).toBe(false);
        expect(inspected).toBe(0);
        expect(documents).toEqual(["/account"]);
        expect(await page.evaluate(() => sessionStorage.getItem("takosumi.dashboard.stale-asset-reload@v1"))).toBeNull();
      } else {
        await expect(page.getByRole("heading", { name: "Account", exact: true })).toBeVisible();
        expect(inspected).toBe(1);
        expect(verified).toBe(true);
        expect(documents).toEqual(["/account", "/account"]);
        const marker = await page.evaluate(() => sessionStorage.getItem("takosumi.dashboard.stale-asset-reload@v1"));
        expect(JSON.parse(marker ?? "null")?.href).toBe(page.url());
      }
      expect(rechecked).toBe(1);
      expect(writes).toEqual([]);
    });
  }

  const savedAttemptEntry = "/new?installPlan=gip_0123456789abcdef";
  for (const scenario of [
    { name: "saved attempt GET", destination: savedAttemptEntry, automatic: true },
    { name: "a persistently missing saved attempt entry", destination: savedAttemptEntry, automatic: true, persist: true },
    { name: "extra query", destination: `${savedAttemptEntry}&source=other`, automatic: false },
    { name: "callback parameter", destination: `${savedAttemptEntry}&callback=code`, automatic: false },
    { name: "fragment", destination: `${savedAttemptEntry}#review`, automatic: false },
    { name: "mounted draft input", destination: savedAttemptEntry, automatic: false, input: true },
  ] as const) {
    test(`a retired entry on ${scenario.name} ${scenario.automatic ? "reopens only the saved GET" : "keeps manual recovery"}`, async ({ page }) => {
      test.skip(mode !== "portable", "uses an isolated dashboard build transition");
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      if ("input" in scenario) await page.addInitScript(() => {
        const mount = () => {
          const root = document.getElementById("root");
          if (!root) return false;
          const input = document.createElement("input");
          input.value = "unsaved draft";
          input.id = "unsaved-recovery-probe";
          root.append(input);
          return true;
        };
        if (!mount()) {
          const observer = new MutationObserver(() => { if (mount()) observer.disconnect(); });
          observer.observe(document, { childList: true, subtree: true });
        }
      });
      const documents: string[] = [];
      const writes: string[] = [];
      let inspected = 0;
      let verified = false;
      let planReads = 0;
      page.on("request", request => {
        const url = new URL(request.url());
        if (request.isNavigationRequest()) documents.push(request.url());
        if (request.method() !== "GET") writes.push(request.method());
        if (url.pathname === "/api/v1/install-plans/gip_0123456789abcdef" && request.method() === "GET") planReads++;
      });
      await page.route("**/assets/ShellLayout-*.js", route =>
        verified && !("persist" in scenario) ? route.continue() : route.fulfill({ status: 404, body: "" }),
      );
      await page.route(url => url.pathname === "/", async route => {
        if (route.request().resourceType() !== "fetch") return route.continue();
        inspected++;
        const source = await route.fetch();
        const html = await source.text();
        const old = html.match(/\/assets\/startup-[\w-]{8}\.js/u)?.[0];
        expect(old).toBeTruthy();
        return route.fulfill({ status: 200, contentType: "text/html",
          body: html.replace(old!, "/assets/startup-next1234.js") });
      });
      await page.route("**/assets/startup-next1234.js", route => {
        expect(route.request().resourceType()).toBe("fetch");
        verified = true;
        return route.fulfill({ status: 200, contentType: "application/javascript", body: "throw Error('probe executed')" });
      });
      await page.goto(scenario.destination, { waitUntil: "domcontentloaded" });
      if (scenario.automatic) {
        await expect.poll(() => documents.length).toBe(2);
        expect(inspected).toBe(1);
        expect(verified).toBe(true);
        // The second request is counted before its document replaces this one.
        await expect(async () => {
          const marker = await page.evaluate(() => sessionStorage.getItem("takosumi.dashboard.stale-asset-reload@v1"));
          expect(JSON.parse(marker ?? "null")).toMatchObject({ href: page.url(), once: true });
        }).toPass({ timeout: 10_000 });
        // Keep the script missing across the automatic reload in the failure
        // case. A successful immutable module can remain in a WebKit cache.
        if ("persist" in scenario) {
          const reload = page.getByRole("button", { name: "Reload", exact: true });
          await expect(reload).toBeVisible();
          await expect(reload).not.toHaveAttribute("aria-busy", "true");
          expect(planReads).toBe(0);
        } else {
          await expect.poll(() => planReads).toBe(1);
          await expect(page.getByRole("heading", { name: "App", exact: true })).toBeVisible();
        }
        expect(documents).toEqual([page.url(), page.url()]);
        expect(inspected).toBe(1);
      } else {
        await expect(page.getByRole("button", { name: "Reload", exact: true })).toBeVisible();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        expect(documents).toHaveLength(1);
        expect(inspected).toBe(0);
        expect(verified).toBe(false);
        expect(await page.evaluate(() => sessionStorage.getItem("takosumi.dashboard.stale-asset-reload@v1"))).toBeNull();
      }
      expect(writes).toEqual([]);
    });
  }

  test("a retired route chunk reopens its destination only after a new dashboard entry is available", async ({ page }) => {
    test.skip(mode !== "portable", "uses an isolated dashboard build transition");
    await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
    await gotoDashboardDocument(page, "/");
    await expect(page.getByTestId("home-app").first()).toBeVisible();
    const requests: string[] = [];
    const writes: string[] = [];
    let replacementVerified = false;
    page.on("request", request => {
      if (request.isNavigationRequest()) requests.push(routePath(request.url()));
      if (request.method() !== "GET") writes.push(request.method());
    });
    await page.route("**/assets/AccountView-*.js", route =>
      replacementVerified ? route.continue() : route.fulfill({ status: 404, body: "" }),
    );
    await page.route(url => url.pathname === "/", async route => {
      if (route.request().resourceType() !== "fetch") return route.continue();
      const response = await route.fetch();
      const html = await response.text();
      const oldEntry = html.match(/\/assets\/startup-[\w-]{8}\.js/u)?.[0];
      expect(oldEntry).toBeTruthy();
      return route.fulfill({
        status: 200, contentType: "text/html",
        body: html.replace(oldEntry!, "/assets/startup-next1234.js"),
      });
    });
    await page.route("**/assets/startup-next1234.js", route => {
      expect(route.request().resourceType()).toBe("fetch");
      replacementVerified = true;
      return route.fulfill({ status: 200, contentType: "application/javascript", body: "globalThis.unexpectedProbeExecution = true;" });
    });
    await page.locator('a[href="/account"]').first().evaluate((a: HTMLAnchorElement) => a.click());
    await expect(page.getByRole("heading", { name: "Account", exact: true })).toBeVisible();
    await expect(page).toHaveURL(/\/account$/u);
    expect(replacementVerified).toBe(true);
    expect(requests).toEqual(["/account"]);
    expect(writes).toEqual([]);
    const cooldown = await page.evaluate(() => sessionStorage.getItem("takosumi.dashboard.stale-asset-reload@v1"));
    expect(JSON.parse(cooldown ?? "null")?.href).toBe(page.url());
    expect(await page.evaluate(() => "unexpectedProbeExecution" in globalThis)).toBe(false);
  });

  for (const unavailable of ["entry", "script", "foreign"] as const) {
    test(`a retired chunk keeps the shell when the replacement ${unavailable} is unavailable`, async ({ page }) => {
      test.skip(mode !== "portable", "uses an isolated dashboard build transition");
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      await gotoDashboardDocument(page, "/");
      await expect(page.getByTestId("home-app").first()).toBeVisible();
      const shell = await page.locator("main").elementHandle();
      const requests: string[] = [];
      const assetProbes: string[] = [];
      const foreignRequests: string[] = [];
      let entryProbes = 0;
      page.on("request", request => {
        if (request.isNavigationRequest()) requests.push(routePath(request.url()));
        if (request.resourceType() === "fetch" && routePath(request.url()) === "/") entryProbes += 1;
        if (request.resourceType() === "fetch" && request.url().includes("startup-next1234")) assetProbes.push(request.url());
        if (request.url().includes("untrusted.example")) foreignRequests.push(request.url());
      });
      await page.route("**/assets/AccountView-*.js", route => route.fulfill({ status: 404, body: "" }));
      await page.route(url => url.pathname === "/", async route => {
        if (route.request().resourceType() !== "fetch") return route.continue();
        if (unavailable === "entry") return route.fulfill({ status: 503, body: "" });
        const response = await route.fetch();
        const html = await response.text();
        return route.fulfill({ status: 200, contentType: "text/html", body: html.replace(
          /\/assets\/startup-[\w-]{8}\.js/u,
          unavailable === "foreign" ? "https://untrusted.example/assets/startup-next1234.js" : "/assets/startup-next1234.js",
        ) });
      });
      await page.route("**/assets/startup-next1234.js", route =>
        route.fulfill({ status: 503, contentType: "application/javascript", body: "" }),
      );
      await page.locator('a[href="/account"]').first().evaluate((a: HTMLAnchorElement) => a.click());
      const card = page.getByRole("alert");
      const reload = card.getByRole("button", { name: "Reload", exact: true });
      await expect(reload).toBeVisible();
      await expect.poll(() => entryProbes).toBe(1);
      if (unavailable === "script") await expect.poll(() => assetProbes.length).toBe(1);
      await expect(reload).not.toHaveAttribute("aria-busy", "true");
      expect(requests).toEqual([]);
      expect(assetProbes.length).toBe(unavailable === "script" ? 1 : 0);
      expect(foreignRequests).toEqual([]);
      expect(await shell!.evaluate(node => node.isConnected)).toBe(true);
      expect(await page.evaluate(() => sessionStorage.getItem("takosumi.dashboard.stale-asset-reload@v1"))).toBeNull();
    });
  }

  for (const leave of [false, true]) {
    test(`an interrupted screen download ${leave ? "cannot reload after leaving" : "reopens the requested destination once"}`, async ({ page }) => {
      test.skip(mode !== "portable", "uses an isolated failed screen download");
      await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
      const documents: string[] = [];
      const writes: string[] = [];
      const attempts: string[] = [];
      const release = Promise.withResolvers<void>();
      if (leave) await page.addInitScript(() => {
        const send = window.fetch.bind(window);
        window.fetch = (input, init) => {
          const url = new URL(input instanceof Request ? input.url : String(input), location.href);
          if (url.pathname.startsWith("/assets/AccountView-") && init?.signal) {
            init.signal.addEventListener("abort", () => {
              document.documentElement.dataset.assetReadCancelled = "true";
            }, { once: true });
          }
          return send(input, init);
        };
      });
      await page.route("**/assets/AccountView-*.js", async route => {
        const type = route.request().resourceType();
        attempts.push(type);
        if (attempts.length === 1) {
          return route.fulfill({ status: 503, contentType: "application/javascript", body: "" });
        }
        if (leave && type === "fetch") {
          await release.promise;
          return route.continue().catch(() => {});
        }
        await route.continue();
      });
      await gotoDashboardDocument(page, "/");
      await expect(page.getByTestId("home-app").first()).toBeVisible();
      const shell = await page.locator("main").elementHandle();
      page.on("request", (request) => {
        if (request.isNavigationRequest()) documents.push(routePath(request.url()));
        if (request.method() !== "GET") writes.push(request.method());
      });
      try {
        await page.locator('a[href="/account"]').first().evaluate((a: HTMLAnchorElement) => a.click());
        if (leave) {
          const busy = page.getByRole("alert").getByRole("button", { name: "Reload", exact: true });
          await expect(busy).toHaveAttribute("aria-busy", "true");
          expect(attempts).toEqual(["script", "fetch"]);
          await homeLink(page).click();
          await expect(page.getByTestId("home-app").first()).toBeVisible();
          await expect(page.locator("html")).toHaveAttribute("data-asset-read-cancelled", "true");
          expect(await page.evaluate(() => sessionStorage.getItem("takosumi.dashboard.stale-asset-reload@v1"))).toBeNull();
          release.resolve();
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          await expect(page).toHaveURL(/\/$/u);
          expect(await shell!.evaluate(node => node.isConnected)).toBe(true);
          expect(documents).toEqual([]);
        } else {
          await expect(page.getByRole("heading", { name: "Account", exact: true })).toBeVisible();
          await expect(page).toHaveURL(/\/account$/u);
          expect(documents).toEqual(["/account"]);
          expect(attempts.filter(value => value === "fetch").length).toBeLessThanOrEqual(1);
        }
        expect(writes).toEqual([]);
      } finally {
        release.resolve();
      }
    });
  }

  test("offline recovery stays above the navigation bar and returns focus to the destination in landscape", async ({ page }) => {
    test.skip(mode !== "portable", "uses the local phone layout");
    await page.setViewportSize({ width: 640, height: 320 });
    await page.addInitScript(() => {
      localStorage.setItem("tg_lang", "ja");
      document.addEventListener("DOMContentLoaded", () => document.documentElement.style.fontSize = "200%");
    });
    await gotoDashboardDocument(page, "/");
    await expect(page.getByTestId("home-app").first()).toBeVisible();
    const retry = page.getByRole("button", { name: "もう一度表示", exact: true });
    const position = () => retry.evaluate(button => {
      const rect = button.getBoundingClientRect();
      const header = document.querySelector(".topbar")!.getBoundingClientRect();
      const tabs = document.querySelector(".mobile-tabs")!.getBoundingClientRect();
      return {
        visible: rect.height >= 44 && rect.top >= header.bottom && rect.bottom <= tabs.top &&
          button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)),
        top: rect.top,
      };
    });
    await setRecoveryNetwork(page, true);
    let offlineTop: number;
    try {
      await page.locator('.mobile-tabs a[href="/account"]').click();
      await expect(page.getByRole("heading", { name: "オフラインです" })).toBeVisible();
      await expect(retry).toBeDisabled();
      const offline = await position();
      expect(offline.visible).toBe(true);
      offlineTop = offline.top;
    } finally {
      await setRecoveryNetwork(page, false);
    }
    await expect(page.getByRole("heading", { name: "オンラインです" })).toBeVisible();
    await expect(retry).toBeEnabled();
    const online = await position();
    expect(online.visible).toBe(true);
    expect(Math.abs(online.top - offlineTop)).toBeLessThan(1);
    await retry.click();
    // The pending shell may briefly have the destination's title too.
    await expect(page.locator('select[name="language"]')).toBeVisible();
    const heading = page.getByRole("heading", { name: "アカウント", exact: true });
    await expect(heading).toBeVisible();
    await expect(page.getByRole("main")).toBeFocused();
    expect(await heading.evaluate(title => title.getBoundingClientRect().top >=
      document.querySelector(".topbar")!.getBoundingClientRect().bottom)).toBe(true);
  });

  test("an unvisited offline screen can be retried in place without requesting broken assets", async ({ page, context }) => {
    test.skip(mode !== "portable", "offline navigation uses the local fixture");
    const errors = pageErrors(page);
    await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
    await gotoDashboardDocument(page, "/");
    await expect(page.getByTestId("home-app").first()).toBeVisible();
    const shell = await page.locator("main").elementHandle();
    const documents: string[] = [];
    const scripts: string[] = [];
    const writes: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (request.isNavigationRequest()) documents.push(path);
      if (/^\/assets\/(?:AccountView|en|ja)-.*\.js$/u.test(path)) scripts.push(path);
      if (path.startsWith("/api/") && request.method() !== "GET") writes.push(path);
    });
    await context.setOffline(true);
    try {
      await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
      await page.locator('a[href="/account"]').first().evaluate((a: HTMLAnchorElement) => a.click());
      const card = page.getByRole("alert").filter({ hasText: /offline/u });
      await expect(card).toBeVisible();
      await expect(homeLink(page)).toBeVisible();
      await expect(card.getByRole("button", { name: "Try again" })).toBeDisabled();
      await expect(card.getByRole("button", { name: "Reload" })).toHaveCount(0);
      expect(scripts).toEqual([]);
      expect(documents).toEqual([]);
      expect(await page.evaluate(() => sessionStorage.getItem("takosumi.dashboard.stale-asset-reload@v1"))).toBeNull();
    } finally {
      await setRecoveryNetwork(page, false);
    }
    const retry = page.getByRole("button", { name: "Try again", exact: true });
    await expect(retry).toBeEnabled();
    await retry.click();
    await expect(page.getByRole("heading", { name: "Account", exact: true })).toBeVisible();
    expect(await shell!.evaluate(node => node.isConnected)).toBe(true);
    expect(scripts.some(path => path.startsWith("/assets/AccountView-"))).toBe(true);
    expect(documents).toEqual([]);
    expect(writes).toEqual([]);
    await assertNoPageErrors(errors);
  });

  test("an offline route chunk preserves the dashboard until an online reload", async ({
    page,
    context,
  }) => {
    test.skip(mode !== "portable", "route chunk interruptions are portable-only");
    const errors = pageErrors(page);
    await gotoDashboardDocument(page, "/");
    await expect(
      page.getByTestId("home-app").filter({ hasText: expectations.appName }).first(),
    ).toBeVisible();

    const documentRequests: string[] = [];
    // Keep the route's stylesheet available, so the boundary receives the
    // JavaScript import failure instead of a Vite CSS-preload error.
    await page.route("**/assets/*.css", async (route) =>
      route.fulfill({ response: await route.fetch() }),
    );
    page.on("request", (request) => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        documentRequests.push(routePath(request.url()));
      }
    });
    // Lose connectivity after the import has started, distinct from a visit
    // which already knows the browser is offline and avoids the request.
    let interrupted = false;
    await page.route("**/assets/AccountView-*.js", async route => {
      if (interrupted) return route.continue();
      interrupted = true;
      await context.setOffline(true);
      await route.abort();
    });
    const failedChunk = page.waitForEvent("requestfailed", (request) =>
      /^\/assets\/AccountView-.*\.js$/u.test(routePath(request.url())),
    );
    const accountLink = page.locator('a[href="/account"]').first();
    await accountLink.evaluate((link: HTMLAnchorElement) => link.click());
    await failedChunk;
    expect(await page.evaluate(() => navigator.onLine)).toBe(false);

    const card = page.getByRole("alert").filter({
      has: page.getByRole("heading", {
        name: /This page couldn't be shown|この画面を表示できませんでした/u,
      }),
    });
    await expect(card).toBeVisible();
    await expect(homeLink(page)).toBeVisible();
    expect(await page.evaluate(() =>
      sessionStorage.getItem("takosumi.dashboard.stale-asset-reload@v1"),
    )).toBeNull();
    expect(documentRequests).toEqual([]);

    await setRecoveryNetwork(page, false);
    await card.getByRole("button", { name: /^(Reload|再読み込み)$/u }).click();
    await expect(page.getByRole("heading", { name: /^(Account|アカウント)$/u })).toBeVisible();
    expect(documentRequests).toEqual(["/account"]);
    await assertNoPageErrors(errors);
  });

  test("a failed app-access read is visible and does not use a Workspace error state", async ({
    page,
  }) => {
    test.skip(mode !== "portable", "synthetic list failures are portable-only");
    const errors = pageErrors(page);
    let failedListReads = 0;
    await page.route(
      (url) => url.pathname === "/api/v1/apps",
      (route) => {
        failedListReads += 1;
        return route.fulfill({ status: 503, json: { error: "synthetic_list" } });
      },
    );
    await gotoDashboardDocument(page, "/");
    await expect.poll(() => failedListReads).toBeGreaterThanOrEqual(1);
    await expect(page.getByRole("button", { name: /再試行|Retry/u })).toBeVisible();
    await expect(page.locator("body")).not.toContainText(/workspace switcher|スペース切り替え/iu);
    await assertNoPageErrors(errors);
  });

  test("app notifications and the menu count work without any Workspace listing", async ({ page }) => {
    test.skip(mode !== "portable", "synthetic app notification fixture only");
    const errors = pageErrors(page);
    const traffic = monitorDashboardTraffic(page, mode);
    const legacyReads: string[] = [];
    await page.route("**/api/v1/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/v1/dashboard/bootstrap" &&
          url.searchParams.get("includeWorkspaces") === "false") {
        const response = await route.fetch();
        const { session } = await response.json();
        return route.fulfill({ response, json: {
          session,
          ...(url.searchParams.get("includeNotifications") === "true" ? {
            notifications: [{ workspaceHandle: "internal-partition", event: {
              id: "event_app_failure", workspaceId: "internal-partition",
              action: "run.failed", targetType: "run", targetId: "run_app_failure",
              metadata: { capsuleId: "app_shared", capsuleName: "Shared Office" },
              createdAt: "2026-11-04T00:00:00Z",
            } }],
          } : {}),
        } });
      }
      if (url.pathname.startsWith("/api/v1/workspaces") ||
          url.pathname === "/api/v1/dashboard/bootstrap") {
        legacyReads.push(url.pathname + url.search);
        return route.fulfill({ status: 503, json: { error: "workspace_listing_unavailable" } });
      }
      return route.continue();
    });
    await gotoDashboardDocument(page, "/notifications");
    await expect(page.locator(".wc-notif-list")).toContainText("Shared Office");
    await expect(page.locator(".wc-notif-list a")).toHaveAttribute("href", "/runs/run_app_failure");
    await page.locator("button.topbar-user").click();
    await expect(page.locator('.user-menu-item[href="/notifications"] .user-menu-count')).toHaveText("1");
    await expect(page.locator("body")).not.toContainText("internal-partition");
    expect(legacyReads).toEqual([]);
    await assertNoPageErrors(errors);
    traffic.assertNoFailures();
  });

  test("legacy notifications keep the selected Workspace and menu count", async ({ page }) => {
    test.skip(mode !== "portable", "synthetic legacy notification fixture only");
    const errors = pageErrors(page);
    const selectedReads: string[] = [];
    await page.addInitScript(() => localStorage.setItem("takosumi.currentWorkspaceId", "ws_beta"));
    const entries = ["ws_alpha", "ws_beta"].map((workspaceId) => ({
      workspaceHandle: workspaceId,
      event: {
        id: `event_${workspaceId}`, workspaceId,
        action: "run.failed", targetType: "run", targetId: `run_${workspaceId}`,
        metadata: { capsuleId: `app_${workspaceId}`, capsuleName: workspaceId },
        createdAt: "2026-11-04T00:00:00Z",
      },
    }));
    await page.route("**/api/v1/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/v1/apps") {
        return route.fulfill({ status: 404, json: { error: "not_found" } });
      }
      if (url.pathname === "/api/v1/dashboard/bootstrap" &&
          url.searchParams.get("includeNotifications") === "true") {
        selectedReads.push(url.searchParams.get("workspaceId") ?? "");
        return route.fulfill({ json: { notifications: entries } });
      }
      if (url.pathname === "/api/v1/workspaces/ws_beta/activity") {
        return route.fulfill({ json: { events: [entries[1]!.event] } });
      }
      return route.continue();
    });
    await gotoDashboardDocument(page, "/notifications");
    await expect(page.locator(".wc-notif-list li")).toHaveCount(2);
    await expect(page.locator(".wc-notif-summary")).toContainText("1");
    await page.locator("button.topbar-user").click();
    await expect(page.locator('.user-menu-item[href="/notifications"] .user-menu-count')).toHaveText("1");
    expect(selectedReads).toContain("ws_beta");
    await assertNoPageErrors(errors);
  });

  test("notifications retry a failed app capability read without leaving the page", async ({ page }) => {
    test.skip(mode !== "portable", "synthetic capability failure fixture only");
    const errors = pageErrors(page);
    let reads = 0;
    await page.route("**/api/v1/apps**", async (route) => {
      if (++reads === 1) return route.fulfill({ status: 503, json: { error: "capability_unavailable" } });
      return route.continue();
    });
    await gotoDashboardDocument(page, "/notifications");
    await expect(page.getByRole("button", { name: /再試行|Retry/u })).toBeVisible();
    await page.getByRole("button", { name: /再試行|Retry/u }).click();
    await expect(page).toHaveURL(/\/notifications$/u);
    await expect(page.locator(".sidebar-nav").getByRole("link", { name: /^(Home|ホーム)$/u })).toBeVisible();
    await expect(page.getByRole("main").getByRole("heading", { name: /^(No notifications yet|まだ通知はありません)$/u })).toBeVisible();
    await assertNoPageErrors(errors);
  });

  test("notifications and the launcher say the next step and state in words", async ({
    page,
  }) => {
    test.skip(mode !== "portable", "synthetic launcher rows are portable-only");
    const errors = pageErrors(page);
    // The run history and activity screens left the UI; their old URLs land
    // on ホーム.
    await page.goto("/activity", { waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(/\/$/u);

    // The canonical empty state is concise; shell navigation remains the way
    // back to Home, without a duplicate page-level Home action.
    await gotoDashboardDocument(page, "/notifications");
    const main = page.getByRole("main");
    await expect(main.locator(".tg-empty")).toBeVisible();
    await expect(main.getByRole("heading", { name: /^(No notifications yet|まだ通知はありません)$/u })).toBeVisible();
    await expect(main.locator(".tg-empty-action")).toHaveCount(0);
    await expect(main.getByRole("link", { name: /^(Back to Home|ホームへ)$/u })).toHaveCount(0);
    const homeLink = page.locator(".sidebar-nav").getByRole("link", { name: /^(Home|ホーム)$/u });
    await expect(homeLink).toBeVisible();

    await homeLink.click();
    await expect(page).toHaveURL(/\/$/u);
    // The app list is the Home authority; verify both owned and shared cards.
    const home = page.getByTestId("home-apps");
    await expect(home.getByTestId("home-app").filter({ hasText: expectations.appName }).first()).toBeVisible();
    await expect(home.getByTestId("home-app").filter({ hasText: "Beta Office" }).first()).toBeVisible();
    await expect(home).not.toContainText(/workspace|space|スペース|ワークスペース/iu);
    await assertNoPageErrors(errors);
  });

  test("fails closed on an unexpected same-origin API 404", async ({
    page,
  }) => {
    test.skip(
      mode !== "portable",
      "the intentional 404 exists only in the fixture server",
    );
    const traffic = monitorDashboardTraffic(page, mode);
    await page.goto("/", { waitUntil: "domcontentloaded" });
    traffic.assertNoFailures();

    const status = await page.evaluate(async () => {
      const response = await fetch("/api/v1/__e2e/unexpected-404");
      return response.status;
    });
    expect(status).toBe(404);
    await expect.poll(() => traffic.failures.length).toBe(1);
    expect(() => traffic.assertNoFailures()).toThrow(/404/u);
  });
});

test.describe("Takosumi public-live browser profile", () => {
  test.skip(mode !== "public-live", "public-live profile only");

  test("probes public identity, signed-out routes, and zero mutations", async ({
    page,
  }) => {
    const errors = pageErrors(page);
    const traffic = monitorDashboardTraffic(page, mode);
    const mutations: string[] = [];
    const bootstrapResponses: {
      readonly status: number;
      readonly url: string;
      readonly contentType: string | undefined;
      readonly workerVersion: string | undefined;
    }[] = [];
    const bootstrapRouteFailures: PublicLiveBootstrapResponseFailure[] = [];
    const bootstrapVerifiedUrls: string[] = [];
    await page.route("**/*", async (route) => {
      const request = route.request();
      if (
        shouldRecordControlPlaneMutation(
          mode,
          mutationOrigin,
          request.url(),
          request.method(),
        )
      ) {
        const requestUrl = new URL(request.url());
        mutations.push(
          `${request.method()} ${requestUrl.pathname}${requestUrl.search}`,
        );
        await route.abort("blockedbyclient");
        return;
      }
      if (
        await handlePublicLiveBootstrapRoute(
          route,
          new URL(mutationOrigin).origin,
          expectedWorkerVersionId!,
          bootstrapRouteFailures,
          bootstrapVerifiedUrls,
        )
      ) {
        return;
      }
      await route.continue();
    });
    page.on("response", (response) => {
      const responseUrl = new URL(response.url());
      if (
        responseUrl.origin !== new URL(mutationOrigin).origin ||
        responseUrl.pathname !== "/api/v1/dashboard/bootstrap"
      ) {
        return;
      }
      if (response.request().method() !== "GET") {
        bootstrapRouteFailures.push("method");
      }
      const headers = response.headers();
      bootstrapResponses.push({
        status: response.status(),
        url: response.url(),
        contentType: headers["content-type"],
        workerVersion: headers["x-takosumi-version-id"],
      });
    });
    await gotoPublicDocument(page, "/");
    const origin = new URL(page.url()).origin;

    const discovery = await fetchLiveEndpoint(
      page,
      traffic,
      "/.well-known/openid-configuration",
      200,
    );
    const discoveryBody = discovery.body as {
      readonly issuer?: unknown;
      readonly jwks_uri?: unknown;
    };
    expect(discoveryBody.issuer).toBe(origin);
    expect(discoveryBody.jwks_uri).toBe(`${origin}/oauth/jwks`);

    const jwks = await fetchLiveEndpoint(page, traffic, "/oauth/jwks", 200);
    const jwksBody = jwks.body as { readonly keys?: unknown };
    expect(Array.isArray(jwksBody.keys)).toBe(true);
    expect((jwksBody.keys as readonly unknown[]).length).toBeGreaterThan(0);

    const unauthenticated = await fetchLiveEndpoint(
      page,
      traffic,
      "/api/v1/dashboard/bootstrap?includeWorkspaces=false",
      401,
    );
    expect(unauthenticated.body).toMatchObject({ error: "invalid_token" });

    for (const path of [
      "/settings",
      "/workloads",
      "/advanced/workspace",
      "/new",
    ]) {
      await gotoPublicDocument(page, path);
    }

    const installPath =
      "/install?git=https%3A%2F%2Fgithub.com%2Fexample%2Fservice.git" +
      "&ref=0123456789abcdef0123456789abcdef01234567&path=deploy%2Fopentofu";
    const installReturnPath = installPath.replace(/^\/install/u, "/new");
    await gotoPublicDocument(page, installPath, installReturnPath);
    expect(new URL(page.url()).searchParams.get("return")).toBe(
      installReturnPath,
    );

    // SignInPanel discovery starts after mount. Keep a short, bounded quiet
    // window so late same-origin responses cannot arrive after the assertions.
    await page.waitForTimeout(500);
    expect(bootstrapResponses.length).toBeGreaterThan(0);
    for (const response of bootstrapResponses) {
      expect(response.status).toBe(401);
      expect(response.contentType).toMatch(/^application\/json(?:;|$)/u);
      expect(response.workerVersion?.trim()).toBe(expectedWorkerVersionId);
    }
    expect(bootstrapRouteFailures).toEqual([]);
    expect([...bootstrapVerifiedUrls].sort()).toEqual(
      bootstrapResponses.map((response) => response.url).sort(),
    );
    expect(
      mutations,
      "public-live browser discovery and navigation must issue zero mutations",
    ).toEqual([]);
    await assertNoPageErrors(errors);
    traffic.assertNoFailures();
    expect(expectedWorkerVersionId).toMatch(
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u,
    );
  });
});

test.describe("public-live bootstrap response local regression", () => {
  test.skip(
    mode !== "public-live" ||
      process.env.TAKOSUMI_E2E_LOCAL_BOOTSTRAP_FIXTURE !== "1",
    "focused local bootstrap fixture only",
  );

  test("buffers the actual bootstrap query through sign-in navigation and rejects mismatches", async ({
    page,
  }) => {
    const expectedVersion = "00000000-0000-4000-8000-000000000001";
    const bootstrapPath =
      "/api/v1/dashboard/bootstrap?includeWorkspaces=true&workspaceLimit=50";
    type FixtureMode = "valid" | "wrong-status" | "wrong-body" | "wrong-version";
    let fixtureMode: FixtureMode = "valid";
    let bootstrapRequests = 0;
    let signInRequests = 0;
    const responseEvents: string[] = [];
    const server = createServer((request, response) => {
      if (request.method === "GET" && request.url === bootstrapPath) {
        bootstrapRequests += 1;
        const requestId = bootstrapRequests;
        responseEvents.push(`bootstrap-${requestId}-headers`);
        const status = fixtureMode === "wrong-status" ? 200 : 401;
        const version =
          fixtureMode === "wrong-version"
            ? "00000000-0000-4000-8000-000000000002"
            : expectedVersion;
        const body =
          fixtureMode === "wrong-body"
            ? '{"error":"expired_token"}'
            : '{"error":"invalid_token"}';
        response.writeHead(status, {
          "cache-control": "no-store",
          "content-type": "application/json; charset=utf-8",
          "x-takosumi-version-id": version,
        });
        response.flushHeaders();
        setTimeout(
          () =>
            response.end(body, () =>
              responseEvents.push(`bootstrap-${requestId}-body-complete`),
            ),
          200,
        );
        return;
      }

      if (
        request.method === "GET" &&
        (request.url === "/" || request.url === "/sign-in")
      ) {
        if (request.url === "/sign-in") {
          signInRequests += 1;
          responseEvents.push("sign-in");
        }
        response.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
        });
        response.end("<!doctype html><title>Local sign-in fixture</title>");
        return;
      }

      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("not found");
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address() as AddressInfo;
    const origin = `http://127.0.0.1:${address.port}`;
    const bootstrapUrl = `${origin}${bootstrapPath}`;
    const bootstrapRouteFailures: PublicLiveBootstrapResponseFailure[] = [];
    const bootstrapVerifiedUrls: string[] = [];
    const bootstrapResponseUrls: string[] = [];
    let raceArmed = true;
    let raceObservation:
      | {
          readonly status: number;
          readonly contentType: string | undefined;
          readonly cacheControl: string | undefined;
          readonly workerVersion: string | undefined;
        }
      | undefined;
    let signInNavigation: Promise<Awaited<ReturnType<Page["goto"]>>> | undefined;

    await page.route("**/*", async (route) => {
      if (
        await handlePublicLiveBootstrapRoute(
          route,
          origin,
          expectedVersion,
          bootstrapRouteFailures,
          bootstrapVerifiedUrls,
        )
      ) {
        return;
      }
      await route.continue();
    });
    page.on("response", (response) => {
      if (response.url() !== bootstrapUrl) return;
      bootstrapResponseUrls.push(response.url());
      if (!raceArmed) return;
      raceArmed = false;
      const headers = response.headers();
      raceObservation = {
        status: response.status(),
        contentType: headers["content-type"],
        cacheControl: headers["cache-control"],
        workerVersion: headers["x-takosumi-version-id"],
      };
      signInNavigation = page.goto(`${origin}/sign-in`, {
        waitUntil: "domcontentloaded",
      });
    });

    try {
      await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
      await page.evaluate((url) => void fetch(url).catch(() => undefined), bootstrapUrl);
      await expect.poll(() => raceObservation !== undefined).toBe(true);
      await expect.poll(() => signInNavigation !== undefined).toBe(true);
      const signInResponse = await signInNavigation!;
      expect(signInResponse?.status()).toBe(200);
      expect(raceObservation).toMatchObject({
        status: 401,
        contentType: "application/json; charset=utf-8",
        cacheControl: "no-store",
        workerVersion: expectedVersion,
      });
      expect(signInRequests).toBe(1);
      expect(bootstrapRequests).toBe(1);
      const bodyCompleteIndex = responseEvents.indexOf(
        "bootstrap-1-body-complete",
      );
      const signInIndex = responseEvents.indexOf("sign-in");
      expect(bodyCompleteIndex).toBeGreaterThanOrEqual(0);
      expect(signInIndex).toBeGreaterThanOrEqual(0);
      expect(bodyCompleteIndex).toBeLessThan(signInIndex);
      expect(bootstrapRouteFailures).toEqual([]);

      const forwarded = await page.evaluate(async (url) => {
        const response = await fetch(url, { cache: "no-store" });
        return {
          status: response.status,
          contentType: response.headers.get("content-type"),
          cacheControl: response.headers.get("cache-control"),
          workerVersion: response.headers.get("x-takosumi-version-id"),
          body: await response.text(),
        };
      }, bootstrapUrl);
      expect(forwarded).toMatchObject({
        status: 401,
        contentType: "application/json; charset=utf-8",
        cacheControl: "no-store",
        workerVersion: expectedVersion,
        body: '{"error":"invalid_token"}',
      });
      expect(bootstrapRequests).toBe(2);
      expect(bootstrapRouteFailures).toEqual([]);
      expect([...bootstrapVerifiedUrls].sort()).toEqual(
        [...bootstrapResponseUrls].sort(),
      );

      for (const [mode, expectedFailure] of [
        ["wrong-status", "status"],
        ["wrong-body", "body"],
        ["wrong-version", "worker_version"],
      ] as const) {
        fixtureMode = mode;
        const previousRequestCount = bootstrapRequests;
        const browserFetch = await page.evaluate(async (url) => {
          try {
            await fetch(url, { cache: "no-store" });
            return "response";
          } catch {
            return "rejected";
          }
        }, bootstrapUrl);
        expect(browserFetch).toBe("rejected");
        expect(bootstrapRequests).toBe(previousRequestCount + 1);
        expect(bootstrapRouteFailures.at(-1)).toBe(expectedFailure);
      }
    } finally {
      await page.unrouteAll({ behavior: "wait" });
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });
});

registerAppPageCases(mode);
registerInterfaceLinksCases(mode);
registerInstalledAppsCases(mode);
registerInstallDetailCases(mode, (page, needsProvider) => stubProviderDestinationFixture(
  page,
  [],
  needsProvider ? [{ source: "registry.opentofu.org/cloudflare/cloudflare", moduleLocalName: "cloudflare", credentialRequired: true }] : [],
  { resources: [{ type: "cloudflare_workers_script", count: 1, allowed: true }, { type: "cloudflare_d1_database", count: 2, allowed: true }] },
));
registerInstallReopenCases(mode, (page) => stubProviderDestinationFixture(
  page,
  [{
    id: "pc_account_42",
    providerSource: "registry.opentofu.org/cloudflare/cloudflare",
    status: "verified",
    scope: "workspace",
    workspaceId: "ws_alpha",
    displayName: "Takosumi account · account-42",
  }],
  [{
    source: "registry.opentofu.org/cloudflare/cloudflare",
    moduleLocalName: "cloudflare",
    credentialRequired: true,
  }],
  {
    resources: [{ type: "cloudflare_workers_script", count: 1, allowed: true }],
    variables: [
      { name: "domain", type: "string", required: false, sensitive: false, label: { en: "Domain", ja: "ドメイン" } },
      { name: "api_token", type: "string", required: true, sensitive: true, label: { en: "API token", ja: "APIトークン" } },
    ],
  },
));
