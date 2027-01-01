import { stagingInstallReleases } from "../../../deploy/platform/reviewed-store-installations.ts";
import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import type { Capsule, GitInstallPlanResponse } from "takosumi-contract";
import { createTakosumiWellKnownDocument } from "../../../contract/capabilities.ts";
import { canonicalProviderSource } from "../../../contract/provider-env-rules.ts";
import { REFERENCE_CREDENTIAL_RECIPES } from "../../../providers/credential-recipes.generated.ts";
import {
  createInstallAttemptFixture,
  PORTABLE_CUSTOMER_EXECUTION,
  fixtureAttemptName,
  PORTABLE_CAPSULES,
  PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS,
  PORTABLE_UI_SURFACES,
  type InstallAttemptFixture,
  type InstallAttemptFixtureOptions,
} from "./fixture-data.ts";
import { observeInstallMutationDispatches } from "./traffic-monitor.ts";

type BaseFixture = { readonly mutations: string[] };
type CostFixture = "not_applicable" | "disabled_with_host_data" | "previous_run" | "rated_zero" | "estimated" | "unrated" | "unavailable";
const capId = "cap_provider_destination_e2e";
const sourceId = "src_provider_destination_e2e";
const planId = "run_provider_plan_e2e";
const applyId = "run_provider_apply_e2e";
const compatibilityReportId = "report_inline_fixture";
const now = "2026-10-27T01:00:00.000Z";
const sourceCommit = "0123456789abcdef0123456789abcdef01234567";
const cloudflare = "registry.opentofu.org/cloudflare/cloudflare";
const sourceUrl = `/new?git=https%3A%2F%2Fgithub.com%2Fexample%2Fcloudflare-service.git&ref=${sourceCommit}&path=.&name=cloudflare-service`;
const domainField = /^Domain(?:\s*\*)?$/;
const applyMutation = `POST /api/v1/runs/${planId}/apply`;
const attemptPost = "POST /api/v1/install-plans";
const cancelUninstallPath = `/api/v1/capsules/${capId}/cancel-uninstall-reservation`;

const runnerPreferencePath = (url: URL) => url.pathname === "/api/v1/install-plans/runner-preference" ||
  /^\/api\/v1\/workspaces\/[^/]+\/install-plans\/runner-preference$/u.test(url.pathname);

/** Top-level Web with the personal billing connection advertised. */
async function useWebBilling(page: Page) {
  await page.route(url => url.pathname === "/.well-known/takosumi", route => route.fulfill({
    json: createTakosumiWellKnownDocument({
      origin: new URL(route.request().url()).origin,
      extensions: ["takosumi.standalone-account.v1", "takosumi.web-billing.v1"],
      endpoints: { "takosumi.standalone-account.v1": "https://billing.example.test" },
    }, true),
  }));
}

/** Settings reads do not enumerate open attempts or handle preference writes. */
async function routeRunnerPreferenceRead(page: Page, handle: (route: Route) => Promise<void> | void) {
  await page.route(runnerPreferencePath,
    route => route.request().method() === "GET" ? handle(route) : route.fallback());
}

async function routeRunnerPreferenceWrite(page: Page, handle: (route: Route) => Promise<void> | void) {
  await page.route(runnerPreferencePath,
    route => route.request().method() === "PUT" ? handle(route) : route.fallback());
}

/**
 * One app behind the install-plan coordinator: the attempt routes come from
 * the shared fixture coordinator, the Run, Capsule and app-page reads from
 * this fixture's state.
 */
async function detailFixture(
  page: Page,
  base: (page: Page, provider: boolean) => Promise<BaseFixture>,
  provider = false,
  oauth = false,
  cost: CostFixture = "not_applicable",
  attemptOptions: Partial<InstallAttemptFixtureOptions> = {},
) {
  await page.addInitScript(() => localStorage.setItem("tg_lang", "en"));
  await base(page, provider);
  const mutations: string[] = [];
  let applied = false;
  let applyStatus = "running";
  let capsuleStatus = "pending";
  let connected = false;
  let retryCount = 0;
  let retryFailed = false;
  let screensUnreadable = false;
  let removalAnswerLost = false;
  let cancellationAnswerLost = false;
  let uninstallRecord: Capsule["uninstall"];
  const connection ={ ...PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS[1], ...(oauth ? { credentialRecipe: { id: "cloudflare", authMode: "oauth", secretPartition: "provider-credentials" } } : {}), scope: "personal", ownerAccountId: "sub_portable_e2e", workspaceId: undefined, id: "conn_inline_fixture", displayName: "My Cloudflare" };
  const attempts: InstallAttemptFixture = createInstallAttemptFixture({
    capsuleId: capId,
    planRunId: planId,
    resources: [
      { type: "cloudflare_workers_script", allowed: true },
      { type: "cloudflare_d1_database", count: 2, allowed: true },
    ],
    requirements: provider ? [{ provider: cloudflare, moduleLocalName: "cloudflare" }] : [],
    connections: () => connected ? [{ ...connection, status: "verified" }] : [],
    variables: [
      { name: "domain", type: "string", required: false, sensitive: false, label: { ja: "ドメイン", en: "Domain" }, defaultValue: "default.example.com" },
      { name: "custom_domain", type: "string", required: false, sensitive: false, label: { en: "Custom domain", ja: "カスタムドメイン" } },
      { name: "service_name", type: "string", required: false, sensitive: false, label: { en: "Service name", ja: "サービス名" }, derivedDefault: "capsule_name" },
    ],
    ...(!attemptOptions.runnerProfileIds ? PORTABLE_CUSTOMER_EXECUTION : {}),
    ...attemptOptions,
  });
  const planResources = attemptOptions.resources?.length === 0 ? [] : [
    { address: "cloudflare_workers_script.app", type: "cloudflare_workers_script", actions: ["create"] },
    { address: "cloudflare_d1_database.data", type: "cloudflare_d1_database", actions: ["create"] },
  ];
  const plan = () => ({
    id: retryCount ? `run_retry_fixture_${retryCount}` : attempts.latest()?.planRunId ?? planId,
    workspaceId: "ws_alpha", capsuleId: capId, type: "plan",
    baseStateGeneration: retryCount && capsuleStatus !== "pending" ? 1 : 0,
    sourceSnapshotId: "snap_inline", compatibilityReportId,
    status: retryCount && retryFailed ? "failed" : "succeeded",
    summary: { add: planResources.length, change: 0, destroy: 0 }, planResources, policyStatus: "pass",
    createdBy: "portable-e2e", createdAt: retryCount ? new Date(Date.parse(now) + 120000 + retryCount * 1000).toISOString() : now,
  });
  const apply = () => ({ ...plan(), id: applyId, planRunId: planId, baseStateGeneration: undefined, type: "apply", status: applyStatus, errorCode: applyStatus === "failed" ? "runner_apply_failed" : undefined, createdAt: "2026-10-27T01:01:00.000Z" });
  const capsule = () => ({ id: capId, workspaceId: "ws_alpha", sourceId, name: "cloudflare-service", slug: "cloudflare-service", installConfigId: "cfg-default-opentofu-capsule", environment: "production", status: capsuleStatus, currentStateGeneration: capsuleStatus === "pending" ? 0 : 1, currentStateVersionId: capsuleStatus === "pending" ? undefined : "sv_inline", compatibilityReportId, uninstall: uninstallRecord, createdAt: now, updatedAt: now });
  // The control plane's view of the app (`GET /capsules/:id/app`), derived
  // from the same fixture state the Capsule read reports.
  const appView = () => {
    const base = {
      kind: "takosumi.capsule-app@v1", capsuleId: capId, workspaceId: "ws_alpha", projectId: "prj_alpha",
      name: "cloudflare-service", environment: "production", status: capsuleStatus,
      applied: capsuleStatus !== "pending" && capsuleStatus !== "destroyed", problems: [] as Record<string, unknown>[],
      screens: [] as Record<string, unknown>[],
      links: { uses: [], usedBy: [] },
      version: {
        repository: { url: "https://github.com/example/cloudflare-service.git", defaultRef: sourceCommit },
        ...(capsuleStatus !== "pending" && capsuleStatus !== "destroyed"
          ? { current: { sourceSnapshotId: "snap_inline", ref: sourceCommit, path: ".", commit: sourceCommit } }
          : {}),
        updateAvailable: false, stale: false, autoUpdate: false,
      },
      progress: { revisionPreparing: false } as Record<string, unknown>,
      uninstall: { mode: "scheduled", graceDays: 7, impact: { usedBy: [] } } as Record<string, unknown>,
      observedAt: now,
    };
    const failedApply = { code: "run_failed", severity: "error", runId: applyId, runType: "apply", errorCode: "runner_apply_failed" };
    switch (capsuleStatus) {
      case "pending":
        if (applied && applyStatus === "running") {
          return { ...base, state: "installing", primaryAction: "none", progress: { revisionPreparing: false, run: { id: applyId, type: "apply", status: "running", createdAt: apply().createdAt } }, uninstall: { mode: "discard" } };
        }
        if (applied && applyStatus === "failed") {
          return { ...base, state: "needs_attention", primaryAction: "retry", problems: [failedApply], uninstall: { mode: "discard" } };
        }
        return { ...base, state: "installing", primaryAction: "review", progress: { revisionPreparing: false, review: { runId: plan().id, runType: "plan" } }, uninstall: { mode: "discard" } };
      case "active":
        return screensUnreadable
          ? { ...base, state: "installed", primaryAction: "open", incomplete: ["screens"] }
          : { ...base, state: "installed", primaryAction: "open", screens: [{ interfaceId: "if_inline", name: "app.launcher", title: "Cloudflare Service", url: "https://apps.example.test/inline-app" }] };
      case "error":
        return { ...base, state: "needs_attention", primaryAction: "retry", problems: applyStatus === "failed" ? [failedApply] : [{ code: "capsule_error", severity: "error" }] };
      case "uninstalled":
        return {
          ...base, state: "uninstall_scheduled", primaryAction: "cancel_uninstall",
          problems: [{ code: "uninstall_scheduled", severity: "warning" }],
          uninstall: { mode: "scheduled", graceDays: 7, scheduled: { id: uninstallRecord?.id, phase: "scheduled", requestedAt: now, deleteAfter: "2026-11-03T01:00:00Z", cancellable: true, blocked: false } },
        };
      case "disabled":
        return { ...base, state: "stopped", primaryAction: "none", uninstall: { mode: "none" } };
      default:
        return { ...base, state: "uninstalled", primaryAction: "reinstall", uninstall: { mode: "none" } };
    }
  };
  if (oauth) await page.context().route("**/api/v1/connections/oauth/cloudflare/callback**", async (route) => {
    const url = new URL(route.request().url());
    connected = !url.searchParams.has("error");
    const flow = "sha256:" + Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify("opaque-fixture-state")))).toString("hex");
    const result = { kind: "connection-oauth", error: !connected, connectionId: connection.id, connectionStatus: "verified" };
    return route.fulfill({ contentType: "text/html", body: `<h1>Connection callback</h1><script>new BroadcastChannel(${JSON.stringify("takosumi.oauth." + flow)}).postMessage(${JSON.stringify(result)})</script>` });
  });
  const handleDetailRequest = async (route: Route) => {
    const request = route.request(); const url = new URL(request.url()); const path = url.pathname;
    if (request.method() !== "GET") mutations.push(`${request.method()} ${path}`);
    const attempt = attempts.handle({
      method: request.method(),
      path,
      search: url.search,
      body: request.postData() ? request.postDataJSON() : undefined,
      idempotencyKey: request.headers()["idempotency-key"],
    });
    if (attempt) return route.fulfill({ status: attempt.status, json: attempt.json });
    if (path === "/api/v1/credential-recipes") return route.fulfill({ json: { recipes: REFERENCE_CREDENTIAL_RECIPES, oauthHelpers: oauth ? [{ id: "cloudflare", providerSource: cloudflare, credentialRecipe: { id: "cloudflare", authMode: "oauth" }, setupFields: [{ key: "accountId", envName: "CLOUDFLARE_ACCOUNT_ID" }] }] : [] } });
    if (path === "/api/v1/connections/oauth/cloudflare/start") return route.fulfill({ json: { authorizationUrl: "https://dash.cloudflare.test/oauth2/auth?state=opaque-fixture-state", state: "opaque-fixture-state", expiresAt: new Date(Date.now() + 600000).toISOString() } });
    if (path === "/api/v1/provider-connections") return route.fulfill({ json: { providerConnections: connected ? [connection] : [] } });
    if (path === "/api/v1/connections") {
      if (request.method() === "POST") return route.fulfill({ status: 201, json: { connection: { ...connection, status: "pending" } } });
      return route.fulfill({ json: { connections: connected ? [connection] : [] } });
    }
    if (path === "/api/v1/connections/conn_inline_fixture/test") { connected = true; return route.fulfill({ json: { status: "verified" } }); }
    if (path === "/api/v1/capsule-configs/cfg-default-opentofu-capsule") return route.fulfill({ json: { installConfig: {
      id: "cfg-default-opentofu-capsule", name: "Example", policy: {}, variableMapping: {}, variablePresentation: [],
      sourceSelector: { url: "https://github.com/example/cloudflare-service.git", path: "." }, modulePath: ".",
      outputAllowlist: {}, createdAt: now, updatedAt: now,
    } } });
    // A removed app is no longer one of the person's apps.
    if (path === "/api/v1/apps" && capsuleStatus === "destroyed") return route.fulfill({ json: { apps: [] } });
    if (path === `/api/v1/capsules/${capId}/abandon` && request.method() === "POST") {
      if (capsuleStatus !== "pending") return route.fulfill({ status: 409, json: { error: "already_applied" } });
      capsuleStatus = "destroyed";
      if (removalAnswerLost) return route.fulfill({ status: 503, json: { error: "fixture_answer_lost" } });
      return route.fulfill({ status: 202, json: { capsule: capsule(), abandoned: true } });
    }
    if (path === `/api/v1/capsules/${capId}`) {
      if (request.method() === "DELETE") {
        if (capsuleStatus !== "uninstalled") {
          uninstallRecord = { id: "uninstall_inline", revision: (uninstallRecord?.revision ?? 0) + 1,
            phase: "scheduled", requestedAt: now, scheduledDestroyAt: "2026-11-03T01:00:00Z",
            previousStatus: capsuleStatus as "active" | "stale" | "error" };
          capsuleStatus = "uninstalled";
        }
        if (removalAnswerLost) return route.fulfill({ status: 503, json: { error: "fixture_answer_lost" } });
      }
      // A capsule read always carries the configuration authority guard.
      return route.fulfill({ json: { capsule: capsule(), graceDays: 7, installConfigReAdoption: { authorityGuard: `sha256:${"c".repeat(64)}` } } });
    }
    if (path === `/api/v1/capsules/${capId}/app`) return route.fulfill({ json: { app: appView() } });
    if (path === `/api/v1/capsules/${capId}/runs`) {
      const runs = applied ? [apply(), plan()] : [plan()];
      const types = url.searchParams.getAll("type");
      return route.fulfill({ json: { runs: runs.filter((run) => types.length === 0 || types.includes(run.type)) } });
    }
    if (path === `/api/v1/capsules/${capId}/provider-bindings`) return route.fulfill({ json: { providerBindingSet: { id: "pbs_inline", workspaceId: "ws_alpha", capsuleId: capId, environment: "production", bindings: provider ? [{ provider: cloudflare, moduleLocalName: "cloudflare", connectionId: connection.id }] : [], createdAt: now, updatedAt: now } } });
    if (path === `/api/v1/capsules/${capId}/current-resource-inventory`) return route.fulfill({ json: { inventory: { kind: "takosumi.capsule-current-resource-inventory@v1", capsuleId: capId, workspaceId: "ws_alpha", environment: "production", stateVersionId: "sv_inline", generation: 1, applyRunId: applyId, planRunId: planId, recordedAt: now, availability: "recorded", resources: planResources.map(({ address, type }) => ({ address, type, providerSource: cloudflare })) } } });
    if (path === `/api/v1/capsules/${capId}/usage-summary`) return route.fulfill({ json: { summary: { capsuleId: capId, usdMicros: 0, eventCount: 0, ratedEventCount: 0, unratedEventCount: 0 } } });
    if (path === cancelUninstallPath) {
      if (request.postDataJSON()?.expectedUninstallId !== uninstallRecord?.id) {
        return route.fulfill({ status: 409, json: { error: { code: "failed_precondition", details: { reason: "capsule_uninstall_reservation_changed" } } } });
      }
      capsuleStatus = uninstallRecord?.previousStatus ?? "active";
      if (uninstallRecord) uninstallRecord = { ...uninstallRecord, revision: uninstallRecord.revision + 1,
        phase: "cancelled", cancelledAt: "2026-10-27T01:02:00Z" };
      if (cancellationAnswerLost) return route.fulfill({ status: 503, json: { error: "fixture_answer_lost" } });
      return route.fulfill({ json: { capsule: capsule() } });
    }
    if (path === "/api/v1/state-versions/sv_inline/rollback-plan-if-current" && request.method() === "POST") { retryCount += 1; return route.fulfill({ status: 201, json: { run: plan() } }); }
    if (path === "/api/v1/state-versions/sv_inline" && request.method() === "GET") return route.fulfill({
      json: { stateVersion: {
        id: "sv_inline", capsuleId: capId, workspaceId: "ws_alpha", environment: "production",
        generation: 1, createdByRunId: applyId, createdAt: now,
      } },
    });
    if (path === `/api/v1/capsules/${capId}/plan` || path === `/api/v1/capsules/${capId}/retry-initial-plan`) { retryCount += 1; return route.fulfill({ json: { run: plan() } }); }
    if (path === "/api/v1/workspaces/ws_alpha/runs" || path === `/api/v1/capsules/${capId}/runs`) return route.fulfill({ json: { runs: applied ? [apply(), plan()] : [plan()] } });
    if (path.startsWith("/api/v1/runs/") && path.endsWith("/cost")) {
      if (cost === "unavailable") return route.fulfill({ status: 503, json: { error: "fixture_cost_unavailable" } });
      const disabled = cost === "not_applicable" || cost === "disabled_with_host_data";
      return route.fulfill({ json: { cost: {
        runId: cost === "previous_run" ? "run_previous" : path.split("/").at(-2),
        billingMode: disabled ? "disabled" : "showback",
        estimatedUsdMicros: cost === "estimated" ? 12_500_000 : 0,
        ratingStatus: disabled ? "not_applicable" : cost === "unrated" ? "unrated" : "rated",
        ...(cost === "disabled_with_host_data" ? { extension: { rating: { currency: "JPY", pricingVersion: "trial", maximumMicros: 32_000_000 } } } : {}),
        blocked: false, reasons: [],
      } } });
    }
    if (path === `/api/v1/runs/${planId}` || path.startsWith("/api/v1/runs/run_retry_fixture_") && !path.endsWith("/stream") && !path.endsWith("/logs")) return route.fulfill({ json: { run: { ...plan(), id: path.split("/").at(-1) } } });
    if (path === `/api/v1/runs/${planId}/apply`) { applied = true; return route.fulfill({ status: 201, json: { run: apply() } }); }
    if (path === `/api/v1/runs/${applyId}`) return route.fulfill({ json: { run: apply() } });
    if (path.endsWith("/stream") && [planId, applyId, "run_retry_fixture_"].some((id) => path.includes(id))) return route.fulfill({ contentType: "text/event-stream", body: "" });
    if (path.endsWith("/logs") && [planId, applyId, "run_retry_fixture_"].some((id) => path.includes(id))) return route.fulfill({ json: { diagnostics: [{ severity: "info", message: "Installing fixture resources" }], auditEvents: [] } });
    if (path === `/api/v1/capsules/${capId}/activity`) return route.fulfill({ json: { events: [] } });
    if (path === `/api/v1/capsules/${capId}/state-versions`) return route.fulfill({ json: { stateVersions: applyStatus === "succeeded" ? [{ id: "sv_inline", capsuleId: capId, workspaceId: "ws_alpha", generation: 1, createdByRunId: applyId, createdAt: now }] : [] } });
    if (path === "/api/v1/workspaces/ws_alpha/ui-surfaces" ||
        (path === "/api/v1/ui-surfaces" && url.searchParams.get("capsuleId") === capId)) {
      const surface = JSON.parse(JSON.stringify(PORTABLE_UI_SURFACES.ws_alpha[0]));
      surface.metadata.ownerRef.id = capId; surface.metadata.id = "if_inline";
      surface.spec.inputs.url.capsuleId = capId; surface.status.resolvedInputs.url = "https://apps.example.test/inline-app";
      return route.fulfill({ json: { interfaces: ["active", "error", "disabled"].includes(capsuleStatus) ? [surface] : [] } });
    }
    return route.fallback();
  };
  await page.route("**/api/v1/**", handleDetailRequest);
  await page.context().route("https://apps.example.test/inline-app", (route) => route.fulfill({ contentType: "text/html", body: "<h1>Installed application</h1>" }));
  return {
    attempts,
    mutations,
    async attach(other: Page) {
      await base(other, provider);
      await other.route("**/api/v1/**", handleDetailRequest);
    },
    appView,
    capsule,
    authorize: () => { connected = true; },
    finish: () => { applied = true; applyStatus = "succeeded"; capsuleStatus = "active"; },
    fail: (partialState = false) => { applyStatus = "failed"; if (partialState) capsuleStatus = "error"; },
    destroy: () => { capsuleStatus = "destroyed"; },
    problem: (status: string) => { capsuleStatus = status; },
    failRetry: (failed: boolean) => { retryFailed = failed; },
    screensUnreadable: (value: boolean) => { screensUnreadable = value; },
    /** The removal commits, but its answer fails on the way back. */
    loseRemovalAnswer: () => { removalAnswerLost = true; },
    loseCancellationAnswer: () => { cancellationAnswerLost = true; },
    /** The confirming answer (`continue: true`) the page sent, if any. */
    continued: () => attempts.log.answers.find((answer) => (answer as { continue?: boolean } | undefined)?.continue === true) as
      { readonly variables?: Readonly<Record<string, unknown>>; readonly capsuleName?: string } | undefined,
  };
}

/** The one install screen 「インストール」 opens. */
function installSheet(page: Page): Locator {
  return page.getByTestId("install-configuration");
}

/** Before the Plan: the preview, its disabled 「インストール」 and 「やめる」. */
function planPreview(page: Page): Locator {
  return page.getByTestId("install-plan-preview");
}

/** The Plan the screen made on its own: resources, cost and the one apply click. */
function planReview(page: Page): Locator {
  return page.getByTestId("install-review").locator(".iv-execution");
}

/** One provider row in the sheet's connection block. */
function connectionRows(page: Page): Locator {
  return page.getByTestId("install-connections").getByTestId("install-required-connection");
}

async function expandDetails(page: Page, testId: string) {
  for (const parent of ["install-details", "install-customization", "install-source-fields"]) {
    if (parent === testId) continue;
    const wrapper = page.getByTestId(parent);
    if (await wrapper.count() && await wrapper.getByTestId(testId).count() &&
      !(await wrapper.evaluate((element) => (element as HTMLDetailsElement).open))) {
      await wrapper.locator(":scope > summary").click();
    }
  }
  const details = page.getByTestId(testId);
  if (!(await details.evaluate((element) => (element as HTMLDetailsElement).open))) {
    await details.locator(":scope > summary").click();
  }
}

async function openInstallSheet(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "Install", exact: true }).click();
  const sheet = installSheet(page);
  await expect(sheet).toBeVisible();
  return sheet;
}

async function openRunnerRegistrationDetails(page: Page): Promise<void> {
  const panel = page.locator("#runner-settings");
  const disclosure = panel.getByTestId("runner-registration-toggle");
  await expect(disclosure).toBeVisible();
  if (await disclosure.getAttribute("aria-expanded") === "false") {
    await disclosure.click();
  }
}

async function chooseRunnerSettingsSpace(page: Page): Promise<void> {
  await openRunnerRegistrationDetails(page);
  const panel = page.locator("#runner-settings");
  const choice = panel.getByRole("combobox", { name: "Workspace for execution destinations" });
  await expect(choice).toBeVisible();
  await choice.selectOption("ws_alpha");
}

/**
 * Wait for the Plan: once nothing is missing the screen makes it on its own.
 * Install is the only Apply consent.
 */
async function waitForPlan(page: Page): Promise<Locator> {
  const review = planReview(page);
  await expect(review.getByRole("button", { name: "Install", exact: true })).toBeVisible({ timeout: 15_000 });
  return review;
}

/** App actions name a destination. Only Takoserver's contract screens show a price. */
const PRICE_TEXT = /\$\s?\d|per started minute|monthly fee|pricing|estimated cost|\bcosts?\b|\bcharges?\b|\bbill(?:s|ed)\b|料金|課金|基本料/iu;
async function expectNoPrice(scope: Locator): Promise<void> {
  // textContent also covers closed disclosures.
  expect(await scope.textContent()).not.toMatch(PRICE_TEXT);
}

/** Advance one InstallExecution fallback interval and confirm the exact Run GET. */
async function advanceInstallRunPoll(page: Page, runPath: string): Promise<void> {
  await Promise.all([
    page.waitForRequest((request) =>
      request.method() === "GET" && new URL(request.url()).pathname === runPath),
    page.clock.fastForward(3_000),
  ]);
}

async function expectNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), `${label} must not overflow horizontally`).toBeLessThanOrEqual(1);
}

/** Compare location on the page even when Playwright scrolls a control into view. */
function documentPosition(target: Locator): Promise<{ x: number; y: number; width: number }> {
  return target.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { x: rect.x + window.scrollX, y: rect.y + window.scrollY, width: rect.width };
  });
}

/** Desktop 1440×900 and mobile 390×844 captures of one install state. */
async function captureInstallState(page: Page, name: string): Promise<void> {
  const original = page.viewportSize();
  for (const [suffix, size] of [["desktop", { width: 1440, height: 900 }], ["mobile", { width: 390, height: 844 }]] as const) {
    await page.setViewportSize(size);
    await expectNoHorizontalOverflow(page, `${name} at ${size.width}px`);
    // From the top, so the sticky shell is not stamped into the middle of a full-page capture.
    // Instant: the shell's smooth scrolling would otherwise race later clicks.
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
    await page.screenshot({ path: test.info().outputPath(`${name}-${suffix}.png`), fullPage: true });
  }
  if (original) await page.setViewportSize(original);
}

async function expectNothingStored(page: Page, ...values: string[]): Promise<void> {
  const stored = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage }, url: location.href }));
  for (const value of values) expect(stored).not.toContain(value);
}

export function registerInstallDetailCases(mode: string, base: (page: Page, provider: boolean) => Promise<BaseFixture>) {
  test.describe("Inline app detail installation", () => {
    test.skip(mode !== "portable", "controlled API fixture; not production evidence");
    test("the Store restores the history entry's version and submits that ref", async ({ page }) => {
      const fixture = await detailFixture(page, base, false, false, "estimated");
      const store = "https://history-store.example.test";
      const id = "example/history-service";
      const listing = {
        id, source: { git: "https://github.com/example/cloudflare-service.git", path: "." },
        name: { ja: "履歴テスト", en: "History service" },
        suggestedName: "history-service", createdAt: now, updatedAt: now,
      };
      let listingUnavailable = false;
      await page.addInitScript((value) => localStorage.setItem("tcs.stores", JSON.stringify([value])), store);
      await page.route(`${store}/tcs/v2/listings?**`, (route) => route.fulfill({ json: { items: [listing] } }));
      await page.route(`${store}/tcs/v2/listings/${id}`, (route) => listingUnavailable
        ? route.fulfill({ status: 503 })
        : route.fulfill({ json: listing }));
      await page.route(`${store}/tcs/v2/listings/${id}/reviews**`, (route) => route.fulfill({ json: { items: [] } }));

      await page.goto("/new");
      const card = page.getByRole("button", { name: "History service", exact: true });
      await card.click();
      const candidate = page.getByTestId("install-start");
      const prepare = candidate.getByRole("button", { name: "Install", exact: true });
      await expect(prepare).toBeEnabled();
      const listingUrl = page.url();
      await page.evaluate(() => history.replaceState({ ...history.state, fixtureState: "keep" }, ""));
      const versions = page.getByTestId("install-source-fields");
      await expandDetails(page, "install-source-fields");
      await versions.getByRole("button", { name: "Development preview", exact: true }).click();
      const ref = versions.locator("input[name=ref]");
      await expect(ref).toHaveValue("HEAD");
      expect(await page.evaluate(() => history.state.fixtureState)).toBe("keep");
      await expect(page).toHaveURL(listingUrl);

      await page.goBack();
      await expect(card).toBeVisible();
      listingUnavailable = true;
      await page.goForward();
      await expect(page).toHaveURL(listingUrl);
      await expect(versions.locator("summary")).toContainText("Install settings");
      await expandDetails(page, "install-source-fields");
      await expect(versions.getByRole("button", { name: "Development preview", exact: true }))
        .toHaveAttribute("aria-pressed", "true");
      await expect(ref).toHaveValue("HEAD");
      const retryListing = page.getByRole("button", { name: "Retry Store details", exact: true });
      await expect(retryListing).toBeVisible();
      listingUnavailable = false;
      await retryListing.click();
      await expect(retryListing).toHaveCount(0);
      await expect(ref).toHaveValue("HEAD");
      expect(fixture.mutations).toEqual([]);
      await prepare.click();
      await expect.poll(() => fixture.attempts.log.creates.at(0)?.source?.ref).toBe("HEAD");
      expect(fixture.attempts.log.creates).toHaveLength(1);
      expect(fixture.mutations.some((entry) => entry.endsWith("/apply"))).toBe(false);
    });

    test("leaving a pending Store detail read aborts it and reopens with a fresh read", async ({ page }) => {
      const fixture = await detailFixture(page, base);
      const store = "https://cancel-detail-store.example.test";
      const id = "example/cancel-on-return";
      const detail = `${store}/tcs/v2/listings/${id}`;
      const listing = {
        id, source: { git: "https://github.com/example/cancel-detail.git", path: "." },
        name: { en: "Returnable app", ja: "戻れるアプリ" },
        suggestedName: "returnable-app", createdAt: now, updatedAt: now,
      };
      const releaseFirst = Promise.withResolvers<void>();
      let detailReads = 0;
      let firstFailure: string | undefined;
      let catalogueReads = 0;
      await page.addInitScript(({ store, detail }) => {
        localStorage.setItem("tcs.stores", JSON.stringify([store]));
        const original = window.fetch.bind(window);
        window.fetch = (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url === detail && init?.signal) {
            const signal = init.signal;
            // A deadline also cancels the HTTP request. Require the route
            // cleanup itself to have cancelled it, independent of test load.
            signal.addEventListener("abort", () => {
              document.documentElement.dataset.detailAbort = signal.reason?.name;
            }, { once: true });
          }
          return original(input, init);
        };
      }, { store, detail });
      await page.route(`${store}/tcs/v2/listings?**`, route => {
        catalogueReads++;
        return route.fulfill({ json: { items: [listing] } });
      });
      await page.route(`${detail}/reviews**`, route => route.fulfill({ json: { items: [] } }));
      page.on("requestfailed", request => {
        if (request.url() !== detail) return;
        firstFailure = request.failure()?.errorText ?? "cancelled";
        // Let the intercepted request handler unwind after its client abort.
        releaseFirst.resolve();
      });
      await page.route(detail, async route => {
        detailReads++;
        if (detailReads === 1) {
          await releaseFirst.promise;
          if (firstFailure || route.request().failure()) return;
        }
        return route.fulfill({ json: listing });
      });

      const search = page.getByRole("searchbox", { name: "Search apps…" });
      const card = page.getByRole("button", { name: "Returnable app", exact: true });
      try {
        await page.goto("/new", { waitUntil: "domcontentloaded" });
        await search.fill("Returnable");
        await card.click();
        await expect(page.getByRole("heading", { name: "Returnable app", exact: true })).toBeVisible();
        await expect.poll(() => detailReads).toBe(1);
        const back = page.getByRole("link", { name: "Back to Store", exact: true });
        await expect(back).toBeVisible();
        await back.click();
        await expect(page).toHaveURL(/\/new$/u);
        await expect(search).toHaveValue("Returnable");
        await expect(card).toBeFocused();
        expect(await page.locator("html").getAttribute("data-detail-abort")).toBe("AbortError");
        await expect.poll(() => /abort|cancel/iu.test(firstFailure ?? "")).toBe(true);
        expect(catalogueReads).toBe(1);
        expect(fixture.mutations).toEqual([]);
      } finally {
        // Also release the intercepted route if the abort assertion fails.
        releaseFirst.resolve();
      }

      await card.click();
      await expect(page.getByRole("heading", { name: "Returnable app", exact: true })).toBeVisible();
      await expect.poll(() => detailReads).toBe(2);
      expect(catalogueReads).toBe(1);
      expect(fixture.mutations).toEqual([]);
    });

    test("browser history restores a safe Git draft without retaining credential URLs", async ({ page }) => {
      const fixture = await detailFixture(page, base);
      const git = "https://github.com/example/cloudflare-service.git";
      const secret = "git-credential-history-fixture";
      await page.goto("/new");
      await page.getByRole("link", { name: "Install from Git", exact: true }).click();
      const input = page.getByRole("textbox", { name: "Git URL", exact: true });
      await input.fill(git);
      await page.goBack();
      await expect(page.getByRole("heading", { level: 1, name: "Store", exact: true })).toBeVisible();
      await page.goForward();
      await expect(input).toHaveValue(git);
      const stored = await page.evaluate(() => JSON.stringify({ history: history.state, local: { ...localStorage }, session: { ...sessionStorage } }));
      expect(stored).not.toContain(git);
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await expect(page.getByRole("heading", { level: 1, name: "cloudflare-service", exact: true })).toBeVisible();
      expect(new URL(page.url()).searchParams.get("git")).toBe(git);
      await page.goBack();
      await expect(input).toHaveValue(git);
      await input.fill(`https://person:${secret}@github.com/example/cloudflare-service.git`);
      await page.goBack();
      await expect(page.getByRole("heading", { level: 1, name: "Store", exact: true })).toBeVisible();
      await page.goForward();
      await expect(input).toHaveValue("");
      await expectNothingStored(page, secret);
      expect(JSON.stringify(await page.evaluate(() => history.state))).not.toContain(secret);

      // Adjacent entries can have the same URL and initially have no app state.
      await page.goBack();
      await page.getByRole("link", { name: "Install from Git", exact: true }).click();
      await expect(input).toHaveValue("");
      await page.evaluate(() => history.pushState(null, "", location.href));
      await input.fill(git);
      await page.goBack();
      await expect(input).toHaveValue("");
      await page.goForward();
      await expect(input).toHaveValue(git);
      expect(fixture.mutations).toEqual([]);
    });

    test("Back to Git restores only the submitted URL and keeps both history entries independent", async ({ page }) => {
      const fixture = await detailFixture(page, base);
      const git = "https://github.com/example/cloudflare-service.git";
      const other = "https://github.com/example/another-service.git";
      const input = page.getByRole("textbox", { name: "Git URL", exact: true });
      const back = page.getByRole("link", { name: "Back to Git", exact: true });
      await page.goto("/new?entry=git");
      await input.fill(git);
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await expect(back).toHaveAttribute("href", "/new?entry=git");
      await expandDetails(page, "install-source-fields");
      const ref = page.locator("#install-source-ref");
      await ref.fill("v1.2.3");
      await back.click();
      await expect(page).toHaveURL(/\/new\?entry=git$/u);
      await expect(input).toHaveValue(git);
      await expectNothingStored(page, git, "v1.2.3");
      expect(JSON.stringify(await page.evaluate(() => history.state))).not.toContain(git);
      await input.fill(other);
      await page.goBack();
      await expect(back).toBeVisible();
      await expandDetails(page, "install-source-fields");
      await expect(ref).toHaveValue("v1.2.3");
      await page.goBack();
      await expect(input).toHaveValue(git);
      await page.goForward();
      await expect(back).toBeVisible();
      await page.goForward();
      await expect(input).toHaveValue(other);

      // A direct link never submitted a draft in this document.
      await page.goto(sourceUrl);
      await back.click();
      await expect(input).toHaveValue("");
      expect(fixture.mutations).toEqual([]);
    });

    test("pasted Store draft keeps its version, module and listing across both Back paths", async ({ page }) => {
      const fixture = await detailFixture(page, base);
      const git = "https://github.com/example/cloudflare-service.git";
      const params = new URLSearchParams({ git, ref: sourceCommit, sourcePath: "apps", path: "deploy/edge", name: "cloudflare-service" });
      const store = new URLSearchParams({ tcsBase: "https://store.example.test", tcsListing: "fixture/worker" });
      const link = () => `https://app.example.test/install?${params}#${store}`;
      const input = page.getByRole("textbox", { name: "Git URL", exact: true });
      const back = page.getByRole("link", { name: "Back to Git", exact: true });
      const submit = async () => {
        await page.getByRole("button", { name: "Continue", exact: true }).click();
        await expect(back).toBeVisible();
        const actual = new URL(page.url()).searchParams;
        for (const [key, value] of [...params, ...store]) expect(actual.get(key)).toBe(value);
      };
      await page.goto("/new?entry=git");
      await input.fill(link());
      await submit();
      await back.click();
      await expect(input).toHaveValue(link());
      await submit();
      await page.goBack();
      await expect(input).toHaveValue(link());
      expect(JSON.stringify(await page.evaluate(() => history.state))).not.toContain(sourceCommit);
      params.set("ref", "other");
      await input.fill(link());
      await page.goForward();
      await back.click();
      await expect(input).toHaveValue("");
      expect(fixture.mutations).toEqual([]);
    });

    test("Back to Git ignores an edited origin and a different Workspace", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha"));
      const fixture = await detailFixture(page, base);
      await page.route("**/api/v1/apps**", (route) =>
        route.fulfill({ status: 404, json: { error: { code: "route_not_found" } } }));
      const git = "https://github.com/example/cloudflare-service.git";
      const input = page.getByRole("textbox", { name: "Git URL", exact: true });
      const back = page.getByRole("link", { name: "Back to Git", exact: true });
      const submit = async () => {
        await input.fill(git);
        await page.getByRole("button", { name: "Continue", exact: true }).click();
        await expect(back).toBeVisible();
      };

      await page.goto("/new?entry=git");
      await submit();
      await page.goBack();
      await expect(input).toHaveValue(git);
      await input.fill("https://github.com/example/another-service.git");
      await page.goForward();
      await back.click();
      await expect(input).toHaveValue("");

      await submit();
      const workspace = page.locator(".topbar select.workspace-switcher");
      await expect(workspace).toHaveValue("ws_alpha");
      await workspace.selectOption("ws_beta");
      await expect(workspace).toHaveValue("ws_beta");
      await back.click();
      await expect(input).toHaveValue("");
      await expectNothingStored(page, git);
      expect(fixture.mutations).toEqual([]);
    });

    test("a saved Git example has its own heading and keeps execution identifiers out of settings", async ({ page }) => {
      const profile = `oci-${"c".repeat(64)}`;
      const f = await detailFixture(page, base, false, false, "not_applicable", {
        modules: [{ path: "examples/starter", providers: [] }],
        runnerComputeProvider: "customer", runnerProfileIds: [profile], resources: [],
      });
      const path = "/api/v1/install-plans";
      expect(f.attempts.handle({
        method: "POST", path, idempotencyKey: "saved-example",
        body: { mode: "attempt", source: { url: "https://github.com/example/my-project.git", ref: sourceCommit },
          options: { modulePath: "examples/starter", runnerProfileId: profile } },
      })?.status).toBe(201);
      const id = f.attempts.latest()!.id;
      for (let i = 0; i < 2; ++i) {
        expect(f.attempts.handle({ method: "POST", path: `${path}/${id}/reconcile` })?.status).toBe(200);
      }
      await page.goto(`/new?installPlan=${id}`);
      await expect(page.locator("#iv-app-title")).toHaveText("my-project example");
      await expandDetails(page, "install-details");
      const provenance = page.getByTestId("install-provenance");
      await expect(provenance).toContainText("examples/starter");
      await expect(provenance).not.toContainText(profile);
      expect(f.attempts.log.creates).toHaveLength(1);
      expect(f.attempts.log.answers).toHaveLength(0);
    });

    test("Back restores only public typing after the same input sheet is verified again", async ({ page }) => {
      const variables = ["welcome", "access_code", "region"].map((name) => ({
        name, required: true, type: "string" as const, sensitive: name === "access_code", userEditable: true,
      }));
      const f = await detailFixture(page, base, false, false, "estimated", { variables });
      const plans = "/api/v1/install-plans";
      expect(f.attempts.handle({
        method: "POST", path: plans, idempotencyKey: "input-return",
        body: { mode: "attempt", source: { url: new URLSearchParams(sourceUrl.split("?")[1]).get("git"), ref: sourceCommit } },
      })?.status).toBe(201);
      const attempt = f.attempts.latest()!;
      const path = `${plans}/${attempt.id}`;
      for (let i = 0; i < 2; ++i) {
        expect(f.attempts.handle({ method: "POST", path: `${path}/reconcile` })?.status).toBe(200);
      }
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      let reads = 0;
      await page.route(`**${path}`, async route => {
        if (route.request().method() !== "GET") return route.fallback();
        const current = f.attempts.handle({ method: "GET", path })!.json as GitInstallPlanResponse;
        reads += 1;
        return route.fulfill({ json: {
          ...current, installPlan: { ...current.installPlan, expiresAt, installModulePath: ".",
            sourceSnapshotId: reads > 2 ? "snap_next" : "snap_first" },
        } });
      });
      const href = `${sourceUrl}&installPlan=${attempt.id}`;
      await page.goto(href);
      const welcome = page.locator('[data-variable-name="welcome"]');
      const secret = page.locator('[data-variable-name="access_code"]');
      await welcome.fill("Friday book club");
      await secret.fill("fictional-entry");
      const backToInput = async () => {
        await page.getByRole("link", { name: "Back to Git", exact: true }).click();
        await expect(page).toHaveURL(/\/new\?entry=git$/u);
        await page.goBack();
        await expect(welcome).toBeVisible();
      };
      await backToInput();
      await expect(welcome).toHaveValue("Friday book club");
      await expect(secret).toHaveValue("");
      const browserData = await page.evaluate(() => JSON.stringify([location.href, history.state, localStorage, sessionStorage]));
      expect(browserData).not.toMatch(/Friday book club|fictional-entry/u);
      await backToInput();
      await expect(welcome).toHaveValue("");
      expect(reads).toBe(3);
      expect(f.mutations).toEqual([]);
    });

    test("a pending public setting survives a failed confirmation and Store Back", async ({ page }) => {
      await page.clock.install();
      const variables = [{ name: "welcome", required: true, type: "string" as const, sensitive: false, userEditable: true }];
      const f = await detailFixture(page, base, false, false, "estimated", { variables, resources: [] });
      const plans = "/api/v1/install-plans";
      expect(f.attempts.handle({
        method: "POST", path: plans, idempotencyKey: "input-return-error",
        body: { mode: "attempt", source: { url: new URLSearchParams(sourceUrl.split("?")[1]).get("git"), ref: sourceCommit } },
      })?.status).toBe(201);
      const attempt = f.attempts.latest()!;
      const path = `${plans}/${attempt.id}`;
      for (let i = 0; i < 2; ++i) {
        expect(f.attempts.handle({ method: "POST", path: `${path}/reconcile` })?.status).toBe(200);
      }
      const pending = () => f.attempts.handle({ method: "GET", path })!.json as GitInstallPlanResponse;
      expect(pending().userAction.kind).toBe("provide_inputs");
      const inputGeneration = pending().installPlan.generation;
      const expiresAt = new Date(Date.now() + 60_000).toISOString();
      let allowReadback = true;
      let rejectContinue = false;
      let failedReadbacks = 0;
      const sentAnswers: unknown[] = [];
      await page.route(`**${path}`, async (route) => {
        const request = route.request();
        if (request.method() === "PATCH") {
          const body = request.postDataJSON() as { continue?: boolean };
          if (body.continue) {
            sentAnswers.push(body);
            if (rejectContinue) return route.fulfill({ status: 503, json: { error: "fixture_continue_unavailable" } });
          }
          return route.fallback();
        }
        if (request.method() === "GET") {
          if (!allowReadback) {
            failedReadbacks += 1;
            return route.fulfill({ status: 503, json: { error: "fixture_readback_unavailable" } });
          }
          const current = f.attempts.handle({ method: "GET", path })!.json as GitInstallPlanResponse;
          return route.fulfill({ json: {
            ...current, installPlan: { ...current.installPlan, expiresAt, installModulePath: ".", sourceSnapshotId: "snap_input_return_error" },
          } });
        }
        return route.fallback();
      });

      const store = "https://store.example.test";
      const listingId = "fixture/input-return-error";
      const detail = `${store}/tcs/v2/listings/${listingId}`;
      await page.route(`${detail}/reviews**`, (route) => route.fulfill({ json: { items: [] } }));
      await page.route(detail, (route) => route.fulfill({ json: {
        id: listingId, source: { git: "https://github.com/example/cloudflare-service.git", path: "." },
        name: { en: "Cloudflare Service" }, createdAt: now, updatedAt: now,
      } }));

      const href = `${sourceUrl}&tcsBase=${encodeURIComponent(store)}&tcsListing=${encodeURIComponent(listingId)}&installPlan=${attempt.id}`;
      await page.goto(href);
      const welcome = page.locator('[data-variable-name="welcome"]');
      await welcome.fill("Friday book club");
      rejectContinue = true;
      allowReadback = false;
      await page.getByRole("button", { name: "Install", exact: true }).click();
      await expect(page.getByRole("status").filter({ hasText: /unavailable|confirm|try again/i }).first()).toBeVisible();
      expect(f.attempts.log.answers).toEqual([]);
      expect(sentAnswers).toHaveLength(1);
      expect(failedReadbacks).toBeGreaterThan(0);
      expect(pending()).toMatchObject({ installPlan: { phase: "awaiting_input", generation: inputGeneration }, userAction: { kind: "provide_inputs" } });

      await page.getByRole("link", { name: "Back to Store", exact: true }).click();
      await expect(page).toHaveURL("/new");
      allowReadback = true;
      await page.goBack();
      await expect(page).toHaveURL(new RegExp(`installPlan=${attempt.id}`, "u"));
      expect(pending()).toMatchObject({ installPlan: { phase: "awaiting_input", generation: inputGeneration }, userAction: { kind: "provide_inputs" } });
      await expect(welcome).toBeVisible();
      await expect(welcome).toHaveValue("Friday book club");
      await page.clock.runFor(1_000);
      expect(sentAnswers).toHaveLength(1);
      expect(f.attempts.log.answers).toEqual([]);
      expect(failedReadbacks).toBeGreaterThan(0);
    });

    test("a stalled Git connection read can be retried before choosing a private repository connection", async ({ page }) => {
      await page.clock.install();
      const f = await detailFixture(page, base);
      const path = "/api/v1/connections";
      const chosen = {
        id: "conn_selected_git_fixture", scope: "personal", ownerAccountId: "sub_portable_e2e",
        kind: "source_git_https_token", status: "verified", displayName: "Private Git fixture",
        provider: "git", providerSource: "git", materialization: "env", envNames: [],
        createdAt: now, updatedAt: now,
      };
      const available = [
        chosen,
        { ...chosen, id: "conn_another_git", kind: "source_git_ssh_key", displayName: "Another Git fixture" },
        { ...chosen, id: "conn_pending_git", status: "pending", displayName: "Pending private Git" },
        { ...chosen, id: "conn_cloud_fixture", kind: undefined, displayName: "Provider-only fixture" },
      ];
      const reads: string[] = [];
      await page.addInitScript((path) => {
        const fetchResponse = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input, location.href);
          if (url.pathname === path && init?.cache === "no-store") {
            document.documentElement.dataset.installGitFreshRead = "true";
          }
          const response = await fetchResponse(input, init);
          if (response.headers.has("x-fixture-held-git-connections")) {
            Object.defineProperty(response, "json", { value: () => {
              document.documentElement.dataset.installGitConnectionBodyHeld = "true";
              return new Promise(() => {});
            } });
          }
          return response;
        };
      }, path);
      await page.route((url) => url.pathname === path, (route) => {
        if (route.request().method() !== "GET") return route.fallback();
        reads.push(route.request().method());
        return route.fulfill({
          json: { connections: available },
          ...(reads.length === 1 ? { headers: { "x-fixture-held-git-connections": "1" } } : {}),
        });
      });
      await page.goto(sourceUrl, { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("button", { name: "Install", exact: true })).toBeEnabled();
      expect(reads).toEqual([]);
      await expect(page.getByLabel("Git connection")).not.toBeVisible();
      await expandDetails(page, "install-private-source");
      await expect.poll(() => reads.length).toBe(1);
      await expect(page.locator("html")).toHaveAttribute("data-install-git-connection-body-held", "true");
      await expect(page.getByLabel("Git connection")).not.toBeVisible();
      await page.clock.fastForward(30_100);
      await expect(page.getByRole("alert").getByText("Couldn't load Git connections.")).toBeVisible();
      const install = page.getByRole("button", { name: "Install", exact: true });
      await expect(install).toBeEnabled();
      expect(f.mutations).toEqual([]);
      await page.getByRole("button", { name: "Retry", exact: true }).click();
      const select = page.getByLabel("Git connection");
      await expect(select.locator("option")).toHaveText(["Public repository", "Private Git fixture", "Another Git fixture"]);
      await page.getByTestId("install-private-source").locator(":scope > summary").click();
      await page.getByTestId("install-private-source").locator(":scope > summary").click();
      expect(reads).toEqual(["GET", "GET"]);
      await select.selectOption(chosen.id);
      await expect(page.locator("html")).toHaveAttribute("data-install-git-fresh-read", "true");
      expect(reads).toEqual(["GET", "GET"]);
      expect(f.mutations).toEqual([]);
      const request = page.waitForRequest((request) =>
        request.method() === "POST" && new URL(request.url()).pathname === "/api/v1/install-plans");
      await install.click();
      expect((await request).postDataJSON().source).toMatchObject({
        authConnectionId: chosen.id, ref: sourceCommit, url: "https://github.com/example/cloudflare-service.git",
      });
      await expect.poll(() => f.attempts.log.creates.length).toBe(1);
      expect(f.mutations.filter((entry) => entry === attemptPost)).toEqual([attemptPost]);
    });

    test("a late legacy Git connection list cannot replace the current Workspace's choices", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha"));
      const f = await detailFixture(page, base);
      await page.route("**/api/v1/apps**", (route) =>
        route.fulfill({ status: 404, json: { error: { code: "route_not_found" } } }));
      const oldBody = Promise.withResolvers<void>();
      const reads: (string | null)[] = [];
      await page.route((url) => url.pathname === "/api/v1/connections", async (route) => {
        if (route.request().method() !== "GET") return route.fallback();
        const workspaceId = new URL(route.request().url()).searchParams.get("workspaceId");
        reads.push(workspaceId);
        if (workspaceId === "ws_alpha") await oldBody.promise;
        const name = workspaceId === "ws_alpha" ? "Alpha Git fixture" : "Beta Git fixture";
        return route.fulfill({ json: { connections: [{
          id: `conn_${workspaceId}_git_fixture`, workspaceId, scope: "workspace",
          kind: "source_git_https_token", status: "verified", displayName: name,
        }] } });
      });
      await page.goto(sourceUrl, { waitUntil: "domcontentloaded" });
      const workspace = page.locator(".topbar select.workspace-switcher");
      const choices = page.getByLabel("Git connection");
      await expect(workspace).toHaveValue("ws_alpha");
      expect(reads).toEqual([]);
      await expandDetails(page, "install-private-source");
      await expect.poll(() => reads).toEqual(["ws_alpha"]);
      await workspace.selectOption("ws_beta");
      await expandDetails(page, "install-private-source");
      await expect(choices.locator("option")).toHaveText(["Public repository", "Beta Git fixture"]);
      const previousResponse = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === "/api/v1/connections" && url.searchParams.get("workspaceId") === "ws_alpha";
      });
      oldBody.resolve();
      expect(await (await previousResponse).finished()).toBeNull();
      await expect(choices.locator("option")).toHaveText(["Public repository", "Beta Git fixture"]);
      expect(reads).toEqual(["ws_alpha", "ws_beta"]);
      expect(f.mutations).toEqual([]);
    });

    test("a direct Git candidate offers setup for a private repository when no connections exist", async ({ page }) => {
      const f = await detailFixture(page, base);
      await page.route((url) => url.pathname === "/api/v1/connections", (route) =>
        route.fulfill({ json: { connections: [] } }));
      await page.goto(sourceUrl);
      const addGit = page.getByRole("link", { name: "Connect Git", exact: true });
      await expect(page.getByRole("button", { name: "Install", exact: true })).toBeEnabled();
      await expect(addGit).toBeHidden();
      await expandDetails(page, "install-source-fields");
      const selectedRef = "refs/heads/chosen-branch";
      await page.locator("#install-source-ref").fill(selectedRef);
      await expandDetails(page, "install-private-source");
      await expect(addGit).toBeVisible();
      await expect(page.locator("#install-runner-profile")).toHaveCount(0);
      const connection = new URL((await addGit.getAttribute("href"))!, "https://fixture.invalid");
      expect(connection.pathname).toBe("/connections");
      const back = new URL(connection.searchParams.get("return")!, "https://fixture.invalid");
      expect(back.pathname).toBe("/new");
      expect(back.searchParams.get("ref")).toBe(selectedRef);
      expect(f.mutations).toEqual([]);
    });

    for (const completion of ["initial GET", "terminal frame", "fallback GET"] as const) {
      test(`install review retires its Run stream on ${completion}`, async ({ page }) => {
        if (completion === "fallback GET") await page.clock.install();
        const f = await detailFixture(page, base, false, false, "estimated");
        const runPath = `/api/v1/runs/${planId}`;
        const streamPath = `${runPath}/stream`;
        const streamRequests: string[] = [];
        let reads = 0;
        let complete = completion === "initial GET";
        const run = (status: "waiting_approval" | "succeeded") => ({
          id: planId, workspaceId: "ws_alpha", capsuleId: capId, type: "plan",
          status, summary: { add: 2, change: 0, destroy: 0 }, policyStatus: "pass",
          createdAt: now, createdBy: "portable-e2e",
        });
        await page.addInitScript((path) => {
          const close = EventSource.prototype.close;
          EventSource.prototype.close = function () {
            if (new URL(this.url).pathname === path) {
              const root = document.documentElement;
              root.dataset.installStreamCloses = String(Number(root.dataset.installStreamCloses ?? 0) + 1);
            }
            close.call(this);
          };
        }, streamPath);
        page.on("request", (request) => {
          if (new URL(request.url()).pathname === streamPath) streamRequests.push(request.method());
        });
        await page.route((url) => url.pathname === runPath, async (route) => {
          if (++reads === 1 && completion === "fallback GET") {
            return route.fulfill({ status: 403, json: { error: { code: "forbidden", message: "Fixture refused the first Run read" } } });
          }
          return route.fulfill({ json: { run: run(complete ? "succeeded" : "waiting_approval") } });
        });
        await page.route((url) => url.pathname === streamPath, (route) => {
          if (completion === "fallback GET") return route.abort("failed");
          return route.fulfill({
            contentType: "text/event-stream",
            body: `retry: 10\ndata: ${JSON.stringify({ run: run("succeeded") })}\n\n`,
          });
        });

        await page.goto(sourceUrl);
        await openInstallSheet(page);
        if (completion === "fallback GET") {
          await expect(page.getByTestId("install-live-status").getByRole("alert")).toBeVisible();
          expect(streamRequests).toEqual([]);
          await page.clock.fastForward(3_000);
          expect(reads).toBe(1);
          expect(streamRequests).toEqual([]);
          await Promise.all([
            page.waitForRequest((request) =>
              request.method() === "GET" && new URL(request.url()).pathname === runPath),
            page.getByTestId("install-live-status").getByRole("button", { name: "Retry", exact: true }).click(),
          ]);
          await expect.poll(() => streamRequests, { timeout: 5_000 }).toEqual(["GET"]);
          complete = true;
          await advanceInstallRunPoll(page, runPath);
        }
        await waitForPlan(page);
        if (completion === "initial GET") {
          expect(streamRequests).toEqual([]);
          expect(reads).toBe(1);
        } else {
          await expect(page.locator("html")).toHaveAttribute("data-install-stream-closes", "1", { timeout: 1_000 });
          expect(streamRequests).toEqual(["GET"]);
          if (completion === "fallback GET") expect(reads).toBe(3);
        }
        expect(f.mutations.some((entry) => /\/(apply|approve)$/u.test(entry))).toBe(false);
      });
    }

    test("an earlier Run read cannot restore approval after an install terminal frame", async ({ page }) => {
      await page.clock.install();
      const f = await detailFixture(page, base);
      const runPath = `/api/v1/runs/${planId}`;
      const streamPath = `${runPath}/stream`;
      const fallbackStarted = Promise.withResolvers<void>();
      const sendTerminal = Promise.withResolvers<void>();
      const releaseFallback = Promise.withResolvers<void>();
      const run = {
        id: planId, workspaceId: "ws_alpha", capsuleId: capId, type: "plan",
        status: "waiting_approval", summary: { add: 2, change: 0, destroy: 0 }, policyStatus: "pass",
        createdAt: now, createdBy: "portable-e2e",
      };
      let reads = 0;
      let streams = 0;
      await page.addInitScript((path) => {
        const json = Response.prototype.json;
        Response.prototype.json = async function () {
          const body = await json.call(this);
          if (this.url && new URL(this.url).pathname === path && body.run?.summary?.add === 3) {
            requestAnimationFrame(() => requestAnimationFrame(() => {
              document.documentElement.dataset.olderInstallRunBodyRead = "true";
            }));
          }
          return body;
        };
      }, runPath);
      await page.route((url) => url.pathname === runPath, async (route) => {
        if (++reads === 1) return route.fulfill({ json: { run } });
        fallbackStarted.resolve();
        await releaseFallback.promise;
        return route.fulfill({ json: { run: { ...run, summary: { ...run.summary, add: 3 } } } });
      });
      await page.route((url) => url.pathname === streamPath, async (route) => {
        streams++;
        await sendTerminal.promise;
        return route.fulfill({
          contentType: "text/event-stream",
          body: `retry: 10\ndata: ${JSON.stringify({ run: { ...run, status: "succeeded" } })}\n\n`,
        });
      });

      try {
        await page.goto(sourceUrl);
        await openInstallSheet(page);
        const approve = planReview(page).getByRole("button", { name: "Approve this change", exact: true });
        await expect(approve).toBeVisible();
        await advanceInstallRunPoll(page, runPath);
        await fallbackStarted.promise;
        sendTerminal.resolve();
        const review = await waitForPlan(page);
        await expect(approve).toHaveCount(0);
        releaseFallback.resolve();
        await expect(page.locator("html")).toHaveAttribute("data-older-install-run-body-read", "true");
        await expect(approve).toHaveCount(0);
        await expect(review.getByRole("button", { name: "Install", exact: true })).toBeVisible();
        expect(reads).toBe(2);
        expect(streams).toBe(1);
        expect(f.mutations.some((entry) => /\/(apply|approve)$/u.test(entry))).toBe(false);
      } finally {
        sendTerminal.resolve();
        releaseFallback.resolve();
      }
    });

    for (const [denied, heldBody] of [[403, false], [404, false], [404, true]] as const) {
      test(`install review retires its evidence when the Run returns ${denied}${heldBody ? " with a stalled body" : ""}`, async ({ page }) => {
        await page.clock.install();
        const f = await detailFixture(page, base);
        const runPath = `/api/v1/runs/${planId}`;
        const streamPath = `${runPath}/stream`;
        const streamSeen = Promise.withResolvers<void>();
        const recoveryStarted = Promise.withResolvers<void>();
        const allowRecovery = Promise.withResolvers<void>();
        let phase: "initial" | "transient" | "denied" | "recovery" = "initial";
        let reads = 0;
        let streams = 0;
        let logReads = 0;
        const run = {
          id: planId, workspaceId: "ws_alpha", capsuleId: capId, type: "plan",
          status: denied === 403 ? "waiting_approval" : "succeeded",
          requiresApproval: true, summary: { add: 2, change: 1, destroy: 0 }, policyStatus: "pass",
          createdAt: now, createdBy: "portable-e2e",
        };
        await page.addInitScript(({ runPath, streamPath, denied, heldBody }) => {
          const close = EventSource.prototype.close;
          EventSource.prototype.close = function () {
            if (new URL(this.url).pathname === streamPath) {
              const root = document.documentElement;
              root.dataset.installStreamCloses = String(Number(root.dataset.installStreamCloses ?? 0) + 1);
            }
            close.call(this);
          };
          const json = Response.prototype.json;
          Response.prototype.json = async function () {
            if (heldBody && this.status === denied && this.url && new URL(this.url).pathname === runPath) {
              document.documentElement.dataset.installRunRefusalHeaders = String(this.status);
              return await new Promise(() => {});
            }
            const body = await json.call(this);
            if (this.url && new URL(this.url).pathname === runPath && this.status === 503) {
              requestAnimationFrame(() => requestAnimationFrame(() => {
                document.documentElement.dataset.installTransientRunRead = "true";
              }));
            }
            return body;
          };
        }, { runPath, streamPath, denied, heldBody });
        await page.route((url) => url.pathname === runPath, async (route) => {
          reads++;
          if (phase === "denied") return route.fulfill({ status: denied, json: { error: { code: "fixture_run_denied" } } });
          if (phase === "transient") return route.fulfill({ status: 503, json: { error: { code: "fixture_run_unavailable" } } });
          if (phase === "recovery") {
            recoveryStarted.resolve();
            await allowRecovery.promise;
          }
          return route.fulfill({ json: { run } });
        });
        await page.route((url) => url.pathname === streamPath, (route) => {
          streams++;
          streamSeen.resolve();
          return route.fulfill({ contentType: "text/event-stream", body: "retry: 60000\n\n" });
        });
        await page.route((url) => url.pathname === `${runPath}/logs`, (route) => route.fulfill({
          json: { diagnostics: [{ severity: "info", message: `Fixture Run log ${++logReads}` }], auditEvents: [] },
        }));
        const returnToTab = () => page.evaluate(() => {
          for (const state of ["hidden", "visible"]) {
            Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
            document.dispatchEvent(new Event("visibilitychange"));
          }
        });

        try {
          await page.goto(sourceUrl);
          await openInstallSheet(page);
          const review = planReview(page);
          const approve = review.getByRole("button", { name: "Approve this change", exact: true });
          const install = review.getByRole("button", { name: "Install", exact: true });
          const confirmed = review.getByRole("checkbox", { name: "I reviewed these changes" });
          const planDetails = installSheet(page).getByTestId("install-resource-details");
          const logs = installSheet(page).getByTestId("install-run-logs");
          const progress = installSheet(page).getByText("Progress and logs", { exact: true });
          const action = denied === 403 ? approve : install;
          await expect(action).toBeVisible();
          if (denied === 403) await streamSeen.promise;
          else {
            await confirmed.check();
            await expect(install).toBeEnabled();
          }
          await expandDetails(page, "install-details");
          await progress.click();
          await expect(logs).toContainText("Fixture Run log");
          await expect(planDetails).toHaveCount(1);

          if (denied === 403) {
            phase = "transient";
            await advanceInstallRunPoll(page, runPath);
            await expect(page.locator("html")).toHaveAttribute("data-install-transient-run-read", "true");
            await expect(action).toBeVisible();
            await expect(logs).toContainText("Fixture Run log");
          } else {
            expect(reads).toBe(1);
            expect(streams).toBe(0);
          }

          phase = "denied";
          if (denied === 404) await returnToTab();
          else await advanceInstallRunPoll(page, runPath);
          if (heldBody) {
            await expect(page.locator("html")).toHaveAttribute("data-install-run-refusal-headers", String(denied));
            await page.clock.fastForward(30_000);
          }
          await expect(page.getByTestId("install-live-status").getByRole("alert")).toBeVisible();
          await expect(action).toHaveCount(0);
          await expect(planDetails).toHaveCount(0);
          await expect(logs).toHaveCount(0);
          if (denied === 403) {
            await expect(page.locator("html")).toHaveAttribute("data-install-stream-closes", "1");
            expect(streams).toBe(1);
          } else {
            await expect(confirmed).toHaveCount(0);
            expect(reads).toBe(2);
          }

          phase = "recovery";
          const deniedReads = reads;
          await page.clock.fastForward(3_000);
          if (denied === 404) await returnToTab();
          expect(reads).toBe(deniedReads);
          await page.getByTestId("install-live-status").getByRole("button", { name: "Retry", exact: true }).click();
          await recoveryStarted.promise;
          await expect(planDetails).toHaveCount(0);
          await expect(action).toHaveCount(0);
          await expect(logs).toHaveCount(0);
          allowRecovery.resolve();
          await expect(action).toBeVisible();
          await expect(planDetails).toHaveCount(1);
          await expect(logs).toHaveCount(0);
          if (denied === 403) {
            await expect.poll(() => streams).toBe(2);
          } else {
            await expect(confirmed).not.toBeChecked();
            await expect(install).toBeDisabled();
            expect(streams).toBe(0);
          }
          expect(f.mutations.some((entry) => /\/(apply|approve)$/u.test(entry))).toBe(false);
        } finally {
          allowRecovery.resolve();
        }
      });
    }

    for (const entry of ["Git", "Store", "Git with a partial response and refused replay"] as const) {
      test(`reopening the same ${entry} install after a lost creation response resumes the original attempt`, async ({ page }) => {
        const originalStoreModule = "deploy/original";
        const f = await detailFixture(page, base, false, false, "estimated", entry === "Store"
          ? { modules: [{ path: originalStoreModule, providers: [] }] }
          : {});
        const git = "https://github.com/example/cloudflare-service.git";
        const store = "https://store.example.test";
        const newCommit = "a".repeat(40);
        let url = sourceUrl;
        let resolutions = 0;
        let changedListing = false;
        const refusedReplay = entry === "Git with a partial response and refused replay";
        if (entry === "Git") {
          // A supported HTTP LAN origin has storage but no subtle crypto.
          await page.addInitScript(() => {
            Object.defineProperty(crypto, "subtle", { value: undefined });
            Object.defineProperty(crypto, "randomUUID", { value: undefined });
          });
        }
        if (refusedReplay) {
          await page.addInitScript(() => {
            const store = Storage.prototype.setItem;
            Storage.prototype.setItem = function (key, value) {
              if (key.startsWith("takosumi.install-start:") && document.documentElement.dataset.blockInstallReceipt) {
                throw new DOMException("Fixture temporarily denied storage", "SecurityError");
              }
              return store.call(this, key, value);
            };
          });
        }
        if (entry === "Store") {
          url = `/new?tcsBase=${encodeURIComponent(store)}&tcsListing=tako%2Fservice`;
          await page.route(`${store}/**`, (route) => route.fulfill({ json: {
            id: "tako/service", source: { git, path: changedListing ? "deploy/replacement" : originalStoreModule },
            provider: changedListing ? "aws" : "cloudflare", suggestedName: "cloudflare-service",
            name: { en: changedListing ? "Updated Store Service" : "Store Service" }, createdAt: now, updatedAt: now,
            badge: { en: changedListing ? "Replacement listing note" : "Original listing note" },
          } }));
          await page.route(
            (url) => url.pathname === "/api/v1/source-ref-resolutions" || url.pathname.endsWith("/source-ref-resolutions/stable-semver"),
            (route) => route.fulfill({ json: ++resolutions === 1
              ? { tag: "v1.0.0", commit: sourceCommit }
              : { tag: "v1.1.0", commit: newCommit } }),
          );
        }
        const keys: (string | undefined)[] = [];
        const refs: string[] = [];
        const acceptedIds: string[] = [];
        await page.route("**/api/v1/install-plans", async (route) => {
          const request = route.request();
          if (request.method() !== "POST") return route.fallback();
          const idempotencyKey = request.headers()["idempotency-key"];
          const body = request.postDataJSON();
          keys.push(idempotencyKey);
          refs.push(body.source.ref);
          if (refusedReplay && keys.length === 2) {
            return route.fulfill({ status: 403, json: { error: { code: "forbidden", message: "Fixture refused replay" } } });
          }
          const accepted = f.attempts.handle({ method: "POST", path: "/api/v1/install-plans", idempotencyKey, body })!;
          acceptedIds.push(f.attempts.latest()!.id);
          if (keys.length === 1) {
            if (refusedReplay) {
              return route.fulfill({ status: accepted.status, contentType: "application/json", body: '{"installPlan":' });
            }
            return route.abort("failed");
          }
          return route.fulfill({ status: accepted.status, json: accepted.json });
        });

        await page.goto(url);
        if (refusedReplay) await page.evaluate(() => { document.documentElement.dataset.blockInstallReceipt = "yes"; });
        const installButton = page.getByRole("button", { name: "Install", exact: true });
        await installButton.click();
        await expect(page.locator(".iv-error[role=alert]")).toBeVisible();
        expect(keys).toHaveLength(1);
        expect(keys[0]).toBeTruthy();
        const stored = await page.evaluate(() => JSON.stringify({ ...sessionStorage }));
        expect(stored).not.toContain(git);
        if (refusedReplay) {
          expect(stored).not.toContain(keys[0]!);
          await page.evaluate(() => { delete document.documentElement.dataset.blockInstallReceipt; });
          const refused = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/v1/install-plans" &&
            response.request().method() === "POST" && response.status() === 403);
          await installButton.click();
          await refused;
          await expect(installButton).toBeEnabled();
        }
        await page.reload({ waitUntil: "domcontentloaded" });
        await expect(installButton).toBeEnabled();
        const submissions = refusedReplay ? 3 : 2;
        expect(keys).toHaveLength(submissions - 1);
        await openInstallSheet(page);
        expect(keys).toEqual(Array(submissions).fill(keys[0]));
        expect(acceptedIds).toEqual([acceptedIds[0], acceptedIds[0]]);
        expect(refs).toEqual(Array(submissions).fill(sourceCommit));
        expect(resolutions).toBe(entry === "Store" ? 1 : 0);
        await expect(page).toHaveURL(new RegExp(`installPlan=${acceptedIds[0]}`, "u"));
        expect(f.mutations).not.toContain(applyMutation);
        if (entry === "Store") {
          await expect(page.getByText("Original listing note", { exact: true })).toHaveCount(0);
          await expandDetails(page, "install-details");
          await expect(page.getByTestId("install-provenance")).toContainText(`v1.0.0 · ${sourceCommit.slice(0, 7)}`);

          changedListing = true;
          await page.reload({ waitUntil: "domcontentloaded" });
          await expect(page.getByRole("heading", { name: "Updated Store Service" })).toBeVisible();
          await expect(installSheet(page)).toBeVisible();
          await expandDetails(page, "install-details");
          const provenance = page.getByTestId("install-provenance");
          await expect(provenance).toContainText(`Module path ${originalStoreModule}`);
          await expect(provenance).not.toContainText(/deploy\/replacement|Store connection hint|AWS/u);
          await expect(page.getByText(/^(?:Original|Replacement) listing note$/u)).toHaveCount(0);
          expect(keys).toHaveLength(submissions);
          expect(resolutions).toBe(1);
          changedListing = false;
        }

        await page.goto(url);
        await openInstallSheet(page);
        expect(keys[submissions]).not.toBe(keys[0]);
        expect(acceptedIds[2]).not.toBe(acceptedIds[0]);
        expect(refs[submissions]).toBe(entry === "Store" ? newCommit : sourceCommit);
      });
    }

    test("Store app detail presents its gallery, release notes, and reviews without starting an install", async ({ page }) => {
      const f = await detailFixture(page, base);
      const store = "https://store.example.test";
      const listing = {
        id: "tako/service",
        source: { git: "https://github.com/example/store-service.git", path: "deploy/service" },
        provider: "cloudflare",
        suggestedName: "store-service",
        name: { ja: "ストアサービス", en: "Store Service" },
        description: { ja: "サービスの説明", en: "About this service" },
        badge: { ja: "Cloudflare接続が必要", en: " About this service " },
        publisher: { handle: "example", displayName: "Example" },
        rating: { average: 4.5, count: 2 },
        gallery: [{ kind: "image", url: "/media/screen.svg", width: 640, height: 360, alt: { ja: "画面", en: "Service screen" } }],
        releaseNotes: { ja: "更新内容", en: "Release notes for this version" },
        createdAt: now,
        updatedAt: now,
      };
      const storeRequests: string[] = [];
      const installRequests: string[] = [];
      page.on("request", (request) => {
        const { pathname } = new URL(request.url());
        if ((request.method() === "POST" && !pathname.startsWith("/tcs/")) || pathname.includes("/source-ref-resolutions")) {
          installRequests.push(`${request.method()} ${pathname}`);
        }
      });
      await page.route(`${store}/**`, async (route) => {
        const url = new URL(route.request().url());
        storeRequests.push(`${route.request().method()} ${url.pathname}`);
        if (url.pathname.endsWith("/reviews")) {
          return route.fulfill({ json: { items: [{
            id: "review-1", author: "A reviewer", stars: 5, text: "A useful service.",
            createdAt: now, updatedAt: now,
          }] } });
        }
        if (url.pathname.endsWith("/media/screen.svg")) {
          return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="white"/></svg>' });
        }
        if (url.pathname.endsWith("/minimal")) {
          return route.fulfill({ json: {
            id: "tako/minimal", source: { git: "https://github.com/example/minimal.git" },
            suggestedName: "minimal", name: { en: "Minimal Store Service" }, createdAt: now, updatedAt: now,
            badge: { ja: "", en: "  " },
          } });
        }
        return route.fulfill({ json: listing });
      });

      await page.goto(`/new?tcsBase=${encodeURIComponent(store)}&tcsListing=tako%2Fservice`);
      await expect(page.getByRole("heading", { name: "Store Service" })).toBeVisible();
      const header = page.getByTestId("install-app-header");
      await expect(page.locator(".iv-app-summary").getByText("About this service")).toBeVisible();
      await expect(page.getByText("About this service", { exact: true })).toHaveCount(1);
      await expect(page.getByText("Cloudflare接続が必要", { exact: true })).toHaveCount(0);
      await page.getByRole("button", { name: "User menu", exact: true }).click();
      await page.getByRole("button", { name: "日本語", exact: true }).click();
      await expect(header.getByText("Cloudflare接続が必要", { exact: true })).toBeVisible();
      await expect(page.getByText("Cloudflare接続が必要", { exact: true })).toHaveCount(1);
      await expect(page.getByText("About this service", { exact: true })).toHaveCount(0);
      await page.getByRole("button", { name: "English", exact: true }).click();
      await page.getByRole("button", { name: "User menu", exact: true }).click();
      const screenshot = page.getByRole("button", { name: "Service screen" });
      await expect(screenshot).toBeVisible();
      // Visual-first order: screenshots above description, both above collapsed Details disclosure!
      expect((await documentPosition(screenshot)).y).toBeLessThan((await documentPosition(page.locator(".iv-app-summary"))).y);
      expect((await documentPosition(page.locator(".iv-app-summary"))).y).toBeLessThan((await documentPosition(page.getByTestId("install-source-fields"))).y);
      await expect.poll(() => screenshot.locator("img").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
      await screenshot.click();
      await expect(page.getByRole("dialog", { name: "Screenshots" })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog")).toBeHidden();
      await expect(page.getByRole("heading", { name: "What’s new" })).toBeVisible();
      await expect(page.getByText("Release notes for this version")).toBeVisible();
      const reviewsToggle = page.locator("summary").filter({ hasText: "Ratings and reviews" });
      expect(storeRequests.filter((request) => request.endsWith("/reviews"))).toHaveLength(0);
      await reviewsToggle.click();
      await expect(page.getByText("A reviewer")).toBeVisible();
      await expect(page.getByText("A useful service.")).toBeVisible();
      await reviewsToggle.click();
      await reviewsToggle.click();
      await expect(page.getByText("A reviewer")).toBeVisible();
      expect(storeRequests.filter((request) => request.endsWith("/reviews"))).toEqual(["GET /tcs/v2/listings/tako/service/reviews"]);

      const provenance = page.getByTestId("install-provenance");
      const versions = page.getByTestId("install-source-fields");
      const openProvenance = () => versions.locator(":scope > summary").click();
      const versionInput = versions.locator("input");
      await expect(versions.locator(":scope > summary")).toContainText("Install settings");
      await expect(versionInput).not.toBeVisible();
      await openProvenance();
      await expect(versionInput).toBeVisible();
      await expect(provenance).toContainText("github.com/example/store-service");
      await expect(provenance).toContainText("Module path deploy/service");
      await expect(provenance).not.toContainText("Source path");
      await expect(provenance).toContainText("Store connection hint Cloudflare");
      await expect(provenance).toContainText("Latest selects the newest stable tag and its commit when you start installation.");

      await expect(versionInput).toHaveAttribute("id", "install-source-ref");
      await expect(versionInput).toHaveAttribute("name", "ref");
      await expect(versions.getByRole("button", { name: "Latest", exact: true })).toHaveAttribute("aria-pressed", "true");
      await versions.getByRole("button", { name: "Development preview", exact: true }).click();
      await expect(versionInput).toHaveValue("HEAD");
      await expect(provenance).toContainText("HEAD");
      await expect(provenance).not.toContainText("newest stable tag");
      await versionInput.fill("v2.5.2");
      await expect(provenance).toContainText("v2.5.2");
      await versions.getByRole("button", { name: "Latest", exact: true }).click();
      await expect(versionInput).toHaveValue("");

      await page.goto(`/new?tcsBase=${encodeURIComponent(store)}&tcsListing=tako%2Fminimal`);
      await expect(page.getByRole("heading", { name: "Minimal Store Service" })).toBeVisible();
      await expect(header.locator("p")).toHaveCount(0);
      // Zero ratings and unsupported reviews stay completely hidden (no "No ratings" / empty box).
      await expect(page.getByText(/No ratings|評価なし|does not offer reviews/u)).toHaveCount(0);
      await openProvenance();
      await expect(provenance).not.toContainText(/Module path|Source path|Store connection hint/u);

      const gitUrl = new URL(sourceUrl, "http://fixture.example.test");
      gitUrl.searchParams.set("sourcePath", "apps/service");
      gitUrl.searchParams.set("path", "deploy/live");
      await page.goto(`${gitUrl.pathname}${gitUrl.search}`);
      await expect(header.locator("p")).toHaveCount(0);
      await openProvenance();
      await expect(provenance).toContainText("Source path apps/service");
      await expect(provenance).toContainText("Module path deploy/live");
      await expect(provenance).toContainText(sourceCommit.slice(0, 7));
      await expect(provenance).not.toContainText(/Store connection hint|newest stable tag/u);
      expect(installRequests).toEqual([]);
      expect(f.mutations).toEqual([]);
    });

    test("Store badge requires the selected Store detail to match the candidate module", async ({ page }) => {
      const f = await detailFixture(page, base);
      const primaryStore = "https://primary-store.example.test";
      const selectedStore = "https://selected-store.example.test";
      await page.addInitScript((stores) => localStorage.setItem("tcs.stores", JSON.stringify(stores)), [primaryStore, selectedStore]);
      const primary = {
        id: "example/service", source: { git: "https://github.com/example/service.git", path: "deploy/primary" },
        suggestedName: "service", name: { en: "Primary catalog card" }, provider: "cloudflare",
        description: { en: "An app from two Stores" },
        badge: { en: "Primary Store note" }, createdAt: now, updatedAt: now,
      };
      const selected = {
        ...primary, source: { ...primary.source, path: "deploy/selected" },
        name: { en: "Selected Store detail" }, provider: "aws",
        badge: { en: "Selected Store note" }, updatedAt: "2026-10-26T01:00:00.000Z",
      };
      await page.route(`${primaryStore}/tcs/v2/listings?**`, (route) => route.fulfill({ json: { items: [primary] } }));
      // The selected Store owns both its card and its detail. Simulate that
      // Store changing the module between its catalogue and detail responses.
      const selectedCard = { ...primary, name: { en: "Selected catalog card" } };
      await page.route(`${selectedStore}/tcs/v2/listings?**`, (route) => route.fulfill({ json: { items: [selectedCard] } }));
      await page.route(`${selectedStore}/tcs/v2/listings/example/service/reviews**`, (route) => route.fulfill({ json: { items: [] } }));
      const detailPath = `${selectedStore}/tcs/v2/listings/example/service`;
      const reading = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let detail: "different-module" | "same-module" | "unavailable" = "different-module";
      await page.route(detailPath, async (route) => {
        if (detail === "unavailable") return route.fulfill({ status: 503 });
        if (detail === "same-module") return route.fulfill({ json: { ...selected, source: primary.source } });
        reading.resolve();
        await release.promise;
        return route.fulfill({ json: selected });
      });

      async function chooseSelectedStore() {
        await page.goto("/new", { waitUntil: "domcontentloaded" });
        await page.getByRole("button", { name: "Display options", exact: true }).click();
        await page.getByRole("combobox", { name: "Store", exact: true }).selectOption(selectedStore);
        await expect(page.getByRole("button", { name: "Primary catalog card", exact: true })).toHaveCount(0);
        await page.getByRole("button", { name: "Selected catalog card", exact: true }).click();
      }
      const header = page.getByTestId("install-app-header");
      const primaryNote = header.getByText("Primary Store note", { exact: true });
      const selectedNote = header.getByText("Selected Store note", { exact: true });
      const mismatchedDetail = page.waitForResponse((response) => response.url() === detailPath && response.status() === 200);
      let pendingPrimaryNotes: number;
      try {
        await chooseSelectedStore();
        await reading.promise;
        pendingPrimaryNotes = await primaryNote.count();
      } finally {
        release.resolve();
      }
      await mismatchedDetail;
      await expect(page).toHaveURL((url) => url.searchParams.get("tcsBase") === selectedStore);
      await expect(header.getByRole("heading", { name: "Selected Store detail", exact: true })).toBeVisible();
      await expect(primaryNote).toHaveCount(0);
      await expect(selectedNote).toHaveCount(0);
      expect(pendingPrimaryNotes).toBe(0);
      await expandDetails(page, "install-source-fields");
      await expect(page.getByTestId("install-provenance")).toContainText("Module path deploy/primary");
      await expect(page.getByTestId("install-provenance")).toContainText("Store connection hint Cloudflare");

      detail = "same-module";
      await chooseSelectedStore();
      await expect(selectedNote).toBeVisible();
      await expect(primaryNote).toHaveCount(0);

      detail = "unavailable";
      const failedDetail = page.waitForResponse((response) => response.url() === detailPath && response.status() === 503);
      await chooseSelectedStore();
      await failedDetail;
      await expect(page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true })).toBeEnabled();
      await expandDetails(page, "install-source-fields");
      await expect(page.locator("#install-source-configuration")).toHaveCount(0);
      await expect(primaryNote).toHaveCount(0);
      await expect(selectedNote).toHaveCount(0);
      expect(f.mutations).toEqual([]);
    });

    test("a Store install link keeps its explicit module and shows matching setup hints", async ({ page }) => {
      const f = await detailFixture(page, base);
      const store = "https://store.example.test";
      const id = "tako/takos";
      const git = "https://github.com/tako0614/takos";
      const modulePath = "deploy/opentofu/cloudflare";
      const badgeText = "Cloudflare connection required";
      const detailPath = `${store}/tcs/v2/listings/${id}`;
      await page.route(`${detailPath}/reviews**`, (route) => route.fulfill({ json: { items: [] } }));
      await page.route(detailPath, (route) => route.fulfill({ json: {
        id, source: { git, path: modulePath }, suggestedName: "takos", provider: "cloudflare",
        name: { en: "Takos on the Store" }, description: { en: "A Store app" },
        badge: { en: badgeText }, createdAt: now, updatedAt: now,
      } }));
      const installedId = "cap_store_cloudflare_fixture";
      await page.route((url) => url.pathname === "/api/v1/apps" &&
        url.searchParams.get("projection") === "installed", (route) => route.fulfill({ json: {
          projection: "installed", complete: true,
          installedApps: [{ capsuleId: installedId, name: "takos", state: "installed", installedFrom: { url: git, path: modulePath } }],
        } }));
      const header = page.getByTestId("install-app-header");
      const badge = header.getByText(badgeText, { exact: true });
      const provenance = page.getByTestId("install-provenance");
      const existing = page.getByTestId("install-existing-apps");
      const alternateModule = "deploy/other/mismatch";
      for (const [path, sourcePath, expectedModule, matchesListing] of [
        [alternateModule, undefined, alternateModule, false],
        [".", undefined, ".", false],
        [modulePath, undefined, modulePath, true],
        [undefined, undefined, modulePath, true],
        [undefined, "apps/service", undefined, false],
      ] as const) {
        const search = new URLSearchParams({ tcsBase: store, tcsListing: id, git, ref: sourceCommit });
        if (path !== undefined) search.set("path", path);
        if (sourcePath !== undefined) search.set("sourcePath", sourcePath);
        await page.goto(`/new?${search}`);
        await expect(header.getByRole("heading", { name: "Takos on the Store", exact: true })).toBeVisible();
        if (matchesListing) {
          await expect(page.getByRole("button", { name: "Install another", exact: true })).toHaveCount(0);
          await page.getByTestId("install-separate-toggle").click();
        }
        await expect(page.getByTestId("install-start").getByRole("button", {
          name: matchesListing ? "Install another" : "Install", exact: true,
        })).toBeEnabled();
        await expect(badge).toHaveCount(matchesListing ? 1 : 0);
        await expandDetails(page, "install-source-fields");
        if (expectedModule && expectedModule !== ".") {
          await expect(provenance).toContainText(`Module path ${expectedModule}`);
        } else {
          await expect(provenance).not.toContainText(modulePath);
        }
        if (matchesListing) {
          await expect(provenance).toContainText("Store connection hint Cloudflare");
          await expect(existing.getByRole("link", { name: /^Manage app:/ })).toHaveAttribute("href", `/apps/${installedId}`);
        } else {
          await expect(provenance).not.toContainText("Store connection hint");
          await expect(existing).toHaveCount(0);
        }
      }
      expect(f.mutations).toEqual([]);

      await page.route("**/api/v1/install-plans", (route) => route.fulfill({ status: 503, json: { error: { code: "unavailable" } } }));
      const explicit = new URLSearchParams({
        tcsBase: store, tcsListing: id, git, ref: sourceCommit,
        sourcePath: "apps/service", path: alternateModule,
      });
      await page.goto(`/new?${explicit}`);
      await expect(header.getByRole("heading", { name: "Takos on the Store", exact: true })).toBeVisible();
      const request = page.waitForRequest((entry) => entry.method() === "POST" && new URL(entry.url()).pathname === "/api/v1/install-plans");
      await page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true }).click();
      expect((await request).postDataJSON()).toMatchObject({
        source: { path: "apps/service" }, options: { modulePath: alternateModule },
      });
    });

    test("one Store listing can choose a scanned configuration without losing its existing app or source", async ({ page }) => {
      const takoform = "registry.opentofu.org/tako0614/takoform";
      const defaultModule = "deploy/takoform";
      const alternateModule = "deploy/takoform-v2";
      const f = await detailFixture(page, base, false, false, "not_applicable", {
        modules: [
          { path: defaultModule, providers: [takoform], providerVersions: { [takoform]: "4.1.0" }, recommended: true },
          { path: alternateModule, providers: [takoform], providerVersions: { [takoform]: "5.0.0" } },
        ],
      });
      const git = "https://github.com/tako0614/yurucommu.git";
      const store = "https://store.example.test";
      const id = "tako/yurucommu";
      const detail = `${store}/tcs/v2/listings/${id}`;
      await page.route(`${detail}/reviews**`, (route) => route.fulfill({ json: { items: [] } }));
      await page.route(detail, (route) => route.fulfill({ json: {
        id, source: { git, path: defaultModule }, suggestedName: "yurucommu",
        name: { en: "Yurucommu" }, description: { en: "A Store app" },
        badge: { en: "Store configuration" }, createdAt: now, updatedAt: now,
      } }));
      const existingId = "cap_store_yurucommu_fixture";
      await page.route((url) => url.pathname === "/api/v1/apps" &&
        url.searchParams.get("projection") === "installed", (route) => route.fulfill({ json: {
          projection: "installed", complete: true,
          installedApps: [{ capsuleId: existingId, name: "yurucommu", state: "installed",
            installedFrom: { url: git, path: defaultModule } }],
        } }));
      await page.goto(`/new?${new URLSearchParams({ tcsBase: store, tcsListing: id, git, path: defaultModule, ref: sourceCommit })}`);
      const configuration = page.locator("#install-source-configuration");
      const existingApp = page.getByTestId("install-existing-apps");
      await expect(existingApp.getByRole("link", { name: /^Manage app:/ })).toHaveAttribute("href", `/apps/${existingId}`);
      const separate = page.getByTestId("install-separate-toggle");
      await expect(separate).toHaveAttribute("aria-expanded", "false");
      await expect(configuration).toHaveCount(0);
      await separate.click();
      await expandDetails(page, "install-source-fields");
      await expect(configuration).toHaveValue("store");
      await configuration.selectOption("choose");
      await expect(existingApp).toHaveCount(0);
      await expect(page.getByTestId("install-app-header").getByText("Store configuration", { exact: true })).toHaveCount(0);
      await page.reload({ waitUntil: "domcontentloaded" });
      await expandDetails(page, "install-source-fields");
      await expect(configuration).toHaveValue("choose");
      const ref = "abcdef0123456789abcdef0123456789abcdef01";
      const sourceRef = page.locator("#install-source-ref");
      await sourceRef.fill(ref);
      await configuration.selectOption("store");
      await expect(existingApp).toBeVisible();
      // A reload does not authorize a second installation. Returning to the
      // installed module shows its launcher again and keeps the version draft.
      await expect(separate).toHaveAttribute("aria-expanded", "false");
      await separate.click();
      await expandDetails(page, "install-source-fields");
      await configuration.selectOption("choose");
      await expect(sourceRef).toHaveValue(ref);
      expect(f.mutations).toEqual([]);
      await page.getByRole("button", { name: "Install", exact: true }).click();
      const chooser = installSheet(page).getByTestId("install-module-chooser");
      await expect(chooser.locator('[data-module-path="deploy/takoform"]')).toBeVisible();
      // Raw OpenTofu provider version constraints stay hidden on module cards.
      await expect(chooser).not.toContainText(/4\.1\.0|5\.0\.0/u);
      const alternate = chooser.getByRole("button", { name: /deploy\/takoform-v2/u });
      await expect(alternate).toBeVisible();
      expect(f.attempts.log.creates).toEqual([expect.objectContaining({ source: { url: git.slice(0, -4), ref } })]);
      expect(f.attempts.log.creates[0]).not.toHaveProperty("options.modulePath");
      expect(f.attempts.log.answers).toHaveLength(0);
      await alternate.click();
      await waitForPlan(page);
      expect(f.attempts.latest()?.options.modulePath).toBe(alternateModule);
      expect(f.attempts.log.creates).toHaveLength(1);
      expect(f.mutations.some((mutation) => mutation.endsWith("/apply"))).toBe(false);
    });

    test("a slow Store-only link keeps the chosen version through a failed detail read and Retry", async ({ page }) => {
      const f = await detailFixture(page, base);
      const store = "https://store.example.test";
      const id = "example/weekend";
      const detail = `${store}/tcs/v2/listings/${id}`;
      const release = Promise.withResolvers<void>();
      let reads = 0;
      await page.route(`${detail}/reviews**`, route => route.fulfill({ json: { items: [] } }));
      await page.route(detail, async route => {
        if (++reads === 1) {
          await release.promise;
          return route.fulfill({ status: 503 });
        }
        return route.fulfill({ json: {
          id, source: { git: "https://github.com/example/weekend.git", path: "deploy/site" },
          name: { en: "Weekend" }, createdAt: now, updatedAt: now,
        } });
      });
      await page.setViewportSize({ width: 375, height: 640 });
      await page.goto(`/new?${new URLSearchParams({ tcsBase: store, tcsListing: id })}`, { waitUntil: "domcontentloaded" });
      const ref = page.locator("#install-source-ref");
      const install = page.getByRole("button", { name: "Install", exact: true });
      try {
        await expect(page.getByTestId("install-source-fields")).toBeVisible({ timeout: 4_000 });
        await expandDetails(page, "install-source-fields");
        await ref.fill("v1.2.3");
        await expect(install).toBeDisabled();
        await ref.press("Enter");
        expect(f.mutations).toEqual([]);
      } finally {
        release.resolve();
      }
      const retry = page.getByRole("button", { name: "Retry Store details" });
      await expect(retry).toBeVisible();
      await expect(ref).toHaveValue("v1.2.3");
      await ref.fill("v1.2.4");
      await retry.click();
      await expect(install).toBeEnabled();
      await expect(ref).toHaveValue("v1.2.4");
      await expect(page.getByTestId("install-provenance")).toContainText("deploy/site");
      expect(reads).toBe(2);
      expect(f.mutations).toEqual([]);
    });

    test("retrying Store details preserves the requested configuration and source", async ({ page }) => {
      const f = await detailFixture(page, base);
      const git = "https://github.com/tako0614/yurucommu.git";
      const path = "deploy/takoform";
      const store = "https://store.example.test";
      const id = "tako/yurucommu";
      const detail = `${store}/tcs/v2/listings/${id}`;
      let reads = 0;
      await page.route(`${detail}/reviews**`, (route) => route.fulfill({ json: { items: [] } }));
      await page.route(detail, (route) => {
        reads += 1;
        if (reads === 1) return route.fulfill({ status: 503 });
        return route.fulfill({ json: {
          id, source: { git, path }, name: { en: "Yurucommu" }, createdAt: now, updatedAt: now,
        } });
      });
      await page.goto(`/new?${new URLSearchParams({
        tcsBase: store, tcsListing: id, git, path, chooseConfiguration: "1",
      })}`);
      await expandDetails(page, "install-source-fields");
      const configuration = page.locator("#install-source-configuration");
      const sourceRef = page.locator("#install-source-ref");
      const install = page.getByRole("button", { name: "Install", exact: true });
      await expect(configuration).toHaveValue("choose");
      await expect(install).toBeDisabled();
      await sourceRef.fill(sourceCommit);
      await page.getByRole("button", { name: "Retry Store details" }).click({ timeout: 5_000 });
      await expect(install).toBeEnabled();
      await expect(configuration).toHaveValue("choose");
      await expect(sourceRef).toHaveValue(sourceCommit);
      expect(reads).toBe(2);
      expect(f.mutations).toEqual([]);
    });

    for (const listingResponse of ["match", "unavailable", "different-repository", "no-module-hint"] as const) {
      test(`standalone Store handoff preserves its Git install with a ${listingResponse} listing`, async ({ page }) => {
        const provider = "registry.terraform.io/tako0614/takoform";
        const path = "deploy/takoform";
        const v2 = "deploy/takoform-v2";
        const f = await detailFixture(page, base, false, false, "estimated", {
          modules: [
            { path, providers: [provider], providerVersions: { [provider]: "4.1.0" }, recommended: true },
            { path: v2, providers: [provider], providerVersions: { [provider]: "5.0.0" } },
          ],
        });
        const git = "https://github.com/tako0614/yurucommu.git";
        const tcsBase = "https://store.example.test";
        const tcsListing = "tako/yurucommu";
        const detail = `${tcsBase}/tcs/v2/listings/${tcsListing}`;
        await page.route(`${detail}/reviews**`, (route) => route.fulfill({ json: { items: [] } }));
        await page.route(detail, (route) => listingResponse === "unavailable"
          ? route.fulfill({ status: 503 })
          : route.fulfill({ json: {
            id: tcsListing, source: {
              git: listingResponse === "different-repository" ? "https://github.com/example/other.git" : git, path,
            },
            name: { en: "Yurucommu" }, createdAt: now, updatedAt: now,
          } }));
        const link = new URLSearchParams({ git, name: "yurucommu" });
        if (listingResponse !== "no-module-hint") link.set("path", path);
        await page.goto(`/install?${link}#${new URLSearchParams({ tcsBase, tcsListing })}`);
        await expandDetails(page, "install-source-fields");
        const configuration = page.locator("#install-source-configuration");
        if (listingResponse === "match") {
          await configuration.selectOption("choose");
        } else {
          await expect(configuration).toHaveCount(0);
        }
        expect(f.attempts.log.creates).toHaveLength(0);
        await page.getByRole("button", { name: "Install", exact: true }).click();
        if (listingResponse === "match" || listingResponse === "no-module-hint") {
          await installSheet(page).getByTestId("install-module-chooser")
            .getByRole("button", { name: /deploy\/takoform-v2/u }).click();
        }
        await waitForPlan(page);
        expect(f.attempts.log.creates).toHaveLength(1);
        expect(f.attempts.log.creates[0]?.source).toEqual({ url: git });
        expect(f.attempts.log.creates[0]?.options?.modulePath).toBe(
          listingResponse === "match" || listingResponse === "no-module-hint" ? undefined : path,
        );
        expect(f.attempts.latest()?.options.modulePath).toBe(
          listingResponse === "match" || listingResponse === "no-module-hint" ? v2 : path,
        );
        expect(f.mutations.some((mutation) => mutation.endsWith("/apply"))).toBe(false);
      });
    }

    test("standalone Store handoff cannot replace a rejected external Git URL", async ({ page }) => {
      const f = await detailFixture(page, base);
      const tcsBase = "https://store.example.test";
      const tcsListing = "tako/yurucommu";
      let reads = 0;
      await page.route(`${tcsBase}/tcs/v2/listings/${tcsListing}`, (route) => {
        reads += 1;
        return route.fulfill({ status: 503 });
      });
      const link = new URLSearchParams({
        git: "http://not-an-https-source.example.test/yurucommu",
        path: "deploy/takoform",
        name: "yurucommu",
      });
      await page.goto(`/install?${link}#${new URLSearchParams({ tcsBase, tcsListing })}`);
      await expect(page.locator("#install-source-configuration")).toHaveCount(0);
      await expect(page.getByTestId("install-start")).toHaveCount(0);
      expect(reads).toBe(0);
      expect(f.attempts.log.creates).toEqual([]);
    });

    test("an install without a runtime pin retains both Host API methods", async ({ page }) => {
      const provider = "registry.terraform.io/tako0614/takoform";
      const path = "deploy/takoform";
      await detailFixture(page, base, false, false, "not_applicable", {
        modules: [{ path, providers: [provider] }],
        requirements: [{ provider, moduleLocalName: "takoform" }],
        variables: [],
        connections: () => [],
      });
      const git = "https://github.com/example/yurucommu.git";
      await page.goto(`/new?${new URLSearchParams({ git, ref: sourceCommit, path })}`);
      await page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true }).click();
      const row = connectionRows(page);
      await row.getByRole("button", { name: "Connect", exact: true }).click();
      await expect(row.locator("#connection-auth-method option")).toHaveText([
        "Host API v1",
        "Host API v2 (Provider 5)",
      ]);
    });

    test("a Host API v2 install can save its connection settings separately from the token", async ({ page }) => {
      const providerSource = "registry.terraform.io/tako0614/takoform";
      const path = "deploy/takoform-v2";
      const credentials = { id: "takoform", authMode: "host-v2-worker-token", secretPartition: "provider-credentials" };
      const connectionId = "conn_host_v2_fixture";
      const displayName = "Dedicated Host";
      const makeConnection = (provider: string) => ({
        id: connectionId, displayName, providerSource: canonicalProviderSource(provider), scope: "personal",
        ownerAccountId: "sub_portable_e2e", status: "verified", credentialRecipe: credentials,
      });
      let connection: ReturnType<typeof makeConnection> | undefined;
      let verified = false;
      const fixture = await detailFixture(page, base, false, false, "not_applicable", {
        modules: [{ path, providers: [providerSource], providerVersions: { [providerSource]: "5.0.0" } }],
        requirements: [{ provider: providerSource, moduleLocalName: "takoform", runtimeInputProviderVersion: "5.0.0", incompatibleConnectionsHidden: true }],
        variables: [],
        connections: () => verified && connection ? [connection] : [],
      });
      const saves: unknown[] = [];
      await page.route("**/api/v1/connections", (route) => {
        if (route.request().method() !== "POST") {
          return route.fulfill({ json: { connections: verified && connection ? [connection] : [] } });
        }
        const body = route.request().postDataJSON();
        saves.push(body);
        connection = makeConnection(body.provider);
        return route.fulfill({ status: 201, json: { connection: { ...connection, status: "pending" } } });
      });
      await page.route(`**/api/v1/connections/${connectionId}/test`, (route) => {
        verified = true;
        return route.fulfill({ json: { status: "verified" } });
      });
      const git = "https://github.com/example/yurucommu.git";
      await page.goto(`/new?${new URLSearchParams({ git, ref: sourceCommit, path })}`);
      await page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true }).click();
      const row = connectionRows(page);
      await row.getByRole("button", { name: "Connect", exact: true }).click();
      await expect(row).toContainText("cannot supply the settings required by registry.terraform.io/tako0614/takoform 5.0.0");
      await expect(row.locator("#connection-auth-method")).toHaveCount(0);
      await expect(row.getByRole("search")).toHaveCount(0);
      const token = row.locator("#connection-field-TAKOFORM_TOKEN");
      await expect(token).toHaveAttribute("type", "password");
      await token.fill("fixture-host-token");
      const providerConfig = {
        endpoint: "https://forms.example.test",
        host_api_root: "https://forms.example.test/apis/forms.takoform.com/v2",
        space: "fixture-space",
        store_id: "fixture-store",
        intent_store_slot: "fixture-slot",
      };
      const save = row.getByRole("button", { name: "Save connection", exact: true });
      await save.click();
      await expect(row.getByText(/Host endpoint.*required/i)).toBeVisible();
      expect(saves).toHaveLength(0);
      for (const [name, value] of Object.entries(providerConfig)) {
        await row.locator(`[name="field:config:${name}"]`).fill(value);
      }
      const endpoint = row.locator('[name="field:config:endpoint"]');
      await endpoint.fill("https://other.example.test");
      await expect(token).toHaveValue("");
      for (const name of ["host_api_root", "space", "store_id", "intent_store_slot"]) {
        await expect(row.locator(`[name="field:config:${name}"]`)).toHaveValue("");
      }
      await endpoint.fill(providerConfig.endpoint);
      for (const [name, value] of Object.entries(providerConfig)) {
        await row.locator(`[name="field:config:${name}"]`).fill(value);
      }
      await token.fill("fixture-host-token");
      await row.locator("#connection-display-name").fill(displayName);
      await save.click();
      await expect.poll(() => saves.length).toBe(1);
      expect(saves).toEqual([{
        provider: providerSource, credentialRecipe: credentials, displayName,
        scopeHints: { providerConfig }, values: { TAKOFORM_TOKEN: "fixture-host-token" },
      }]);
      await waitForPlan(page);
      expect(verified).toBe(true);
      expect(fixture.mutations).not.toContain(applyMutation);
      await expectNothingStored(page, "fixture-host-token");
    });

    test("a late install response cannot take over a different app's page", async ({ page }) => {
      const f = await detailFixture(page, base, false, false, "not_applicable", { holdSourceReading: () => true });
      const otherGit = "https://github.com/example/other-service.git";
      const otherApp = `/new?${new URLSearchParams({ git: otherGit, ref: sourceCommit, path: ".", name: "other-service" })}`;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      await page.route("**/api/v1/install-plans", async (route) => {
        const request = route.request();
        if (request.method() !== "POST" || request.postDataJSON().source.url === otherGit) return route.fallback();
        const attempt = f.attempts.handle({
          method: "POST",
          path: "/api/v1/install-plans",
          body: request.postDataJSON(),
          idempotencyKey: request.headers()["idempotency-key"],
        })!;
        f.mutations.push(attemptPost);
        await gate;
        return route.fulfill({ status: attempt.status, json: attempt.json });
      });
      try {
        await page.goto(otherApp);
        await expect(page.getByTestId("install-app-header")).toContainText("other-service");
        await page.evaluate((url) => {
          history.pushState(history.state, "", url);
          window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
        }, sourceUrl);
        await expect(page.getByTestId("install-app-header")).toContainText("cloudflare-service");
        await page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true }).click();
        await expect.poll(() => f.attempts.log.creates.length).toBe(1);
        const originalAttempt = f.attempts.latest()!.id;

        await page.goBack();
        await expect(page.getByTestId("install-app-header")).toContainText("other-service");
        const start = page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true });
        await expect(start).toBeEnabled();

        const reply = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/v1/install-plans" &&
          response.request().method() === "POST" && response.request().postDataJSON().source.url !== otherGit);
        release();
        await (await reply).finished();
        await start.click();
        await expect(page).toHaveURL((url) => url.searchParams.get("git") === otherGit &&
          url.searchParams.get("installPlan") === f.attempts.latest()?.id);
        expect(f.attempts.log.creates).toHaveLength(2);
        expect(f.attempts.log.creates[1]).toMatchObject({ source: { url: otherGit } });
        expect(f.mutations.some((mutation) => mutation.includes(`${originalAttempt}/`))).toBe(false);
      } finally {
        release();
      }
    });

    test("opening the app page creates nothing; Install reads the repository as one attempt", async ({ page }) => {
      let readingHeld = true;
      const f = await detailFixture(page, base, false, false, "estimated", { holdSourceReading: () => readingHeld });
      const errors: string[] = []; page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(sourceUrl);
      await expect(page.getByTestId("install-app-header")).toContainText("cloudflare-service");
      const provenance = page.getByTestId("install-provenance");
      const sourceDetails = page.getByTestId("install-source-fields").locator(":scope > summary");
      await expect(provenance).not.toBeVisible();
      await sourceDetails.click();
      await expect(provenance).toBeVisible();
      await expect(provenance).toContainText("github.com/example/cloudflare-service");
      // A pinned full commit reads as its short form.
      await expect(provenance).toContainText(sourceCommit.slice(0, 7));
      await expect(provenance).not.toContainText(sourceCommit);
      await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
      // A Git link has no publisher description: avoid the generic install boilerplate.
      await expect(page.locator('[data-testid="install-app-header"] > div > p:not(.iv-provenance)')).toHaveCount(0);
      await expect(page.getByRole("link", { name: "Back to Git", exact: true }))
        .toHaveAttribute("href", "/new?entry=git");
      await expect(page.getByTestId("install-start")).not.toContainText("Nothing is created in your cloud yet");
      await sourceDetails.click();
      await captureInstallState(page, "app-not-installed");
      await page.waitForTimeout(500);
      expect(f.mutations).toEqual([]);

      await page.getByRole("button", { name: "Install", exact: true }).click();
      // Preparation shows the 3-stage progress card on the same screen and offers no Apply.
      const progress = installSheet(page).getByTestId("install-progress");
      await expect(progress).toContainText("Fetching this app…");
      await expect(page).toHaveURL(/[?&]installPlan=gip_[0-9a-f]{16}/u);
      await expect(planPreview(page).getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
      await expect(page.getByTestId("install-apply-reason")).toHaveCount(0);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(installSheet(page).getByTestId("install-planned-resources")).toContainText("Shown after reading the repository.");
      await captureInstallState(page, "app-reading");
      expect(f.mutations.filter((m) => m === attemptPost)).toHaveLength(1);
      expect(f.attempts.log.creates).toEqual([{
        mode: "attempt",
        source: { url: "https://github.com/example/cloudflare-service.git", ref: sourceCommit },
        options: { modulePath: ".", runnerProfileId: "portable-customer" },
      }]);
      // Keep reading stable through the UI checks and captures, then release
      // it through the normal reconcile phases. Reading never applies anything;
      // the Plan itself is covered by the two-decision case.
      readingHeld = false;
      await expect(installSheet(page).getByTestId("install-selected-configuration")).toHaveText("Selected", { timeout: 30_000 });
      expect(f.mutations.some((m) => /\/(apply|approve)$/u.test(m))).toBe(false);
      expect(errors).toEqual([]);
    });
    for (const [width, height, scale] of [
      [320, 640, 200], [320, 568, 200], [568, 320, 200], [740, 360, 150], [640, 320, 100],
    ] as const) {
      test(`install keeps its next action visible at ${width}×${height} and ${scale}% text`, async ({ page }) => {
        const f = await detailFixture(page, base, true);
        await page.setViewportSize({ width, height });
        await page.goto(sourceUrl);
        const title = page.getByRole("heading", { level: 1, name: "cloudflare-service", exact: true });
        await expect(title).toBeVisible();
        await page.evaluate((size) => { document.documentElement.style.fontSize = size + "%"; }, scale);
        const header = page.getByTestId("install-app-header");
        expect(await title.evaluate((node) => {
          const line = parseFloat(getComputedStyle(node).lineHeight);
          return node.getBoundingClientRect().height / line;
        })).toBeLessThan(2.1);
        const install = page.getByRole("button", { name: "Install", exact: true });
        expect(await install.evaluate((button) => {
          const rect = button.getBoundingClientRect();
          const app = button.closest("article")!.getBoundingClientRect();
          return rect.left >= app.left && rect.right <= app.right &&
            rect.top >= document.querySelector(".topbar")!.getBoundingClientRect().bottom &&
            rect.bottom <= document.querySelector(".mobile-tabs")!.getBoundingClientRect().top;
        })).toBe(true);
        await expect(header).toBeInViewport();
        const back = page.getByRole("link", { name: "Back to Git", exact: true });
        await expect(back).toHaveAttribute("href", "/new?entry=git");
        expect(await back.evaluate((link) => {
          const box = link.getBoundingClientRect();
          const arrow = link.querySelector("svg")!.getBoundingClientRect();
          return box.width >= 44 && box.height >= 44 &&
            arrow.left >= box.left && arrow.right <= box.right &&
            link.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
        })).toBe(true);
        await install.click();
        const connect = connectionRows(page).getByRole("button", { name: "Connect", exact: true });
        await expect(connect).toBeVisible();
        expect(await connect.evaluate((button) => {
          const rect = button.getBoundingClientRect();
          return rect.top >= document.querySelector(".topbar")!.getBoundingClientRect().bottom &&
            rect.bottom <= document.querySelector(".mobile-tabs")!.getBoundingClientRect().top;
        })).toBe(true);
        await expect(planPreview(page).getByRole("button", { name: "Install", exact: true }))
          .toHaveAccessibleDescription("Connect a cloud account.");
        await connect.click();
        await expect(page.getByTestId("install-configuration").locator(".wc-form").first()).toBeVisible();
        await expectNoHorizontalOverflow(page, `connection form at ${scale}% text`);
        expect(f.continued()).toBeUndefined();
        expect(f.mutations.some((m) => m.endsWith("/apply"))).toBe(false);
      });
    }

    test("connects a missing provider inline, keeps settings, and submits the verified binding", async ({ page }) => {
      const f = await detailFixture(page, base, true);
      await page.setViewportSize({ width: 390, height: 844 });
      const errors: string[] = []; page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(sourceUrl);
      await expect(installSheet(page)).toHaveCount(0);
      const sheet = await openInstallSheet(page);
      await expect(sheet).toHaveAttribute("data-install-state", "connections");
      await expect(page.getByTestId("install-apply-reason")).toHaveText("Connect a cloud account.");
      await expect(planPreview(page).getByRole("button", { name: "Install", exact: true })).toBeDisabled();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      expect(f.continued()).toBeUndefined();
      expect(f.mutations.some((m) => m.endsWith("/apply"))).toBe(false);
      await expandDetails(page, "install-customization");
      await expect(sheet.getByRole("textbox", { name: domainField })).toHaveValue("default.example.com");
      await sheet.getByRole("textbox", { name: domainField }).fill("chosen.example.com");
      expect(f.continued()).toBeUndefined();
      // Editing an optional field cannot make a missing account go away.
      await expect(sheet).toHaveAttribute("data-install-state", "connections");
      const nextStep = sheet.getByTestId("install-apply-reason");
      await expect(nextStep).toHaveCount(1);
      await expect(nextStep).toHaveText("Connect a cloud account.");
      await expect(planPreview(page).getByRole("button", { name: "Install", exact: true }))
        .toHaveAccessibleDescription("Connect a cloud account.");

      const row = connectionRows(page);
      await expect(row).toHaveCount(1);
      await expect(row).toHaveAttribute("data-connection-state", "missing");
      await expect(row).toContainText("Not connected");
      await expect(row.locator("select")).toHaveCount(0);
      const connect = row.getByRole("button", { name: "Connect", exact: true });
      await expect(connect).toHaveAttribute("aria-expanded", "false");
      const formId = await connect.getAttribute("aria-controls");
      expect(formId).toMatch(/^install-connect-[A-Za-z0-9_-]+$/u);
      // The row toggle keeps its identity while its label changes.
      const toggle = row.locator(`button[aria-controls="${formId}"]`);
      const form = page.locator(`[id="${formId}"]`);
      await expect(form).toHaveCount(0);
      await captureInstallState(page, "app-sheet-missing-connection");
      // Connecting happens in the row itself; opening the form must not
      // suspend and remount the whole screen.
      await sheet.evaluate((element) => element.setAttribute("data-e2e-mounted", "before-connect"));
      await toggle.click();
      await expect(form).toBeVisible();
      await expect(form.getByText("Add a connection", { exact: true })).toBeVisible();
      const originalViewport = page.viewportSize()!;
      await page.setViewportSize({ width: 320, height: 640 });
      await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
      const connectionName = form.getByRole("textbox", { name: /Connection name/u });
      await toggle.focus();
      await connectionName.focus();
      await expect.poll(() => connectionName.evaluate((field) => {
        const box = field.getBoundingClientRect();
        return box.top >= document.querySelector(".topbar")!.getBoundingClientRect().bottom &&
          box.bottom <= document.querySelector(".mobile-tabs")!.getBoundingClientRect().top;
      })).toBe(true);
      await page.evaluate(() => { document.documentElement.style.fontSize = ""; });
      await page.setViewportSize(originalViewport);
      await expect(sheet).toHaveAttribute("data-e2e-mounted", "before-connect");
      await expect(row.locator(".iv-inline-connect")).toHaveCount(1);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(form).toHaveClass(/\biv-inline-connect\b/u);
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expect(toggle).toHaveText("Close");
      expect(f.continued()).toBeUndefined();
      // The form is limited to the row's provider: no top-level provider switcher, only its own sign-in methods.
      await expect(form.locator("#connection-provider")).toHaveCount(0);
      const methods = await form.locator("#connection-auth-method option").allTextContents();
      expect(methods.length).toBeGreaterThan(0);
      for (const method of methods) expect(method).not.toContain("\u2014");
      await expect(form.locator("#connection-field-CLOUDFLARE_API_TOKEN")).toBeVisible();
      await expectNoHorizontalOverflow(page, "inline connection form at 390px");
      expect(await form.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      await captureInstallState(page, "app-inline-connect");

      // Closing the row keeps every setting already typed in the sheet.
      await toggle.click();
      await expect(form).toHaveCount(0);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(toggle).toBeFocused();
      await expandDetails(page, "install-customization");
      await expect(sheet.getByRole("textbox", { name: domainField })).toHaveValue("chosen.example.com");

      await toggle.click();
      await form.locator("#connection-field-CLOUDFLARE_API_TOKEN").fill("fixture-only-token");
      await form.locator("#connection-field-CLOUDFLARE_ACCOUNT_ID").fill("fixture-account");
      await form.getByRole("button", { name: "Save connection", exact: true }).click();
      // Saved, tested once, then offered (and chosen) for this row; the form closes.
      await expect(row).toHaveAttribute("data-connection-state", "connected");
      await expect(row).toContainText("Connected");
      await expect(row).toContainText("My Cloudflare");
      await expect(form).toHaveCount(0);
      await expect(toggle).toHaveText("Connect another account");
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      // The form that held focus is gone; focus returns to the row toggle.
      await expect(toggle).toBeFocused();
      await expect(page.getByTestId("install-connections")).not.toContainText("Review installation");
      expect(f.mutations.filter((m) => m === "POST /api/v1/connections")).toHaveLength(1);
      expect(f.mutations.filter((m) => m === "POST /api/v1/connections/conn_inline_fixture/test")).toHaveLength(1);
      await expandDetails(page, "install-customization");
      await expect(sheet.getByRole("textbox", { name: domainField })).toHaveValue("chosen.example.com");

      // Nothing else to press: with the connection in place the Plan is made.
      await waitForPlan(page);
      await expect(sheet).toHaveAttribute("data-install-state", "review");
      // Only the edited value travels, and only in the confirming answer.
      expect(f.continued()?.variables).toEqual({ domain: "chosen.example.com" });
      expect(f.attempts.latest()?.options.providerBindings ?? []).toEqual([]);
      expect(f.attempts.log.answers.filter((answer) => JSON.stringify(answer).includes("chosen.example.com"))).toHaveLength(1);
      expect(f.mutations).not.toContain(applyMutation);
      await expectNothingStored(page, "fixture-only-token", "chosen.example.com");
      expect(errors).toEqual([]);
    });
    test("a late connection error stays visible after closing the form without changing the selected account", async ({ page }) => {
      const existing = { ...PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS[1], id: "pc_existing", displayName: "Existing account", status: "verified" };
      const f = await detailFixture(page, base, true, false, "not_applicable", {
        connections: () => [existing],
        variables: [{ name: "region", type: "string", required: true, sensitive: false }],
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let testing = false;
      await page.route("**/api/v1/connections/conn_inline_fixture/test", async (route) => {
        testing = true;
        await gate;
        await route.fulfill({ json: { status: "pending" } });
      });
      await page.goto(sourceUrl);
      await openInstallSheet(page);
      await expandDetails(page, "install-customization");
      const row = page.getByTestId("install-resolved-connections").getByTestId("install-required-connection");
      await expect(row).toContainText("Existing account");
      await row.getByRole("button", { name: "Connect another account", exact: true }).click();
      const form = row.locator(".iv-inline-connect");
      await form.locator("#connection-field-CLOUDFLARE_API_TOKEN").fill("fixture-only-token");
      await form.locator("#connection-field-CLOUDFLARE_ACCOUNT_ID").fill("fixture-account");
      await form.getByRole("button", { name: "Save connection", exact: true }).click();
      await expect.poll(() => testing).toBe(true);
      try {
        await row.getByRole("button", { name: "Close", exact: true }).click();
        await expect(form).toHaveCount(0);
      } finally {
        release();
      }
      await expect(row.getByRole("alert")).toBeVisible();
      await expect(form).toHaveCount(0);
      await expect(row).toContainText("Existing account");
      await expect(row).toHaveAttribute("data-connection-state", "connected");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      expect(f.mutations).not.toContain(applyMutation);
      await expectNothingStored(page, "fixture-only-token");
    });
    test("several connections ask for a choice that is answered as the exact provider tuple", async ({ page }) => {
      const others = [
        { id: "pc_account_a", providerSource: cloudflare, displayName: "Cloudflare account A", status: "verified", scope: "workspace", workspaceId: "ws_alpha" },
        { id: "pc_account_b", providerSource: cloudflare, displayName: "Cloudflare account B", status: "verified", scope: "workspace", workspaceId: "ws_alpha" },
      ];
      const f = await detailFixture(page, base, true, false, "not_applicable", { connections: () => others });
      await page.goto(sourceUrl);
      const sheet = await openInstallSheet(page);
      const row = connectionRows(page);
      await expect(row).toContainText("Not selected");
      const choice = row.getByRole("combobox", { name: /Host \/ account/u });
      await expect(choice).toHaveValue("");
      await expect(choice.locator("option")).toContainText(["Cloudflare account A", "Cloudflare account B"]);
      await expect(sheet).toHaveAttribute("data-install-state", "connections");
      await expect(sheet.getByTestId("install-apply-reason")).toHaveText("Choose a connection to continue.");
      await choice.selectOption("pc_account_b");
      await expect(row).toHaveAttribute("data-connection-state", "connected");
      await expect(row).toContainText("✓ Connected");
      await waitForPlan(page);
      expect(f.attempts.log.answers).toEqual([
        {
          expectedGeneration: expect.any(Number),
          providerBindings: [{ provider: cloudflare, moduleLocalName: "cloudflare", connectionId: "pc_account_b" }],
        },
        { expectedGeneration: expect.any(Number), continue: true },
      ]);
    });
    test("hosting on a second Cloudflare account does not register it as an execution destination", async ({ page }) => {
      const workspace = { id: "ws_alpha", handle: "alpha", displayName: "My Space", type: "personal",
        ownerUserId: "sub_portable_e2e", createdAt: now, updatedAt: now };
      const connections = [
        { id: "pc_account_a", providerSource: cloudflare, displayName: "Cloudflare account A", status: "verified", scope: "workspace", workspaceId: workspace.id },
        { id: "pc_account_b", providerSource: cloudflare, displayName: "Cloudflare account B", status: "verified", scope: "workspace", workspaceId: workspace.id },
      ];
      const f = await detailFixture(page, base, true, false, "not_applicable", {
        connections: () => connections,
        runnerConnectionNames: { "portable-customer": "Cloudflare account A" },
      });
      const registrationWrites: string[] = [];
      await page.route(url => url.pathname === "/api/v1/workspaces", route => route.fulfill({ json: {
        workspaces: [workspace], returned: 1, limit: 50, truncated: false,
      } }));
      await page.route(url => url.pathname === "/api/v1/runner-registrations", route => {
        if (route.request().method() !== "GET") registrationWrites.push(route.request().method());
        return route.fulfill({ json: { options: [], registrations: [] } });
      });

      await page.goto("/account#runner-settings");
      const panel = page.locator("#runner-settings");
      await expect(panel.getByRole("combobox", { name: "Run installations on" }))
        .toHaveValue("portable-customer");
      await openRunnerRegistrationDetails(page);
      const personal = panel.getByRole("region", { name: "Execution destinations for personal installs" });
      await expect(personal).toContainText("A cloud connection can host an app, but does not by itself provide an execution destination");
      await expect(personal.getByRole("link", { name: "View hosting connections" }))
        .toHaveAttribute("href", "/connections");
      await expect(personal.getByRole("button", { name: "Register this connection for execution" })).toHaveCount(0);

      await page.goto(sourceUrl);
      const sheet = await openInstallSheet(page);
      const choice = connectionRows(page).getByRole("combobox", { name: /Host \/ account/u });
      await expect(choice.locator("option")).toContainText(["Cloudflare account A", "Cloudflare account B"]);
      await choice.selectOption("pc_account_b");
      await waitForPlan(page);
      expect(f.attempts.log.creates[0]).toMatchObject({ options: { runnerProfileId: "portable-customer" } });
      expect(f.attempts.log.answers[0]).toMatchObject({ providerBindings: [
        { provider: cloudflare, moduleLocalName: "cloudflare", connectionId: "pc_account_b" },
      ] });
      await expect(sheet).toHaveAttribute("data-install-state", "review");
      expect(registrationWrites).toEqual([]);
    });
    test("OAuth keeps settings mounted and uses the verified returned connection", async ({ page, context }) => {
      const f = await detailFixture(page, base, true, true);
      await context.route("https://dash.cloudflare.test/**", (route) => route.fulfill({ contentType: "text/html", body: "<h1>Authorize Cloudflare</h1>" }));
      await page.goto(sourceUrl);
      const sheet = await openInstallSheet(page);
      await expandDetails(page, "install-customization");
      await sheet.getByRole("textbox", { name: domainField }).fill("oauth-chosen.example.net");
      // Optional settings stay available through the customization disclosure.
      await expect(sheet.getByTestId("install-optional-settings")).toBeVisible();
      await sheet.getByLabel("Custom domain", { exact: false }).fill("custom.example.org");
      const row = connectionRows(page);
      await row.getByRole("button", { name: "Connect", exact: true }).click();
      const form = row.locator(".iv-inline-connect");
      await expect(form).toBeVisible();
      await expect(form.locator("#connection-field-CLOUDFLARE_API_TOKEN")).toBeHidden();
      const popupEvent = context.waitForEvent("page");
      await form.getByRole("button", { name: "Connect Cloudflare", exact: true }).click();
      const popup = await popupEvent;
      await expect(popup.getByRole("heading")).toHaveText("Authorize Cloudflare");
      await popup.goto(new URL("/api/v1/connections/oauth/cloudflare/callback?state=opaque-fixture-state&code=fixture", page.url()).toString());
      // The OAuth connection arrives verified: chosen for the row without a test.
      await expect(row).toHaveAttribute("data-connection-state", "connected");
      await expect(form).toHaveCount(0);
      await expect(page.getByTestId("install-connections")).not.toContainText("Review installation");
      await expandDetails(page, "install-customization");
      await expect(sheet.getByRole("textbox", { name: domainField })).toHaveValue("oauth-chosen.example.net");
      await expect(sheet.getByLabel("Custom domain", { exact: false })).toHaveValue("custom.example.org");
      await waitForPlan(page);
      expect(f.continued()?.variables).toEqual({ domain: "oauth-chosen.example.net", custom_domain: "custom.example.org" });
      expect(f.mutations.some((entry) => entry === "POST /api/v1/connections")).toBe(false);
      expect(f.mutations.some((entry) => entry.endsWith("/test"))).toBe(false);
      await expectNothingStored(page, "oauth-chosen.example.net", "opaque-fixture-state");
    });
    test("a late OAuth adoption never selects or reports an error on a replacement install", async ({ page, context }) => {
      // The same provider row exists in both attempts. The new one does not
      // offer the connection the user authorized for the previous attempt.
      const f = await detailFixture(page, base, true, true, "estimated", { connections: () => [] });
      await context.route("https://dash.cloudflare.test/**", (route) =>
        route.fulfill({ contentType: "text/html", body: "<h1>Authorize Cloudflare</h1>" }));
      await page.goto(sourceUrl);
      await openInstallSheet(page);
      const row = connectionRows(page);
      await row.getByRole("button", { name: "Connect", exact: true }).click();
      const popupEvent = context.waitForEvent("page");
      await row.getByRole("button", { name: "Connect Cloudflare", exact: true }).click();
      const popup = await popupEvent;
      await expect(popup.getByRole("heading")).toHaveText("Authorize Cloudflare");
      const previous = f.attempts.latest()!;
      const previousPath = `/api/v1/install-plans/${previous.id}`;
      const pending = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const settled = Promise.withResolvers<void>();
      const onSettled = (request: { url: () => string }) => {
        if (new URL(request.url()).pathname === previousPath) settled.resolve();
      };
      page.on("requestfinished", onSettled);
      page.on("requestfailed", onSettled);
      await page.route((url) => url.pathname === previousPath, async (route) => {
        expect(route.request().method()).toBe("GET");
        pending.resolve();
        await release.promise;
        await route.fallback();
      }, { times: 1 });
      try {
        await popup.goto(new URL("/api/v1/connections/oauth/cloudflare/callback?state=opaque-fixture-state&code=fixture", page.url()).toString());
        await pending.promise;
        expect(f.attempts.handle({
          method: "POST", path: "/api/v1/install-plans", idempotencyKey: "new-oauth-attempt-fixture",
          body: { mode: "attempt", source: previous.source, capsule: { name: "next-oauth-install" } },
        })?.status).toBe(201);
        const second = f.attempts.latest()!.id;
        expect(second).not.toBe(previous.id);
        // The second tab has already reached the same provider requirement.
        // Reopening a draft that is still reading its source would show only Continue.
        const path = `/api/v1/install-plans/${second}`;
        for (let i = 0; i < 2; i++) {
          expect(f.attempts.handle({ method: "POST", path: `${path}/reconcile` })?.status).toBe(200);
        }
        expect(f.attempts.handle({ method: "GET", path })?.json).toMatchObject({
          userAction: { kind: "provide_inputs", connections: [{ provider: cloudflare }] },
        });
        const writes = [...f.mutations];
        const nextRead = page.waitForResponse((response) =>
          response.request().method() === "GET" &&
          new URL(response.url()).pathname === `/api/v1/install-plans/${second}` && response.ok());
        await page.evaluate((id) => {
          const url = new URL(location.href);
          url.searchParams.set("installPlan", id);
          history.pushState(history.state, "", url);
          window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
        }, second);
        await nextRead;
        await expect(page).toHaveURL((url) => url.searchParams.get("installPlan") === second);
        await expect(row.getByRole("button", { name: "Connect", exact: true })).toBeVisible();
        release.resolve();
        await settled.promise;
        await expect(row).toContainText("Not connected");
        await expect(row.getByRole("alert")).toHaveCount(0);
        await expect(row.locator(".iv-inline-connect")).toHaveCount(0);
        expect(f.mutations).toEqual(writes);
        expect(f.attempts.latest()?.options.providerBindings ?? []).toEqual([]);
        expect(f.mutations).not.toContain(applyMutation);
      } finally {
        release.resolve();
        page.off("requestfinished", onSettled);
        page.off("requestfailed", onSettled);
      }
    });
    test("OAuth failure and cancel leave settings editable and allow retry", async ({ page, context }) => {
      const f = await detailFixture(page, base, true, true);
      await context.route("https://dash.cloudflare.test/**", (route) => route.fulfill({ contentType: "text/html", body: "<h1>Authorize Cloudflare</h1>" }));
      await page.goto(sourceUrl);
      const sheet = await openInstallSheet(page);
      await expandDetails(page, "install-customization");
      await sheet.getByRole("textbox", { name: domainField }).fill("retry.example.net");
      const row = connectionRows(page);
      const formId = await row.getByRole("button", { name: "Connect", exact: true }).getAttribute("aria-controls");
      const toggle = row.locator(`button[aria-controls="${formId}"]`);
      await toggle.click();
      const form = row.locator(".iv-inline-connect");
      const popupEvent = context.waitForEvent("page");
      await form.getByRole("button", { name: "Connect Cloudflare", exact: true }).click();
      const popup = await popupEvent;
      await expect(popup.getByRole("heading")).toHaveText("Authorize Cloudflare");
      await popup.goto(new URL("/api/v1/connections/oauth/cloudflare/callback?state=opaque-fixture-state&error=access_denied", page.url()).toString());
      await expect(form.getByText("Connection was not completed.", { exact: false })).toBeVisible();
      await expect(row).toHaveAttribute("data-connection-state", "missing");
      await expect(form.getByRole("button", { name: "Connect Cloudflare", exact: true })).toBeEnabled();
      await form.getByRole("button", { name: "Connect Cloudflare", exact: true }).click();
      await form.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(form.getByRole("button", { name: "Connect Cloudflare", exact: true })).toBeEnabled();
      await expect(toggle).toHaveText("Close");
      // One Close per row: the row toggle closes the form and keeps focus.
      await expect(form.getByRole("button", { name: "Close", exact: true })).toHaveCount(0);
      await toggle.click();
      await expect(form).toHaveCount(0);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(toggle).toHaveText("Connect");
      await expect(toggle).toBeFocused();
      await expandDetails(page, "install-customization");
      await expect(sheet.getByRole("textbox", { name: domainField })).toHaveValue("retry.example.net");
      await expect(sheet).toHaveAttribute("data-install-state", "connections");
      expect(f.continued()).toBeUndefined();
    });
    test("a required passcode is entered once, masked at mobile and desktop widths, and sent only in the confirming answer", async ({ page }) => {
      await page.clock.install();
      await page.setViewportSize({ width: 390, height: 844 });
      const f = await detailFixture(page, base, false, false, "not_applicable", {
        variables: [{ name: "access_code", type: "string", required: true, sensitive: true,
          label: { en: "Deployment passcode", ja: "デプロイ用パスコード" } }],
      });
      await page.goto(sourceUrl);
      const sheet = await openInstallSheet(page);
      const secret = sheet.getByLabel(/^Deployment passcode/u);
      await expect(secret).toBeVisible();
      await expect(secret).toHaveAttribute("type", "password");
      await expect(secret).toHaveValue("");
      await expectNoHorizontalOverflow(page, "required passcode at 390px");
      await page.setViewportSize({ width: 1440, height: 1000 });
      await expect(secret).toBeVisible();
      await expect(secret).toHaveAttribute("type", "password");
      await expectNoHorizontalOverflow(page, "required passcode at 1440px");
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(sheet).toContainText("Hidden in this browser. Sent only after you confirm.");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      // Until the setting is in, the preview keeps the definition's resource
      // details and the next needed input visible.
      const preview = planPreview(page);
      await expect(preview.getByRole("button", { name: "Install", exact: true })).toBeDisabled();
      await expect(page.getByTestId("install-apply-reason")).toHaveText("Fill in the required settings");
      const planned = installSheet(page).getByTestId("install-planned-resources");
      await expect(planned.locator("li").first()).not.toBeVisible();
      await expandDetails(page, "install-planned-resources");
      await expect(planned.locator('li[data-resource-type="cloudflare_workers_script"]')).toBeVisible();
      await expect(planned.locator('li[data-resource-type="cloudflare_d1_database"]')).toContainText("×2");
      await page.clock.runFor(1_500);
      expect(f.continued()).toBeUndefined();
      // Typed text counts once its field is left (Enter here).
      await secret.fill("fixture-secret-value");
      await expect(page.getByTestId("install-apply-reason")).toHaveText("Checked once you finish typing");
      await page.clock.runFor(1_200);
      expect(f.continued()).toBeUndefined();
      await secret.press("Enter");
      await waitForPlan(page);
      expect(f.continued()?.variables).toEqual({ access_code: "fixture-secret-value" });
      const carrying = f.attempts.log.answers.filter((answer) => JSON.stringify(answer).includes("fixture-secret-value"));
      expect(carrying).toEqual([f.continued()]);
      expect(JSON.stringify(f.attempts.log.creates)).not.toContain("fixture-secret-value");
      await expectNothingStored(page, "fixture-secret-value");
    });
    test("default configuration keeps editors and infrastructure folded and shows Install without a price", async ({ page }) => {
      const f = await detailFixture(page, base, false, false, "estimated");
      await page.goto(sourceUrl);
      await openInstallSheet(page);
      const review = await waitForPlan(page);
      await expect(page.getByTestId("install-details")).not.toHaveAttribute("open", "");
      await expect(page.getByTestId("install-version")).not.toBeVisible();
      await expect(page.getByTestId("install-version-choice").locator(":scope > summary")).toContainText("0123456");
      await expect(page.getByTestId("install-customization")).not.toHaveAttribute("open", "");
      await expect(page.getByTestId("install-selected-configuration")).not.toBeVisible();
      await expect(page.getByTestId("install-app-name")).not.toBeVisible();
      await expect(page.getByTestId("install-optional-settings").locator("input").first()).not.toBeVisible();
      await expect(installSheet(page).getByTestId("install-plan-resources")).not.toBeVisible();
      await expect(review.getByTestId("install-plan-cost")).toHaveCount(0);
      await expectNoPrice(page.locator("main"));
      await expect(installSheet(page).locator('.iv-change-counts[aria-label="Changes"]')).not.toBeVisible();
      for (const width of [320, 375, 414, 768]) {
        await page.setViewportSize({ width, height: 900 });
        await expectNoHorizontalOverflow(page, `default install at ${width}px`);
      }
      for (const theme of ["light", "dark"]) {
        await page.evaluate((theme) => { localStorage.setItem("tg_theme", theme); document.documentElement.dataset.theme = theme; }, theme);
        await captureInstallState(page, `install-default-${theme}`);
      }
      await expandDetails(page, "install-resource-details");
      await expect(installSheet(page).getByTestId("install-plan-resources")).toBeVisible();
      await expect(installSheet(page).locator('.iv-change-counts[aria-label="Changes"]')).toBeVisible();
      expect(f.mutations).not.toContain(applyMutation);
      await expandDetails(page, "install-customization");
      await expandDetails(page, "install-version-choice");
      await expect(page.getByTestId("install-version")).toBeVisible();
      await page.getByTestId("install-version").focus();
      await page.keyboard.press("Tab");
      expect(f.attempts.log.creates).toHaveLength(1);
      await page.getByTestId("install-version-choice").locator(":scope > summary").click();
      const configuration = page.getByTestId("install-customization").locator(":scope > summary");
      await configuration.click();
      const appHeading = page.getByRole("heading", { name: "cloudflare-service", exact: true });
      for (const width of [375, 1024]) {
        await page.setViewportSize({ width, height: 900 });
        await configuration.focus();
        const before = await documentPosition(appHeading);
        await configuration.press("Enter");
        await expect(page.getByTestId("install-app-name")).toBeVisible();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        expect(await documentPosition(appHeading)).toEqual(before);
        await configuration.press("Enter");
        await expect(page.getByTestId("install-app-name")).not.toBeVisible();
        await expect(configuration).toBeFocused();
      }
    });
    test("the first tap from a focused setting submits once without moving Install under the pointer", async ({ page }) => {
      await page.setViewportSize({ width: 375, height: 812 });
      const fixture = await detailFixture(page, base, false, false, "rated_zero", {
        variables: [{ name: "domain", type: "string", required: true, sensitive: false, label: { en: "Domain" } }],
        resources: [],
        backgroundInstall: () => ({ stage: "preparing" }),
      });
      await page.goto(sourceUrl);
      const sheet = await openInstallSheet(page);
      const field = sheet.getByRole("textbox", { name: domainField });
      await expect(field).toBeVisible();
      const fieldTop = await documentPosition(field);
      await field.fill("chosen.example.test");
      const install = sheet.getByRole("button", { name: "Install", exact: true });
      await expect(install).toBeEnabled();
      await expect(field).toBeFocused();
      expect(await documentPosition(field)).toEqual(fieldTop);
      // Use the original physical point. Blurring or re-finding the button
      // before pointerup can conceal a layout shift that loses the click.
      const box = (await install.boundingBox())!;
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      await expect(page.getByTestId("background-install-progress")).toContainText("You can close this tab");
      expect(fixture.attempts.log.answers).toEqual([expect.objectContaining({
        installWhenReady: true, continue: true, variables: { domain: "chosen.example.test" },
      })]);
      expect(fixture.mutations.filter((entry) => entry.includes("/apply") || entry.includes("/approve"))).toEqual([]);
    });

    test("a first click on a setting without background install still reaches the cost review", async ({ page }) => {
      await page.setViewportSize({ width: 320, height: 680 });
      await page.clock.install();
      const f = await detailFixture(page, base, false, false, "estimated", {
        variables: [{ name: "domain", type: "string", required: true, sensitive: false, label: { en: "Domain" } }],
      });
      await page.goto(sourceUrl);
      const sheet = await openInstallSheet(page);
      const field = sheet.getByRole("textbox", { name: domainField });
      await field.fill("quoted.example.test");
      const install = sheet.getByRole("button", { name: "Install", exact: true });
      await expect(install).toBeEnabled();
      await expect(field).toBeFocused();
      // A preview after the debounce would not prove the click got through.
      await install.evaluate((button) => button.addEventListener("click", () => {
        document.body.dataset.installClicks = String(Number(document.body.dataset.installClicks ?? 0) + 1);
      }));
      const box = (await install.boundingBox())!;
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      expect(await page.locator("body").getAttribute("data-install-clicks")).toEqual("1");
      await waitForPlan(page);
      expect(f.continued()?.variables).toEqual({ domain: "quoted.example.test" });
      expect(f.attempts.log.answers).toHaveLength(1);
      expect(f.mutations.filter((entry) => entry.includes("/apply") || entry.includes("/approve"))).toEqual([]);
    });

    test("background install waits for a deliberate tap, then survives zero open tabs without replay", async ({ page, context }) => {
      await page.setViewportSize({ width: 375, height: 812 });
      await page.clock.install();
      let ready = false;
      const fixture = await detailFixture(page, base, false, false, "rated_zero", {
        variables: [{ name: "domain", type: "string", required: true, sensitive: false, label: { en: "Domain" } }],
        resources: [],
        backgroundInstall: () => ready ? { stage: "complete", applyRunId: applyId } : { stage: "preparing" },
      });
      let release!: () => void;
      const delayed = new Promise<void>((resolve) => { release = resolve; });
      await page.route("**/api/v1/install-plans/*", async (route) => {
        if (route.request().method() === "PATCH") await delayed;
        await route.fallback();
      });
      await page.goto(sourceUrl);
      const sheet = await openInstallSheet(page);
      const field = sheet.getByRole("textbox", { name: domainField });
      await field.fill("chosen.example.test");
      await field.blur();
      await page.clock.fastForward(1_500);
      expect(fixture.attempts.log.answers).toHaveLength(0);
      const install = sheet.getByRole("button", { name: "Install", exact: true });
      await expect(install).toBeEnabled();
      await install.click();
      try {
        await expect(sheet.getByTestId("install-progress")).toContainText("Submitting installation");
        await expect(sheet.getByText(/You can close this tab/u)).toHaveCount(0);
        await expect(install).toHaveCount(0);
        await expect(sheet.locator("[aria-valuenow]")).toHaveCount(0);
        await page.screenshot({ path: test.info().outputPath("install-sending-375.png") });
      } finally {
        release();
      }
      const receipt = page.getByTestId("background-install-progress");
      await expect(receipt).toContainText("You can close this tab");
      await expect(receipt.getByRole("link", { name: "Go to Home" })).toHaveAttribute("href", "/");
      await expectNoHorizontalOverflow(page, "accepted install");
      await page.screenshot({ path: test.info().outputPath("install-background-375.png") });
      const mutations = [...fixture.mutations];
      const saved = page.url();
      expect(fixture.attempts.log.answers).toEqual([expect.objectContaining({
        installWhenReady: true, continue: true, variables: { domain: "chosen.example.test" },
      })]);
      expect(mutations.filter((entry) => entry === attemptPost)).toHaveLength(1);
      expect(mutations.filter((entry) => entry.includes("/apply") || entry.includes("/approve"))).toHaveLength(0);
      const attemptId = new URL(saved).searchParams.get("installPlan")!;
      const pointers = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith("takosumi.installActivity.")));
      expect(JSON.stringify(pointers)).toContain(attemptId);
      expect(JSON.stringify(pointers)).not.toContain("chosen.example.test");
      expect(JSON.stringify(pointers)).not.toContain("github.com");
      await page.close();
      expect(context.pages().length).toBe(0);
      // Independent Run ownership is verified by the Core tests. Here only
      // the remote fixture advances while there is no browser document.
      fixture.finish();
      ready = true;
      const next = await context.newPage();
      await fixture.attach(next);
      await next.goto(saved);
      const complete = next.getByTestId("install-complete");
      await expect(complete.getByRole("link", { name: "Open", exact: true })).toHaveAttribute("href", "https://apps.example.test/inline-app");
      await expect(next.getByTestId("app-phone")).toHaveCount(0);
      expect(fixture.mutations).toEqual(mutations);
      await next.close();
    });

    test("leaving during submission keeps Home clear and Back recovers the accepted install after a lost response", async ({ page }) => {
      await page.setViewportSize({ width: 375, height: 812 });
      const fixture = await detailFixture(page, base, false, false, "rated_zero", {
        resources: [], backgroundInstall: () => ({ stage: "preparing" }),
      });
      const requestReceived = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<void>();
      let sent = 0;
      await page.route("**/api/v1/install-plans/*", async (route) => {
        const request = route.request();
        if (request.method() !== "PATCH") return route.fallback();
        const result = fixture.attempts.handle({
          method: "PATCH", path: new URL(request.url()).pathname, body: request.postDataJSON(),
        });
        if (result?.status !== 200) return route.fulfill({ status: 400 });
        sent++;
        requestReceived.resolve();
        await reply.promise;
        await route.abort("failed");
      });
      await page.goto(sourceUrl);
      await page.getByRole("button", { name: "User menu" }).click();
      await page.getByRole("button", { name: "日本語", exact: true }).click();
      await page.getByRole("button", { name: "ユーザーメニュー", exact: true }).click();
      await page.getByRole("button", { name: "インストール", exact: true }).click();
      try {
        const progress = page.getByTestId("install-progress");
        await expect(progress).toContainText("送信中");
        await requestReceived.promise;
        await expect(progress).not.toContainText("この画面を閉じても導入処理は続きます。");
        await page.screenshot({ path: test.info().outputPath("install-sending-ja-375.png") });
        await progress.getByRole("link", { name: "ホームへ" }).click();
        await expect(page).toHaveURL((url) => url.pathname === "/");
        await expect(page.getByTestId("home-install-activity")).toHaveCount(0);
        await expectNoHorizontalOverflow(page, "Home with a pending installation");
        await page.screenshot({ path: test.info().outputPath("install-home-ja-375.png") });
        await page.goBack();
        await expect(page.getByTestId("background-install-progress")).toContainText("この画面を閉じても導入処理は続きます。");
        await page.screenshot({ path: test.info().outputPath("install-accepted-ja-375.png") });
      } finally {
        reply.resolve();
      }
      // An unrelated link must neither adopt nor forget this request.
      const attemptId = fixture.attempts.latest()!.id;
      await page.goto(sourceUrl.replace("cloudflare-service.git", "other.git") + "&installPlan=" + attemptId);
      await expect(page.getByTestId("install-source-mismatch")).toBeVisible();
      // Following the original Git link is also a return, not a second install.
      await page.goto(sourceUrl);
      const sameApp = page.getByTestId("install-saved-activity");
      await expect(sameApp.getByRole("link")).toBeVisible();
      await expect(page.locator("#install-start-form")).toHaveCount(0);
      await expect(sameApp.getByRole("link")).toHaveAttribute("href", sourceUrl + "&installPlan=" + attemptId);
      await sameApp.getByRole("link").click();
      await expect(page.getByTestId("background-install-progress")).toBeVisible();
      expect(sent).toBe(1);
      expect(fixture.attempts.log.answers).toHaveLength(1);
      expect(fixture.mutations.filter((mutation) => mutation === attemptPost)).toHaveLength(1);
      expect(fixture.mutations.some((mutation) => mutation.includes("/apply") || mutation.includes("/approve"))).toBe(false);
    });

    test("the first progress outage after submission leaves a different Store app available", async ({ page }) => {
      const fixture = await detailFixture(page, base, false, false, "rated_zero", {
        resources: [], backgroundInstall: () => ({ stage: "preparing" }),
      });
      const store = "https://store.example.test";
      await page.addInitScript(value => localStorage.setItem("tcs.stores", JSON.stringify([value])), store);
      const items = ["cloudflare-service", "other-app"].map(slug => ({
        id: "example/" + slug,
        source: { git: "https://github.com/example/" + slug, path: "." },
        name: { ja: slug, en: slug }, suggestedName: slug, createdAt: now, updatedAt: now,
      }));
      await page.route(`${store}/tcs/v2/listings?**`, route => route.fulfill({ json: { items } }));
      await page.goto(sourceUrl);
      await openInstallSheet(page);
      await expect(page.getByTestId("background-install-progress")).toBeVisible();
      const id = fixture.attempts.latest()!.id;
      const before = [...fixture.mutations];
      const failed = Promise.withResolvers<void>();
      await page.route(url => url.pathname === "/api/v1/install-plans/" + id, async route => {
        if (route.request().method() !== "GET") return route.fallback();
        await route.fulfill({ status: 503, json: { error: "temporary_failure" } });
        failed.resolve();
      });
      await page.locator('nav a[href="/new"]:visible').first().click();
      await failed.promise;
      await expect(page.locator('[data-tcs-listing-id="example/cloudflare-service"]')
        .getByTestId("store-check-install-status")).toBeVisible();
      const other = page.locator('[data-tcs-listing-id="example/other-app"]');
      await expect(other.getByTestId("store-check-install-status")).toHaveCount(0);
      await page.route(`${store}/tcs/v2/listings/example/other-app`, route => route.fulfill({ json: items[1] }));
      await other.getByRole("button", { name: "other-app", exact: true }).click();
      await expect(page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true })).toBeEnabled();
      expect(fixture.mutations).toEqual(before);
      expect(fixture.attempts.log.answers).toHaveLength(1);
    });

    test("a slow destination check does not flash an error or an unrelated install action", async ({ page }) => {
      const fixture = await detailFixture(page, base, false, false, "estimated", {
        runnerComputeProvider: "operator",
      });
      await useWebBilling(page);
      const pending = Promise.withResolvers<void>();
      await routeRunnerPreferenceRead(page, async route => {
        await pending.promise;
        return route.fulfill({ json: { installPlans: [], runnerProfileIds: ["paid"],
          operatorRunnerProfileIds: ["paid"], runnerPreference: { revision: 1, runnerProfileId: "paid" },
          runnerExecutionReviews: { paid: { status: "ready", priceReviewId: "first-price" } } } });
      });
      try {
        await page.goto(sourceUrl, { waitUntil: "domcontentloaded" });
        await expect(page.locator('p.iv-setup-note[role="status"]')).toHaveText("Checking…");
        await expect(page.locator('p.iv-setup-note[role="status"]')).toBeVisible();
        await expect(page.getByTestId("runner-settings-required")).toHaveCount(0);
        await expect(page.getByTestId("install-execution-blocked")).toHaveCount(0);
        await expect(page.locator("#install-start-form button[type=submit]")).toHaveCount(0);
      } finally {
        pending.resolve();
      }
      await expect(page.getByRole("button", { name: "Install" })).toBeEnabled();
      await expect(page.getByTestId("runner-settings-required")).toHaveCount(0);
      expect(fixture.attempts.log.creates).toHaveLength(0);
      expect(fixture.mutations).toEqual([]);
    });

    test("execution destination read outage recovers by Retry before an explicit install", async ({ page }) => {
      const fixture = await detailFixture(page, base, false, false, "estimated", {
        runnerComputeProvider: "operator",
        backgroundInstall: () => ({ stage: "preparing" }),
      });
      await useWebBilling(page);
      let reads = 0;
      await routeRunnerPreferenceRead(page, route => {
        reads++;
        if (reads === 1) return route.fulfill({ status: 503, json: { error: "temporary_failure" } });
        return route.fulfill({ json: { installPlans: [], runnerProfileIds: ["paid"],
          operatorRunnerProfileIds: ["paid"], runnerPreference: { revision: 2, runnerProfileId: "paid" },
          runnerExecutionReviews: { paid: { status: "ready", priceReviewId: "recovered-price" } } } });
      });
      await page.goto(sourceUrl);
      const notice = page.getByTestId("runner-settings-required");
      const start = page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true });
      await expect(notice).toBeVisible();
      await expect(start).toHaveCount(0);
      expect(fixture.attempts.log.creates).toHaveLength(0);
      await notice.getByRole("button", { name: "Retry" }).click();
      await expect(start).toHaveCount(1);
      expect(fixture.attempts.log.creates).toHaveLength(0);
      const consent = page.getByTestId("install-execution-consent");
      const settings = page.getByTestId("install-source-fields");
      await expect(settings).not.toHaveAttribute("open", "");
      await expectNoPrice(page.locator("main"));
      expect(fixture.attempts.log.creates).toHaveLength(0);
      expect(fixture.mutations).not.toContain(applyMutation);
      await consent.getByRole("button", { name: "Install" }).click();
      await expect.poll(() => fixture.attempts.log.creates.length).toBe(1);
      expect(fixture.attempts.log.creates[0]).toMatchObject({ executionReview: {
        runnerProfileId: "paid", runnerPreferenceRevision: 2, payer: "operator",
        priceReviewId: "recovered-price", acknowledged: true,
      } });
      expect(fixture.mutations).not.toContain(applyMutation);
    });

    test("background install keeps Home clear and Back restores the same authorized app by GET", async ({ page }) => {
      let paid = false;
      const fixture = await detailFixture(page, base, false, false, "estimated", {
        backgroundInstall: () => ({ stage: paid ? "review" : "preparing" }),
      });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(sourceUrl);
      await openInstallSheet(page);
      await page.getByTestId("background-install-progress").getByRole("link").click();
      await expect(page).toHaveURL((url) => url.pathname === "/");
      const id = fixture.attempts.latest()!.id;
      await expect(page.getByTestId("home-install-activity")).toHaveCount(0);
      await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
      await page.screenshot({ path: test.info().outputPath("install-home-390.png") });
      const acceptedWrites = [...fixture.mutations];
      paid = true;
      const costReply = Promise.withResolvers<void>();
      await page.route("**/api/v1/runs/*/cost", async (route) => {
        await costReply.promise;
        await route.fallback();
      });
      await page.goBack();
      await expect(page).toHaveURL((url) => url.pathname === "/new" && url.searchParams.get("installPlan") === id);
      const review = planReview(page);
      const confirm = review.getByRole("button", { name: "Confirm and install", exact: true });
      try {
        await expect(confirm).toBeDisabled();
        await expect(review.getByTestId("install-provider-review")).toContainText("2");
      } finally {
        costReply.resolve();
      }
      await expect(review.getByTestId("install-plan-cost")).toHaveCount(0);
      await expectNoPrice(review);
      await page.screenshot({ path: test.info().outputPath("install-review-390.png") });
      await expect(page.getByTestId("background-install-progress")).toHaveCount(0);
      expect(fixture.mutations).toEqual(acceptedWrites);
      expect(acceptedWrites).not.toContain(applyMutation);
      await confirm.click();
      await expect(page.getByTestId("install-apply-progress")).toBeVisible();
      expect(fixture.mutations.filter((entry) => entry === applyMutation)).toHaveLength(1);
    });

    for (const contradictory of [false, true]) {
      test((contradictory ? "a contradictory" : "an incomplete") + " change summary explains the hold without claiming a deletion", async ({ page }) => {
        const fixture = await detailFixture(page, base, false, false, "rated_zero", {
          backgroundInstall: () => ({ stage: "review" }),
        });
        await page.route("**/api/v1/runs/" + planId, (route) => route.fulfill({
          json: { run: {
            id: planId, workspaceId: "ws_alpha", capsuleId: capId, type: "plan", status: "succeeded",
            summary: contradictory ? { add: 0, change: 0, destroy: 0 } : { add: 0, change: 0 },
            planResources: contradictory
              ? [{ address: "terraform_data.note", type: "terraform_data", actions: ["create"] }] : [],
            policyStatus: "pass",
            createdBy: "sub_portable_e2e", createdAt: now,
          } },
        }));
        await page.goto(sourceUrl);
        await openInstallSheet(page);
        const review = planReview(page);
        await expect(review.getByText(/verify the number of changes/u)).toBeVisible();
        await expect(review.getByRole("checkbox")).not.toBeChecked();
        await expect(review.getByRole("button", { name: "Confirm and install" })).toBeDisabled();
        await expect(review).not.toContainText("include a deletion");
        await expect(review.getByRole("definition")).toHaveCount(0);
        if (contradictory) await expect(review.getByText("Terraform Data", { exact: true })).toBeVisible();
        expect(fixture.mutations).not.toContain(applyMutation);
      });
    }

    test("Back restores one reviewed install after leaving during a delayed Apply response", async ({ page }) => {
      await page.clock.install();
      await page.setViewportSize({ width: 375, height: 812 });
      let queued = false;
      const fixture = await detailFixture(page, base, false, false, "estimated", {
        backgroundInstall: () => queued ? { stage: "installing", applyRunId: applyId } : { stage: "review" },
      });
      const reply = Promise.withResolvers<void>();
      let requests = 0;
      let statusReads = 0;
      page.on("request", (request) => {
        if (request.method() === "GET" &&
          /^\/api\/v1\/install-plans\/[^/]+$/u.test(new URL(request.url()).pathname)) statusReads++;
      });
      await page.route("**/api/v1/runs/*/apply", async (route) => {
        requests++;
        await reply.promise;
        await route.fallback();
      });
      await page.goto(sourceUrl);
      await openInstallSheet(page);
      const review = planReview(page);
      await expect(review.getByTestId("install-plan-cost")).toHaveCount(0);
      await expectNoPrice(review);
      await page.getByRole("button", { name: "User menu", exact: true }).click();
      await page.getByRole("button", { name: "日本語", exact: true }).click();
      await page.getByRole("button", { name: "ユーザーメニュー", exact: true }).click();
      const confirm = review.getByRole("button", { name: "この内容でインストール", exact: true });
      await expect(confirm).toBeEnabled();
      await page.screenshot({ path: test.info().outputPath("install-review-ja-375.png") });
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000));
      await confirm.click();
      try {
        const progress = page.getByTestId("install-apply-starting");
        await expect(progress).toContainText("送信中");
        await expect(progress).not.toContainText("この画面を閉じても導入処理は続きます。");
        await progress.getByRole("link", { name: "ホームへ" }).click();
        await expect(page).toHaveURL((url) => url.pathname === "/");
        await expect(page.getByTestId("home-install-activity")).toHaveCount(0);
        expect(requests).toBe(1);
        queued = true;
        reply.resolve();
        await page.goBack();
        await expect(page).toHaveURL((url) => url.pathname === "/new");
        const activity = page.getByTestId("install-apply-progress");
        await expect.poll(() => fixture.mutations.filter((action) => action === applyMutation).length).toBe(1);
        await page.clock.fastForward(8_100);
        await expect(activity).toHaveAttribute("data-progress-stage", "installing");
        await expect(activity).toContainText("この画面を閉じても導入処理は続きます。");
        await page.screenshot({ path: test.info().outputPath("install-working-ja-375.png") });
        // No open page is required for work, and a hidden one is not polled.
        const reads = statusReads;
        await page.evaluate(() => {
          Object.defineProperty(document, "hidden", { configurable: true, value: true });
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await page.clock.fastForward(60_000);
        expect(statusReads).toBe(reads);
        await page.evaluate(() => {
          Reflect.deleteProperty(document, "hidden");
          document.dispatchEvent(new Event("visibilitychange"));
        });
        await page.reload();
        await expect.poll(() => statusReads).toBeGreaterThan(reads);
        await expect(page.getByTestId("install-apply-progress")).toHaveAttribute("data-progress-stage", "installing");
        expect(fixture.mutations.filter((action) => action === applyMutation)).toHaveLength(1);
        expect(requests).toBe(1);
      } finally {
        reply.resolve();
      }
    });

    test("background install waits for a matching status and never resubmits on a failed read", async ({ page }) => {
      let running = false;
      const fixture = await detailFixture(page, base, false, false, "not_applicable", {
        resources: [],
        backgroundInstall: () => running ? { stage: "installing", applyRunId: applyId } : { stage: "preparing" },
      });
      await page.setViewportSize({ width: 320, height: 640 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto(sourceUrl);
      await openInstallSheet(page);
      const progress = page.getByTestId("background-install-progress");
      await expect(progress).toBeVisible();
      await expect(progress.locator(".iv-progress-ring")).toHaveCSS("animation-name", "none");
      await expectNoHorizontalOverflow(page, "background progress at 320px");
      const writes = [...fixture.mutations];
      let failedReads = 0;
      const attemptId = fixture.attempts.latest()!.id;
      await page.route(url => url.pathname === `/api/v1/install-plans/${attemptId}`, (route) => {
        if (route.request().method() !== "GET" || running) return route.fallback();
        failedReads++;
        return route.fulfill({ status: 503, json: { error: "unavailable" } });
      });
      const readError = page.getByTestId("background-install-read-error");
      await expect(readError).toBeVisible();
      await expect(page.getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
      expect(failedReads).toBe(1);
      running = true;
      await readError.getByRole("button").click();
      await expect(page.getByTestId("install-apply-progress")).toBeVisible();
      expect(fixture.mutations).toEqual(writes);
      expect(writes).not.toContain(applyMutation);
    });

    test("an install that would modify existing resources stops before applying even at zero cost", async ({ page }) => {
      const fixture = await detailFixture(page, base, false, false, "rated_zero");
      await page.route("**/api/v1/runs/" + planId, route => route.fulfill({ json: { run: {
        id: planId, workspaceId: "ws_alpha", capsuleId: capId, type: "plan", status: "succeeded",
        baseStateGeneration: 0, summary: { add: 0, change: 1, destroy: 0 },
        planResources: [{ address: "terraform_data.note", type: "terraform_data", actions: ["update"] }],
        policyStatus: "pass", createdBy: "sub_portable_e2e", createdAt: now,
      } } }));
      await page.goto(sourceUrl);
      await page.getByRole("button", { name: "Install", exact: true }).click();
      const review = planReview(page);
      await expect(review.getByText("Terraform Data", { exact: true })).toBeVisible();
      await expect(review.getByTestId("install-existing-changes")).toContainText("changes existing resources (1)");
      await expect(review.getByRole("button", { name: "Install with changes", exact: true })).toBeEnabled();
      expect(fixture.mutations).not.toContain(applyMutation);
    });

    test("1-tap install auto-applies a free clean plan and completes on the same screen", async ({ page, context }) => {
      await page.clock.install();
      const f = await detailFixture(page, base);
      const errors: string[] = []; page.on("pageerror", (error) => errors.push(error.message));
      const launcherReads: string[] = [];
      const activityReads: string[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname.endsWith("/ui-surfaces")) launcherReads.push(url.pathname + url.search);
        if (url.pathname.endsWith("/activity")) activityReads.push(url.pathname + url.search);
      });
      // The installer need not have membership in the app's internal partition.
      await page.route("**/api/v1/workspaces/*/ui-surfaces**", (route) =>
        route.fulfill({ status: 403, json: { error: "forbidden" } }));
      await page.goto(sourceUrl);
      // One single Install tap: creates attempt, confirms immediately, and auto-applies free clean Plan!
      const install = page.getByRole("button", { name: "Install", exact: true });
      const appHeading = page.getByRole("heading", { name: "cloudflare-service", exact: true });
      await expect(install).toBeEnabled();
      const initialHeading = await documentPosition(appHeading);
      await install.click();
      await expect.poll(() => f.mutations.filter((m) => m === applyMutation).length).toBe(1);
      expect(await documentPosition(appHeading)).toEqual(initialHeading);
      await expect(page.getByTestId("install-apply-progress")).toContainText("Installing…");
      await expect(page.getByRole("dialog")).toHaveCount(0);
      expect(f.mutations.filter((m) => m === attemptPost)).toHaveLength(1);
      // What is being applied can no longer be changed on the screen.
      await expandDetails(page, "install-customization");
      await expect(installSheet(page).getByRole("textbox", { name: domainField })).toBeDisabled();
      await expect(installSheet(page).getByTestId("install-app-name")).toBeDisabled();
      // A reload follows the Apply already started for this Plan; it never offers consent again.
      await page.reload();
      await expect(page.getByTestId("install-apply-progress")).toContainText("Installing…");
      await expect(page.getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
      await expandDetails(page, "install-details");
      await page.getByText("Progress and logs", { exact: true }).click();
      await expect(page.getByTestId("install-run-logs")).toContainText("Installing fixture resources");
      f.finish();
      await advanceInstallRunPoll(page, `/api/v1/runs/${applyId}`);
      // Installed: the same screen offers Open and the app's own page.
      const complete = page.getByTestId("install-complete");
      await expect(complete.getByRole("heading", { name: "Installed!", exact: true })).toBeVisible({ timeout: 20_000 });
      const open = complete.getByRole("link", { name: "Open", exact: true });
      await expect(open).toHaveAttribute("href", "https://apps.example.test/inline-app");
      expect(activityReads).toContain(`/api/v1/capsules/${capId}/activity?limit=100&stateVersionId=sv_inline`);
      expect(activityReads.some((path) => path.startsWith("/api/v1/workspaces/"))).toBe(false);
      expect(launcherReads).toContain(`/api/v1/ui-surfaces?capsuleId=${capId}`);
      expect(launcherReads.some((path) => path.startsWith("/api/v1/workspaces/"))).toBe(false);
      await expect(complete.getByRole("link", { name: "Manage app", exact: true })).toHaveAttribute("href", `/apps/${capId}`);
      // The same screen can go to a phone, outside the completion's live region.
      const phone = page.getByTestId("app-phone");
      const phoneOptions = page.getByTestId("installed-phone-options").locator("summary");
      await expect(phoneOptions).toBeVisible();
      await expect(phone).toHaveCount(0);
      expect(await page.evaluate(() => performance.getEntriesByType("resource").some((entry) =>
        /\/AppPhoneSection-[^/]+\.js$/.test(entry.name)))).toBe(false);
      await phoneOptions.click();
      await expect(phone.getByTestId("app-phone-url")).toHaveText("https://apps.example.test/inline-app");
      await phoneOptions.click();
      await expect(phone).toHaveCount(0);
      await expect(complete.getByTestId("app-phone")).toHaveCount(0);
      await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
      await captureInstallState(page, "app-installed");
      const popupPromise = context.waitForEvent("page"); await open.click(); const popup = await popupPromise;
      await expect(popup.getByRole("heading")).toHaveText("Installed application"); await popup.close();
      await complete.getByRole("link", { name: "Manage app", exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/apps/${capId}$`, "u"));
      await expect(page.getByTestId("app-page")).toBeVisible();
      expect(f.mutations.filter((m) => m === applyMutation)).toHaveLength(1);
      expect(f.mutations.filter((m) => m === attemptPost)).toHaveLength(1);
      expect(errors).toEqual([]);
    });
    test("a running install stays identifiable and updates above its collapsed details", async ({ page }) => {
      await page.clock.install();
      await page.setViewportSize({ width: 375, height: 812 });
      const fixture = await detailFixture(page, base);
      await page.goto(sourceUrl);
      await openInstallSheet(page);
      await expect.poll(() => fixture.mutations.filter((mutation) => mutation === applyMutation).length).toBe(1);

      const progress = page.getByTestId("install-apply-progress");
      await expect(progress).toBeVisible();
      await expect(progress).toContainText("You can close this tab. This installation will continue.");
      await expect(page.getByTestId("install-app-header").getByRole("heading", { name: "cloudflare-service" })).toBeVisible();
      await expect(installSheet(page)).toHaveAttribute("data-apply-started", "true");
      const detailsDisclosure = page.getByTestId("install-details");
      await expect(detailsDisclosure).not.toHaveAttribute("open", "");
      const progressPosition = await documentPosition(progress);
      const detailsPosition = await documentPosition(detailsDisclosure);
      expect(progressPosition.y).toBeLessThan(480);
      expect(progressPosition.y).toBeLessThan(detailsPosition.y);
      await expectNoHorizontalOverflow(page, "running install at 375px");
      await page.screenshot({ path: test.info().outputPath("install-wait-running-375.png") });

      await page.reload();
      await expect(progress).toBeVisible();
      await expect(page.getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
      fixture.fail(true);
      await advanceInstallRunPoll(page, `/api/v1/runs/${applyId}`);
      await expect(progress).toHaveCount(0);
      await expect(planReview(page).locator("#iv-review-title")).toHaveText("The app could not be installed");
      await expect(page.getByRole("button", { name: "Retry installation", exact: true })).toBeVisible();
      await page.screenshot({ path: test.info().outputPath("install-wait-failed-375.png") });
      expect(fixture.mutations.filter((mutation) => mutation === applyMutation)).toHaveLength(1);
    });
    test("a ready and accepted install stays compact in Japanese at 375px", async ({ page }) => {
      await page.setViewportSize({ width: 375, height: 812 });
      const fixture = await detailFixture(page, base, false, false, "estimated");
      await page.goto(sourceUrl);
      await openInstallSheet(page);
      const review = await waitForPlan(page);
      await page.getByRole("button", { name: "User menu", exact: true }).click();
      await page.getByRole("button", { name: "日本語", exact: true }).click();
      const menuButton = page.getByRole("button", { name: "ユーザーメニュー", exact: true });
      await expect(menuButton).toHaveAttribute("aria-expanded", "true");
      await menuButton.click();
      await expect(menuButton).toHaveAttribute("aria-expanded", "false");
      const install = review.getByRole("button", { name: "インストール", exact: true });
      await expect(install).toBeVisible();
      await expect(review.getByTestId("install-plan-cost")).toHaveCount(0);
      await expectNoPrice(review);
      await expect(installSheet(page).getByTestId("install-resource-details").getByRole("definition")).not.toBeVisible();
      await expect(review.getByRole("checkbox")).toHaveCount(0);
      await expectNoHorizontalOverflow(page, "ready install in Japanese at 375px");
      await page.screenshot({ path: test.info().outputPath("install-ready-ja-375.png") });
      await install.click();
      await expect.poll(() => fixture.mutations.filter((mutation) => mutation === applyMutation).length).toBe(1);
      await expect(page.getByTestId("install-apply-progress")).toContainText("この画面を閉じても導入処理は続きます。");
      await page.screenshot({ path: test.info().outputPath("install-running-ja-375.png") });
    });
    test("an installed app offers Open without a Workspace selection or selector", async ({ page }) => {
      const fixture = await detailFixture(page, base, false, false, "not_applicable", { workspaceId: "" });
      await page.addInitScript(() => localStorage.removeItem("takosumi.currentWorkspaceId"));
      await page.route((url) => url.pathname === "/api/v1/workspaces", (route) =>
        route.fulfill({ json: { workspaces: [] } }));
      const launcherReads: string[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname.endsWith("/ui-surfaces")) launcherReads.push(url.pathname + url.search);
      });

      await page.goto(sourceUrl);
      await openInstallSheet(page);
      await expect.poll(() => fixture.mutations.filter((mutation) => mutation === applyMutation).length).toBe(1);
      fixture.finish();
      const complete = page.getByTestId("install-complete");
      await expect(complete.getByRole("link", { name: "Open", exact: true })).toHaveAttribute("href", "https://apps.example.test/inline-app");
      await expect(complete.getByRole("link", { name: "Manage app", exact: true })).toHaveAttribute("href", `/apps/${capId}`);
      expect(launcherReads).toEqual([`/api/v1/ui-surfaces?capsuleId=${capId}`]);
      expect(fixture.attempts.latest()?.workspaceId).toBe("");
      expect(await page.evaluate(() => localStorage.getItem("takosumi.currentWorkspaceId"))).toBeNull();
    });

    for (const outcome of ["needs attention", "uninstalled", "installed"] as const) {
      test(`a saved install shows the app's current ${outcome} state after reload`, async ({ page }) => {
        const fixture = await detailFixture(page, base);
        await page.goto(sourceUrl);
        await openInstallSheet(page);
        await expect.poll(() => fixture.mutations.filter((mutation) => mutation === applyMutation).length).toBe(1);
        // Let the original install settle before observing the reopened page.
        // Otherwise its successful Apply can read screens during navigation.
        if (outcome === "needs attention") {
          fixture.fail(true);
          await expect(page.getByTestId("install-live-status").getByRole("button", { name: "Retry installation", exact: true })).toBeVisible();
        } else {
          fixture.finish();
          await expect(page.getByTestId("install-complete").getByRole("link", { name: "Open", exact: true }))
            .toHaveAttribute("href", "https://apps.example.test/inline-app");
          if (outcome === "uninstalled") fixture.destroy();
        }

        // Current server app views keep applied=true when a failed Apply or
        // completed Destroy saved a StateVersion. It is not launch readiness.
        await page.route(`**/api/v1/capsules/${capId}/app`, (route) => route.fulfill({
          json: { app: { ...fixture.appView(), applied: true } },
        }));
        let screenReads = 0;
        await page.route("**/api/v1/ui-surfaces?**", (route) => {
          if (new URL(route.request().url()).searchParams.get("capsuleId") === capId) screenReads += 1;
          return route.fallback();
        });

        const mutations = [...fixture.mutations];
        await page.reload({ waitUntil: "domcontentloaded" });
        const complete = page.getByTestId("install-complete");
        if (outcome === "installed") {
          await expect(complete.getByRole("heading", { name: "Installed!", exact: true })).toBeVisible();
          await expect(complete.getByRole("link", { name: "Open", exact: true })).toHaveAttribute("href", "https://apps.example.test/inline-app");
          expect(screenReads).toBeGreaterThan(0);
        } else {
          const existing = page.getByTestId("install-existing-app");
          await expect(existing).toContainText(outcome === "uninstalled" ? "Uninstalled." : "This app needs attention.");
          await expect(existing.getByRole("link", { name: "Manage app", exact: true })).toHaveAttribute("href", `/apps/${capId}`);
          await expect(complete).toHaveCount(0);
          await expect(installSheet(page).getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
          await expect(installSheet(page).getByRole("button", { name: "Cancel", exact: true })).toHaveCount(0);
          expect(screenReads).toBe(0);
        }
        expect(fixture.mutations).toEqual(mutations);
      });
    }
    test("a saved install attempt replaces an older completion for the same repository", async ({ page }) => {
      const f = await detailFixture(page, base);
      const matchesScreenRead = (url: URL) =>
        url.pathname === "/api/v1/ui-surfaces" && url.searchParams.get("capsuleId") === capId;
      const oldRead = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const retiredRead = Promise.withResolvers<void>();
      await page.route(matchesScreenRead, async (route) => {
        oldRead.resolve();
        await release.promise;
        await route.fallback();
      }, { times: 1 });
      const settleRead = (request: { url: () => string }) => {
        if (matchesScreenRead(new URL(request.url()))) retiredRead.resolve();
      };
      page.on("requestfinished", settleRead);
      page.on("requestfailed", settleRead);
      try {
        await page.goto(sourceUrl);
        await openInstallSheet(page);
        await expect.poll(() => f.mutations.filter((mutation) => mutation === applyMutation).length).toBe(1);
        f.finish();
        const complete = page.getByTestId("install-complete");
        await expect(complete.getByRole("heading", { name: "Installed!", exact: true })).toBeVisible();
        await oldRead.promise;

        // Another tab already created this draft. Same repository and release,
        // different coordinator ID, so the router retains the install page.
        const previous = f.attempts.latest()!;
        expect(f.attempts.handle({
          method: "POST", path: "/api/v1/install-plans", idempotencyKey: "another-tab-fixture",
          body: { mode: "attempt", source: previous.source, capsule: { name: "second-instance" } },
        })?.status).toBe(201);
        const second = f.attempts.latest()!.id;
        expect(second).not.toBe(previous.id);
        const mutationFloor = f.mutations.length;
        const secondRead = page.waitForResponse((response) =>
          response.request().method() === "GET" &&
          new URL(response.url()).pathname === `/api/v1/install-plans/${second}` && response.ok());
        await page.evaluate((id) => {
          const url = new URL(location.href);
          url.searchParams.set("installPlan", id);
          history.pushState(history.state, "", url);
          window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
        }, second);
        await secondRead;
        await expect(page).toHaveURL((url) => url.searchParams.get("installPlan") === second);
        await expect(complete).toHaveCount(0);
        const progress = installSheet(page).getByTestId("install-progress");
        await expect(progress).toHaveAttribute("data-progress", "paused");
        release.resolve();
        await retiredRead.promise;
        await expect(complete).toHaveCount(0);
        await expect(progress).toHaveAttribute("data-progress", "paused");
        expect(f.mutations.slice(mutationFloor)).toEqual([]);
      } finally {
        release.resolve();
      }
    });
    test("a stalled input confirmation reads the same attempt and shows its Plan once", async ({ page }) => {
      await page.clock.install();
      const f = await detailFixture(page, base, false, false, "estimated");
      await page.addInitScript(() => {
        const send = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : String(input), location.href);
          const response = await send(input, init);
          if (init?.method === "PATCH" &&
            /^\/api\/v1\/install-plans\/[^/]+$/u.test(url.pathname) &&
            typeof init.body === "string" && JSON.parse(init.body).continue === true) {
            // The fixture has stored the answer. Withhold the response body.
            Object.defineProperty(response, "json", { value: () => new Promise(() => {}) });
          }
          return response;
        };
      });
      const reads: string[] = [];
      page.on("request", (request) => {
        if (request.method() === "GET") reads.push(new URL(request.url()).pathname);
      });
      const saved = page.waitForResponse((response) =>
        response.request().method() === "PATCH" &&
        new URL(response.url()).pathname.startsWith("/api/v1/install-plans/") &&
        response.request().postDataJSON().continue === true && response.ok());
      await page.goto(sourceUrl);
      await openInstallSheet(page);
      const reply = await saved;
      const attemptPath = new URL(reply.url()).pathname;
      const reread = page.waitForResponse((response) =>
        response.request().method() === "GET" &&
        new URL(response.url()).pathname === attemptPath && response.ok(), { timeout: 7_500 });
      await page.clock.fastForward(30_001);
      await reread;
      await waitForPlan(page);
      expect(attemptPath).toBe(`/api/v1/install-plans/${new URL(page.url()).searchParams.get("installPlan")}`);
      expect(f.mutations.filter((entry) => entry === attemptPost)).toHaveLength(1);
      expect(f.mutations.filter((entry) => entry === `PATCH ${attemptPath}`)).toHaveLength(1);
      expect(f.mutations.filter((entry) => entry.endsWith("/reconcile")).every((entry) =>
        entry === `POST ${attemptPath}/reconcile`)).toBe(true);
      expect(reads.filter((path) => path === attemptPath)).toHaveLength(1);
      expect(reads).toContain(`/api/v1/runs/${planId}`);
      expect(f.attempts.latest()?.planRunId).toBe(planId);
      expect(f.mutations.filter((entry) => /\/(approve|apply)$/u.test(entry))).toEqual([]);
    });
    test("a lost settings confirmation survives a transient failure of its readback", async ({ page }) => {
      const f = await detailFixture(page, base, false, false, "estimated");
      const attemptPathPattern = /\/api\/v1\/install-plans\/[^/?]+$/u;
      const readbacks: string[] = [];
      await page.route(attemptPathPattern, async (route) => {
        if (route.request().method() !== "GET" || !f.continued()) return route.fallback();
        readbacks.push(new URL(route.request().url()).pathname);
        if (readbacks.length === 1) {
          return route.fulfill({ status: 503, json: { error: "fixture_readback_unavailable" } });
        }
        return route.fallback();
      });
      await page.addInitScript(() => {
        const send = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const response = await send(input, init);
          if (response.ok && init?.method === "PATCH" &&
            /^\/api\/v1\/install-plans\/[^/]+$/u.test(new URL(response.url).pathname) &&
            typeof init.body === "string" && JSON.parse(init.body).continue === true) {
            // The coordinator accepted the confirmation before the response failed.
            return new Response(JSON.stringify({ error: "fixture_answer_lost" }), {
              status: 503,
              headers: { "content-type": "application/json" },
            });
          }
          return response;
        };
      });
      await page.goto(sourceUrl);
      await openInstallSheet(page);
      await waitForPlan(page);
      const attemptPath = `/api/v1/install-plans/${new URL(page.url()).searchParams.get("installPlan")}`;
      expect(readbacks).toEqual([attemptPath, attemptPath]);
      expect(f.attempts.log.creates).toHaveLength(1);
      expect(f.mutations.filter((entry) => entry.startsWith("PATCH "))).toEqual([`PATCH ${attemptPath}`]);
      expect(f.attempts.latest()?.planRunId).toBe(planId);
      expect(f.mutations.filter((entry) => /\/(approve|apply)$/u.test(entry))).toEqual([]);
    });
    test("a stalled reconcile response recovers the saved Plan without another reconcile", async ({ page }) => {
      await page.clock.install();
      const f = await detailFixture(page, base, false, false, "estimated");
      await page.addInitScript(() => {
        const send = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const response = await send(input, init);
          const path = new URL(response.url).pathname;
          if (init?.method === "POST" && path.endsWith("/reconcile") && response.ok &&
            (await response.clone().json()).installPlan.planRunId) {
            // The coordinator saved its Plan, but the page can't decode the reply.
            Object.defineProperty(response, "json", { value: () => new Promise(() => {}) });
          }
          return response;
        };
      });
      const saved = page.waitForResponse(async (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.endsWith("/reconcile") &&
        response.ok() && Boolean((await response.json()).installPlan.planRunId));
      await page.goto(sourceUrl);
      await openInstallSheet(page);
      const reply = await saved;
      const attemptPath = new URL(reply.url()).pathname.replace(/\/reconcile$/u, "");
      const reconciles = f.attempts.log.reconciles;
      const reread = page.waitForResponse((response) =>
        response.request().method() === "GET" &&
        new URL(response.url()).pathname === attemptPath && response.ok(), { timeout: 7_500 });
      await page.clock.fastForward(30_001);
      const held = await (await reread).json();
      expect(held.installPlan.planRunId).toBe(planId);
      expect(held.installPlan.id).toBe(new URL(page.url()).searchParams.get("installPlan"));
      await waitForPlan(page);
      expect(f.attempts.log.reconciles).toBe(reconciles);
      expect(f.attempts.log.creates).toHaveLength(1);
      expect(f.mutations.filter((entry) => entry.startsWith("PATCH "))).toEqual([`PATCH ${attemptPath}`]);
      expect(f.mutations.filter((entry) => /\/(approve|apply)$/u.test(entry))).toEqual([]);
    });
    for (const [language, title, starting, open, manage] of [
      ["en", "Installed!", "Starting the app…", "Open", "Manage app"],
      ["ja", "インストール完了！", "アプリを起動しています…", "開く", "アプリを管理"],
    ] as const) {
      test(`a finished install offers Open once the app itself answers (${language})`, async ({ page }) => {
        const f = await detailFixture(page, base);
        await page.route((url) => url.pathname === "/api/v1/ui-surfaces", (route) => {
          const surface = JSON.parse(JSON.stringify(PORTABLE_UI_SURFACES.ws_alpha[0]));
          surface.metadata.ownerRef.id = capId; surface.metadata.id = "if_inline";
          surface.spec.inputs.url.capsuleId = capId; surface.status.resolvedInputs.url = "https://apps.example.test/inline-app";
          surface.spec.document.display.icon = "/icons/app.svg";
          return route.fulfill({ json: { interfaces: [surface] } });
        });
        let answers = false;
        const probes: { readonly url: string; readonly referer: string | undefined }[] = [];
        await page.context().route("https://apps.example.test/icons/app.svg**", (route) => {
          probes.push({ url: route.request().url(), referer: route.request().headers().referer });
          return answers
            ? route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>' })
            : route.fulfill({ status: probes.length % 2 ? 503 : 404, contentType: "text/html", body: "<h1>Not ready</h1>" });
        });
        await page.addInitScript((value) => localStorage.setItem("tg_lang", value), language);
        await page.setViewportSize({ width: 375, height: 812 });
        await page.goto(sourceUrl);
        await page.getByRole("button", { name: language === "ja" ? "インストール" : "Install", exact: true }).click();
        await expect.poll(() => f.mutations.filter((m) => m === applyMutation).length).toBe(1);
        const mutations = [...f.mutations];
        f.finish();
        const complete = page.getByTestId("install-complete");
        await expect(complete.getByRole("status").filter({ hasText: starting })).toBeVisible({ timeout: 15_000 });
        await expect(complete.getByRole("heading", { name: title, exact: true })).toBeVisible();
        await expect(complete.getByRole("link", { name: open, exact: true })).toHaveCount(0);
        await expect(complete.getByRole("link", { name: manage, exact: true })).toBeVisible();
        await expect(complete.getByRole("alert")).toHaveCount(0);
        await expectNoHorizontalOverflow(page, `app that is starting in ${language}`);
        await page.screenshot({ path: test.info().outputPath(`app-starting-${language}.png`) });
        await expect.poll(() => probes.length).toBeGreaterThan(1);
        answers = true;
        await expect(complete.getByRole("link", { name: open, exact: true }))
          .toHaveAttribute("href", "https://apps.example.test/inline-app");
        await expect(complete.getByText(starting)).toHaveCount(0);
        // Each try is a new address, so a remembered error page cannot hide the start.
        expect(new Set(probes.map(({ url }) => url)).size).toBe(probes.length);
        expect(probes.every(({ referer }) => referer === undefined)).toBe(true);
        expect(f.mutations).toEqual(mutations);
      });
    }

    test("an app that never answers is still offered after a bounded wait", async ({ page }) => {
      await page.clock.install();
      const f = await detailFixture(page, base);
      await page.route((url) => url.pathname === "/api/v1/ui-surfaces", (route) => {
        const surface = JSON.parse(JSON.stringify(PORTABLE_UI_SURFACES.ws_alpha[0]));
        surface.metadata.ownerRef.id = capId; surface.metadata.id = "if_inline";
        surface.spec.inputs.url.capsuleId = capId; surface.status.resolvedInputs.url = "https://apps.example.test/inline-app";
        surface.spec.document.display.icon = "/icons/app.svg";
        return route.fulfill({ json: { interfaces: [surface] } });
      });
      let probes = 0;
      await page.context().route("https://apps.example.test/icons/app.svg**", (route) => {
        probes += 1;
        return route.fulfill({ status: 503, contentType: "text/html", body: "<h1>Not ready</h1>" });
      });
      await page.goto(sourceUrl); await openInstallSheet(page);
      await expect.poll(() => f.mutations.filter((m) => m === applyMutation).length).toBe(1);
      f.finish();
      const complete = page.getByTestId("install-complete");
      const starting = complete.getByRole("status").filter({ hasText: "Starting the app…" });
      await expect(starting).toBeVisible();
      await expect(complete.getByRole("link", { name: "Open", exact: true })).toHaveCount(0);
      await page.clock.fastForward(30_000);
      await expect(complete.getByRole("link", { name: "Open", exact: true })).toHaveAttribute("href", "https://apps.example.test/inline-app");
      await expect(starting).toHaveCount(0);
      await expect(complete.getByRole("heading", { name: "Installed!" })).toBeVisible();
      await expect(complete.getByRole("alert")).toHaveCount(0);
      const settled = probes;
      await page.clock.fastForward(30_000);
      expect(probes).toBe(settled);
    });

    test("a stalled completion screen can reload just the installed app's screens", async ({ page }) => {
      await page.clock.install();
      const f = await detailFixture(page, base);
      const isScreenRead = (url: URL) =>
        url.pathname === "/api/v1/ui-surfaces" && url.searchParams.get("capsuleId") === capId;
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let reads = 0;
      await page.route(isScreenRead, async (route) => {
        reads += 1;
        if (reads === 1) {
          started.resolve();
          await release.promise;
        } else if (reads === 2) {
          return route.fulfill({ json: { interfaces: [], incomplete: true } });
        } else if (reads === 3) {
          return route.fulfill({ status: 503, json: { error: "fixture_screen_unavailable" } });
        }
        await route.fallback();
      });
      try {
        await page.goto(sourceUrl);
        await openInstallSheet(page);
        await expect.poll(() => f.mutations.filter((mutation) => mutation === applyMutation).length).toBe(1);
        f.finish();
        const complete = page.getByTestId("install-complete");
        const reading = complete.getByRole("status").filter({ hasText: "Almost ready to open…" });
        await expect(reading).toBeVisible();
        await expect(reading).toHaveText("Almost ready to open…");
        await expect(reading.getByRole("status")).toHaveCount(0);
        await started.promise;
        const mutations = [...f.mutations];
        const cancelled = page.waitForEvent("requestfailed", (request) => isScreenRead(new URL(request.url())));
        await page.clock.fastForward(30_000);
        await expect(reading).toHaveCount(0);
        await cancelled;
        await expect(complete.getByRole("link", { name: "Manage app", exact: true })).toHaveAttribute("href", `/apps/${capId}`);
        await expect(complete.getByRole("link", { name: "Open", exact: true })).toHaveCount(0);
        release.resolve();
        await page.clock.fastForward(10_000);
        await expect(complete.getByRole("link", { name: "Open", exact: true })).toHaveCount(0);
        expect(reads).toBe(1);
        const reload = complete.getByRole("button", { name: "Reload screens", exact: true });
        await expect(reload).toBeVisible();
        for (const total of [2, 3]) {
          await reload.click();
          await expect.poll(() => reads).toBe(total);
          await expect(reload).toBeVisible();
          await expect(complete.getByRole("link", { name: "Open", exact: true })).toHaveCount(0);
        }
        await reload.click();
        await expect(complete.getByRole("link", { name: "Open", exact: true })).toHaveAttribute("href", "https://apps.example.test/inline-app");
        await expect(reload).toHaveCount(0);
        expect(reads).toBe(4);
        expect(f.mutations).toEqual(mutations);
      } finally {
        release.resolve();
      }
    });

    test("a saved management-only install needs no repeated launch lookup or click", async ({ page }) => {
      let ready = false;
      const fixture = await detailFixture(page, base, false, false, "rated_zero", {
        resources: [], backgroundInstall: () => ready ? { stage: "complete", applyRunId: applyId } : { stage: "preparing" },
      });
      await page.goto(sourceUrl);
      await openInstallSheet(page);
      await expect(page.getByTestId("background-install-progress")).toBeVisible();
      const mutations = [...fixture.mutations];
      fixture.finish();
      ready = true;
      let lookups = 0;
      await page.route("**/api/v1/capsules/*/app", (route) => route.fulfill({
        json: { app: { ...fixture.appView(), primaryAction: "view_resources", screens: [] } },
      }));
      await page.route("**/api/v1/ui-surfaces**", (route) => {
        lookups++;
        return route.fulfill({ json: { interfaces: [] } });
      });
      await page.reload();
      const done = page.getByTestId("install-complete");
      await expect(done.getByRole("link", { name: "Manage app", exact: true })).toHaveClass(/tg-btn-primary/u);
      await expect(done.getByRole("status", { name: "Loading…" })).toHaveCount(0);
      await expect(done.getByRole("link", { name: "Open", exact: true })).toHaveCount(0);
      await expect(done.getByRole("heading", { name: "Installed!" })).toBeFocused();
      await expect(done.getByRole("heading", { name: "Installed!" })).toHaveCSS("outline-style", "none");
      expect(lookups).toBe(0);
      expect(fixture.mutations).toEqual(mutations);
    });

    test("a complete empty screen list leaves only app management after installation", async ({ page }) => {
      await page.clock.install();
      const fixture = await detailFixture(page, base);
      const isScreenRead = (url: URL) =>
        url.pathname === "/api/v1/ui-surfaces" && url.searchParams.get("capsuleId") === capId;
      await page.route(isScreenRead, (route) => route.fulfill({ json: { interfaces: [] } }));

      await page.goto(sourceUrl);
      await openInstallSheet(page);
      await expect.poll(() => fixture.mutations.filter((mutation) => mutation === applyMutation).length).toBe(1);
      const mutations = [...fixture.mutations];
      const reply = () => page.waitForResponse((response) => isScreenRead(new URL(response.url())));
      let screenRead = reply();
      fixture.finish();
      for (let index = 0; index < 10; index += 1) {
        await (await screenRead).finished();
        if (index === 0) {
          const finished = page.getByTestId("install-complete");
          await expect(finished.getByRole("link", { name: "Manage app", exact: true })).toHaveClass(/tg-btn-primary/u);
          await expect(finished.getByRole("status", { name: "Loading…" })).toHaveCount(0);
          await expect(finished.getByText(/Open the app, or manage it/u)).toHaveCount(0);
        }
        if (index < 9) {
          screenRead = reply();
          await page.clock.runFor(3_100);
        }
      }
      const complete = page.getByTestId("install-complete");
      await expect(complete.getByRole("link", { name: "Manage app", exact: true })).toHaveAttribute("href", `/apps/${capId}`);
      await expect(complete.getByRole("status", { name: "Loading…" })).toHaveCount(0);
      await expect(complete.getByRole("link", { name: "Open", exact: true })).toHaveCount(0);
      await expect(complete.getByRole("button", { name: "Reload screens", exact: true })).toHaveCount(0);
      expect(fixture.mutations).toEqual(mutations);
    });
    test("a change after the Plan marks it out of date and prepares the install again with the same answers", async ({ page }) => {
      await page.clock.install();
      const mutationDispatches = await observeInstallMutationDispatches(page);
      const f = await detailFixture(page, base, true, false, "estimated", {
        connections: () => [{ ...PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS[1], id: "pc_only", displayName: "Only Cloudflare", status: "verified" }],
        planRunIdFor: (sequence) => (sequence === 1 ? planId : `run_retry_fixture_replan${sequence}`),
      });
      const errors: string[] = []; page.on("pageerror", (error) => errors.push(error.message));
      await page.goto(sourceUrl);
      await page.getByRole("button", { name: "Install", exact: true }).click();
      const first = await waitForPlan(page);
      const firstAttempt = new URL(page.url()).searchParams.get("installPlan");
      // The only connection was chosen on its own; the first Plan carries no values.
      expect(f.continued()).toEqual({ expectedGeneration: expect.any(Number), continue: true });
      // Typing holds the shown Plan at once: it cannot be applied while the
      // screen differs from it.
      await expandDetails(page, "install-customization");
      const domain = installSheet(page).getByRole("textbox", { name: domainField });
      await domain.fill("edited.example.com");
      const held = first.getByRole("button", { name: "Install", exact: true });
      await expect(held).toBeDisabled();
      await expect(held).toHaveAttribute("aria-describedby", "iv-plan-outdated");
      await expect(first.getByTestId("install-plan-outdated")).toHaveText("Checked once you finish typing");
      await captureInstallState(page, "app-plan-outdated");
      // Leaving the field makes the change count: the install is prepared again.
      await domain.press("Enter");
      // Prepared again in place: the attempt is discarded and a new one starts
      // with the same name, module and connection; the value goes only with
      // its confirmation.
      await expect.poll(() => f.attempts.log.creates.length, { timeout: 15_000 }).toBe(2);
      const review = await waitForPlan(page);
      await expect(review.getByRole("button", { name: "Install", exact: true })).toBeEnabled();
      expect(new URL(page.url()).searchParams.get("installPlan")).not.toBe(firstAttempt);
      expect(f.mutations.filter((m) => m === `DELETE /api/v1/install-plans/${firstAttempt}`)).toHaveLength(1);
      expect(f.attempts.log.creates[1]).toEqual({
        mode: "attempt",
        source: { url: "https://github.com/example/cloudflare-service.git", ref: sourceCommit },
        capsule: { name: fixtureAttemptName(1), environment: "production" },
        options: { modulePath: ".", runnerProfileId: "portable-customer",
          providerBindings: [{ provider: cloudflare, moduleLocalName: "cloudflare", connectionId: "pc_only" }] },
      });
      const continues = f.attempts.log.answers.filter((answer) => (answer as { continue?: boolean }).continue === true);
      expect(continues).toEqual([
        { expectedGeneration: expect.any(Number), continue: true },
        { expectedGeneration: expect.any(Number), continue: true, variables: { domain: "edited.example.com" } },
      ]);
      expect(JSON.stringify(f.attempts.log.creates)).not.toContain("edited.example.com");
      // Prepared once for one change; nothing applied without the click.
      const before = await mutationDispatches();
      await page.clock.runFor(1_500);
      expect(await mutationDispatches()).toBe(before);
      expect(f.attempts.log.creates).toHaveLength(2);
      expect(f.mutations.some((m) => m.endsWith("/apply"))).toBe(false);
      await expectNothingStored(page, "edited.example.com");
      expect(errors).toEqual([]);
    });
    for (const reopen of [false, true]) {
      test(`a different source ref gets its own automatically selected connection ${reopen ? "after reopening" : "in the current tab"}`, async ({ page }) => {
        const connection = { ...PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS[1], status: "verified" };
        let connectionId = "pc_previous";
        const f = await detailFixture(page, base, true, false, "estimated", {
          connections: () => [{ ...connection, id: connectionId, displayName: connectionId }],
          planRunIdFor: (sequence) => sequence === 1 ? planId : "run_retry_fixture_new_ref",
        });
        await page.goto(sourceUrl);
        await openInstallSheet(page);
        await waitForPlan(page);
        if (reopen) {
          connectionId = "pc_current";
          const mutations = f.mutations.length;
          await page.reload({ waitUntil: "domcontentloaded" });
          await waitForPlan(page);
          await expect(installSheet(page)).toContainText("Cloudflare · …previous");
          expect(f.mutations).toHaveLength(mutations);
        }
        await expandDetails(page, "install-customization");
        await expandDetails(page, "install-version-choice");
        connectionId = "pc_current";
        const ref = "abcdef0123456789abcdef0123456789abcdef01";
        const input = page.getByTestId("install-version");
        await input.fill(ref);
        await input.press("Enter");
        await expect.poll(() => f.attempts.log.creates.length).toBe(2);
        await waitForPlan(page);
        expect(f.attempts.log.creates[1]).toMatchObject({ source: { ref } });
        expect(f.attempts.latest()?.options.providerBindings ?? []).toEqual([]);
        expect(JSON.stringify(f.attempts.log.creates)).not.toContain("pc_previous");
        expect(JSON.stringify(f.attempts.log.answers)).not.toContain("pc_previous");
        expect(f.mutations.some((mutation) => mutation.endsWith("/apply"))).toBe(false);
      });
    }
    for (const cost of ["rated_zero", "estimated", "not_applicable", "unrated", "unavailable", "disabled_with_host_data", "previous_run"] as const) {
      test(`review exposes planned resources and handles ${cost} cost cleanly`, async ({ page }) => {
        const autoApplies = cost === "rated_zero" || cost === "not_applicable";
        const confirmAfterReload = cost === "estimated" || cost === "disabled_with_host_data";
        if (confirmAfterReload) await page.clock.install();
        const f = await detailFixture(page, base, false, false, cost);
        const errors: string[] = []; page.on("pageerror", (error) => errors.push(error.message));
        if (autoApplies) {
          // Click-armed free/non-paid plans auto-apply immediately on 1 tap!
          await page.goto(sourceUrl);
          await openInstallSheet(page);
          await expect.poll(() => f.mutations.filter((m) => m === applyMutation).length).toBe(1);
          await expect(page.getByTestId("install-apply-progress")).toBeVisible();
          expect(errors).toEqual([]);
          return;
        }
        // Paid, unrated, and unavailable cost plans pause for explicit review.
        await page.goto(sourceUrl);
        await openInstallSheet(page);
        const review = await waitForPlan(page);
        await expect(installSheet(page).getByTestId("install-plan-resources")).not.toBeVisible();
        await expandDetails(page, "install-resource-details");
        const counts = installSheet(page).getByTestId("install-resource-details").getByRole("definition");
        await expect(counts).toHaveText(["2", "0", "0"]);
        const resources = installSheet(page).getByTestId("install-plan-resources");
        await expect(resources.getByRole("heading", { name: "Planned changes" })).toBeVisible();
        await expect(resources).toContainText("Cloudflare Workers Script");
        await expect(resources).toContainText("Cloudflare D1 Database");
        // The Plan still pauses for a review; its price is not an app action.
        await expect(review.getByTestId("install-plan-cost")).toHaveCount(0);
        await expectNoPrice(review);
        const allow = review.getByRole("button", { name: "Install", exact: true });
        await expect(allow).toBeEnabled();
        await expect(review.getByRole("checkbox")).toHaveCount(0);
        expect(f.mutations).not.toContain(applyMutation);
        if (!confirmAfterReload) return;
        if (cost === "estimated") await captureInstallState(page, "app-review");
        else await expect(review).not.toContainText(/¥32|32000000/u);
        // A paused Plan waits for consent: no Apply across Run poll intervals.
        await page.clock.runFor(3_500);
        expect(f.mutations).not.toContain(applyMutation);
        // A reload reopens the same review, read-only: no new attempt, no Apply.
        await page.reload();
        await expect(planReview(page).getByRole("button", { name: "Install", exact: true })).toBeEnabled();
        expect(f.mutations.filter((m) => m === attemptPost)).toHaveLength(1);
        expect(f.mutations).not.toContain(applyMutation);
        await planReview(page).getByRole("button", { name: "Install", exact: true }).click();
        await expect.poll(() => f.mutations.filter((m) => m === applyMutation).length).toBe(1);
        await expect(page.getByTestId("install-apply-progress")).toBeVisible();
        expect(f.mutations.filter((m) => m === applyMutation)).toHaveLength(1);
        expect(errors).toEqual([]);
      });
    }
    for (const outcome of ["allowed", "blocked"] as const) {
      test(`a refused destination keeps Apply paused until the current Plan is ${outcome}`, async ({ page }) => {
        const f = await detailFixture(page, base, false, false, "estimated");
        const refused = (blocked: boolean) => ({ json: { cost: {
          runId: planId, billingMode: "showback", ratingStatus: "rated",
          estimatedUsdMicros: 12_500_000, blocked, reasons: blocked ? ["monthly_spending_limit"] : [],
        } } });
        await page.route((url) => url.pathname === `/api/v1/runs/${planId}/cost`, route => route.fulfill(refused(true)));
        await page.goto(sourceUrl);
        await openInstallSheet(page);
        const review = planReview(page);
        const costs = review.getByTestId("install-plan-cost");
        const reload = costs.getByRole("button", { name: "Retry", exact: true });
        const allow = review.getByRole("button", { name: "Install", exact: true });
        await expect(costs).toContainText("This app can't run this action.", { timeout: 15_000 });
        await expect(costs).not.toContainText("$");
        await expect(allow).toHaveCount(0);
        expect(f.mutations).not.toContain(applyMutation);
        let reads = 0;
        const release = Promise.withResolvers<void>();
        await page.route((url) => url.pathname === `/api/v1/runs/${planId}/cost`, async (route) => {
          reads++;
          await release.promise;
          await route.fulfill(refused(outcome === "blocked"));
        });
        try {
          await reload.focus();
          await page.keyboard.press("Enter");
          await expect.poll(() => reads).toBe(1);
          await expect(reload).toHaveAttribute("aria-busy", "true");
          await expect(reload).toBeDisabled();
          await expect(allow).toBeDisabled();
          await page.keyboard.press("Enter");
          expect(reads).toBe(1);
          expect(f.mutations).not.toContain(applyMutation);
        } finally {
          release.resolve();
        }
        if (outcome === "blocked") {
          await expect(reload).toBeEnabled();
        } else {
          await expect(reload).toHaveCount(0);
        }
        expect(reads).toBe(1);
        expect(f.mutations.filter((m) => m === attemptPost)).toHaveLength(1);
        expect(f.mutations).not.toContain(applyMutation);
        if (outcome === "blocked") {
          await expect(review.getByRole("button", { name: "Can't apply", exact: true })).toBeDisabled();
          await expect(allow).toHaveCount(0);
          expect(f.mutations).not.toContain(applyMutation);
        } else {
          await expectNoPrice(review);
          await expect(allow).toBeEnabled();
          await allow.click();
          await expect(page.getByTestId("install-apply-progress")).toBeVisible();
          expect(f.mutations.filter((m) => m === applyMutation)).toHaveLength(1);
        }
      });
    }
    test("an install blocked by an existing subscription keeps its source through account review and waits for explicit retry", async ({ page }) => {
      const f = await detailFixture(page, base, true);
      const start = page.getByTestId("install-start");
      const review = start.getByTestId("install-management-review");
      const requests: unknown[] = [];
      let allowed = false;
      let first = true;
      await routeRunnerPreferenceRead(page, route =>
        route.fulfill({ json: { installPlans: [], runnerProfileIds: ["managed"], operatorRunnerProfileIds: ["managed"],
          runnerPreference: { revision: 1, runnerProfileId: "managed" },
          runnerExecutionReviews: { managed: { status: "ready", priceReviewId: "existing-subscription-review" } } } }));
      await page.route("**/api/v1/install-plans", async (route) => {
        const request = route.request();
        if (request.method() !== "POST") return route.fallback();
        if (first) {
          first = false;
          return route.fulfill({ status: 400, json: { error: { code: "runner_profile_unavailable" } } });
        }
        requests.push(request.postDataJSON());
        if (allowed) return route.fallback();
        return route.fulfill({ status: 403, json: { error: { code: "management_subscription_required" } } });
      });
      const handoff = new URLSearchParams({
        product: "yurumeet", return_uri: "yurume://connect", handoff_nonce: "nonce_first_install_review",
      });
      await page.goto(`${sourceUrl}&${handoff}`);
      const before = page.url();
      const executionConsent = start.getByTestId("install-execution-consent");
      await expect(page.getByTestId("install-source-fields")).not.toHaveAttribute("open", "");
      await executionConsent.getByRole("button", { name: "Install" }).click();
      await page.getByTestId("runner-settings-required").getByRole("button").click();
      await expect(page.getByTestId("install-source-fields")).not.toHaveAttribute("open", "");
      await expect(executionConsent).toBeVisible();
      await executionConsent.getByRole("button", { name: "Install" }).click();
      await expect(review.getByRole("alert")).toContainText("current subscription does not allow this installation");
      const link = review.getByRole("link", { name: "Review organization subscription" });
      await expect(link).toHaveAccessibleDescription(/Check your Takoserver contract in a new tab/u);
      await expect(link).toHaveAttribute("href", "/account/billing");
      await expect(link).toHaveAttribute("rel", "noopener noreferrer");
      const destination = new URL("/account/billing", before).href;
      await page.context().route(destination, (route) =>
        route.fulfill({ contentType: "text/html", body: "<title>Local account</title>" }));
      const [account] = await Promise.all([page.waitForEvent("popup"), link.click()]);
      try {
        await expect(account).toHaveURL(destination);
        await expect(account).toHaveTitle("Local account");
        expect(await account.evaluate(() => [document.referrer, window.opener === null])).toEqual(["", true]);
        allowed = true;
      } finally {
        await account.close();
      }
      await page.bringToFront();
      await expect(page).toHaveURL(before);
      await expect(review).toBeVisible();
      expect(requests).toHaveLength(1);
      await expect(executionConsent).toBeVisible();
      await executionConsent.getByRole("button", { name: "Install" }).click();
      await expect(installSheet(page)).toBeVisible();
      expect(requests).toHaveLength(2);
      expect(requests[1]).toEqual(requests[0]);
      await expect(review).toHaveCount(0);
      expect(f.mutations).not.toContain(applyMutation);
    });

    test("other install refusals do not steer the user to a subscription", async ({ page }) => {
      await detailFixture(page, base);
      const start = page.getByTestId("install-start");
      let count = 0;
      await page.route("**/api/v1/install-plans", async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        const [status, code] = ++count === 1
          ? [403, "forbidden"] as const
          : count === 2 ? [503, "management_authorization_unavailable"] as const
          : [403, "management_subscription_required"] as const;
        return route.fulfill({ status, json: { error: { code } } });
      });
      await page.goto(sourceUrl);
      for (const ordinal of [1, 2, 3]) {
        await start.getByRole("button", { name: "Install", exact: true }).click();
        const alert = start.getByRole("alert");
        await expect(alert).toBeVisible();
        if (ordinal === 2) await expect(alert).toContainText("couldn't verify whether your organization can install this app");
        await expect(start.getByTestId("install-management-review")).toHaveCount(0);
        expect(count).toBe(ordinal);
      }
    });

    test("a blocked app handoff keeps the install open through billing and requires a fresh decision", async ({ page }) => {
      const f = await detailFixture(page, base, false, false, "estimated");
      const query = new URLSearchParams({
        product: "yurumeet", return_uri: "yurume://connect", handoff_nonce: "nonce_keep_review_20261217",
      });
      let response: "blocked" | "unavailable" | "other" | "allowed" = "blocked";
      await page.route((url) => url.pathname === `/api/v1/runs/${planId}/cost`, async (route) => {
        if (response === "unavailable") {
          return route.fulfill({ status: 503, json: { error: "fixture_unavailable" } });
        }
        const blocked = response === "blocked";
        await route.fulfill({ json: { cost: {
          runId: response === "other" ? "previous_plan" : planId,
          billingMode: "showback", ratingStatus: "rated", estimatedUsdMicros: blocked ? 12_500_000 : 0,
          blocked, reasons: blocked ? ["payment_required"] : [],
        } } });
      });
      await page.goto(`${sourceUrl}&${query}`);
      await openInstallSheet(page);
      const review = planReview(page);
      const costs = review.getByTestId("install-plan-cost");
      const denied = review.getByRole("button", { name: "Can't apply", exact: true });
      const reload = costs.getByRole("button", { name: "Retry", exact: true });
      await expect(denied).toBeDisabled({ timeout: 15_000 });
      await expect(costs).not.toContainText("$");
      await expect(costs).toContainText("This opens a new tab.");
      const billing = costs.getByRole("link");
      await expect(billing).toHaveAttribute("href", "/account/billing");
      await expect(billing).toHaveAttribute("target", "_blank");
      await expect(billing).toHaveAttribute("rel", "noopener noreferrer");
      await expect(billing).toHaveAccessibleDescription(/opens a new tab/u);
      const original = page.url();
      for (const [name, value] of query) expect(new URL(original).searchParams.get(name)).toBe(value);
      const billUrl = new URL("/account/billing", original).href;
      await page.context().route(billUrl, (route) =>
        route.fulfill({ contentType: "text/html", body: "<title>Local billing fixture</title>" }));
      const [tab] = await Promise.all([page.waitForEvent("popup"), billing.click()]);
      try {
        await expect(tab).toHaveURL(billUrl);
        await expect(tab).toHaveTitle("Local billing fixture");
        expect(await tab.evaluate(() => [document.referrer, window.opener === null])).toEqual(["", true]);
      } finally {
        await tab.close();
      }
      await page.bringToFront();
      await expect(page).toHaveURL(original);
      expect(f.mutations).not.toContain(applyMutation);
      for (const retry of ["unavailable", "other"] as const) {
        response = retry;
        const read = page.waitForResponse((snapshot) => new URL(snapshot.url()).pathname === `/api/v1/runs/${planId}/cost`);
        await reload.click();
        await read;
        await expect(costs).not.toContainText("$");
        await expect(denied).toBeDisabled();
        expect(f.mutations).not.toContain(applyMutation);
      }
      response = "allowed";
      await reload.click();
      const allow = review.getByRole("button", { name: "Install", exact: true });
      await expect(allow).toBeEnabled();
      await expect(denied).toHaveCount(0);
      expect(f.mutations).not.toContain(applyMutation);
      expect(f.mutations.filter((m) => m === attemptPost)).toHaveLength(1);
      await allow.click();
      await expect(page.getByTestId("install-apply-progress")).toBeVisible();
      expect(f.mutations.filter((m) => m === applyMutation)).toHaveLength(1);
    });

    test("a reopened install waits for its own cost and honors a refusal without usable reasons", async ({ page }) => {
      const f = await detailFixture(page, base, false, false, "disabled_with_host_data");
      await page.goto(sourceUrl);
      await openInstallSheet(page);
      await waitForPlan(page);
      await expect(planReview(page).getByTestId("install-plan-cost")).toHaveCount(0);
      expect(f.mutations).not.toContain(applyMutation);

      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      await page.route((url) => url.pathname === `/api/v1/runs/${planId}/cost`, async (route) => {
        started.resolve();
        await release.promise;
        await route.fulfill({ json: { cost: {
          runId: planId, billingMode: "disabled", ratingStatus: "not_applicable",
          estimatedUsdMicros: 0, blocked: true, reasons: [null],
          extension: { rating: { currency: "JPY", maximumMicros: 32_000_000 } },
        } } });
      });
      const allow = planReview(page).getByRole("button", { name: "Install", exact: true });
      try {
        await page.reload();
        await started.promise;
        await expect(allow).toBeVisible();
        await expect(allow).toBeDisabled();
        expect(f.mutations).not.toContain(applyMutation);
      } finally {
        release.resolve();
      }
      await expect(planReview(page).getByTestId("install-plan-cost")).toContainText("This app can't run this action.");
      const blocked = planReview(page).getByRole("button", { name: "Can't apply", exact: true });
      await expect(blocked).toBeVisible();
      await expect(blocked).toBeDisabled();
      await expect(allow).toHaveCount(0);
      expect(f.mutations.filter((mutation) => mutation === attemptPost)).toHaveLength(1);
      expect(f.mutations).not.toContain(applyMutation);
    });
    test("Stop installing from the sheet discards the whole attempt and returns to the same app", async ({ page, hasTouch }) => {
      const f = await detailFixture(page, base, true);
      await page.goto(sourceUrl);
      const sheet = await openInstallSheet(page);
      await expect(sheet).toHaveAttribute("data-install-state", "connections");
      const attemptId = new URL(page.url()).searchParams.get("installPlan");
      const cancel = planPreview(page).getByRole("button", { name: "Cancel", exact: true });
      if (hasTouch) await cancel.tap();
      else await cancel.click();
      await expect(installSheet(page)).toHaveCount(0);
      await expect(page.getByTestId("install-app-header")).toContainText("cloudflare-service");
      const install = page
        .getByTestId("install-start")
        .getByRole("button", { name: "Install", exact: true });
      await expect(install).toBeVisible();
      await expect(install).toBeEnabled();
      if (hasTouch) {
        await expect(install).toBeInViewport({ ratio: 0.9 });
        await install.tap({ trial: true });
      } else {
        await install.click({ trial: true });
      }
      expect(f.mutations.filter((m) => m === `DELETE /api/v1/install-plans/${attemptId}`)).toHaveLength(1);
      expect(f.attempts.log.discards).toEqual([{ id: attemptId, expectedGeneration: f.attempts.latest()!.generation - 1 }]);
      // The page itself deletes nothing else: the coordinator owns the cleanup.
      expect(f.mutations.some((m) => m.includes("/sources") || m.includes("/abandon"))).toBe(false);
      // The URL still names this app, so a reload returns to the same page.
      const discarded = new URL(page.url());
      expect(discarded.searchParams.get("installPlan")).toBeNull();
      expect(discarded.searchParams.get("git")).toBe("https://github.com/example/cloudflare-service.git");
      await page.reload();
      await expect(page.getByRole("heading", { level: 1, name: "cloudflare-service" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Install", exact: true })).toBeEnabled();
      expect(f.mutations.filter((m) => m === attemptPost)).toHaveLength(1);
    });
    test("Stop installing from the review discards the attempt and its unapplied app", async ({ page }) => {
      const f = await detailFixture(page, base, false, false, "estimated");
      await page.goto(sourceUrl);
      await openInstallSheet(page);
      const review = await waitForPlan(page);
      await review.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(installSheet(page)).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Install", exact: true })).toBeEnabled();
      await expect(page).not.toHaveURL(/[?&]installPlan=/u);
      expect(f.mutations.filter((m) => m.startsWith("DELETE /api/v1/install-plans/"))).toHaveLength(1);
      expect(f.mutations.some((m) => m.endsWith("/apply") || m.startsWith("DELETE /api/v1/capsules/") || m.includes("/abandon"))).toBe(false);
    });
    test("Stop installing after a lost discard response returns to the same candidate", async ({ page }) => {
      const fixture = await detailFixture(page, base, true);
      await page.goto(sourceUrl);
      await openInstallSheet(page);
      await expect(installSheet(page)).toHaveAttribute("data-install-state", "connections");
      const { id, generation } = fixture.attempts.latest()!;
      const path = `/api/v1/install-plans/${id}`;
      const traffic: string[] = [];
      await page.route((url) => url.pathname === path, async (route) => {
        const method = route.request().method();
        traffic.push(method);
        if (method !== "DELETE") return route.fallback();
        const saved = fixture.attempts.handle({ method, path, body: route.request().postDataJSON() });
        expect(saved?.status).toBe(200);
        return route.abort("connectionreset");
      });
      const mutationsBeforeStop = [...fixture.mutations];
      await planPreview(page).getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(page).not.toHaveURL(/[?&]installPlan=/u);
      await expect(page.getByRole("heading", { level: 1, name: "cloudflare-service" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Install", exact: true })).toBeEnabled();
      expect(fixture.attempts.log.discards).toEqual([{ id, expectedGeneration: generation }]);
      expect(traffic).toEqual(["DELETE", "GET"]);
      expect(fixture.mutations).toEqual(mutationsBeforeStop);
    });
    for (const lateResponse of ["conflict read", "discard success"] as const) {
      test(`Stop installing leaves the replacement attempt visible after a late ${lateResponse}`, async ({ page }) => {
        const fixture = await detailFixture(page, base, true);
        await page.goto(sourceUrl);
        await openInstallSheet(page);
        await expect(installSheet(page)).toHaveAttribute("data-install-state", "connections");
        const original = fixture.attempts.latest()!;
        const path = `/api/v1/install-plans/${original.id}`;
        const parked = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        let requested = 0;
        await page.route(`**${path}`, async (route) => {
          const method = route.request().method();
          if (method === "DELETE") {
            requested += 1;
            if (lateResponse === "conflict read") {
              return route.fulfill({ status: 409, json: { error: { code: "install_plan_generation_conflict" } } });
            }
          }
          if (method !== (lateResponse === "conflict read" ? "GET" : "DELETE")) return route.fallback();
          parked.resolve();
          await release.promise;
          return lateResponse === "conflict read"
            ? route.fulfill({ status: 401, json: { error: "invalid_token" } })
            : route.fallback();
        });
        await page.evaluate(({ ownedPath, watchedMethod }) => {
          const originalFetch = window.fetch.bind(window);
          window.fetch = async (...args) => {
            const input = args[0];
            const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
            if (url.pathname !== ownedPath || args[1]?.method !== watchedMethod) return originalFetch(...args);
            try {
              return await originalFetch(...args);
            } finally {
              requestAnimationFrame(() => requestAnimationFrame(() => {
                document.documentElement.dataset.oldDiscardSettled = "true";
              }));
            }
          };
        }, { ownedPath: path, watchedMethod: lateResponse === "conflict read" ? "GET" : "DELETE" });
        try {
          await planPreview(page).getByRole("button", { name: "Cancel", exact: true }).click();
          await parked.promise;
          expect(fixture.attempts.handle({
            method: "POST", path: "/api/v1/install-plans", idempotencyKey: "discard-other-attempt",
            body: { mode: "attempt", source: original.source, capsule: { name: "another-install" } },
          })?.status).toBe(201);
          const replacement = fixture.attempts.latest()!.id;
          expect(replacement).not.toBe(original.id);
          const next = `${sourceUrl}&installPlan=${replacement}`;
          await page.evaluate((url) => {
            history.pushState(history.state, "", url);
            window.dispatchEvent(new PopStateEvent("popstate", {state: history.state}));
          }, next);
          await expect(page).toHaveURL((url) => url.pathname + url.search === next);
          const outcome = Promise.race([
            page.waitForFunction(() => document.documentElement.dataset.oldDiscardSettled === "true").then(() => "settled"),
            page.waitForRequest((request) =>
              request.isNavigationRequest() && new URL(request.url()).pathname === "/sign-in").then(() => "redirected"),
          ]);
          release.resolve();
          expect(await outcome).toBe("settled");
          await expect(page).toHaveURL((url) => url.pathname + url.search === next);
          expect(requested).toBe(1);
          expect(fixture.mutations.some((mutation) => mutation.endsWith("/apply") || mutation === `DELETE /api/v1/install-plans/${replacement}`)).toBe(false);
        } finally {
          release.resolve();
        }
      });
    }
    test("Stop installing while reading waits for the coordinator and then discards", async ({ page }) => {
      await page.clock.install();
      const f = await detailFixture(page, base, false, false, "not_applicable", { roundsPerPhase: 1_000 });
      await page.goto(sourceUrl);
      await page.getByRole("button", { name: "Install", exact: true }).click();
      await expect(installSheet(page).getByTestId("install-progress")).toContainText("Fetching this app…");
      await expect.poll(() => f.attempts.log.reconciles).toBeGreaterThan(0);
      await installSheet(page).getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(page.getByRole("button", { name: "Install", exact: true })).toBeEnabled();
      // The user's own stop is not reported as a failure.
      await expect(page.locator(".iv-error")).toHaveCount(0);
      expect(f.mutations.filter((m) => m.startsWith("DELETE /api/v1/install-plans/"))).toHaveLength(1);
      const reconcilesAfterStop = f.attempts.log.reconciles;
      await page.clock.runFor(1_000);
      expect(f.attempts.log.reconciles).toBe(reconcilesAfterStop);
    });
    test("the app name is edited before the app exists; a taken name offers a free one", async ({ page }) => {
      const f = await detailFixture(page, base, false, false, "not_applicable", { takenNames: [fixtureAttemptName(1)] });
      await page.goto(sourceUrl);
      const sheet = await openInstallSheet(page);
      // A name conflict reveals both disclosures when the sheet arrives.
      // Clicking a summary during that transition can close it again.
      const name = sheet.getByTestId("install-app-name");
      await expect(name).toBeVisible();
      await expect(name).toBeEditable();
      await expect(name).toHaveValue(fixtureAttemptName(1));
      await expect(sheet.getByText("This app name is already in use.", { exact: true })).toBeVisible();
      await expect(page.getByTestId("install-apply-reason")).toHaveText("Check what you entered");
      await name.fill("Not A Valid Name");
      await expect(sheet).toContainText("Use lowercase letters");
      await sheet.getByRole("button", { name: `Use “${fixtureAttemptName(1, 8)}”`, exact: true }).click();
      await expect(name).toHaveValue(fixtureAttemptName(1, 8));
      expect(f.attempts.log.answers).toContainEqual({ expectedGeneration: expect.any(Number), capsuleName: fixtureAttemptName(1, 8) });
      // The free name completes the sheet: the Plan is made with it.
      await waitForPlan(page);
      expect(f.attempts.latest()?.capsule.name).toBe(fixtureAttemptName(1, 8));
      // Renaming after the Plan prepares the install again under the new name.
      await name.fill("renamed-app");
      await name.press("Enter");
      await expect.poll(() => f.attempts.log.creates.length, { timeout: 15_000 }).toBe(2);
      await waitForPlan(page);
      expect(f.attempts.log.creates[1]).toMatchObject({ capsule: { name: "renamed-app" } });
      expect(f.attempts.latest()?.capsule.name).toBe("renamed-app");
      // The page goes by the name the person gave, not by the repository.
      await expect(page.locator("#iv-app-title")).toHaveText("renamed-app");
      expect(f.mutations.filter((m) => m.startsWith("DELETE /api/v1/install-plans/"))).toHaveLength(1);
      expect(f.mutations).not.toContain(applyMutation);
      await expectNothingStored(page, "renamed-app");
    });
    test("a resumed Git install keeps the given name in its heading and after stopping", async ({ page }) => {
      const f = await detailFixture(page, base);
      const path = "/api/v1/install-plans";
      const created = (key: string, name?: string) => {
        expect(f.attempts.handle({
          method: "POST", path, idempotencyKey: key,
          body: { mode: "attempt", source: { url: "https://github.com/example/subject.git", ref: sourceCommit },
            ...(name ? { capsule: { name } } : {}) },
        })?.status).toBe(201);
        const id = f.attempts.latest()!.id;
        for (let i = 0; i < 2; ++i) {
          expect(f.attempts.handle({ method: "POST", path: `${path}/${id}/reconcile` })?.status).toBe(200);
        }
        return id;
      };
      await page.goto(`/new?installPlan=${created("named-install", "cost-probe")}`);
      const title = page.locator("#iv-app-title");
      await expect(title).toHaveText("cost-probe");
      await installSheet(page).getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(page).toHaveURL((url) => url.searchParams.get("name") === "cost-probe" && !url.searchParams.has("installPlan"));
      await expect(title).toHaveText("cost-probe");
      // Without a given name, stopping never turns the repository into one.
      await page.goto(`/new?installPlan=${created("unnamed-install")}`);
      await expect(title).toHaveText("subject");
      await installSheet(page).getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(page).toHaveURL((url) => url.searchParams.has("git") && !url.searchParams.has("name"));
    });
    test("Install takes the visible IME result when composition ends before blur without another input", async ({ page }) => {
      const f = await detailFixture(page, base, false, false, "rated_zero", {
        variables: [{ name: "domain", type: "string", required: true, sensitive: false, label: { en: "Domain" } }],
        resources: [],
        backgroundInstall: () => ({ stage: "preparing" }),
      });
      await page.goto(sourceUrl);
      const sheet = await openInstallSheet(page);
      const field = sheet.getByRole("textbox", { name: domainField });
      await field.evaluate((node) => {
        const input = node as HTMLInputElement;
        input.focus();
        input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        input.value = "tentative.example.test";
        input.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: true }));
        input.value = "確定.example.test";
        input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: input.value }));
      });
      await expect(field).toBeFocused();
      await expect(field).toHaveValue("確定.example.test");
      expect(f.attempts.log.answers).toHaveLength(0);
      await sheet.getByRole("button", { name: "Install", exact: true }).click();
      await expect(page.getByTestId("background-install-progress")).toBeVisible();
      expect(f.attempts.log.answers).toEqual([expect.objectContaining({
        installWhenReady: true, variables: { domain: "確定.example.test" },
      })]);
    });

    test("IME Enter and blur keep only the completed setting on its own install attempt", async ({ page }) => {
      const intermediate = "unfinished.example.test";
      const completed = "完成.example.test";
      const otherSource = sourceUrl.replaceAll("cloudflare-service", "other-service");
      const f = await detailFixture(page, base, false, false, "estimated", {
        variables: [{ name: "domain", type: "string", required: true, sensitive: false, label: { en: "Domain" } }],
      });
      await page.clock.install();
      await page.goto(sourceUrl);
      const sheet = await openInstallSheet(page);
      const field = sheet.getByRole("textbox", { name: domainField });
      const enterWasPrevented = await field.evaluate((element, value) => {
        const input = element as HTMLInputElement;
        input.focus();
        input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        input.value = value;
        input.dispatchEvent(new InputEvent("input", {
          bubbles: true, inputType: "insertCompositionText", data: value, isComposing: true,
        }));
        const enter = new KeyboardEvent("keydown", {
          key: "Enter", bubbles: true, cancelable: true, isComposing: true, keyCode: 229, which: 229,
        });
        input.dispatchEvent(enter);
        input.blur();
        return enter.defaultPrevented;
      }, intermediate);
      expect(enterWasPrevented).toBe(false);
      await expect(sheet.getByRole("button", { name: "Install", exact: true })).toBeDisabled();
      await page.clock.runFor(1_000);
      expect(f.attempts.log.answers).toEqual([]);

      await field.evaluate((element, value) => {
        const input = element as HTMLInputElement;
        input.value = value;
        input.dispatchEvent(new InputEvent("input", {
          bubbles: true, inputType: "insertCompositionText", data: value, isComposing: false,
        }));
        input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: value }));
      }, completed);
      await page.clock.runFor(1_000);
      await expect.poll(() => f.attempts.log.answers.length).toBe(1);
      expect(f.attempts.log.answers[0]).toMatchObject({ continue: true, variables: { domain: completed } });
      expect(JSON.stringify(f.attempts.log.answers)).not.toContain(intermediate);
      expect(f.mutations.some((mutation) => mutation.endsWith("/apply"))).toBe(false);

      // A fresh source starts with its own draft. Leave a second composition
      // before it ends and verify it cannot leak into the next install.
      await page.goto(otherSource);
      const other = await openInstallSheet(page);
      const otherField = other.getByRole("textbox", { name: domainField });
      await expect(otherField).toHaveValue("");
      await otherField.evaluate((element) => {
        const input = element as HTMLInputElement;
        input.focus();
        input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
        input.value = "pending-only.example.test";
        input.dispatchEvent(new InputEvent("input", {
          bubbles: true, inputType: "insertCompositionText", data: input.value, isComposing: true,
        }));
        input.blur();
      });
      const thirdSource = otherSource.replaceAll("other-service", "third-service");
      await page.goto(thirdSource);
      const third = await openInstallSheet(page);
      await expect(third.getByRole("textbox", { name: domainField })).toHaveValue("");
      expect(f.attempts.latest()?.source.url).toBe("https://github.com/example/third-service.git");
      expect(f.attempts.log.answers).toHaveLength(1);
    });

    test("fresh Runner settings find the sole authorized Space without writing until registration", async ({ page }) => {
      await page.setViewportSize({ width: 375, height: 812 });
      await page.addInitScript(() => localStorage.removeItem("takosumi.currentWorkspaceId"));
      await detailFixture(page, base);
      const workspace = { id: "ws_alpha", handle: "alpha", displayName: "My Space", type: "personal",
        ownerUserId: "sub_portable_e2e", createdAt: now, updatedAt: now };
      const digest = `sha256:${"a".repeat(64)}`;
      const option = { hostOptionId: "cloud-host", connectionId: "cloud-connection", connectionName: " Cloudflare Containers ",
        destinationLabel: "Cloudflare Containers", providerSource: cloudflare, standardImageDigest: digest,
        expectedConnectionRevision: digest, costOwner: "customer" };
      const reads: string[] = [];
      const writes: unknown[] = [];
      const mutations: string[] = [];
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (request.method() !== "GET" && ["/api/v1/runner-registrations",
          "/api/v1/install-plans/runner-preference"].includes(path)) mutations.push(`${request.method()} ${path}`);
      });
      let registered = false;
      await page.route(url => url.pathname === "/api/v1/workspaces", route => route.fulfill({ json: {
        workspaces: [workspace], returned: 1, limit: 50, truncated: false,
      } }));
      await page.route(url => url.pathname === "/api/v1/runner-registrations", route => {
        const request = route.request();
        if (request.method() === "GET") {
          const scope = new URL(request.url()).search;
          reads.push(scope);
          // This host offers only Workspace-scoped execution. An account read
          // may list the owner's Workspace row, but cannot offer it as personal.
          return route.fulfill({ json: { options: scope ? [option] : [], registrations: registered ? [{
            id: "registration-a", profileId: "cloud-profile", connectionId: option.connectionId,
            hostOptionId: option.hostOptionId, workspaceId: workspace.id,
            destinationLabel: option.destinationLabel, imageDigest: digest, revision: 1, status: "active",
          }] : [] } });
        }
        writes.push(request.postDataJSON());
        registered = true;
        return route.fulfill({ status: 201, json: { registration: {
          id: "registration-a", profileId: "cloud-profile", connectionId: option.connectionId,
          hostOptionId: option.hostOptionId, workspaceId: workspace.id,
          destinationLabel: option.destinationLabel, imageDigest: digest, revision: 1, status: "active",
        } } });
      });
      await page.goto("/account#runner-settings");
      const panel = page.locator("#runner-settings");
      const disclosure = panel.getByTestId("runner-registration-toggle");
      await expect(disclosure).toHaveAttribute("aria-expanded", "false");
      const mainChoice = panel.getByRole("combobox", { name: "Run installations on" });
      await expect(mainChoice).toBeVisible();
      await expect(mainChoice).toBeEnabled();
      await expect(mainChoice).toHaveValue("portable-customer");
      await expect(panel.getByRole("combobox", { name: "Workspace for execution destinations" })).toHaveCount(0);
      await expect(panel.getByRole("checkbox")).toHaveCount(0);
      await expect(panel.getByRole("button", { name: "Register this connection for execution" })).toHaveCount(0);
      await expect.poll(() => reads).toEqual([]);
      await page.screenshot({ path: test.info().outputPath("runner-settings-closed-375.png") });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.screenshot({ path: test.info().outputPath("runner-settings-closed-1440.png") });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: test.info().outputPath("runner-settings-closed-390.png") });
      await page.setViewportSize({ width: 375, height: 812 });
      await disclosure.click();
      await expect(disclosure).toHaveAttribute("aria-expanded", "true");
      const workspaceChoice = panel.getByRole("combobox", { name: "Workspace for execution destinations" });
      await expect(workspaceChoice).toHaveValue("");
      const mainBox = await mainChoice.boundingBox();
      const workspaceBox = await workspaceChoice.boundingBox();
      expect(mainBox!.y).toBeLessThan(workspaceBox!.y);
      expect(mainBox!.width).toBeGreaterThan(200);
      expect(workspaceBox!.width).toBeGreaterThan(200);
      const personalRegion = panel.getByRole("region", { name: "Execution destinations for personal installs" });
      await expect(personalRegion).toContainText("A cloud connection can host an app, but does not by itself provide an execution destination");
      await expect(personalRegion.getByRole("link", { name: "View hosting connections" })).toHaveAttribute("href", "/connections");
      await expect(personalRegion.getByRole("group", { name: "Cloudflare Containers", exact: true })).toHaveCount(0);
      await workspaceChoice.selectOption("ws_alpha");
      const workspaceRegion = panel.getByRole("region", { name: "Workspace-only execution destinations" });
      await expect(workspaceRegion).toContainText("Only this Workspace can use this registration");
      const offer = panel.getByRole("group", { name: "Cloudflare Containers", exact: true });
      await expect(offer.getByText("Cloudflare Containers", { exact: true })).toBeVisible();
      await expect(offer.getByRole("button", { name: "Register this connection for execution" })).toBeDisabled();
      await expect(panel).not.toContainText("Cloudflare Containers · Cloudflare Containers");
      expect(reads.slice().sort()).toEqual(["", "?workspaceId=ws_alpha"].sort());
      expect(writes).toEqual([]);
      expect(mutations).toEqual([]);
      await expectNoHorizontalOverflow(page, "fresh Runner settings on a phone");
      await offer.getByRole("checkbox", { name: /I understand that I cover/u }).check();
      await offer.getByRole("button", { name: "Register this connection for execution" }).click();
      await expect.poll(() => writes).toEqual([{ connectionId: option.connectionId, hostOptionId: option.hostOptionId,
        expectedConnectionRevision: digest, workspaceId: "ws_alpha", acceptedCustomerComputeCost: true }]);
      expect(mutations).toEqual(["POST /api/v1/runner-registrations"]);
    });

    test("personal Runner registration uses only the account offer and leaves Workspace rows separate", async ({ page }) => {
      await detailFixture(page, base);
      const digest = `sha256:${"c".repeat(64)}`;
      const personal = { hostOptionId: "account-host", connectionId: "personal-connection",
        connectionName: "Personal cloud", destinationLabel: "Personal cloud",
        providerSource: cloudflare, standardImageDigest: digest,
        expectedConnectionRevision: digest, costOwner: "customer" };
      const workspaceRow = { id: "workspace-registration", profileId: "workspace-profile",
        connectionId: "workspace-connection", hostOptionId: "workspace-host", workspaceId: "ws_alpha",
        destinationLabel: "Workspace cloud", imageDigest: digest, revision: 1, status: "active" };
      const personalRow = { id: "personal-registration", profileId: "personal-profile",
        connectionId: personal.connectionId, hostOptionId: personal.hostOptionId,
        destinationLabel: personal.destinationLabel, imageDigest: digest, revision: 1, status: "active" };
      let registered = false;
      const writes: unknown[] = [];
      await page.route(url => url.pathname === "/api/v1/runner-registrations", route => {
        const request = route.request();
        if (request.method() === "GET") {
          const accountScope = !new URL(request.url()).searchParams.has("workspaceId");
          return route.fulfill({ json: accountScope
            ? { options: registered ? [] : [personal], registrations: [workspaceRow, ...(registered ? [personalRow] : [])] }
            : { options: [], registrations: [workspaceRow] } });
        }
        writes.push(request.postDataJSON());
        registered = true;
        return route.fulfill({ status: 201, json: { registration: personalRow } });
      });
      await page.goto("/account#runner-settings");
      await openRunnerRegistrationDetails(page);
      const account = page.locator("#runner-settings").getByRole("region", {
        name: "Execution destinations for personal installs",
      });
      await expect(account).toContainText("Personal cloud");
      await expect(account).not.toContainText("Workspace cloud");
      const offer = account.getByRole("group", { name: "Personal cloud", exact: true });
      await expect(offer.getByRole("button", { name: "Register this connection for execution" })).toBeDisabled();
      await offer.getByRole("checkbox", { name: /I understand that I cover/u }).check();
      await offer.getByRole("button", { name: "Register this connection for execution" }).click();
      await expect.poll(() => writes).toEqual([{ connectionId: personal.connectionId,
        hostOptionId: personal.hostOptionId, expectedConnectionRevision: digest,
        acceptedCustomerComputeCost: true }]);
      await expect(account).toContainText("Personal cloud · Registered");
      await expect(account).not.toContainText("Workspace cloud");
    });

    test("Runner registration details are opt-in, deduplicate a shared cloud, and reset consent on scope change", async ({ page }) => {
      await page.setViewportSize({ width: 375, height: 812 });
      await page.addInitScript(() => localStorage.removeItem("takosumi.currentWorkspaceId"));
      await detailFixture(page, base);
      const workspace = { id: "ws_alpha", handle: "alpha", displayName: "My Space", type: "personal",
        ownerUserId: "sub_portable_e2e", createdAt: now, updatedAt: now };
      const digest = `sha256:${"d".repeat(64)}`;
      const option = { hostOptionId: "cloud-host", connectionId: "cloud-connection", connectionName: "My Cloudflare",
        destinationLabel: "Cloudflare Containers", providerSource: cloudflare, standardImageDigest: digest,
        expectedConnectionRevision: digest, costOwner: "customer" };
      const requests: string[] = [];
      const writes: unknown[] = [];
      await routeRunnerPreferenceRead(page, route => route.fulfill({ json: { installPlans: [],
        runnerProfileIds: ["takoserver"], operatorRunnerProfileIds: ["takoserver"],
        runnerConnectionNames: { takoserver: "Takoserver" },
        runnerPreference: { revision: 1, runnerProfileId: "takoserver" } } }));
      await page.route(url => url.pathname === "/api/v1/workspaces", route => route.fulfill({ json: {
        workspaces: [workspace], returned: 1, limit: 50, truncated: false,
      } }));
      await page.route(url => url.pathname === "/api/v1/runner-registrations", route => {
        const request = route.request();
        if (request.method() === "GET") {
          const scope = new URL(request.url()).searchParams.get("workspaceId");
          requests.push(scope ?? "personal");
          return route.fulfill({ json: { options: [option], registrations: [] } });
        }
        writes.push(request.postDataJSON());
        return route.fulfill({ status: 201, json: { registration: { id: "registered", profileId: "p",
          connectionId: option.connectionId, hostOptionId: option.hostOptionId, workspaceId: "ws_alpha",
          destinationLabel: option.destinationLabel, imageDigest: digest, revision: 1, status: "active" } } });
      });
      await page.goto("/account#runner-settings");
      const panel = page.locator("#runner-settings");
      await expect(panel.getByRole("combobox", { name: "Run installations on" })).toHaveValue("takoserver");
      const disclosure = panel.getByTestId("runner-registration-toggle");
      await expect(disclosure).toHaveAttribute("aria-expanded", "false");
      await expect(disclosure).toHaveAccessibleDescription(/Takoserver.*Docker/u);
      await expect(panel.getByRole("combobox", { name: "Run installations on" })).toHaveAccessibleDescription(/different cloud for hosting/u);
      await expect(panel.getByRole("combobox", { name: "Run installations on" })).toBeVisible();
      await expect(panel.getByRole("combobox", { name: "Workspace for execution destinations" })).toHaveCount(0);
      await expect.poll(() => requests).toEqual([]);
      await page.screenshot({ path: test.info().outputPath("runner-settings-main-closed-375.png") });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.screenshot({ path: test.info().outputPath("runner-settings-main-closed-1440.png") });

      await disclosure.click();
      await expect(disclosure).toHaveAttribute("aria-expanded", "true");
      const workspaceChoice = panel.getByRole("combobox", { name: "Workspace for execution destinations" });
      await expect(workspaceChoice).toHaveValue("");
      const personal = panel.getByRole("region", { name: "Execution destinations for personal installs" });
      await expect(personal.getByRole("group", { name: "Cloudflare Containers · My Cloudflare", exact: true })).toHaveCount(1);
      await expect(personal).not.toContainText("My Cloudflare · Cloudflare Containers");
      const consent = personal.getByRole("checkbox", { name: /I understand that I cover/u });
      await consent.check();
      await expect(personal.getByRole("button", { name: "Register this connection for execution" })).toBeEnabled();
      await workspaceChoice.selectOption("ws_alpha");
      const workspaceRegion = panel.getByRole("region", { name: "Workspace-only execution destinations" });
      await expect(workspaceRegion.getByRole("group", { name: "Cloudflare Containers · My Cloudflare", exact: true })).toHaveCount(1);
      await expect(workspaceRegion.getByRole("checkbox", { name: /I understand that I cover/u })).not.toBeChecked();
      await expect.poll(() => requests).toEqual(["personal", "ws_alpha"]);
      expect(writes).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await expect(panel.getByRole("combobox", { name: "Run installations on" })).toHaveValue("takoserver");
      await page.screenshot({ path: test.info().outputPath("runner-settings-selected-space-1440.png") });
      await page.setViewportSize({ width: 390, height: 844 });
      await page.screenshot({ path: test.info().outputPath("runner-settings-selected-space-390-en.png") });
      await page.locator('select[name="language"]').selectOption("ja");
      await expectNoHorizontalOverflow(page, "selected Runner settings in Japanese on a phone");
      await panel.evaluate(node => node.scrollIntoView({ block: "center", behavior: "instant" }));
      await page.screenshot({ path: test.info().outputPath("runner-settings-selected-space-390-ja.png") });
      await panel.locator("summary").first().click();
      await expect(panel.locator("summary").first()).toContainText("Takoserver");
      await expect(panel.locator("summary").first()).toContainText("変更");
      await expect(panel.getByRole("checkbox")).toHaveCount(0);
      await page.screenshot({ path: test.info().outputPath("runner-settings-summary-390-ja.png") });
      await panel.locator("summary").first().click();
      await expect(disclosure).toHaveAttribute("aria-expanded", "false");
      await panel.evaluate(node => node.scrollIntoView({ block: "center", behavior: "instant" }));
      await page.screenshot({ path: test.info().outputPath("runner-settings-default-390-ja.png") });
      await page.locator('select[name="language"]').selectOption("en");
      await expect.poll(() => requests).toEqual(["personal", "ws_alpha"]);
      await disclosure.click();
      await expect(workspaceChoice).toHaveValue("");
      await expect(personal.getByRole("checkbox", { name: /I understand that I cover/u })).not.toBeChecked();
      await expect.poll(() => requests).toEqual(["personal", "ws_alpha", "personal"]);
      expect(writes).toEqual([]);
      await consent.check();
      await page.evaluate(() => Object.defineProperty(navigator, "userAgentData", {
        configurable: true, value: { mobile: true, platform: "Android" },
      }));
      await personal.getByRole("button", { name: "Register this connection for execution" }).click();
      await expect(personal).toContainText("This isn't available on this device.");
      await expect(consent).toHaveCount(0);
      await expect(personal.getByRole("button", { name: "Register this connection for execution" })).toHaveCount(0);
      await expect(panel.getByRole("combobox", { name: "Run installations on" })).toHaveValue("takoserver");
      expect(writes).toEqual([]);
    });

    test("Runner settings distinguish same-name connections and keep a lost read out of the write path", async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      const fixture = await detailFixture(page, base);
      const digest = `sha256:${"a".repeat(64)}`;
      const names = ["Preview", "Production"];
      const options = names.map((name) => ({
        connectionName: name, connectionId: `cf-${name}`, hostOptionId: "cf-host",
        destinationLabel: "Cloudflare Containers", standardImageDigest: digest,
        expectedConnectionRevision: digest, providerSource: cloudflare, costOwner: "customer",
      }));
      const registrations = options.map((option) => ({
        connectionId: option.connectionId, hostOptionId: option.hostOptionId,
        id: `reg-${option.connectionName}`, profileId: `runner-${option.connectionName}`,
        destinationLabel: option.destinationLabel, imageDigest: digest, revision: 1, status: "active",
      }));
      const writes: string[] = [];
      let broken = false;
      let reads = 0;
      await routeRunnerPreferenceRead(page, (route) => {
        reads++;
        if (broken) return route.fulfill({ status: 503, json: { error: "offline" } });
        return route.fulfill({ json: { installPlans: [], runnerProfileIds: ["runner-a", "runner-b"],
          runnerConnectionNames: { "runner-a": "My cloud", "runner-b": "My cloud" },
          runnerPreference: { revision: 2, runnerProfileId: "runner-a" } } });
      });
      await routeRunnerPreferenceWrite(page, (route) => {
        writes.push("preference");
        return route.fulfill({ status: 409 });
      });
      await page.route(url => url.pathname.startsWith("/api/v1/runner-registrations"), (route) => {
        if (route.request().method() !== "GET") {
          writes.push("registration");
          return route.fulfill({ status: 409 });
        }
        return route.fulfill({ json: { registrations, options } });
      });
      await page.goto("/account#runner-settings");
      await openRunnerRegistrationDetails(page);
      const panel = page.locator("#runner-settings");
      const select = panel.getByRole("combobox", { name: "Run installations on" });
      await expect(select).toHaveValue("runner-a");
      await expect(select.locator('option[value="runner-a"]')).toHaveText("My cloud (runner-a)");
      await expect(select.locator('option[value="runner-b"]')).toHaveText("My cloud (runner-b)");
      const remove = (name: string) => panel.getByRole("button",
        { name: `Remove registration · Cloudflare Containers · ${name}`, exact: true });
      for (const name of names) await expect(remove(name)).toBeEnabled();
      await expectNoHorizontalOverflow(page, "same-name execution destinations");
      broken = true;
      const before = reads;
      await page.evaluate(() => {
        Object.defineProperty(document, "hidden", { configurable: true, value: true });
        document.dispatchEvent(new Event("visibilitychange"));
        Reflect.deleteProperty(document, "hidden");
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await expect.poll(() => reads).toBeGreaterThan(before);
      await expect(panel.getByRole("alert")).toContainText("Could not refresh the execution destination");
      await expect(select).toBeDisabled();
      for (const name of names) await expect(remove(name)).toBeDisabled();
      broken = false;
      await panel.getByRole("button", { name: "Retry", exact: true }).click();
      await expect(select).toHaveValue("runner-a");
      for (const name of names) await expect(remove(name)).toBeEnabled();
      await expect(panel.getByRole("alert")).toHaveCount(0);
      expect(writes).toEqual([]);
      expect(fixture.attempts.log.creates).toHaveLength(0);
    });

    test("Runner registration failure refreshes the same scope and never retries a lost write", async ({ page }) => {
      await detailFixture(page, base);
      const digest = `sha256:${"e".repeat(64)}`;
      const option = { hostOptionId: "cloud-host", connectionId: "cloud-connection", connectionName: "Customer cloud",
        destinationLabel: "Customer cloud", providerSource: cloudflare, standardImageDigest: digest,
        expectedConnectionRevision: digest, costOwner: "customer" };
      const calls: string[] = [];
      const preferenceWrites: unknown[] = [];
      await routeRunnerPreferenceRead(page, route => route.fulfill({ json: { installPlans: [],
        runnerProfileIds: ["takoserver"], operatorRunnerProfileIds: ["takoserver"],
        runnerConnectionNames: { takoserver: "Takoserver" },
        runnerPreference: { revision: 1, runnerProfileId: "takoserver" } } }));
      await routeRunnerPreferenceWrite(page, route => {
        preferenceWrites.push(route.request().postDataJSON());
        return route.fulfill({ json: { runnerPreference: { revision: 2, runnerProfileId: "takoserver" } } });
      });
      await page.route(url => url.pathname === "/api/v1/runner-registrations", route => {
        const request = route.request();
        if (request.method() === "GET") {
          calls.push("GET");
          const getCount = calls.filter(method => method === "GET").length;
          if (getCount === 2) return route.fulfill({ status: 503, json: { error: "temporarily unavailable" } });
          if (getCount === 3) return route.fulfill({ json: { options: [], registrations: [{
            id: "registration-after-lost-response", profileId: "cloud-profile", connectionId: option.connectionId,
            hostOptionId: option.hostOptionId, destinationLabel: option.destinationLabel,
            imageDigest: digest, revision: 2, status: "active",
          }] } });
          return route.fulfill({ json: { options: [option], registrations: [] } });
        }
        calls.push("POST");
        // The server may have committed before the response was lost. Recovery
        // must discover state with GET, never replay the registration POST.
        return route.fulfill({ status: 500, json: { error: "response lost after commit" } });
      });
      await page.goto("/account#runner-settings");
      await openRunnerRegistrationDetails(page);
      const panel = page.locator("#runner-settings");
      const personal = panel.getByRole("region", { name: "Execution destinations for personal installs" });
      await expect(personal.getByRole("group", { name: "Customer cloud", exact: true })).toBeVisible();
      const offer = personal.getByRole("group", { name: "Customer cloud", exact: true });
      const checkbox = offer.getByRole("checkbox", { name: /I understand that I cover/u });
      await checkbox.check();
      await offer.getByRole("button", { name: "Register this connection for execution" }).click();
      await expect.poll(() => calls).toEqual(["GET", "POST", "GET"]);
      await expect(personal.getByRole("alert")).toBeVisible();
      await expect(personal.getByRole("group", { name: /Customer cloud/u })).toHaveCount(0);
      await expect(panel.getByRole("button", { name: "Retry" })).toBeVisible();
      expect(preferenceWrites).toEqual([]);
      await panel.getByRole("button", { name: "Retry" }).click();
      await expect.poll(() => calls).toEqual(["GET", "POST", "GET", "GET"]);
      await expect(personal.getByText("Customer cloud · Registered", { exact: true })).toBeVisible();
      await expect(personal.getByRole("alert")).toHaveCount(0);
      await expect(personal.getByRole("checkbox", { name: /I understand that I cover/u })).toHaveCount(0);
      expect(calls.filter(method => method === "POST")).toHaveLength(1);
      expect(preferenceWrites).toEqual([]);
    });

    test("Runner settings require an explicit Space among peers and discard delayed old-scope reads", async ({ page }) => {
      await page.setViewportSize({ width: 375, height: 812 });
      await page.addInitScript(() => localStorage.removeItem("takosumi.currentWorkspaceId"));
      await detailFixture(page, base);
      const spaces = ["ws_first", "ws_second"].map((id) => ({ id, handle: id, displayName: "Team Space",
        type: "personal", ownerUserId: "sub_portable_e2e", createdAt: now, updatedAt: now }));
      const digest = `sha256:${"b".repeat(64)}`;
      const reads: string[] = [];
      const writes: string[] = [];
      const mutations: string[] = [];
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (request.method() !== "GET" && ["/api/v1/runner-registrations",
          "/api/v1/install-plans/runner-preference"].includes(path)) mutations.push(`${request.method()} ${path}`);
      });
      let releaseFirst!: () => void;
      const firstHeld = new Promise<void>((resolve) => { releaseFirst = resolve; });
      await page.route(url => url.pathname === "/api/v1/workspaces", route => {
        const cursor = new URL(route.request().url()).searchParams.get("cursor");
        return route.fulfill({ json: cursor === null
          ? { workspaces: [spaces[0]], returned: 1, limit: 50, truncated: true, nextCursor: "next" }
          : { workspaces: [spaces[1]], returned: 1, limit: 50, truncated: false } });
      });
      let preferenceReads = 0;
      const firstPreference = Promise.withResolvers<void>();
      await routeRunnerPreferenceRead(page, async route => {
        preferenceReads++;
        await firstPreference.promise;
        await route.fulfill({ json: { installPlans: [], runnerProfileIds: ["takoserver"],
          operatorRunnerProfileIds: ["takoserver"], runnerConnectionNames: { takoserver: "Takoserver" },
          runnerPreference: { revision: 3, runnerProfileId: "takoserver" } } });
      });
      await page.route(url => url.pathname === "/api/v1/runner-registrations", async route => {
        const request = route.request();
        if (request.method() !== "GET") { writes.push(request.method()); return route.fulfill({ status: 409 }); }
        const workspace = new URL(request.url()).searchParams.get("workspaceId") ?? "";
        if (!workspace) return route.fulfill({ json: { options: [], registrations: [] } });
        reads.push(workspace);
        if (workspace === "ws_first") await firstHeld;
        return route.fulfill({ json: { options: [{ hostOptionId: `host-${workspace}`,
          connectionId: `connection-${workspace}`, connectionName: workspace,
          destinationLabel: `Destination ${workspace}`, providerSource: cloudflare,
          standardImageDigest: digest, expectedConnectionRevision: digest, costOwner: "customer" }], registrations: [] } });
      });
      await page.goto("/account#runner-settings");
      const panel = page.locator("#runner-settings");
      const disclosure = panel.getByTestId("runner-registration-toggle");
      await expect(disclosure).toHaveAttribute("aria-expanded", "false");
      await expect(panel.getByRole("combobox", { name: "Workspace for execution destinations" })).toHaveCount(0);
      const personalDestination = panel.getByRole("combobox", { name: "Run installations on" });
      try {
        await expect.poll(() => preferenceReads).toBe(1);
        await expect(personalDestination).toBeDisabled();
        await expect(personalDestination.locator("option:checked")).toHaveText("Loading…");
        await expect(panel).not.toContainText("This choice is saved in this browser only.");
        await expect(panel).not.toContainText("Takosumi app management and connections are free");
      } finally { firstPreference.resolve(); }
      await expect(personalDestination).toHaveValue("takoserver");
      await openRunnerRegistrationDetails(page);
      const choice = panel.getByRole("combobox", { name: "Workspace for execution destinations" });
      await expect(choice).toHaveValue("");
      await expect(choice.locator("option")).toContainText(["Personal",
        "Team Space · ws_first", "Team Space · ws_second"]);
      expect(reads).toEqual([]);
      await choice.selectOption("ws_first");
      await expect.poll(() => reads).toEqual(["ws_first"]);
      await choice.selectOption("ws_second");
      await expect(panel).toContainText("Destination ws_second · ws_second");
      releaseFirst();
      await expect(choice).toHaveValue("ws_second");
      await expect(panel.getByRole("combobox", { name: "Run installations on" })).toHaveValue("takoserver");
      await expect(panel).not.toContainText("Destination ws_first · ws_first");
      expect(reads).toEqual(["ws_first", "ws_second"]);
      expect(preferenceReads).toBe(1);
      expect(writes).toEqual([]);
      expect(mutations).toEqual([]);
      expect(await page.evaluate(() => localStorage.getItem("takosumi.currentWorkspaceId"))).toBeNull();
      await disclosure.click();
      await expect(disclosure).toHaveAttribute("aria-expanded", "false");
      await disclosure.click();
      await expect(choice).toHaveValue("");
      await expect(personalDestination).toHaveValue("takoserver");
      await expect(panel).not.toContainText("Destination ws_second · ws_second");
      expect(writes).toEqual([]);
      await expectNoHorizontalOverflow(page, "Runner settings Space switch on a phone");
    });

    test("Runner settings group reviewed images by destination and preserve a withdrawn choice", async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      const fixture = await detailFixture(page, base);
      let current = { revision: 1, runnerProfileId: "base" };
      let available = true;
      const writes: unknown[] = [];
      const standard = { standardProfileId: "base", label: "Standard", digest: "sha256:" + "a".repeat(64) };
      const custom = { standardProfileId: "base", label: "Team tools", digest: "sha256:" + "b".repeat(64) };
      await routeRunnerPreferenceRead(page, route =>
        route.fulfill({ json: { installPlans: [], runnerProfileIds: available ? ["extra", "base", "second"] : ["base", "second"],
          operatorRunnerProfileIds: available ? ["base", "extra"] : ["base"],
          runnerConnectionNames: { base: "Tokyo", extra: "Tokyo", second: "Osaka" },
          runnerImages: { base: standard, ...(available ? { extra: custom } : {}) }, runnerPreference: current } }));
      await routeRunnerPreferenceWrite(page, route => {
        const body = route.request().postDataJSON();
        writes.push(body);
        current = { revision: current.revision + 1, runnerProfileId: body.runnerProfileId };
        return route.fulfill({ json: { runnerPreference: current } });
      });
      await page.goto("/account#runner-settings");
      await chooseRunnerSettingsSpace(page);
      const destination = page.getByRole("combobox", { name: "Run installations on" });
      await expect(destination).toHaveValue("base");
      await expect(destination.locator("option")).toHaveCount(3);
      await expect(destination.locator('option[value="base"]')).toHaveText("Tokyo");
      await expect(destination.locator('option[value="second"]')).toHaveText("Osaka");
      await expect(page.getByText("Execution time is metered. The $2 monthly base fee is charged once per organization, even if you also use hosting.", { exact: true })).toBeVisible();
      const details = page.getByTestId("runner-image-settings");
      await details.locator("summary").click();
      const images = page.getByRole("combobox", { name: "Runner image" });
      await expect(images).toHaveValue("base");
      await expect(images.locator("option").first()).toContainText("Takosumi default");
      await images.selectOption("extra");
      await expect(details.locator("code")).toHaveText(custom.digest);
      await expect(destination).toHaveValue("base");
      expect(writes).toEqual([{ runnerProfileId: "extra", expectedRevision: 1 }]);
      await page.reload();
      await chooseRunnerSettingsSpace(page);
      await expect(destination).toHaveValue("base");
      await details.locator("summary").click();
      await expect(images).toHaveValue("extra");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      available = false;
      await page.reload();
      await chooseRunnerSettingsSpace(page);
      await expect(destination).toHaveValue("extra");
      await expect(page.getByRole("alert").filter({ hasText: "The selected destination is unavailable." })).toBeVisible();
      await expect(details).toHaveCount(0);
      expect(writes).toHaveLength(1);
      expect(fixture.attempts.log.creates).toHaveLength(0);
    });

    test("Runner settings exclude an unavailable default and retain an explicit alternative", async ({ page }) => {
      const f = await detailFixture(page, base);
      await page.setViewportSize({ width: 320, height: 700 });
      let profiles: string[] = [];
      let saved = { revision: 0, runnerProfileId: null as string | null };
      await routeRunnerPreferenceRead(page, route =>
        route.fulfill({ json: { installPlans: [], runnerProfileIds: profiles, defaultRunnerAvailable: false,
          runnerConnectionNames: { home: "Home cloud" }, runnerPreference: saved } }));
      await routeRunnerPreferenceWrite(page, route => {
        const next = saved.revision === 0 ? "home" : null;
        expect(route.request().postDataJSON()).toEqual({ expectedRevision: saved.revision, runnerProfileId: next });
        saved = { revision: saved.revision + 1, runnerProfileId: next };
        return route.fulfill({ json: { runnerPreference: saved } });
      });
      await page.route(url => url.pathname === "/api/v1/runner-registrations", route =>
        route.fulfill({ json: { options: [], registrations: [] } }));
      await page.goto("/account#runner-settings");
      await chooseRunnerSettingsSpace(page);
      const panel = page.locator("#runner-settings");
      const choices = panel.getByRole("combobox", { name: "Run installations on" });
      await expect(panel.getByRole("alert").filter({ hasText: "No execution destination is available" }))
        .toBeVisible();
      await expect(choices).toBeDisabled();
      profiles = ["home"];
      await panel.getByRole("button", { name: "Retry" }).click();
      await expect(choices).toBeEnabled();
      await expect(choices.locator('option[value=""]:disabled')).toHaveJSProperty("disabled", true);
      await expect(panel.getByRole("alert")).toHaveCount(0);
      await expect(panel).toContainText("Choosing a destination does not incur a charge");
      await expect(panel.getByRole("button", { name: "Retry" })).toHaveCount(0);
      await expectNoHorizontalOverflow(page, "Runner settings without default");
      await choices.selectOption("home");
      await expect(choices).toHaveValue("home");
      await expect(choices.locator('option[value=""]')).toHaveCount(0);
      await expect(choices).toHaveAttribute("title", "Home cloud");
      await expect(panel.getByRole("alert")).toHaveCount(0);
      await page.reload();
      await chooseRunnerSettingsSpace(page);
      await expect(choices).toHaveValue("home");
      await expect(choices.locator('option[value=""]')).toHaveCount(0);
      profiles = [];
      await page.reload();
      await chooseRunnerSettingsSpace(page);
      await expect(choices).toHaveValue("home");
      await expect(choices.locator('option[value="home"]:disabled')).toHaveCount(1);
      await expect(panel.getByRole("alert").filter({ hasText: "No execution destination is available" })).toBeVisible();
      profiles = ["home"];
      await page.reload();
      await chooseRunnerSettingsSpace(page);
      await expect(choices).toHaveValue("home");
      await panel.getByRole("button", { name: "Clear the execution destination for new app installs" }).click();
      await expect(choices).toHaveValue("");
      await expect(choices.locator('option[value=""]:disabled')).toHaveCount(1);
      await page.reload();
      await expect(choices).toHaveValue("");
      expect(saved).toEqual({ revision: 2, runnerProfileId: null });
      expect(f.attempts.log.creates).toHaveLength(0);
    });

    test("Runner settings sync from the server and a stale browser cannot overwrite a newer choice", async ({ page }) => {
      const fixture = await detailFixture(page, base);
      let saved: { revision: number; runnerProfileId: string | null } = { revision: 0, runnerProfileId: null };
      const writes: unknown[] = [];
      await routeRunnerPreferenceRead(page, route =>
        route.fulfill({ json: { installPlans: [], runnerProfileIds: ["home", "other"], runnerPreference: saved } }));
      await routeRunnerPreferenceWrite(page, (route) => {
        const body = route.request().postDataJSON();
        writes.push(body);
        if (body.expectedRevision !== saved.revision) {
          return route.fulfill({ status: 409, json: { error: { code: "runner_preference_conflict" } } });
        }
        saved = { revision: saved.revision + 1, runnerProfileId: body.runnerProfileId };
        return route.fulfill({ json: { runnerPreference: saved } });
      });
      await page.goto("/account#runner-settings");
      await chooseRunnerSettingsSpace(page);
      const choices = page.getByRole("combobox", { name: "Run installations on" });
      await choices.selectOption("home");
      await expect(choices).toHaveValue("home");
      expect(writes).toEqual([{ expectedRevision: 0, runnerProfileId: "home" }]);
      await page.evaluate(() => {
        for (const key of Object.keys(localStorage)) if (key.startsWith("takosumi.runner.")) localStorage.removeItem(key);
      });
      await page.reload();
      await chooseRunnerSettingsSpace(page);
      await expect(choices).toHaveValue("home");
      saved = { revision: 2, runnerProfileId: "other" };
      await choices.selectOption("");
      await expect(choices).toHaveValue("other");
      await expect(page.getByText("Could not save the execution destination.")).toBeVisible();
      expect(saved).toEqual({ revision: 2, runnerProfileId: "other" });
      expect(writes).toHaveLength(2);
      expect(fixture.attempts.log.creates).toHaveLength(0);
    });

    test("Takoserver preparation uses one priced action and refuses stale offers", async ({ page }) => {
      const f = await detailFixture(page, base, true, false, "not_applicable", { runnerComputeProvider: "operator" });
      let priceReviewId = "price-review-1";
      let reads = 0;
      const posted: unknown[] = [];
      await routeRunnerPreferenceRead(page, route => {
        reads++;
        return route.fulfill({ json: { installPlans: [], runnerProfileIds: ["paid"],
          operatorRunnerProfileIds: ["paid"], runnerPreference: { revision: 4, runnerProfileId: "paid" },
          runnerExecutionReviews: { paid: { status: "ready", priceReviewId } } } });
      });
      await page.route("**/api/v1/install-plans", route => {
        if (route.request().method() !== "POST") return route.fallback();
        const body = route.request().postDataJSON();
        posted.push(body);
        if (body.executionReview?.priceReviewId !== priceReviewId) {
          return route.fulfill({ status: 409, json: { error: { code: "paid_execution_review_changed" } } });
        }
        return route.fallback();
      });
      await page.goto(sourceUrl);
      const start = page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true });
      const consent = page.getByTestId("install-execution-consent");
      await expect(consent.getByTestId("install-review-before-create")).toBeVisible();
      await expect(consent.getByRole("button")).toHaveAccessibleDescription(
        "Execution destination: Takoserver You'll review what will be created before it's installed.");
      await expect(consent).toBeVisible();
      const settings = page.getByTestId("install-source-fields");
      await expect(settings).not.toHaveAttribute("open", "");
      await expect(page.getByTestId("install-app-header")).toContainText("cloudflare-service");
      await expect(start).toHaveCount(1);
      await expectNoPrice(page.locator("main"));
      await expandDetails(page, "install-source-fields");
      await expect(consent.getByRole("button")).toHaveCount(1);
      expect(f.attempts.log.creates).toHaveLength(0);
      expect(posted).toHaveLength(0);
      priceReviewId = "price-review-2";
      await consent.getByRole("button", { name: "Install" }).click();
      await expect(page.getByTestId("install-execution-blocked")).toContainText("destination changed");
      expect(f.attempts.log.creates).toHaveLength(0);
      expect(posted).toHaveLength(0);
      await expect(consent).toBeVisible();
      await consent.getByRole("button", { name: "Install" }).click();
      await expect.poll(() => f.attempts.log.creates.length).toBe(1);
      expect(posted).toHaveLength(1);
      expect(posted[0]).toMatchObject({ executionReview: {
        runnerProfileId: "paid", runnerPreferenceRevision: 4, payer: "operator",
        priceReviewId: "price-review-2", acknowledged: true,
      } });
      expect(f.mutations).not.toContain(applyMutation);
      expect(reads).toBeGreaterThanOrEqual(3);
    });

    test("an operator install keeps its action readable at 320px and 200% text in light mode", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("tg_theme", "light"));
      await page.setViewportSize({ width: 320, height: 640 });
      const f = await detailFixture(page, base, true, false, "not_applicable", { runnerComputeProvider: "operator" });
      await routeRunnerPreferenceRead(page, route =>
        route.fulfill({ json: { installPlans: [], runnerProfileIds: ["paid"],
          operatorRunnerProfileIds: ["paid"], runnerPreference: { revision: 2, runnerProfileId: "paid" },
          runnerExecutionReviews: { paid: { status: "ready", priceReviewId: "light-mobile-price" } } } }));
      await page.goto(sourceUrl);
      await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
      const consent = page.getByTestId("install-execution-consent");
      await expect(page.getByTestId("install-source-fields")).not.toHaveAttribute("open", "");
      const action = consent.getByRole("button", { name: "Install" });
      await expect(action).toBeVisible();
      const appearance = await action.evaluate((button) => {
        const rect = button.getBoundingClientRect();
        const style = getComputedStyle(button);
        const channels = (color: string) => (color.match(/[\d.]+/gu) ?? []).slice(0, 3).map(Number);
        const luminance = (color: string) => channels(color).reduce((sum, channel, index) => {
          const normalized = channel / 255;
          const linear = normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
          return sum + linear * [0.2126, 0.7152, 0.0722][index]!;
        }, 0);
        const light = luminance(style.color), background = luminance(style.backgroundColor);
        return {
          inViewport: rect.top >= document.querySelector(".topbar")!.getBoundingClientRect().bottom &&
            rect.bottom <= document.querySelector(".mobile-tabs")!.getBoundingClientRect().top,
          unclipped: button.scrollWidth <= button.clientWidth + 1 && button.scrollHeight <= button.clientHeight + 1,
          distinct: style.color !== style.backgroundColor,
          contrast: (Math.max(light, background) + 0.05) / (Math.min(light, background) + 0.05),
        };
      });
      expect(appearance.inViewport).toBe(true);
      expect(appearance.unclipped).toBe(true);
      expect(appearance.distinct).toBe(true);
      expect(appearance.contrast).toBeGreaterThanOrEqual(4.5);
      expect(f.attempts.log.creates).toHaveLength(0);
      expect(f.mutations).not.toContain(applyMutation);
      await page.screenshot({ path: test.info().outputPath("operator-install-light-320-200.png") });
      await expandDetails(page, "install-source-fields");
      await expectNoPrice(page.locator("main"));
      await expectNoHorizontalOverflow(page, "installation settings at 320px and 200% text");
    });

    test("customer execution starts on explicit Install without a paid review or upsell", async ({ page }) => {
      const f = await detailFixture(page, base, true, false, "not_applicable", { runnerComputeProvider: "customer" });
      await routeRunnerPreferenceRead(page, route =>
        route.fulfill({ json: { installPlans: [], runnerProfileIds: ["mine"],
          runnerConnectionNames: { mine: "My cloud" }, runnerPreference: { revision: 2, runnerProfileId: "mine" } } }));
      await page.goto(sourceUrl);
      const start = page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true });
      await expect(start).toBeEnabled();
      expect(f.attempts.log.creates).toHaveLength(0);
      await start.click();
      await expect.poll(() => f.attempts.log.creates.length).toBe(1);
      expect(f.attempts.log.creates[0]).toMatchObject({ options: { runnerProfileId: "mine" } });
      expect(f.attempts.log.creates[0]).not.toHaveProperty("executionReview");
      expect(f.mutations).not.toContain(applyMutation);
      await expect(page.getByTestId("install-execution-consent")).toHaveCount(0);
      await expect(page.getByTestId("install-management-review")).toHaveCount(0);
    });

    test("a saved cloud install resumes after restoring its execution destination without resubmission", async ({ page }) => {
      const f = await detailFixture(page, base, false, false, "not_applicable", {
        runnerComputeProvider: "customer", runnerProfileIds: ["mine"], customerApprovalRequired: true, resources: [],
      });
      await useWebBilling(page);
      const path = "/api/v1/install-plans";
      expect(f.attempts.handle({
        method: "POST", path, idempotencyKey: "prepared-destination",
        body: { mode: "attempt", source: { url: "https://github.com/example/my-project.git", ref: sourceCommit },
          options: { runnerProfileId: "mine" } },
      })?.status).toBe(201);
      const id = f.attempts.latest()!.id;
      for (let i = 0; i < 2; ++i) {
        expect(f.attempts.handle({ method: "POST", path: `${path}/${id}/reconcile` })?.status).toBe(200);
      }
      let restored = false, removed = false;
      let release!: () => void;
      let readStarted!: () => void;
      let gate: Promise<void> | undefined;
      const settingsRead = new Promise<void>(resolve => { readStarted = resolve; });
      await routeRunnerPreferenceRead(page, async route => {
        if (gate) {
          readStarted();
          await gate;
        }
        return route.fulfill({ json: {
          runnerProfileIds: removed ? ["another"] : ["mine", "another"], customerApprovalRequiredProfileIds: ["mine"],
          runnerConnectionNames: { mine: "My cloud", another: "Other cloud" },
          runnerPreference: { revision: restored ? 4 : 3, runnerProfileId: restored ? "mine" : "another" },
          customerExecutionRegistration: restored ? { runnerProfileId: "mine", runnerPreferenceRevision: 4,
            registrationId: "reg", registrationRevision: 3, connectionId: "conn", connectionRevision: `sha256:${"a".repeat(64)}` } : null,
        } });
      });
      await page.goto(`/new?installPlan=${id}`);
      const notice = page.getByTestId("install-customer-plan-consent");
      await expect(notice).toContainText("The destination changed.");
      await expect(notice).toContainText("My cloud");
      await expect(page.getByRole("link", { name: "Open execution settings" })).toHaveAttribute("href", "/account#runner-settings");
      const install = page.getByRole("button", { name: "Install", exact: true });
      await expect(install).toHaveCount(0);
      const returnFromSettings = () => page.evaluate(() => {
        window.dispatchEvent(new Event("blur"));
        window.dispatchEvent(new Event("focus"));
      });
      restored = true;
      gate = new Promise<void>(resolve => { release = resolve; });
      try {
        await returnFromSettings();
        await settingsRead;
        await expect(page.getByRole("link", { name: "Open execution settings" })).toBeVisible();
        await expect(install).toHaveCount(0);
      } finally {
        release();
        gate = undefined;
      }
      await expectNoPrice(notice);
      await expect(install).toBeEnabled();
      await expect(page.getByRole("link", { name: "Open execution settings" })).toHaveCount(0);
      restored = false;
      await returnFromSettings();
      await expect(notice).toContainText("The destination changed.");
      await expect(install).toHaveCount(0);
      removed = true;
      await returnFromSettings();
      await expect(notice).toContainText("This execution destination is unavailable.");
      await expect(notice).not.toContainText("My cloud");
      await expect(install).toHaveCount(0);
      expect(f.attempts.log.creates).toHaveLength(1);
      expect(f.attempts.log.answers).toHaveLength(0);
      expect(f.mutations).not.toContain(applyMutation);

      // Returning cannot consume the previous consent. One deliberate click
      // uses the current setting and the already inspected source.
      removed = false;
      restored = true;
      await returnFromSettings();
      await expect(install).toBeEnabled();
      expect(f.attempts.log.answers).toHaveLength(0);
      await install.click();
      await expect.poll(() => f.attempts.log.answers.length).toBe(1);
      expect(f.attempts.log.answers[0]).toMatchObject({
        continue: true,
        customerExecutionConsent: { runnerProfileId: "mine", runnerPreferenceRevision: 4,
          registrationId: "reg", registrationRevision: 3, connectionId: "conn",
          connectionRevision: `sha256:${"a".repeat(64)}`, acceptedCustomerComputeCost: true },
      });
      expect(f.attempts.log.creates).toHaveLength(1);
      expect(f.attempts.latest()!.id).toBe(id);
    });

    test("registered customer destination distinguishes preparation from installation and rechecks consent", async ({ page }) => {
      const f = await detailFixture(page, base, true, false, "estimated", {
        runnerComputeProvider: "customer", customerApprovalRequired: true,
        connections: () => [{ ...PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS[1],
          id: "pc_customer_consent", displayName: "Cloudflare app destination", status: "verified" }],
      });
      await useWebBilling(page);
      const connectionRevision = `sha256:${"a".repeat(64)}`;
      let registrationRevision = 3;
      const posted: unknown[] = [];
      await routeRunnerPreferenceRead(page, route =>
        route.fulfill({ json: { installPlans: [], runnerProfileIds: ["mine"],
          customerApprovalRequiredProfileIds: ["mine"], runnerConnectionNames: { mine: "My cloud" },
          runnerPreference: { revision: 2, runnerProfileId: "mine" },
          customerExecutionRegistration: { runnerProfileId: "mine", runnerPreferenceRevision: 2,
            registrationId: "reg", registrationRevision, connectionId: "conn", connectionRevision } } }));
      let registrationReads = 0;
      await page.route(url => url.pathname === "/api/v1/runner-registrations", route => {
        if (route.request().method() === "GET") registrationReads++;
        return route.fulfill({ status: 500, json: { error: "customer install uses account settings projection" } });
      });
      await page.route("**/api/v1/install-plans", route => {
        if (route.request().method() !== "POST") return route.fallback();
        posted.push(route.request().postDataJSON());
        return route.fallback();
      });
      await page.goto(sourceUrl);
      const consent = page.getByTestId("install-customer-approval-required");
      await expect(consent).toBeVisible();
      await expect(consent).toContainText("My cloud");
      await expect(consent).toContainText("You'll review what will be created");
      await expectNoPrice(page.locator("main"));
      await expect(page.getByTestId("install-customer-execution-consent")).toBeHidden();
      expect(posted).toHaveLength(0);
      const start = page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true });
      await expect(start).toHaveAttribute("aria-describedby", "iv-customer-preparation");
      await expect(page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true })).toHaveCount(1);
      await expect(start).toBeEnabled();
      await start.click();
      await expect.poll(() => posted.length).toBe(1);
      expect(registrationReads).toBe(0);
      expect(posted[0]).toMatchObject({ customerExecutionConsent: {
        runnerProfileId: "mine", runnerPreferenceRevision: 2, registrationId: "reg",
        registrationRevision: 3, connectionId: "conn", connectionRevision,
        acceptedCustomerComputeCost: true,
      } });
      expect(posted[0]).not.toHaveProperty("executionReview");
      const planConsent = page.getByTestId("install-customer-plan-consent");
      await expect(planConsent).toContainText("My cloud");
      await expectNoPrice(page.locator("main"));
      await expect(page.getByRole("button", { name: "Install", exact: true })).toHaveAttribute(
        "aria-describedby", /(?:^| )iv-customer-plan-consent(?: |$)/u);
      await expect(page.getByText("Review and installation will start when you approve the charges and spending cap.",
        { exact: true })).toHaveCount(0);
      const finish = page.getByRole("button", { name: "Install", exact: true });
      await expect(finish).toBeEnabled();
      await finish.click();
      await expect.poll(() => f.attempts.log.answers.some((answer) =>
        (answer as { continue?: boolean }).continue === true)).toBe(true);
      expect(f.attempts.log.answers.find((answer) => (answer as { continue?: boolean }).continue === true))
        .toMatchObject({ customerExecutionConsent: { runnerProfileId: "mine",
          runnerPreferenceRevision: 2, registrationId: "reg", registrationRevision: 3,
          connectionId: "conn", connectionRevision, acceptedCustomerComputeCost: true } });
      await expandDetails(page, "install-customization");
      const domain = installSheet(page).getByRole("textbox", { name: domainField });
      await domain.fill("new-customer.example.com");
      await domain.press("Enter");
      const replacement = page.getByTestId("install-customer-replacement-review");
      await expect(replacement).toContainText("My cloud");
      expect(posted).toHaveLength(1);
      expect(registrationReads).toBe(0);
      registrationRevision = 4;
      await replacement.getByRole("button", { name: "Retry on this destination" }).click();
      await expect(replacement).toContainText("changed");
      expect(posted).toHaveLength(1);
      await replacement.getByRole("button", { name: "Retry on this destination" }).click();
      await expect.poll(() => posted.length).toBe(2);
      expect(posted[1]).toMatchObject({ customerExecutionConsent: {
        registrationRevision: 4, acceptedCustomerComputeCost: true,
      } });
      expect(registrationReads).toBe(0);
    });

    test("failed preparation offers one retry and rechecks the displayed destination before discarding", async ({ page }) => {
      const f = await detailFixture(page, base, true, false, "estimated", {
        runnerComputeProvider: "operator", resources: [],
        failAt: { phase: "analyzing_compatibility", code: "source_sync_failed" },
      });
      let priceReviewId = "price-prepare";
      await routeRunnerPreferenceRead(page, route => route.fulfill({ json: {
        installPlans: [], runnerProfileIds: ["paid"], operatorRunnerProfileIds: ["paid"],
        runnerPreference: { revision: 2, runnerProfileId: "paid" },
        runnerExecutionReviews: { paid: { status: "ready", priceReviewId } },
      } }));
      await page.goto(sourceUrl);
      await page.getByTestId("install-execution-consent").getByRole("button", { name: "Install" }).click();
      const problem = page.getByTestId("install-attempt-problem");
      const retry = problem.getByTestId("install-paid-retry");
      const again = retry.getByRole("button", { name: "Try again", exact: true });
      await expect(again).toBeEnabled();
      await expect(problem.getByRole("button", { name: "Start over" })).toHaveCount(0);
      await expect(retry).toContainText("Execution destination: Takoserver");
      await expectNoPrice(retry);
      expect(f.attempts.log.creates).toHaveLength(1);
      expect(f.attempts.log.discards).toHaveLength(0);

      priceReviewId = "price-updated";
      await again.click();
      await expect(retry.getByRole("alert")).toContainText("destination changed");
      expect(f.attempts.log.creates).toHaveLength(1);
      expect(f.attempts.log.discards).toHaveLength(0);
      await again.click();
      await expect.poll(() => f.attempts.log.creates.length).toBe(2);
      expect(f.attempts.log.discards).toHaveLength(1);
      expect(f.attempts.log.creates[1]).toMatchObject({
        source: { url: "https://github.com/example/cloudflare-service.git", ref: sourceCommit },
        executionReview: { runnerProfileId: "paid", runnerPreferenceRevision: 2,
          payer: "operator", priceReviewId, acknowledged: true },
      });
    });

    test("a retry never spends against a newer attempt or a read-only surface", async ({ page }) => {
      const f = await detailFixture(page, base, true, false, "estimated", {
        runnerComputeProvider: "operator", resources: [],
        failAt: { phase: "analyzing_compatibility", code: "source_sync_failed" },
      });
      let switchToViewer = false;
      await routeRunnerPreferenceRead(page, async (route) => {
        if (switchToViewer) await page.evaluate(() => Object.defineProperty(navigator, "userAgentData", {
          configurable: true, value: { mobile: true, platform: "Android" },
        }));
        await route.fulfill({ json: {
          installPlans: [], runnerProfileIds: ["paid"], operatorRunnerProfileIds: ["paid"],
          runnerPreference: { revision: 2, runnerProfileId: "paid" },
          runnerExecutionReviews: { paid: { status: "ready", priceReviewId: "price-prepare" } },
        } });
      });
      await page.goto(sourceUrl);
      await page.getByTestId("install-execution-consent").getByRole("button", { name: "Install" }).click();
      const retry = page.getByTestId("install-paid-retry").getByRole("button", { name: "Try again" });
      await expect(retry).toBeEnabled();
      const attempt = f.attempts.latest()!;
      const path = `/api/v1/install-plans/${attempt.id}`;
      let discardRequests = 0;
      await page.route(url => url.pathname === path, route => {
        if (route.request().method() === "DELETE") {
          discardRequests++;
          return route.fulfill({ status: 409, json: { error: { code: "install_plan_generation_conflict" } } });
        }
        return route.fallback();
      });
      await retry.click();
      await expect(page.getByTestId("install-attempt-problem")).toContainText("install changed");
      expect(discardRequests).toBe(1);
      await expect(retry).toBeEnabled();
      switchToViewer = true;
      const checked = page.waitForResponse(response => runnerPreferencePath(new URL(response.url())) &&
        response.request().method() === "GET");
      await retry.click();
      await checked;
      await expect(page.getByTestId("install-paid-retry")).toContainText("available on this device");
      await expect(retry).toHaveCount(0);
      expect(discardRequests).toBe(1);
      expect(f.attempts.log.creates).toHaveLength(1);
      expect(f.attempts.log.discards).toHaveLength(0);
    });

    test("failed customer preparation retries once on the same destination with fresh consent", async ({ page }) => {
      const f = await detailFixture(page, base, true, false, "estimated", {
        runnerComputeProvider: "customer", customerApprovalRequired: true,
        failAt: { phase: "analyzing_compatibility", code: "source_sync_failed" },
        resources: [],
        connections: () => [{ ...PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS[1],
          id: "pc_customer_consent", displayName: "Cloudflare app destination", status: "verified" }],
      });
      await useWebBilling(page);
      const connectionRevision = `sha256:${"a".repeat(64)}`;
      let registrationRevision = 3;
      let settingsReads = 0;
      await routeRunnerPreferenceRead(page, route => {
        settingsReads++;
        return route.fulfill({ json: { installPlans: [], runnerProfileIds: ["mine"],
          customerApprovalRequiredProfileIds: ["mine"], runnerConnectionNames: { mine: "My cloud" },
          runnerPreference: { revision: 2, runnerProfileId: "mine" },
          customerExecutionRegistration: { runnerProfileId: "mine", runnerPreferenceRevision: 2,
            registrationId: "reg", registrationRevision, connectionId: "conn", connectionRevision } } });
      });
      await page.goto(sourceUrl);
      await page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true }).click();
      const problem = page.getByTestId("install-attempt-problem");
      await expect(problem).toHaveAttribute("data-install-stage", "failed");
      await expect(problem).toContainText("The app could not be fetched.");
      expect(f.attempts.latest()?.planRunId).toBeUndefined();
      const retry = problem.getByTestId("install-customer-retry");
      await expect(retry).toBeVisible();
      await expect(retry).toContainText("My cloud");
      await expect(retry).not.toContainText("Cloudflare app destination");
      await expect(problem.getByRole("button", { name: "Start over", exact: true })).toHaveCount(0);
      await expectNoPrice(retry);
      await expect(retry.getByRole("button", { name: "Retry on this destination", exact: true })).toBeEnabled();
      await page.waitForTimeout(250);
      expect(f.attempts.log.creates).toHaveLength(1);
      expect(f.attempts.log.discards).toHaveLength(0);

      registrationRevision = 4;
      await retry.getByRole("button", { name: "Retry on this destination", exact: true }).click();
      await expect(retry).toContainText("changed");
      expect(f.attempts.log.creates).toHaveLength(1);
      expect(f.attempts.log.discards).toHaveLength(0);

      await retry.getByRole("button", { name: "Retry on this destination", exact: true }).click();
      await expect.poll(() => f.attempts.log.creates.length).toBe(2);
      expect(f.attempts.log.creates[0]).toMatchObject({
        source: { url: "https://github.com/example/cloudflare-service.git", ref: sourceCommit },
        options: { runnerProfileId: "mine" },
      });
      expect(f.attempts.log.creates[1]).toMatchObject({
        source: { url: "https://github.com/example/cloudflare-service.git", ref: sourceCommit },
        options: { runnerProfileId: "mine" },
        customerExecutionConsent: { runnerProfileId: "mine", runnerPreferenceRevision: 2,
          registrationId: "reg", registrationRevision: 4, connectionId: "conn", connectionRevision,
          acceptedCustomerComputeCost: true },
      });
      expect(f.attempts.log.discards).toHaveLength(1);
      expect(settingsReads).toBeGreaterThanOrEqual(3);
    });

    for (const reopened of [false, true]) test(reopened
      ? "a compatibility retry after reopening can resume setup without starting the install"
      : "failed customer compatibility inspection retries the same snapshot without creating another plan", async ({ page }) => {
      const f = await detailFixture(page, base, true, false, "estimated", {
        runnerComputeProvider: "customer", customerApprovalRequired: true,
        failAt: { phase: "analyzing_compatibility", code: "install_module_inspection_failed" },
        resources: [],
        connections: () => [{ ...PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS[1],
          id: "pc_customer_inspection", displayName: "Cloudflare inspection destination", status: "verified" }],
      });
      await useWebBilling(page);
      const connectionRevision = `sha256:${"f".repeat(64)}`;
      await routeRunnerPreferenceRead(page, route => route.fulfill({ json: { installPlans: [],
        runnerProfileIds: ["mine"], customerApprovalRequiredProfileIds: ["mine"],
        runnerConnectionNames: { mine: "Customer cloud" }, runnerPreference: { revision: 2, runnerProfileId: "mine" },
        customerExecutionRegistration: { runnerProfileId: "mine", runnerPreferenceRevision: 2,
          registrationId: "customer-registration", registrationRevision: 7,
          connectionId: "customer-connection", connectionRevision } } }));

      let attemptId = "";
      let current: any;
      const retryPatches: unknown[] = [];
      let createPosts = 0;
      let itemDeletes = 0;
      let retryReconciles = 0;
      const decorateFailed = (json: any) => {
        if (json.installPlan.phase !== "failed" ||
          json.installPlan.diagnostic?.code !== "install_module_inspection_failed") return json;
        attemptId = json.installPlan.id;
        const plan = { ...json.installPlan, sourceSnapshotId: "snapshot-customer-inspection",
          sourceId: "source-customer-inspection", sourceSyncRunId: "sync-customer-inspection",
          compatibilityCheckRunId: "ccr-customer-inspection-old",
          compatibilityReportId: "report-customer-inspection-old",
          compatibilityRequestDigest: `sha256:${"a".repeat(64)}`,
          installConfigBaseId: "cfg-default-opentofu-capsule",
          installConfigBaseDigest: `sha256:${"b".repeat(64)}`,
          installModulePath: ".", canRetryInspection: true as const };
        current = { ...json, installPlan: plan };
        return current;
      };
      await page.on("request", request => {
        const url = new URL(request.url());
        if (url.pathname === "/api/v1/install-plans" && request.method() === "POST") createPosts++;
        if (url.pathname === `/api/v1/install-plans/${attemptId}` && request.method() === "DELETE") itemDeletes++;
      });
      await page.route(url => /^\/api\/v1\/install-plans\/gip_[^/]+(?:\/reconcile)?$/u.test(url.pathname), async route => {
        const request = route.request();
        const url = new URL(request.url());
        const path = url.pathname;
        if (request.method() === "GET") {
          if (current?.installPlan.phase === "awaiting_input" && path === `/api/v1/install-plans/${attemptId}`) {
            return route.fulfill({ json: current });
          }
          const response = f.attempts.handle({ method: "GET", path });
          if (!response) return route.fallback();
          return route.fulfill({ status: response.status, json: decorateFailed(response.json) });
        }
        if (path.endsWith("/reconcile") && request.method() === "POST") {
          if (current?.installPlan.phase === "compiling_install") {
            retryReconciles++;
            const plan = { ...current.installPlan, phase: "awaiting_input", awaitingInput: "inputs",
              generation: current.installPlan.generation + 1,
              compatibilityCheckRunId: "ccr-customer-inspection-new",
              compatibilityReportId: "report-customer-inspection-new" };
            current = { ...current, installPlan: plan, nextAction: "none", userAction: {
              kind: "provide_inputs", modulePath: ".", resources: [], connections: [], interfaces: [],
              variables: [{ name: "domain", type: "string", required: false, sensitive: false,
                label: { en: "Domain" }, defaultValue: "default.example.com" }],
              name: { current: "cloudflare-service", proposed: "cloudflare-service", conflict: false }, missing: [],
            } };
            return route.fulfill({ status: 200, json: current });
          }
          const response = f.attempts.handle({ method: "POST", path });
          if (!response) return route.fallback();
          return route.fulfill({ status: response.status, json: decorateFailed(response.json) });
        }
        if (request.method() === "PATCH") {
          const body = request.postDataJSON() as Record<string, unknown>;
          if (body.retryInspection === true) {
            retryPatches.push(body);
            expect(Object.keys(body).sort()).toEqual([
              "customerExecutionConsent", "expectedGeneration", "retryInspection",
            ]);
            expect(body.customerExecutionConsent).toMatchObject({ runnerProfileId: "mine",
              runnerPreferenceRevision: 2, registrationId: "customer-registration", registrationRevision: 7,
              connectionId: "customer-connection", connectionRevision, acceptedCustomerComputeCost: true });
            const generation = current.installPlan.generation + 1;
            const plan = { ...current.installPlan, phase: "compiling_install", generation };
            delete plan.diagnostic;
            delete plan.completedAt;
            delete plan.compatibilityCheckRunId;
            delete plan.compatibilityReportId;
            delete plan.compatibilityRequestDigest;
            delete plan.canRetryInspection;
            current = { ...current, installPlan: plan, nextAction: "reconcile",
              userAction: { kind: "wait", phase: "compiling_install" } };
            return route.fulfill({ status: 200, json: current });
          }
        }
        if (request.method() === "DELETE") itemDeletes++;
        return route.fallback();
      });

      await page.goto(sourceUrl);
      await page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true }).click();
      const problem = page.getByTestId("install-attempt-problem");
      await expect(problem).toHaveAttribute("data-install-stage", "failed");
      const retry = problem.getByTestId("install-customer-retry");
      await expect(retry).toBeVisible();
      await expect(retry.getByRole("button", { name: "Retry compatibility check", exact: true })).toBeEnabled();
      expect(f.attempts.log.creates).toHaveLength(1);
      expect(createPosts).toBe(1);
      expect(f.attempts.latest()?.planRunId).toBeUndefined();
      expect(f.attempts.log.answers).toHaveLength(0);

      const activity = () => page.evaluate(() => JSON.stringify(Object.entries(localStorage)
        .filter(([key]) => key.startsWith("takosumi.installActivity."))));
      if (reopened) {
        await page.reload();
        await expect(retry.getByRole("button", { name: "Retry compatibility check", exact: true })).toBeEnabled();
        expect(await activity()).not.toContain(attemptId);
        expect(retryPatches).toHaveLength(0);
      }
      await retry.getByRole("button", { name: "Retry compatibility check", exact: true }).click();
      const sheet = installSheet(page);
      await expect(sheet.getByRole("button", { name: "Install", exact: true })).toBeEnabled();
      await expect(sheet.getByTestId("install-customer-plan-consent")).toContainText("Customer cloud");
      await expandDetails(page, "install-customization");
      await expect(sheet.getByRole("textbox", { name: domainField })).toHaveValue("default.example.com");
      await expect.poll(() => retryPatches.length).toBe(1);
      expect(retryPatches[0]).toMatchObject({ expectedGeneration: expect.any(Number), retryInspection: true });
      expect(itemDeletes).toBe(0);
      expect(createPosts).toBe(1);
      expect(f.attempts.log.creates).toHaveLength(1);
      expect(f.attempts.log.answers).toHaveLength(0);
      expect(retryReconciles).toBe(1);
      expect(new URL(page.url()).searchParams.get("installPlan")).toBe(attemptId);
      expect(current.installPlan.sourceSnapshotId).toBe("snapshot-customer-inspection");
      expect(current.installPlan.compatibilityCheckRunId).toBe("ccr-customer-inspection-new");
      expect(current.installPlan.compatibilityReportId).toBe("report-customer-inspection-new");
      expect(current.installPlan.planRunId).toBeUndefined();
      expect(await activity()).toContain(attemptId);
      expect(await activity()).not.toMatch(/github\.com|customer-connection|customer-registration|snapshot-customer/);
      if (reopened) {
        const mutations = [...f.mutations];
        await page.goto("about:blank");
        await page.goto(sourceUrl);
        const resume = page.locator("a.iv-activity").filter({ hasText: "Continue setup" });
        await expect(resume).toBeVisible();
        await resume.click();
        await expect(sheet.getByRole("button", { name: "Install", exact: true })).toBeEnabled();
        expect(new URL(page.url()).searchParams.get("installPlan")).toBe(attemptId);
        expect(createPosts).toBe(1);
        expect(itemDeletes).toBe(0);
        expect(retryPatches).toHaveLength(1);
        expect(retryReconciles).toBe(1);
        expect(f.mutations).toEqual(mutations);
      }
      expect(f.mutations.some(entry => /\/apply$/u.test(entry))).toBe(false);
    });

    test("legacy customer settings still use the same-scope registration catalog", async ({ page }) => {
      const f = await detailFixture(page, base, true, false, "estimated", {
        runnerComputeProvider: "customer", customerApprovalRequired: true,
        connections: () => [{ ...PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS[1],
          id: "pc_customer_consent", displayName: "Cloudflare app destination", status: "verified" }],
      });
      await useWebBilling(page);
      const connectionRevision = `sha256:${"f".repeat(64)}`;
      const registrationReads: string[] = [];
      const posted: unknown[] = [];
      await routeRunnerPreferenceRead(page, route => route.fulfill({ json: { installPlans: [],
        runnerProfileIds: ["mine"], customerApprovalRequiredProfileIds: ["mine"],
        runnerConnectionNames: { mine: "My cloud" }, runnerPreference: { revision: 2, runnerProfileId: "mine" },
        // No customerExecutionRegistration: this is an older server response.
      } }));
      await page.route(url => url.pathname === "/api/v1/runner-registrations", route => {
        if (route.request().method() === "GET") {
          registrationReads.push(new URL(route.request().url()).search);
          return route.fulfill({ json: {
            options: [{ hostOptionId: "cloud", connectionId: "conn", connectionName: "My cloud",
              destinationLabel: "Containers", providerSource: "cloudflare/cloudflare",
              standardImageDigest: `sha256:${"b".repeat(64)}`,
              expectedConnectionRevision: connectionRevision, costOwner: "customer" }],
            registrations: [{ id: "reg", profileId: "mine", connectionId: "conn", hostOptionId: "cloud",
              destinationLabel: "Containers", imageDigest: `sha256:${"b".repeat(64)}`,
              revision: 3, status: "active" }],
          } });
        }
        return route.fulfill({ status: 500 });
      });
      await page.route("**/api/v1/install-plans", route => {
        if (route.request().method() !== "POST") return route.fallback();
        posted.push(route.request().postDataJSON());
        return route.fallback();
      });
      await page.goto(sourceUrl);
      await expect(page.getByTestId("install-customer-approval-required")).toBeVisible();
      const start = page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true });
      await start.click();
      await expect.poll(() => posted.length).toBe(1);
      expect(registrationReads.length).toBeGreaterThan(0);
      expect(registrationReads.every((query) => query === "")).toBe(true);
      expect(posted[0]).toMatchObject({ customerExecutionConsent: {
        runnerProfileId: "mine", runnerPreferenceRevision: 2, registrationId: "reg",
        registrationRevision: 3, connectionId: "conn", connectionRevision,
        acceptedCustomerComputeCost: true,
      } });
      expect(f.attempts.log.creates).toHaveLength(1);
    });

    test("missing account-scoped customer registration sends the install back to settings", async ({ page }) => {
      const f = await detailFixture(page, base, true, false, "estimated", {
        runnerComputeProvider: "customer", customerApprovalRequired: true,
        connections: () => [{ ...PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS[1],
          id: "pc_customer_consent", displayName: "Cloudflare app destination", status: "verified" }],
      });
      let registrationReads = 0;
      let posts = 0;
      await routeRunnerPreferenceRead(page, route => route.fulfill({ json: { installPlans: [],
        runnerProfileIds: ["mine"], customerApprovalRequiredProfileIds: ["mine"],
        runnerConnectionNames: { mine: "My cloud" }, runnerPreference: { revision: 2, runnerProfileId: "mine" },
        customerExecutionRegistration: null } }));
      await page.route(url => url.pathname === "/api/v1/runner-registrations", route => {
        if (route.request().method() === "GET") registrationReads++;
        return route.fulfill({ status: 500, json: { error: "must not search another scope" } });
      });
      await page.route("**/api/v1/install-plans", route => {
        if (route.request().method() === "POST") posts++;
        return route.fallback();
      });
      await page.goto(sourceUrl);
      const blocked = page.getByTestId("install-execution-blocked");
      await expect(blocked).toBeVisible();
      await expect(blocked.getByRole("link", { name: "Open execution settings" }))
        .toHaveAttribute("href", "/account#runner-settings");
      await expect(page.getByTestId("install-customer-approval-required")).toHaveCount(0);
      await expect(page.getByTestId("install-customer-execution-consent")).toHaveCount(0);
      await expect(page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true }))
        .toHaveCount(0);
      expect(registrationReads).toBe(0);
      expect(posts).toBe(0);
      expect(f.attempts.log.creates).toHaveLength(0);
    });

    for (const changedGeneration of ["registration", "connection"] as const) {
      test(`customer ${changedGeneration} generation changed at Install is blocked before plan POST`, async ({ page }) => {
        const f = await detailFixture(page, base, true, false, "estimated", {
          runnerComputeProvider: "customer", customerApprovalRequired: true,
          connections: () => [{ ...PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS[1],
            id: "pc_customer_consent", displayName: "Cloudflare app destination", status: "verified" }],
        });
        await useWebBilling(page);
        let connectionRevision = `sha256:${"c".repeat(64)}`;
        let registrationRevision = 3;
        let settingsReads = 0;
        let registrationReads = 0;
        let posts = 0;
        await routeRunnerPreferenceRead(page, route => {
          settingsReads++;
          return route.fulfill({ json: { installPlans: [], runnerProfileIds: ["mine"],
            customerApprovalRequiredProfileIds: ["mine"], runnerConnectionNames: { mine: "My cloud" },
            runnerPreference: { revision: 2, runnerProfileId: "mine" },
            customerExecutionRegistration: { runnerProfileId: "mine", runnerPreferenceRevision: 2,
              registrationId: "reg", registrationRevision, connectionId: "conn", connectionRevision } } });
        });
        await page.route(url => url.pathname === "/api/v1/runner-registrations", route => {
          if (route.request().method() === "GET") registrationReads++;
          return route.fulfill({ status: 500, json: { error: "must not search another scope" } });
        });
        await page.route("**/api/v1/install-plans", route => {
          if (route.request().method() === "POST") posts++;
          return route.fallback();
        });
        await page.goto(sourceUrl);
        const consent = page.getByTestId("install-customer-approval-required");
        await expect(consent).toBeVisible();
        await expect(page.getByTestId("install-customer-execution-consent")).toBeHidden();
        if (changedGeneration === "registration") registrationRevision = 4;
        else connectionRevision = `sha256:${"d".repeat(64)}`;
        const start = page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true });
        await start.click();
        const blocked = page.getByTestId("install-execution-blocked");
        await expect(blocked).toContainText("changed");
        expect(settingsReads).toBeGreaterThanOrEqual(2);
        expect(registrationReads).toBe(0);
        expect(posts).toBe(0);
        expect(f.attempts.log.creates).toHaveLength(0);
      });
    }

    const reviewedBuild = process.env.TAKOSUMI_E2E_REVIEWED_RELEASE === "1";
    const candidate = { slug: "yurucommu", title: "Yurucommu", tag: "", withMcp: false,
      commit: "86677da7ec6ea96d13fe8905e1834c1735ceb0ff" };
    // A reviewed build carries only the operator's own list, which may hold no rehearsal.
    const rehearsed = !reviewedBuild || stagingInstallReleases.some(({ listing }) => listing === "tako/yurucommu");
    const storage = { slug: "takos-storage", title: "Takos Storage", tag: "v0.3.5", withMcp: true,
      commit: "a3c2155feb8c0acf888acc6f2ce45fc2f64faf6a" };
    const beepbox = { slug: "beepbox", title: "BeepBox", tag: "v2.0.0", withMcp: false,
      commit: "05403aceb4c81df39254204cbad820982f3e8e90" };
    const links = { slug: "takos-links", title: "Takos Links", tag: "v0.3.0", withMcp: true,
      commit: "1d62aee552fd92bce5a3568e57f2de6abd54ebbb" };
    const reviewCases = [
      ...(rehearsed ? [{ scenario: "candidate", ...candidate }] : []), { scenario: "stable", ...beepbox },
      ...(reviewedBuild ? [
        { scenario: "installer MCP", ...storage }, { scenario: "stable MCP", ...links },
        { scenario: "reviewed Notes", slug: "takos-notes", title: "Takos Notes", tag: "v0.3.1", withMcp: true,
          commit: "f82d3686dc0fc952dbc197f01a9436d1b01f520c" },
        { scenario: "reviewed Drop", slug: "takos-drop", title: "Takos Drop", tag: "v0.3.1", withMcp: true,
          commit: "b431e3a86fe650e8e8c75f22b6c703b70343f63e" },
        { scenario: "different tag", ...beepbox }, { scenario: "retagged", ...beepbox },
        { scenario: "retagged MCP", ...links },
      ] : []),
    ];
    for (const { scenario, slug, title, tag, commit, withMcp } of reviewCases) {
      test(`a Store install hands the reviewed release off once and never starts it from a URL (${scenario})`, async ({ page }) => {
        const store = "https://store.example.test";
        const stable = !!tag;
        const retagged = scenario === "retagged" || scenario === "retagged MCP";
        const id = `tako/${slug}`;
        const git = `https://github.com/takos-inc/${slug}`;
        const path = "deploy/takoform-edge-v2";
        const listing = { id, source: { git, path }, suggestedName: slug,
          name: { en: title }, createdAt: now, updatedAt: now };
        let ready = false;
        const f = await detailFixture(page, base, false, false, "rated_zero", {
          runnerComputeProvider: "operator", combinedInstall: () => "create",
          variables: [], modules: [{ path, providers: [] }],
          backgroundPreparation: () => "active",
          backgroundInstall: () => ready ? { stage: "complete", applyRunId: applyId } : { stage: "preparing" },
        });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.addInitScript((value) => localStorage.setItem("tcs.stores", JSON.stringify([value])), store);
        await page.route(`${store}/tcs/v2/listings?**`, route => route.fulfill({ json: { items: [listing] } }));
        await page.route(`${store}/tcs/v2/listings/${id}`, route => route.fulfill({ json: listing }));
        await page.route(`${store}/tcs/v2/listings/${id}/reviews**`, route => route.fulfill({ json: { items: [] } }));
        await routeRunnerPreferenceRead(page,
          route => route.fulfill({ json: { installPlans: [], runnerProfileIds: ["paid"], operatorRunnerProfileIds: ["paid"],
            runnerConnectionNames: { paid: "Takoserver" },
            runnerPreference: { revision: 1, runnerProfileId: "paid" },
            runnerExecutionReviews: { paid: { status: "ready", priceReviewId: "quoted", totalInstallMaximumMicros: 200_000 } } } }));
        await page.goto(`/new?${new URLSearchParams({ tcsBase: store, tcsListing: id })}`);
        const price = page.getByTestId("install-execution-consent");
        const settings = page.getByTestId("install-source-fields");
        // The only child on phones can be a fixed button, which gives its
        // section no layout box. Check the actual action users can tap.
        const primary = price.getByRole("button", { name: "Install", exact: true });
        await expect(primary).toBeVisible();
        await expect(primary).toBeInViewport();
        await expect(page.getByTestId("install-app-header")).toContainText(title);
        await expect(settings).not.toHaveAttribute("open", "");
        expect(f.attempts.log.creates).toHaveLength(0);
        expect(f.attempts.log.answers).toHaveLength(0);
        await expectNoHorizontalOverflow(page, "first install on a phone");
        const install = price.getByRole("button", { name: "Install", exact: true });
        if (!reviewedBuild) {
          await expect(price.getByTestId("install-review-before-create")).toBeAttached();
          await expect(install).toBeEnabled();
          return;
        }
        await expect(install).toBeEnabled();
        const destination = price.getByTestId("install-destination");
        await expect(destination).toHaveText("Install to: Takoserver");
        await expect(install).toHaveAccessibleDescription(/Install to: Takoserver/u);
        await expect(price.getByTestId("install-review-before-create")).toHaveCount(0);
        await expectNoPrice(page.locator("main"));
        await expandDetails(page, "install-source-fields");
        await expect(settings).toContainText("A new app will be created");
        if (scenario === "candidate") {
          const version = settings.getByRole("group", { name: "Version", exact: true });
          const selected = version.getByRole("button", { name: "Staging version", exact: true });
          await expect(selected).toHaveAttribute("aria-pressed", "true");
          await captureInstallState(page, "install-settings");
          await version.getByRole("button", { name: "Development preview", exact: true }).click();
          await expect(selected).toHaveAttribute("aria-pressed", "false");
          await expect(destination).toHaveText("Execution destination: Takoserver");
          await expect(price.getByTestId("install-review-before-create")).toBeVisible();
          await selected.click();
          await expect(selected).toHaveAttribute("aria-pressed", "true");
          await expect(install).toBeEnabled();
          expect(f.attempts.log.creates).toHaveLength(0);
        }
        await settings.locator(":scope > summary").click();
        const disclosure = price.getByTestId("install-installer-mcp-consent");
        if (withMcp) {
          await expect(disclosure).toContainText("this app through MCP");
          await expect(install).toHaveAccessibleDescription(/External tools require separate authorization/u);
        } else await expect(disclosure).toHaveCount(0);
        await expandDetails(page, "install-source-fields");
        await settings.getByRole("button", { name: "Choose another destination" }).click();
        await expect(disclosure).toHaveCount(0);
        await expect(settings).toContainText("Choose where to install after setup");
        await expect(destination).toHaveText("Execution destination: Takoserver");
        await expect(price.getByTestId("install-review-before-create")).toBeVisible();
        await expect(install).toBeEnabled();
        expect(f.attempts.log.creates).toHaveLength(0);
        await settings.getByRole("button", { name: "Use Takoserver" }).click();
        await expect(install).toBeEnabled();
        await expect(destination).toHaveText("Install to: Takoserver");
        if (stable) await expect(settings).toContainText(tag);
        const policies = page.locator(".app-shell-footer-links");
        await policies.evaluate(node => node.scrollIntoView({ block: "start", behavior: "instant" }));
        await expect.poll(async () => {
          const [footer, cta] = await Promise.all([policies.boundingBox(), install.boundingBox()]);
          return !!footer && !!cta && footer.y + footer.height <= cta.y;
        }).toBe(true);
        await page.screenshot({ path: test.info().outputPath("initial-store-install.png") });
        let lookups = 0;
        await page.route(url => url.pathname === "/api/v1/source-ref-resolutions" ||
          url.pathname.endsWith("/source-ref-resolutions/stable-semver"), route => {
          lookups++;
          return route.fulfill({ json: { tag: scenario === "different tag" ? "v2.1.0" : tag,
            commit: retagged ? "c".repeat(40) : commit } });
        });
        await install.click();
        if (scenario === "different tag" || retagged) {
          await expect(page.getByText(/The published version changed/)).toBeVisible();
          await expect(destination).toHaveText("Execution destination: Takoserver");
          await expect(install).toBeEnabled();
          expect(lookups).toBe(1);
          expect(f.attempts.log.creates).toHaveLength(0);
          expect(f.attempts.log.answers).toHaveLength(0);
          return;
        }
        await expect(page.getByTestId("background-preparation-progress")).toContainText("You can close this tab");
        expect(lookups).toBe(stable ? 1 : 0);
        expect(f.attempts.log.creates).toHaveLength(1);
        expect(f.attempts.log.creates[0]).toMatchObject({
          source: { url: git, ref: commit }, options: { modulePath: path },
          executionReview: { acknowledged: true, totalInstallMaximumMicros: 200_000,
            createWhenReady: true, completeInBackground: true },
        });
        expect(f.attempts.log.creates[0]?.executionReview?.allowInstallerMcp).toBe(withMcp ? true : undefined);
        // The wire format omits the default source root. Only the module is nested.
        expect(f.attempts.log.creates[0]).not.toHaveProperty("source.path");
        expect(f.attempts.latest()?.source.path).toBe(".");
        expect(f.attempts.log.answers).toHaveLength(0);
        expect(f.attempts.log.reconciles).toBe(0);
        const receivedId = new URL(page.url()).searchParams.get("installPlan");
        expect(receivedId).toMatch(/^gip_[a-f0-9]{16}$/);
        const pointers = await page.evaluate(() =>
          Object.entries(localStorage).filter(([key]) => key.startsWith("takosumi.installActivity.")));
        expect(JSON.stringify(pointers)).toContain(receivedId!);
        expect(JSON.stringify(pointers)).not.toMatch(/github[.]com|quoted|unknown|hsid_|tsub_/u);
        await page.goto("about:blank");
        await page.goto("/new?" + new URLSearchParams({ tcsBase: store, tcsListing: id }));
        const progress = page.locator("a.iv-activity").filter({ hasText: "Preparing" });
        await expect(progress).toBeVisible();
        await expect(page.getByTestId("install-execution-consent")).toHaveCount(0);
        await progress.click();
        await expect(page.getByTestId("background-preparation-progress")).toBeVisible();
        expect(new URL(page.url()).searchParams.get("installPlan")).toBe(receivedId);
        expect(f.attempts.log.creates).toHaveLength(1);
        expect(f.attempts.log.answers).toHaveLength(0);
        expect(f.attempts.log.reconciles).toBe(0);
        f.attempts.settleBackgroundPreparation("install");
        await page.reload();
        await expect(page.getByTestId("background-install-progress")).toBeVisible();
        f.finish();
        ready = true;
        await page.reload();
        await expect(page.getByTestId("install-complete").getByRole("link", { name: "Open", exact: true }))
          .toHaveAttribute("href", "https://apps.example.test/inline-app");
        await expectNoHorizontalOverflow(page, "Open after first install");
        expect(f.attempts.log.creates).toHaveLength(1);
        expect(f.attempts.log.answers).toHaveLength(0);
        expect(f.attempts.log.reconciles).toBe(0);
        expect(f.mutations).not.toContain(applyMutation);
      });
    }

    if (reviewedBuild) for (const scenario of rehearsed ? ["candidate", "stable"] as const : ["stable"] as const) {
      test(`a Store unknown or missing background receipt stays GET-only until extra input needs a new click (${scenario})`, async ({ page }) => {
        const store = "https://store.example.test";
        const stable = scenario === "stable";
        const slug = stable ? "beepbox" : "yurucommu";
        const id = `tako/${slug}`;
        const git = `https://github.com/takos-inc/${slug}`;
        const path = "deploy/takoform-edge-v2";
        const commit = stable ? beepbox.commit : candidate.commit;
        const listing = { id, source: { git, path }, suggestedName: slug,
          name: { en: slug }, createdAt: now, updatedAt: now };
        const f = await detailFixture(page, base, false, false, "rated_zero", {
          runnerComputeProvider: "operator", combinedInstall: () => "create",
          modules: [{ path, providers: [] }],
          variables: [{ name: "domain", type: "string", required: true, sensitive: false,
            label: { en: "Domain", ja: "ドメイン" } }],
          backgroundPreparation: () => stable ? undefined : "unknown",
        });
        await page.addInitScript((value) => localStorage.setItem("tcs.stores", JSON.stringify([value])), store);
        await page.route(`${store}/tcs/v2/listings?**`, route => route.fulfill({ json: { items: [listing] } }));
        await page.route(`${store}/tcs/v2/listings/${id}`, route => route.fulfill({ json: listing }));
        await page.route(`${store}/tcs/v2/listings/${id}/reviews**`, route => route.fulfill({ json: { items: [] } }));
        await routeRunnerPreferenceRead(page,
          route => route.fulfill({ json: { installPlans: [], runnerProfileIds: ["paid"], operatorRunnerProfileIds: ["paid"],
            runnerConnectionNames: { paid: "Takoserver" }, runnerPreference: { revision: 1, runnerProfileId: "paid" },
            runnerExecutionReviews: { paid: { status: "ready", priceReviewId: "quoted", totalInstallMaximumMicros: 200_000 } } } }));
        await page.route(url => url.pathname === "/api/v1/source-ref-resolutions" ||
          url.pathname.endsWith("/source-ref-resolutions/stable-semver"),
        route => route.fulfill({ json: { tag: "v2.0.0", commit } }));
        await page.goto(`/new?${new URLSearchParams({ tcsBase: store, tcsListing: id })}`);
        await expect(page.getByTestId("install-review-before-create")).toHaveCount(0);
        await page.getByTestId("install-execution-consent").getByRole("button", {
          name: "Install", exact: true,
        }).click();
        await expect.poll(() => f.attempts.log.creates.length).toBe(1);
        if (stable) f.attempts.settleBackgroundPreparation("manual");
        else await expect(page.getByTestId("background-preparation-progress"))
          .toContainText("Checking whether the request was accepted");
        expect(f.attempts.log.creates[0]).toMatchObject({ executionReview: {
          createWhenReady: true, completeInBackground: true,
        } });
        expect(f.attempts.log.reconciles).toBe(0);
        expect(f.attempts.log.answers).toHaveLength(0);
        if (!stable) {
          await page.reload();
          await expect(page.getByTestId("background-preparation-progress"))
            .toContainText("same request without submitting another install");
          expect(f.attempts.log.creates).toHaveLength(1);
          expect(f.attempts.log.reconciles).toBe(0);
          expect(f.attempts.log.answers).toHaveLength(0);
          f.attempts.settleBackgroundPreparation("paused");
          await expect(page.getByTestId("background-preparation-paused")).toContainText(
            "You can continue from here", { timeout: 15_000 },
          );
          await expect(page.getByTestId("background-preparation-progress")).toHaveCount(0);
        }
        const sheet = installSheet(page);
        await expect(sheet.getByRole("textbox", { name: "Domain" })).toBeVisible({ timeout: 15_000 });
        expect(f.attempts.log.creates).toHaveLength(1);
        expect(f.attempts.log.reconciles).toBe(0);
        expect(f.attempts.log.answers).toHaveLength(0);
        await page.reload();
        await expect(sheet.getByRole("textbox", { name: "Domain" })).toBeVisible();
        expect(f.attempts.log.answers).toHaveLength(0);
        await sheet.getByRole("textbox", { name: "Domain" }).fill("example.test");
        expect(f.attempts.log.answers).toHaveLength(0);
        await sheet.getByRole("button", { name: "Review installation", exact: true }).click();
        await expect.poll(() => f.attempts.log.answers.length).toBe(1);
        expect(f.attempts.log.answers[0]).toMatchObject({ continue: true, variables: { domain: "example.test" } });
        expect(f.attempts.log.answers[0]).not.toHaveProperty("installWhenReady");
        expect(f.attempts.log.creates).toHaveLength(1);
      });
    }

    test("an unreviewed Store source says changes are reviewed before anything is created", async ({ page }) => {
      const store = "https://store.example.test";
      const id = "tako/unreviewed-demo";
      const git = "https://github.com/example/unreviewed-demo";
      const path = "deploy/takoform-edge-v2";
      const listing = { id, source: { git, path }, suggestedName: "unreviewed-demo",
        name: { en: "Unreviewed demo" }, createdAt: now, updatedAt: now };
      const f = await detailFixture(page, base, false, false, "estimated", {
        runnerComputeProvider: "operator", modules: [{ path, providers: [] }],
      });
      await page.addInitScript((value) => localStorage.setItem("tcs.stores", JSON.stringify([value])), store);
      await page.route(`${store}/tcs/v2/listings/${id}`, route => route.fulfill({ json: listing }));
      await page.route(`${store}/tcs/v2/listings/${id}/reviews**`, route => route.fulfill({ json: { items: [] } }));
      await routeRunnerPreferenceRead(page,
        route => route.fulfill({ json: { installPlans: [], runnerProfileIds: ["paid"], operatorRunnerProfileIds: ["paid"],
          runnerConnectionNames: { paid: "Takoserver" }, runnerPreference: { revision: 1, runnerProfileId: "paid" },
          runnerExecutionReviews: { paid: { status: "ready", priceReviewId: "quoted", totalInstallMaximumMicros: 200_000 } } } }));
      await page.goto(`/new?${new URLSearchParams({ tcsBase: store, tcsListing: id })}`);
      const consent = page.getByTestId("install-execution-consent");
      const review = consent.getByTestId("install-review-before-create");
      await expect(review).toBeVisible();
      const action = consent.getByRole("button", { name: "Install", exact: true });
      await expect(action).toBeEnabled();
      await expect(action).toHaveAccessibleDescription(
        "Execution destination: Takoserver You'll review what will be created before it's installed.");
      expect(f.attempts.log.creates).toHaveLength(0);
    });

    for (const changed of [false, true]) {
      test(`one install ${changed ? "stops when the server review changes" : "covers both steps without a payment prompt"}`, async ({ page }) => {
        let included = true;
        const f = await detailFixture(page, base, true, false, "estimated", {
          runnerComputeProvider: "operator",
          combinedInstall: () => included ? "included" : "changed",
          connections: () => [{ ...PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS[1],
            id: "pc_paid_included", displayName: "My Cloudflare", status: "verified" }],
        });
        await routeRunnerPreferenceRead(page,
          route => route.fulfill({ json: { installPlans: [], runnerProfileIds: ["paid"], operatorRunnerProfileIds: ["paid"],
            runnerPreference: { revision: 2, runnerProfileId: "paid" }, runnerExecutionReviews: {
              paid: { status: "ready", priceReviewId: "price-prepare", totalInstallMaximumMicros: 200_000 },
            } } }));
        await page.goto(sourceUrl);
        const budget = page.getByTestId("install-execution-consent");
        const start = budget.getByRole("button", { name: "Install" });
        await expectNoPrice(page.locator("main"));
        expect(f.attempts.log.creates).toHaveLength(0);
        await start.click();
        const review = page.getByRole("button", { name: "Review installation", exact: true });
        await expect(review).toBeEnabled();
        expect(f.attempts.log.creates).toHaveLength(1);
        expect(f.attempts.log.creates[0]).toMatchObject({ executionReview: {
          runnerProfileId: "paid", payer: "operator", runnerPreferenceRevision: 2, totalInstallMaximumMicros: 200_000,
          priceReviewId: "price-prepare", acknowledged: true,
        } });
        expect(f.attempts.log.creates[0]).not.toHaveProperty("executionReview.createWhenReady");
        expect(f.attempts.log.creates[0]).not.toHaveProperty("executionReview.completeInBackground");
        await expectNoPrice(page.locator("main"));
        await expect(page.getByRole("dialog")).toHaveCount(0);
        const submissions = () => f.attempts.log.answers.filter((answer) => (answer as { continue?: boolean }).continue);
        expect(submissions()).toHaveLength(0);
        included = !changed;
        await review.click();
        if (changed) {
          await expect(installSheet(page).getByRole("alert").filter({ hasText: "destination changed" })).toBeVisible();
          await expectNoPrice(page.locator("main"));
          expect(submissions()).toHaveLength(0);
        } else {
          await waitForPlan(page);
          expect(submissions()).toHaveLength(1);
          expect(submissions()[0]).not.toHaveProperty("planExecutionReview");
          expect(submissions()[0]).not.toHaveProperty("installWhenReady");
        }
        expect(f.mutations).not.toContain(applyMutation);
      });
    }

    test("a reviewed Store app returns directly to one prepared input sheet without submitting it", async ({ page }) => {
      const store = "https://store.example.test";
      const id = "tako/yurucommu";
      const git = "https://github.com/takos-inc/yurucommu";
      const path = "deploy/takoform-edge-v2";
      const ref = candidate.commit;
      const listing = { id, source: { git, path }, suggestedName: "yurucommu",
        name: { en: "Yurucommu" }, createdAt: now, updatedAt: now };
      const f = await detailFixture(page, base, false, false, "estimated", {
        runnerComputeProvider: "operator", variables: [], modules: [{ path, providers: [] }],
        preparedCreateReviewId: () => "pcr_" + "b".repeat(64),
      });
      await page.addInitScript((value) => localStorage.setItem("tcs.stores", JSON.stringify([value])), store);
      await page.route(`${store}/tcs/v2/listings/${id}`, route => route.fulfill({ json: listing }));
      await page.route(`${store}/tcs/v2/listings/${id}/reviews**`, route => route.fulfill({ json: { items: [] } }));
      await routeRunnerPreferenceRead(page,
        route => route.fulfill({ json: { installPlans: [], runnerProfileIds: ["paid"], operatorRunnerProfileIds: ["paid"],
          runnerPreference: { revision: 2, runnerProfileId: "paid" },
          runnerExecutionReviews: { paid: { status: "ready", priceReviewId: "price-prepare" } } } }));
      const query = new URLSearchParams({ tcsBase: store, tcsListing: id });
      await page.goto(`/new?${new URLSearchParams({ git, ref, path })}`);
      await page.getByRole("button", { name: "Install" }).click();
      const install = page.getByRole("button", { name: "Install", exact: true });
      await expect(install).toBeEnabled();
      const installSettings = page.getByTestId("install-details");
      await expect(installSettings).not.toHaveAttribute("open", "");
      await expandDetails(page, "install-details");
      await expectNoPrice(page.locator("main"));
      const originalSize = page.viewportSize()!;
      for (const width of [854, 320, 375, 768, 1280]) {
        await page.setViewportSize({ width, height: 720 });
        await expectNoHorizontalOverflow(page, `prepared install settings at ${width}px`);
        const card = await documentPosition(installSettings);
        const maxWidth = await page.evaluate(() => 46 * parseFloat(getComputedStyle(document.documentElement).fontSize));
        expect(card.width, "the Store list must not override the install column").toBeLessThanOrEqual(maxWidth + 1);
      }
      await page.setViewportSize({ width: 854, height: 720 });
      await page.getByRole("button", { name: "User menu", exact: true }).click();
      await page.getByRole("button", { name: "日本語", exact: true }).click();
      await page.getByRole("button", { name: "ユーザーメニュー", exact: true }).click();
      const japanese = page.getByRole("button", { name: "インストール", exact: true });
      await expect(japanese).toBeEnabled();
      await expectNoHorizontalOverflow(page, "prepared install in Japanese");
      await page.screenshot({ path: test.info().outputPath("prepared-install-ja-854.png") });
      await installSettings.locator(":scope > summary").click();
      await expectNoPrice(page.locator("main"));
      await page.screenshot({ path: test.info().outputPath("simple-install-ja-854.png") });
      await page.getByRole("button", { name: "ユーザーメニュー", exact: true }).click();
      await page.getByRole("button", { name: "English", exact: true }).click();
      await page.getByRole("button", { name: "User menu", exact: true }).click();
      await expect(install).toBeEnabled();
      await page.setViewportSize(originalSize);
      const plan = new URL(page.url()).searchParams.get("installPlan");
      expect(plan).toMatch(/^gip_[a-f0-9]{16}$/);
      const mutations = [...f.mutations];
      await page.goto("about:blank");
      await page.goto(`/new?${query}`);
      if (reviewedBuild) {
        await expect(install).toBeEnabled();
        await expect(page.getByTestId("install-saved-activity")).toHaveCount(0);
        expect(new URL(page.url()).searchParams.get("installPlan")).toBe(plan);
        await page.reload();
        await expect(install).toBeEnabled();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await page.setViewportSize({ width: 390, height: 844 });
        await page.getByRole("button", { name: "User menu", exact: true }).click();
        await page.getByRole("button", { name: "日本語", exact: true }).click();
        await page.getByRole("button", { name: "ユーザーメニュー", exact: true }).click();
        await expect(japanese).toBeEnabled();
        await expectNoPrice(page.locator("main"));
        await expectNoHorizontalOverflow(page, "Store install after returning on mobile");
        await page.screenshot({ path: test.info().outputPath("store-install-ja-390.png") });
        await page.setViewportSize(originalSize);
        await page.getByRole("button", { name: "ユーザーメニュー", exact: true }).click();
        await page.getByRole("button", { name: "English", exact: true }).click();
        await page.getByRole("button", { name: "User menu", exact: true }).click();

        // A competing decision must keep the normal receipt link. Do not
        // switch pages when a slow status read completes after keyboard input.
        const held = Promise.withResolvers<void>();
        const started = Promise.withResolvers<void>();
        await page.route(url => url.pathname.endsWith(`/install-plans/${plan}`) &&
          url.searchParams.get("summary") === "0", async route => {
          started.resolve();
          await held.promise;
          await route.fallback();
        });
        try {
          await page.goto(`/new?${query}`, { waitUntil: "domcontentloaded" });
          await started.promise;
          await expect(page.getByTestId("install-activity-pending")).toBeVisible();
          await page.keyboard.press("Tab");
        } finally {
          held.resolve();
        }
        await expect(page.getByTestId("install-saved-activity").getByRole("link")).toBeVisible();
        expect(new URL(page.url()).searchParams.has("installPlan")).toBe(false);
      } else {
        await expect(page.getByTestId("install-saved-activity").getByRole("link")).toBeVisible();
        expect(new URL(page.url()).searchParams.has("installPlan")).toBe(false);
      }
      expect(f.attempts.log.creates).toHaveLength(1);
      expect(f.attempts.log.answers.some(answer => (answer as { continue?: boolean }).continue)).toBe(false);
      expect(f.mutations).toEqual(mutations);
    });

    test("a preparation is resumable from its app after closing the page without new work", async ({ page }) => {
      const f = await detailFixture(page, base, true, false, "estimated", {
        runnerComputeProvider: "operator",
        connections: () => [{ ...PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS[1],
          id: "pc_paid_resume", displayName: "Only Cloudflare", status: "verified" }],
      });
      await routeRunnerPreferenceRead(page, route =>
        route.fulfill({ json: { installPlans: [], runnerProfileIds: ["paid"], operatorRunnerProfileIds: ["paid"],
          runnerPreference: { revision: 2, runnerProfileId: "paid" },
          runnerExecutionReviews: { paid: { status: "ready", priceReviewId: "price-prepare" } } } }));
      await page.goto(sourceUrl);
      expect(f.attempts.log.creates).toHaveLength(0);
      await page.getByTestId("install-execution-consent").getByRole("button", { name: "Install" }).click();
      const upcoming = page.getByRole("button", { name: "Install" });
      await expect(upcoming).toBeEnabled();
      const id = new URL(page.url()).searchParams.get("installPlan")!;
      expect(id).toMatch(/^gip_[a-f0-9]{16}$/);
      const pointers = await page.evaluate(() => Object.entries(localStorage).filter(([k]) => k.startsWith("takosumi.installActivity.")));
      expect(JSON.stringify(pointers)).toContain(id);
      expect(JSON.stringify(pointers)).not.toMatch(/github.com|price-prepare|Only Cloudflare|pc_paid_resume/);
      const mutations = [...f.mutations];
      await page.goto("about:blank");
      await page.goto(sourceUrl);
      const resume = page.locator("a.iv-activity").filter({ hasText: "Continue setup" });
      await expect(resume).toBeVisible();
      await expect(page.getByTestId("install-execution-consent")).toHaveCount(0);
      await expect(page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
      await resume.click();
      await expect(upcoming).toBeEnabled();
      await expect(page.getByRole("button", { name: "Continue", exact: true })).toHaveCount(0);
      await expect(page.getByTestId("install-apply-reason")).toHaveCount(0);
      await expectNoPrice(page.locator("main"));
      expect(new URL(page.url()).searchParams.get("installPlan")).toBe(id);
      expect(f.attempts.log.creates).toHaveLength(1);
      expect(f.attempts.log.answers.some(answer => (answer as {continue?: boolean}).continue === true)).toBe(false);
      expect(f.mutations).toEqual(mutations);
    });

    test("a fresh Install click hands the exact prepared creation review to the server", async ({ page }) => {
      const marker = `pcr_${"a".repeat(64)}`;
      const f = await detailFixture(page, base, true, false, "estimated", {
        runnerComputeProvider: "operator", preparedCreateReviewId: () => marker,
        backgroundInstall: () => ({ stage: "preparing" }),
        connections: () => [{ ...PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS[1],
          id: "pc_paid_prepared", displayName: "Only Cloudflare", status: "verified" }],
      });
      await routeRunnerPreferenceRead(page, route =>
        route.fulfill({ json: { installPlans: [], runnerProfileIds: ["paid"], operatorRunnerProfileIds: ["paid"],
          runnerPreference: { revision: 2, runnerProfileId: "paid" },
          runnerExecutionReviews: { paid: { status: "ready", priceReviewId: "price-prepare" } } } }));
      await page.goto(sourceUrl);
      await page.getByTestId("install-execution-consent").getByRole("button", { name: "Install" }).click();
      const install = page.getByRole("button", { name: "Install" });
      await expect(install).toBeEnabled();
      await expect(page.getByTestId("install-prepared-installer-mcp-consent")).toHaveCount(0);
      await expect(install).toHaveAccessibleDescription(/continue if you leave/i);
      await expectNoPrice(page.locator("main"));
      expect(f.attempts.log.answers.filter(answer => (answer as { continue?: boolean }).continue)).toHaveLength(0);
      await page.reload();
      await expect(install).toBeEnabled();
      expect(f.attempts.log.answers.filter(answer => (answer as { continue?: boolean }).continue)).toHaveLength(0);
      await install.click();
      await expect.poll(() => f.attempts.log.answers.filter(answer => (answer as { continue?: boolean }).continue).length).toBe(1);
      expect(f.attempts.log.answers.find(answer => (answer as { continue?: boolean }).continue))
        .toMatchObject({ continue: true, installWhenReady: true, preparedCreateReviewId: marker,
          planExecutionReview: { acknowledged: true, payer: "operator", priceReviewId: "plan-price-fixture",
            runnerProfileId: "paid", runnerPreferenceRevision: 2 } });
      expect(f.mutations).not.toContain(applyMutation);
    });

    test("the prepared Install click alone grants installer MCP for its unchanged review", async ({ page }) => {
      const marker = `pcr_${"d".repeat(64)}`;
      let allowed: true | undefined = true;
      const f = await detailFixture(page, base, true, false, "estimated", {
        runnerComputeProvider: "operator", preparedCreateReviewId: () => marker,
        preparedInstallerMcp: () => allowed,
        backgroundInstall: () => ({ stage: "preparing" }),
        connections: () => [{ ...PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS[1],
          id: "pc_mcp", displayName: "Only Cloudflare", status: "verified" }],
      });
      await routeRunnerPreferenceRead(page, route =>
        route.fulfill({ json: { installPlans: [], runnerProfileIds: ["paid"], operatorRunnerProfileIds: ["paid"],
          runnerPreference: { revision: 2, runnerProfileId: "paid" },
          runnerExecutionReviews: { paid: { status: "ready", priceReviewId: "price-prepare" } } } }));
      await page.goto(sourceUrl);
      await page.getByTestId("install-execution-consent").getByRole("button", { name: "Install" }).click();
      const install = page.getByRole("button", { name: "Install" });
      const note = page.getByTestId("install-prepared-installer-mcp-consent");
      await expect(note).toContainText("External tools require separate authorization");
      expect(f.attempts.log.answers.filter(answer => (answer as { continue?: boolean }).continue)).toHaveLength(0);
      allowed = undefined;
      await install.click();
      await expect(installSheet(page).getByRole("alert").filter({ hasText: "destination changed" })).toBeVisible();
      expect(f.attempts.log.answers.filter(answer => (answer as { continue?: boolean }).continue)).toHaveLength(0);
      allowed = true;
      await page.reload();
      await expect(note).toBeVisible();
      expect(f.attempts.log.answers.filter(answer => (answer as { continue?: boolean }).continue)).toHaveLength(0);
      await install.click();
      await expect.poll(() => f.attempts.log.answers.filter(answer => (answer as { continue?: boolean }).continue).length).toBe(1);
      expect(f.attempts.log.answers.find(answer => (answer as { continue?: boolean }).continue))
        .toMatchObject({ continue: true, installWhenReady: true, preparedCreateReviewId: marker,
          allowInstallerMcp: true });
    });

    test("a changed prepared creation review needs another deliberate Install click", async ({ page }) => {
      let marker = `pcr_${"a".repeat(64)}`;
      const f = await detailFixture(page, base, true, false, "estimated", {
        runnerComputeProvider: "operator", preparedCreateReviewId: () => marker,
        backgroundInstall: () => ({ stage: "preparing" }),
        connections: () => [{ ...PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS[1],
          id: "pc_paid_changed", displayName: "Only Cloudflare", status: "verified" }],
      });
      await routeRunnerPreferenceRead(page, route =>
        route.fulfill({ json: { installPlans: [], runnerProfileIds: ["paid"], operatorRunnerProfileIds: ["paid"],
          runnerPreference: { revision: 2, runnerProfileId: "paid" },
          runnerExecutionReviews: { paid: { status: "ready", priceReviewId: "price-prepare" } } } }));
      await page.goto(sourceUrl);
      await page.getByTestId("install-execution-consent").getByRole("button", { name: "Install" }).click();
      const install = page.getByRole("button", { name: "Install" });
      await expect(install).toBeEnabled();
      marker = `pcr_${"b".repeat(64)}`;
      await install.click();
      await expect(installSheet(page).getByRole("alert").filter({ hasText: "destination changed" })).toBeVisible();
      expect(f.attempts.log.answers.filter(answer => (answer as { continue?: boolean }).continue)).toHaveLength(0);
      await install.click();
      await expect.poll(() => f.attempts.log.answers.filter(answer => (answer as { continue?: boolean }).continue).length).toBe(1);
      expect(f.attempts.log.answers.find(answer => (answer as { continue?: boolean }).continue))
        .toMatchObject({ installWhenReady: true, preparedCreateReviewId: marker });
    });

    test("a saved compatible connection can use a subsequent prepared Install click", async ({ page }) => {
      const marker = `pcr_${"c".repeat(64)}`;
      const candidates = ["a", "b"].map((suffix) => ({
        id: `pc_paid_${suffix}`, providerSource: cloudflare, displayName: `Cloudflare ${suffix}`,
        status: "verified", scope: "workspace", workspaceId: "ws_alpha",
      }));
      const f = await detailFixture(page, base, true, false, "estimated", {
        runnerComputeProvider: "operator", preparedCreateReviewId: () => marker,
        backgroundInstall: () => ({ stage: "preparing" }), connections: () => candidates,
      });
      await routeRunnerPreferenceRead(page, route =>
        route.fulfill({ json: { installPlans: [], runnerProfileIds: ["paid"], operatorRunnerProfileIds: ["paid"],
          runnerPreference: { revision: 2, runnerProfileId: "paid" },
          runnerExecutionReviews: { paid: { status: "ready", priceReviewId: "price-prepare" } } } }));
      await page.goto(sourceUrl);
      await page.getByTestId("install-execution-consent").getByRole("button", { name: "Install" }).click();
      const row = connectionRows(page);
      await expect(row).toContainText("Not selected");
      await row.getByRole("combobox", { name: /Host \/ account/u }).selectOption("pc_paid_b");
      await expect(row).toHaveAttribute("data-connection-state", "connected");
      const install = page.getByRole("button", { name: "Install" });
      await expect(install).toBeEnabled();
      expect(f.attempts.log.answers.filter(answer => (answer as { continue?: boolean }).continue)).toHaveLength(0);
      await install.click();
      await expect.poll(() => f.attempts.log.answers.filter(answer => (answer as { continue?: boolean }).continue).length).toBe(1);
      expect(f.attempts.log.answers.find(answer => (answer as { continue?: boolean }).continue))
        .toMatchObject({ installWhenReady: true, preparedCreateReviewId: marker });
    });

    test("editing a Takoserver Plan keeps drafts and waits for one press before preparing again", async ({ page }) => {
      let planPriceReviewId = "plan-price-fixture";
      const f = await detailFixture(page, base, true, false, "estimated", {
        runnerComputeProvider: "operator",
        planExecutionReviewId: () => planPriceReviewId,
        connections: () => [{ ...PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS[1],
          id: "pc_paid_replan", displayName: "Only Cloudflare", status: "verified" }],
      });
      let priceReviewId = "price-original";
      await routeRunnerPreferenceRead(page, route =>
        route.fulfill({ json: { installPlans: [], runnerProfileIds: ["paid"], operatorRunnerProfileIds: ["paid"],
          runnerPreference: { revision: 2, runnerProfileId: "paid" },
          runnerExecutionReviews: { paid: { status: "ready", priceReviewId } } } }));
      await page.goto(sourceUrl);
      await page.getByTestId("install-execution-consent").getByRole("button", { name: "Install" }).click();
      const install = page.getByRole("button", { name: "Install", exact: true });
      await expect(install).toBeEnabled();
      await expect(page.getByTestId("install-apply-reason")).toHaveCount(0);
      await expectNoPrice(page.locator("main"));
      expect(f.attempts.log.answers.some((answer) => (answer as { continue?: boolean }).continue === true)).toBe(false);
      planPriceReviewId = "plan-price-changed";
      await install.click();
      await expect(installSheet(page).getByRole("alert").filter({ hasText: "destination changed" })).toBeVisible();
      expect(f.attempts.log.answers.some((answer) => (answer as { continue?: boolean }).continue === true)).toBe(false);
      // Retry against the quote the server is actually offering. A changed
      // quote must not force the user to wait for the old one to return.
      await install.click();
      const first = await waitForPlan(page);
      expect(f.attempts.log.answers.find((answer) => (answer as { continue?: boolean }).continue === true))
        .toMatchObject({ planExecutionReview: { runnerProfileId: "paid", runnerPreferenceRevision: 2,
          payer: "operator", priceReviewId: "plan-price-changed", acknowledged: true,
          capsuleId: capId, planRunId: planId } });
      await expandDetails(page, "install-customization");
      const domain = installSheet(page).getByRole("textbox", { name: domainField });
      priceReviewId = "price-replacement";
      await domain.fill("new-paid.example.com");
      await domain.press("Enter");
      const replacement = page.getByTestId("install-paid-replacement-review");
      await expect(replacement).toBeVisible();
      expect(f.attempts.log.creates).toHaveLength(1);
      expect(f.attempts.log.answers.length).toBeGreaterThan(0);
      await expect(replacement.getByRole("button")).toHaveCount(1);
      await expect(replacement).toContainText("Execution destination: Takoserver");
      await expectNoPrice(replacement);
      expect(f.attempts.log.creates).toHaveLength(1);
      await replacement.getByRole("button", { name: "Continue" }).click();
      await expect.poll(() => f.attempts.log.creates.length).toBe(2);
      expect(f.attempts.log.creates[1]).toMatchObject({ executionReview: {
        runnerProfileId: "paid", runnerPreferenceRevision: 2, payer: "operator",
        priceReviewId: "price-replacement", acknowledged: true,
      } });
      await expect(first).toHaveCount(0);
    });

    test("unavailable, connection and payer refusals stop before Source work", async ({ page }) => {
      const f = await detailFixture(page, base, true, false, "not_applicable", { runnerComputeProvider: "operator" });
      let status = "unavailable";
      await page.route(url => url.pathname === "/.well-known/takosumi", async (route) => {
        const res = await route.fetch();
        const discovery = await res.json();
        discovery.endpoints.extensions = { "takosumi.standalone-account.v1": "https://billing.example.test/" };
        await route.fulfill({ response: res, json: discovery });
      });
      await routeRunnerPreferenceRead(page, route =>
        route.fulfill({ json: { installPlans: [], runnerProfileIds: ["paid"],
          operatorRunnerProfileIds: ["paid"], runnerPreference: { revision: 3, runnerProfileId: "paid" },
          runnerExecutionReviews: { paid: status === "ready" ? { status, priceReviewId: "review-return" } : { status } } } }));
      for (const [next, text] of [
        ["unavailable", "destination is unavailable"],
        ["connection_expired", "connection expired"],
        ["connection_ambiguous", "more than one Takoserver connection"],
        ["payment_required", "A Takoserver contract is required"],
        ["payment_method_required", "Takoserver account has no payment method"],
        ["billing_permission_required", "do not have permission to use this organization's Takoserver"],
        ["spending_limit_reached", "Takoserver monthly limit has been reached"],
      ] as const) {
        status = next;
        await page.goto(sourceUrl);
        const blocked = page.getByTestId("install-execution-blocked");
        await expect(blocked).toContainText(text);
        const link = blocked.getByRole("link");
        if (next === "billing_permission_required") {
          await expect(link).toHaveCount(0);
        } else {
          const href = next === "payment_method_required" ? "https://billing.example.test/account/payment-method" :
            next === "spending_limit_reached" || next === "payment_required" ? "https://billing.example.test/account" :
            next.startsWith("connection_") ? "/connections" : "/account#runner-settings";
          await expect(link).toHaveAttribute("href", href);
          await expect(link).toHaveAttribute("target", "_blank");
          await expect(link).toHaveAttribute("rel", /noopener/);
        }
        await expect(page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
        await expect(page.getByTestId("install-execution-consent")).toHaveCount(0);
        expect(f.attempts.log.creates).toHaveLength(0);
        if (next === "payment_method_required") {
          const original = page.url();
          status = "ready";
          await blocked.getByRole("button", { name: "Check again" }).click();
          await expect(blocked).toHaveCount(0);
          await expect(page).toHaveURL(original);
          await expect(page.getByTestId("install-execution-consent").getByRole("button")).toBeEnabled();
          await expect(page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true })).toHaveCount(1);
          expect(f.attempts.log.creates).toHaveLength(0);
        }
      }
    });

    test("returning from connection settings refreshes the same draft once without spending", async ({ page }) => {
      await page.setViewportSize({ width: 375, height: 812 });
      const f = await detailFixture(page, base, true, false, "not_applicable", { runnerComputeProvider: "operator" });
      await page.addInitScript(() => localStorage.setItem("tg_lang", "ja"));
      await useWebBilling(page);
      let repaired = false;
      let reads = 0;
      await routeRunnerPreferenceRead(page, route => {
        reads++;
        return route.fulfill({ json: { installPlans: [], runnerProfileIds: ["paid"],
          operatorRunnerProfileIds: ["paid"], runnerPreference: { revision: 3, runnerProfileId: "paid" },
          runnerExecutionReviews: { paid: repaired
            ? { status: "ready", priceReviewId: "review-after-reconnect" }
            : { status: "connection_expired" } } } });
      });
      await page.goto(sourceUrl);
      const blocked = page.getByTestId("install-execution-blocked");
      await expect(blocked).toContainText("Takoserver への接続の期限が切れました");
      await page.screenshot({ path: test.info().outputPath("connection-return-ja.png") });
      await expect(page.getByTestId("install-start").getByRole("button", { name: "インストール", exact: true })).toHaveCount(0);
      await expectNoHorizontalOverflow(page, "Repair execution connection");
      await expandDetails(page, "install-source-fields");
      const version = page.locator("#install-source-ref");
      await version.fill("keep-this-version");
      await version.press("Enter");
      await expect(blocked).toBeVisible();
      const initial = reads;
      const original = page.url();
      await page.evaluate(() => {
        window.dispatchEvent(new Event("blur"));
        window.dispatchEvent(new Event("focus"));
      });
      await page.context().route(url => url.pathname === "/connections", route =>
        route.fulfill({ contentType: "text/html", body: "<title>Connection settings</title>" }));
      const [settings] = await Promise.all([page.waitForEvent("popup"), blocked.getByRole("link").click()]);
      try {
        await expect(settings).toHaveTitle("Connection settings");
        expect(await settings.evaluate(() => [document.referrer, window.opener === null])).toEqual(["", true]);
        // Headless browsers may keep both tabs visible. Exercise the two return
        // events in the same turn, as on desktop and mobile respectively.
        await page.evaluate(() => {
          Object.defineProperty(document, "hidden", { configurable: true, value: true });
          document.dispatchEvent(new Event("visibilitychange"));
          window.dispatchEvent(new Event("blur"));
        });
        expect(reads).toBe(initial);
        repaired = true;
      } finally {
        await settings.close();
      }
      await page.bringToFront();
      await page.evaluate(() => {
        Reflect.deleteProperty(document, "hidden");
        document.dispatchEvent(new Event("visibilitychange"));
        window.dispatchEvent(new Event("focus"));
      });
      await expect(blocked).toHaveCount(0, { timeout: 5_000 });
      await expect(page.getByTestId("install-execution-consent").getByRole("button")).toBeEnabled();
      await expect(version).toHaveValue("keep-this-version");
      await expect(page).toHaveURL(original);
      await page.evaluate(() => {
        window.dispatchEvent(new Event("blur"));
        window.dispatchEvent(new Event("focus"));
      });
      await page.screenshot({ path: test.info().outputPath("connection-recovered-ja.png") });
      expect(reads).toBe(initial + 1);
      expect(f.attempts.log.creates).toHaveLength(0);
      expect(f.mutations).not.toContain(applyMutation);
    });

    test("mobile read-only view cannot approve Takoserver preparation", async ({ page }) => {
      await page.addInitScript(() => {
        Object.defineProperty(navigator, "userAgentData", {
          configurable: true, value: { mobile: true, platform: "Android" },
        });
      });
      const f = await detailFixture(page, base, true, false, "not_applicable", { runnerComputeProvider: "operator" });
      await routeRunnerPreferenceRead(page, route =>
        route.fulfill({ json: { installPlans: [], runnerProfileIds: ["paid"],
          operatorRunnerProfileIds: ["paid"], runnerPreference: { revision: 2, runnerProfileId: "paid" },
          runnerExecutionReviews: { paid: { status: "ready", priceReviewId: "mobile-price" } } } }));
      await page.goto(sourceUrl);
      await expect(page.getByTestId("install-execution-read-only")).toContainText("available on this device");
      await expect(page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
      await expect(page.getByTestId("install-execution-blocked")).toHaveCount(0);
      await expect(page.locator('a[href*="billing"], a[href*="payment-method"]')).toHaveCount(0);
      await expect(page.getByTestId("install-execution-consent")).toHaveCount(0);
      await routeRunnerPreferenceRead(page, route =>
        route.fulfill({ json: { installPlans: [], runnerProfileIds: ["mine"],
          customerApprovalRequiredProfileIds: ["mine"], runnerConnectionNames: { mine: "My cloud" },
          runnerPreference: { revision: 3, runnerProfileId: "mine" } } }));
      await page.reload();
      await expect(page.getByTestId("install-execution-read-only")).toContainText("available on this device");
      await expect(page.getByTestId("install-customer-approval-required")).toHaveCount(0);
      await expect(page.locator("#install-start-form button[type=submit]")).toHaveCount(0);
      await expect(page.locator('a[href*="billing"], a[href*="payment-method"]')).toHaveCount(0);
      expect(f.attempts.log.creates).toHaveLength(0);
    });

    test("unreadable local Runner settings require an explicit current account choice before install", async ({ page }) => {
      const f = await detailFixture(page, base, true, false, "not_applicable", { runnerComputeProvider: "customer" });
      await page.addInitScript(() => {
        const get = Storage.prototype.getItem;
        Storage.prototype.getItem = function (key) {
          if (key.startsWith("takosumi.runner.")) throw new Error("storage blocked");
          return get.call(this, key);
        };
      });
      await page.setViewportSize({ width: 390, height: 844 });
      let preference: { revision: number; runnerProfileId: string | null } = { revision: 1, runnerProfileId: null };
      let reads = 0;
      await routeRunnerPreferenceRead(page, route => {
        reads++;
        return route.fulfill({ json: { installPlans: [], runnerProfileIds: ["home", "paid"],
          operatorRunnerProfileIds: ["paid"], runnerConnectionNames: { home: "My cloud" }, runnerPreference: preference } });
      });
      await page.goto(sourceUrl);
      const start = page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true });
      const notice = page.getByTestId("runner-settings-required");
      const retry = notice.getByRole("button");
      await expect(notice).toContainText("Save a specific destination");
      await expect(start).toHaveCount(0);
      const initialReads = reads;
      await retry.click();
      await expect.poll(() => reads).toBe(initialReads + 1);
      await expect(retry).toBeEnabled();
      await expect(start).toHaveCount(0);
      preference = { revision: 2, runnerProfileId: "home" };
      await retry.click();
      const restored = page.getByTestId("runner-settings-restored");
      await expect(restored).toBeHidden();
      await expandDetails(page, "install-source-fields");
      await expect(restored).toContainText("My cloud");
      await expectNoPrice(restored);
      await expectNoHorizontalOverflow(page, "Runner settings recovery");
      expect(f.attempts.log.creates).toHaveLength(0);
      await expect(start).toBeEnabled();
      await start.click();
      await expect.poll(() => f.attempts.log.creates.length).toBe(1);
      expect(f.attempts.log.creates[0]).toMatchObject({ options: { runnerProfileId: "home" } });
      expect(f.attempts.log.creates[0]).not.toHaveProperty("executionReview");
      await expect.poll(() => f.attempts.latest()?.options.runnerProfileId).toBe("home");
      await expectNoPrice(page.locator("main"));
      expect(f.attempts.log.creates).toHaveLength(1);
      expect(f.mutations).not.toContain(applyMutation);
    });

    test("Runner settings persist independently of the install destination on a narrow screen", async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      let preference: { revision: number; runnerProfileId: string | null } = { revision: 1, runnerProfileId: null };
      const f = await detailFixture(page, base, true, false, "not_applicable", {
        runnerProfileIds: () => ["team-a", "team-b"],
        runnerConnectionNames: { "team-a": "Existing cloud", "team-b": "Second cloud" },
        runnerPreference: () => preference,
      });
      const savePreference = (route: Route) => {
        const body = route.request().postDataJSON() as { expectedRevision: number; runnerProfileId: string | null };
        expect(body.expectedRevision).toBe(preference.revision);
        preference = { revision: preference.revision + 1, runnerProfileId: body.runnerProfileId };
        return route.fulfill({ json: { runnerPreference: preference } });
      };
      await routeRunnerPreferenceWrite(page, savePreference);
      await page.goto("/account#runner-settings");
      await chooseRunnerSettingsSpace(page);
      const choices = page.getByRole("combobox", { name: "Run installations on" });
      await expect(choices).toHaveValue("");
      await expect(choices.locator('option[value="team-a"]')).toHaveText("Existing cloud");
      await choices.selectOption("team-a");
      await choices.selectOption("team-b");
      await expect(choices).toHaveValue("team-b");
      expect(f.attempts.log.creates).toHaveLength(0);
      await page.goto(sourceUrl);
      await expandDetails(page, "install-source-fields");
      await expect(choices).toHaveCount(0);
      await page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true }).click();
      await expect.poll(() => f.attempts.latest()?.options).toEqual({ modulePath: ".", runnerProfileId: "team-b" });
      await expect(page.getByTestId("install-connections")).toBeVisible();
      expect(page.url()).not.toContain("team-b");
      await page.reload();
      await expect(page.getByTestId("install-connections")).toBeVisible();
      await expandDetails(page, "install-details");
      await expect(page.getByTestId("install-provenance")).toContainText("team-b");
      expect(f.attempts.log.creates).toHaveLength(1);
      expect(f.mutations).not.toContain(applyMutation);
    });

    test("Runner refusal at submission links to settings and never retries on the service default", async ({ page }) => {
      const f = await detailFixture(page, base);
      let posts = 0;
      await page.route("**/api/v1/install-plans", async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        posts++;
        return route.fulfill({ status: 400, json: {
          error: { code: "runner_profile_unavailable", message: "Runner unavailable" },
        } });
      });
      await page.goto(sourceUrl);
      await page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true }).click();
      const notice = page.getByTestId("runner-settings-required");
      await expect(notice).toBeVisible();
      await expect(page.getByRole("combobox", { name: "Run installations on" })).toHaveCount(0);
      await routeRunnerPreferenceRead(page, route =>
        route.fulfill({ json: { installPlans: [], runnerProfileIds: ["paid"], operatorRunnerProfileIds: ["paid"],
          defaultRunnerAvailable: false, runnerPreference: { revision: 1, runnerProfileId: null } } }));
      await notice.getByRole("button").click();
      await expect(notice.getByRole("status")).toContainText("Could not confirm the execution destination");
      await expect(page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
      expect(posts).toBe(1);
      expect(f.attempts.log.creates).toHaveLength(0);
    });

    test("Runner retry keeps a withdrawn destination blocked until the current account choice is restored", async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      const f = await detailFixture(page, base, true, false, "not_applicable", { runnerComputeProvider: "customer" });
      let posts = 0, reads = 0;
      let selected = "withdrawn";
      let revision = 1;
      await routeRunnerPreferenceRead(page, route => {
        reads++;
        return route.fulfill({ json: { installPlans: [], runnerProfileIds: ["home", "paid"],
          runnerConnectionNames: { home: "My cloud" }, operatorRunnerProfileIds: ["paid"],
          runnerPreference: { revision, runnerProfileId: selected } } });
      });
      await page.route("**/api/v1/install-plans", route => {
        if (route.request().method() !== "POST") return route.fallback();
        posts++;
        return route.fallback();
      });
      await page.goto(sourceUrl);
      const start = page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true });
      const notice = page.getByTestId("install-execution-blocked");
      const retry = notice.getByRole("button", { name: "Check again", exact: true });
      await expect(notice).toContainText("destination changed in another screen");
      await expect(start).toHaveCount(0);
      expect(posts).toBe(0);
      const initialReads = reads;
      await retry.click();
      await expect.poll(() => reads).toBe(initialReads + 1);
      await expect(start).toHaveCount(0);
      expect(posts).toBe(0);
      selected = "home";
      revision++;
      await retry.click();
      const restored = page.getByTestId("runner-settings-restored");
      await expect(restored).toBeHidden();
      await expandDetails(page, "install-source-fields");
      await expect(restored).toContainText("My cloud");
      await expectNoPrice(restored);
      await expectNoHorizontalOverflow(page, "Runner retry after withdrawal");
      expect(posts).toBe(0);
      await expect(start).toBeEnabled();
      await start.click();
      await expect.poll(() => f.attempts.latest()?.options.runnerProfileId).toBe("home");
      expect(posts).toBe(1);
      expect(f.attempts.log.creates[0]).not.toHaveProperty("executionReview");
      expect(f.mutations).not.toContain(applyMutation);
    });

    test("a withdrawn execution destination stays blocked until an explicit verified alternative is chosen", async ({ page }) => {
      let ids = ["team-a"];
      let preference: { revision: number; runnerProfileId: string | null } = { revision: 1, runnerProfileId: null };
      const f = await detailFixture(page, base, true, false, "not_applicable", {
        runnerProfileIds: () => ids,
        runnerConnectionNames: { "team-a": "Team cloud A", "team-b": "Team cloud B" },
        runnerPreference: () => preference,
      });
      const savePreference = (route: Route) => {
        const body = route.request().postDataJSON() as { expectedRevision: number; runnerProfileId: string | null };
        expect(body.expectedRevision).toBe(preference.revision);
        preference = { revision: preference.revision + 1, runnerProfileId: body.runnerProfileId };
        return route.fulfill({ json: { runnerPreference: preference } });
      };
      await routeRunnerPreferenceWrite(page, savePreference);
      await page.goto("/account#runner-settings");
      await chooseRunnerSettingsSpace(page);
      const choices = page.getByRole("combobox", { name: "Run installations on" });
      await choices.selectOption("team-a");
      ids = [];
      await page.goto(sourceUrl);
      await expect(choices).toHaveCount(0);
      const start = page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true });
      await expect(page.getByTestId("install-execution-blocked")).toContainText("destination changed in another screen");
      await expect(page.getByRole("link", { name: "Open execution settings" })).toHaveAttribute("href", "/account#runner-settings");
      await expect(start).toHaveCount(0);
      expect(f.attempts.log.creates).toHaveLength(0);
      ids = ["team-b"];
      const settings = await page.context().newPage();
      await f.attach(settings);
      await routeRunnerPreferenceWrite(settings, savePreference);
      await settings.goto("/account#runner-settings");
      await chooseRunnerSettingsSpace(settings);
      const reset = settings.getByRole("combobox", { name: "Run installations on" });
      await expect(reset).toHaveValue("team-a");
      await reset.selectOption("team-b");
      await expect.poll(() => preference.runnerProfileId).toBe("team-b");
      await settings.close();
      await page.reload();
      await expect(start).toBeEnabled();
      await start.click();
      await expect.poll(() => f.attempts.log.creates.length).toBe(1);
      expect(f.attempts.latest()?.options.runnerProfileId).toBe("team-b");
      expect(f.attempts.log.creates[0]).not.toHaveProperty("executionReview");
      expect(f.mutations).not.toContain(applyMutation);
    });

    for (const provider of ["operator", "customer"] as const) {
      test(`accepted ${provider} compute never adds a price or asks for a second destination`, async ({ page }) => {
        await page.setViewportSize({ width: 320, height: 740 });
        const fixture = await detailFixture(page, base, true, false, "not_applicable", {
          runnerComputeProvider: provider,
          // A configured customer target with no missing input may complete
          // directly. Keep a real decision open to inspect its price summary.
          variables: [{ name: "domain", type: "string", required: true, sensitive: false,
            label: { en: "Domain", ja: "ドメイン" } }],
          connections: () => [{ ...PORTABLE_CLOUDFLARE_PROVIDER_CONNECTIONS[1], id: "pc_known",
            displayName: "My Cloudflare", status: "verified" }],
        });
        await page.goto(sourceUrl);
        await page.getByTestId("install-start").getByRole("button", { name: "Install", exact: true }).click();
        const installSettings = page.getByTestId("install-details");
        await expect(installSettings).not.toHaveAttribute("open", "");
        await expect(page.getByTestId("install-selected-target")).toBeHidden();
        await expandDetails(page, "install-details");
        await expect(page.getByTestId("install-selected-target")).toContainText("My Cloudflare");
        await expectNoPrice(page.locator("main"));
        await expect(page.getByRole("combobox", { name: "Run installations on" })).toHaveCount(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await page.reload();
        await expect(page.getByRole("button", { name: "Install", exact: true })).toBeVisible();
        await expectNoPrice(page.locator("main"));
        expect(fixture.attempts.log.creates).toHaveLength(1);
        expect(fixture.mutations).not.toContain(applyMutation);
      });
    }

    test("cloud choices name where the app runs before a connection is selected", async ({ page }) => {
      const fixture = await detailFixture(page, base, false, false, "not_applicable", {
        modules: [
          { path: "deploy/cloudflare", providers: [cloudflare] },
          { path: "deploy/takoform", providers: ["registry.opentofu.org/takos-inc/edge"] },
        ],
      });
      await page.goto("/new?git=https%3A%2F%2Fgithub.com%2Fexample%2Fcloudflare-service.git&name=cloudflare-service");
      await expect(page.getByTestId("install-unlisted-source"))
        .toHaveText("This app is not in the store. It can act on the account you connect, so install it only if you trust its publisher.");
      await page.getByRole("button", { name: "Install", exact: true }).click();
      const chooser = installSheet(page).getByTestId("install-module-chooser");
      await expectNoPrice(chooser);
      await expect(chooser.locator('[data-module-path="deploy/cloudflare"]')).toContainText("Runs in your own Cloudflare account.");
      await expect(chooser.locator('[data-module-path="deploy/cloudflare"]')).not.toContainText("Takoserver");
      await expect(chooser.locator('[data-module-path="deploy/takoform"]')).toContainText("Runs on a Takoform host.");
      expect(fixture.attempts.log.answers).toHaveLength(0);
      expect(fixture.mutations).not.toContain(applyMutation);
    });

    test("Tab reaches a third configuration without submitting until Enter", async ({ page }) => {
      const takoform = "registry.opentofu.org/tako0614/takoform";
      const f = await detailFixture(page, base, false, false, "not_applicable", {
        modules: [
          {
            path: "apps/web",
            providers: [cloudflare, takoform],
            providerVersions: { [takoform]: "4.1.0" },
            recommended: true,
          },
          {
            path: "apps/api",
            providers: [takoform],
            providerVersions: { [takoform]: "5.0.0" },
          },
          { path: "apps/worker", providers: [] },
        ],
      });
      await page.goto(`/new?git=${encodeURIComponent("https://github.com/example/cloudflare-service.git")}&name=cloudflare-service`);
      await page.getByRole("button", { name: "Install", exact: true }).click();
      // The choice is part of the same screen, not a step of its own.
      const chooser = installSheet(page).getByTestId("install-module-chooser");
      await expect(chooser.getByRole("heading", { name: "Choose a configuration" })).toBeVisible();
      await expect(page.getByTestId("install-apply-reason")).toHaveText("Choose a configuration to continue");
      const recommended = chooser.getByRole("button", { name: /apps\/web.*Publisher recommendation/u });
      await expect(recommended).toContainText("Cloudflare, Takoform");
      await expect(chooser).not.toContainText(/4\.1\.0|5\.0\.0/u);
      await expect(chooser.getByRole("button", { name: "Use this configuration" })).toHaveCount(0);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await recommended.focus();
      await expect(recommended).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(chooser.getByRole("button", { name: "apps/api Takoform", exact: true })).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(chooser.getByRole("button", { name: "apps/worker", exact: true })).toBeFocused();
      expect(f.attempts.log.answers).toHaveLength(0);
      await page.keyboard.press("Enter");
      await waitForPlan(page);
      await expect(chooser).toHaveCount(0);
      expect(f.attempts.log.answers.filter((entry) => (entry as { modulePath?: string }).modulePath !== undefined)).toEqual([
        { expectedGeneration: expect.any(Number), modulePath: "apps/worker" },
      ]);
      expect(f.mutations).not.toContain(applyMutation);
    });
    for (const outcome of ["saved", "unsaved", "different module"] as const) {
      test(`an interrupted configuration answer survives a transient readback failure (${outcome})`, async ({ page }) => {
        const chosen = "deploy/cloudflare";
        const alternative = "deploy/takoform";
        const f = await detailFixture(page, base, true, false, "not_applicable", {
          modules: [
            { path: chosen, providers: [cloudflare] },
            { path: alternative, providers: ["registry.opentofu.org/tako0614/takoform"] },
          ],
        });
        const source = new URL(sourceUrl, "https://fixture.invalid");
        source.searchParams.delete("path");
        await page.goto(source.pathname + source.search);
        await page.getByRole("button", { name: "Install", exact: true }).click();
        const chooser = installSheet(page).getByTestId("install-module-chooser");
        await expect(chooser).toBeVisible();
        const attemptId = f.attempts.latest()!.id;
        const attemptPath = `/api/v1/install-plans/${attemptId}`;
        const reconciles = f.attempts.log.reconciles;
        const sent: unknown[] = [];
        let readbacks = 0;
        await page.route((url) => url.pathname === attemptPath, async (route) => {
          const method = route.request().method();
          if (method === "GET" && sent.length > 0) {
            readbacks++;
            if (readbacks === 1) {
              return route.fulfill({ status: 503, json: { error: { code: "unavailable" } } });
            }
          }
          if (method !== "PATCH") return route.fallback();
          const answer = route.request().postDataJSON();
          sent.push(answer);
          if (outcome !== "unsaved") {
            const committed = f.attempts.handle({
              method: "PATCH", path: attemptPath,
              body: { ...answer, modulePath: outcome === "saved" ? chosen : alternative },
            });
            expect(committed?.status).toBe(200);
          }
          return route.fulfill({ status: 503, json: { error: { code: "unavailable" } } });
        });
        const reread = page.waitForResponse((response) =>
          response.request().method() === "GET" && new URL(response.url()).pathname === attemptPath && response.ok(), { timeout: 8_000 });
        await chooser.getByRole("button", { name: /^deploy\/cloudflare/u }).click();
        await reread;
        if (outcome === "saved") {
          await expect(installSheet(page).getByTestId("install-required-connection")).toBeVisible();
          expect(f.attempts.log.reconciles).toBeGreaterThan(reconciles);
          expect(f.attempts.latest()?.options.modulePath).toBe(chosen);
        } else {
          if (outcome === "unsaved") {
            await expect(installSheet(page).getByRole("alert")).toContainText("Something went wrong");
            await expect(chooser.getByRole("button", { name: /^deploy\/cloudflare/u })).toBeEnabled();
            expect(f.attempts.latest()?.options.modulePath).toBeUndefined();
          } else {
            const progress = installSheet(page).getByTestId("install-progress");
            await expect(progress).toHaveAttribute("data-progress", "paused");
            await expect(progress).toContainText("Something went wrong");
            expect(f.attempts.latest()?.options.modulePath).toBe(alternative);
          }
          expect(f.attempts.log.reconciles).toBe(reconciles);
        }
        expect(readbacks).toBe(2);
        expect(sent).toEqual([{ expectedGeneration: expect.any(Number), modulePath: chosen }]);
        expect(f.attempts.log.creates).toHaveLength(1);
        expect(f.attempts.latest()?.planRunId).toBeUndefined();
        expect(new URL(page.url()).searchParams.get("installPlan")).toBe(attemptId);
        expect(f.mutations.filter((entry) => /\/(approve|apply)$/u.test(entry))).toEqual([]);
      });
    }
    test("a failed attempt explains why and starts over as a new attempt", async ({ page }) => {
      const f = await detailFixture(page, base, false, false, "not_applicable", {
        failAt: { phase: "analyzing_compatibility", code: "source_sync_failed" },
      });
      await page.goto(sourceUrl);
      await page.getByRole("button", { name: "Install", exact: true }).click();
      const problem = page.getByTestId("install-attempt-problem");
      await expect(problem).toHaveAttribute("data-install-stage", "failed");
      await expect(problem).toContainText("The app could not be fetched.");
      await problem.getByRole("button", { name: "Start over", exact: true }).click();
      await expect.poll(() => f.mutations.filter((m) => m === attemptPost).length).toBe(2);
      expect(f.mutations.filter((m) => m.startsWith("DELETE /api/v1/install-plans/"))).toHaveLength(1);
      expect(f.attempts.log.creates[1]).toEqual({
        mode: "attempt",
        source: { url: "https://github.com/example/cloudflare-service.git", ref: sourceCommit },
        capsule: { name: fixtureAttemptName(1), environment: "production" },
        options: { modulePath: ".", runnerProfileId: "portable-customer" },
      });
    });
    test("failed Plan without a Run does not invent logs or a detail link", async ({ page }) => {
      const f = await detailFixture(page, base, false, false, "not_applicable", {
        failAt: { phase: "reviewable", code: "plan_run_failed", message: "private-fixture-diagnostic-must-not-render" },
      });
      let starts = 0;
      await page.route("**/api/v1/install-plans", route => {
        const request = route.request();
        if (request.method() !== "POST") return route.fallback();
        const reply = f.attempts.handle({ method: "POST", path: new URL(request.url()).pathname,
          body: request.postDataJSON(), idempotencyKey: request.headers()["idempotency-key"] });
        expect(reply?.status).toBe(201);
        starts++;
        return route.fulfill({ status: reply!.status, json: reply!.json });
      });
      await page.setViewportSize({ width: 320, height: 640 });
      await page.goto(sourceUrl);
      await page.getByRole("button", { name: "Install", exact: true }).click();
      const help = page.getByTestId("install-plan-failure-help");
      await expect(help).toBeVisible();
      await expect(page.getByTestId("install-progress")).toContainText("We couldn't work out what this app would create");
      await expect(help).toContainText("A task that never started has no logs");
      await expect(help.getByRole("link", { name: "View Run failure reason" })).toHaveCount(0);
      await expect(help.getByRole("link", { name: "Check connections" })).toHaveAttribute("href", "/connections");
      await expect(help.getByRole("link", { name: "Open execution settings" })).toHaveAttribute("href", "/account#runner-settings");
      await expect(help.getByRole("link", { name: "Open Takoserver contract" })).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(await page.locator("body").innerText()).not.toContain("private-fixture-diagnostic-must-not-render");
      expect(f.mutations).not.toContain(applyMutation);
      expect(starts).toBe(1);
    });
    test("opening a failed Plan Run keeps the same input sheet and never retries paid work", async ({ page }) => {
      const f = await detailFixture(page, base, false, false, "not_applicable", {
        failAt: { phase: "reviewable", code: "plan_run_failed", message: "private-runner-fixture" },
      });
      let starts = 0;
      await page.route("**/api/v1/install-plans", route => {
        const request = route.request();
        if (request.method() !== "POST") return route.fallback();
        const reply = f.attempts.handle({ method: "POST", path: new URL(request.url()).pathname,
          body: request.postDataJSON(), idempotencyKey: request.headers()["idempotency-key"] });
        expect(reply?.status).toBe(201);
        starts++;
        f.attempts.latest()!.planRunId = planId;
        return route.fulfill({ status: reply!.status, json: reply!.json });
      });
      await page.goto(sourceUrl);
      const sheet = await openInstallSheet(page);
      const help = sheet.getByTestId("install-plan-failure-help");
      await expect(help).toContainText("The Run details show why it failed");
      let run = help.getByRole("link", { name: "View Run failure reason" });
      await expect(run).toHaveAttribute("href", `/runs/${planId}`);
      await expect(run).toHaveAttribute("target", "_blank");
      await expect(run).toHaveAttribute("rel", /noopener noreferrer/u);
      await page.getByRole("button", { name: "User menu" }).click();
      await page.getByRole("button", { name: "日本語", exact: true }).click();
      await page.getByRole("button", { name: "ユーザーメニュー" }).click();
      run = help.getByRole("link", { name: "Run の失敗理由を見る" });
      await expect(run).toBeVisible();
      await expect(help).toContainText("処理開始前はログがない場合があります");
      for (const [width, height, textSize] of [[854, 729, "200%"], [427, 365, "100%"]] as const) {
        await page.setViewportSize({ width, height });
        await page.evaluate((size) => { document.documentElement.style.fontSize = size; }, textSize);
        await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - innerWidth))
          .toBeLessThanOrEqual(1);
        const box = await run.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(width + 1);
        if (width === 854) {
          const tabsTop = await page.locator(".mobile-tabs").evaluate((tabs) => tabs.getBoundingClientRect().top);
          expect(box!.y + box!.height).toBeLessThanOrEqual(tabsTop + 1);
        }
        await page.screenshot({ path: test.info().outputPath(`failed-plan-reason-${width}.png`) });
      }
      const before = [...f.mutations];
      const popupPromise = page.waitForEvent("popup");
      await run.click();
      const popup = await popupPromise;
      await expect(popup).toHaveURL(new RegExp(`/runs/${planId}$`, "u"));
      await popup.close();
      await expect(sheet).toBeVisible();
      expect(starts).toBe(1);
      expect(f.mutations).toEqual(before);
      expect(f.mutations).not.toContain(applyMutation);
      expect(await page.locator("body").innerText()).not.toContain("private-runner-fixture");
    });
    test("failed Takoserver Plan separates Run reason, execution settings and the contract", async ({ page }) => {
      const f = await detailFixture(page, base, false, false, "estimated", {
        runnerComputeProvider: "operator",
        failAt: { phase: "reviewable", code: "plan_run_failed" },
      });
      await routeRunnerPreferenceRead(page, route =>
        route.fulfill({ json: { installPlans: [], runnerProfileIds: ["paid"],
          operatorRunnerProfileIds: ["paid"], runnerPreference: { revision: 2, runnerProfileId: "paid" },
          runnerExecutionReviews: { paid: { status: "ready", priceReviewId: "failed-plan-price" } } } }));
      await page.route("**/api/v1/install-plans", route => {
        const request = route.request();
        if (request.method() !== "POST") return route.fallback();
        const reply = f.attempts.handle({ method: "POST", path: new URL(request.url()).pathname,
          body: request.postDataJSON(), idempotencyKey: request.headers()["idempotency-key"] });
        expect(reply?.status).toBe(201);
        f.attempts.latest()!.planRunId = planId;
        return route.fulfill({ status: reply!.status, json: reply!.json });
      });
      await page.goto(sourceUrl);
      const preparation = page.getByTestId("install-execution-consent");
      await expect(preparation.getByRole("button", { name: "Install" })).toBeEnabled();
      expect(f.attempts.log.creates).toHaveLength(0);
      await preparation.getByRole("button", { name: "Install" }).click();
      await expect(page).toHaveURL(url => url.searchParams.has("installPlan"));
      await page.getByRole("button", { name: "Install", exact: true }).click();
      const help = page.getByTestId("install-plan-failure-help");
      await expect(help).toContainText("Check your Takoserver contract");
      await expect(help.getByRole("link", { name: "View Run failure reason" }))
        .toHaveAttribute("href", `/runs/${planId}`);
      await expect(help.getByRole("link", { name: "Open Takoserver contract" }))
        .toHaveAttribute("href", "/account/billing");
      await expect(help.getByRole("link", { name: "Open execution settings" }))
        .toHaveAttribute("href", "/account#runner-settings");
      await expect(help.getByRole("link", { name: "Check connections" }))
        .toHaveAttribute("href", "/connections");
      expect(f.attempts.log.creates).toHaveLength(1);
      expect(f.mutations).not.toContain(applyMutation);
    });
    test("a reopened attempt is read only until the person continues", async ({ page }) => {
      await page.clock.install();
      const mutationDispatches = await observeInstallMutationDispatches(page);
      const f = await detailFixture(page, base, false, false, "not_applicable", { roundsPerPhase: 3 });
      await page.goto(sourceUrl);
      await page.getByRole("button", { name: "Install", exact: true }).click();
      await expect(page).toHaveURL(/[?&]installPlan=gip_/u);
      const attemptId = new URL(page.url()).searchParams.get("installPlan")!;
      // Opening a saved attempt URL must not advance the coordinator.
      await page.goto(`/new?installPlan=${attemptId}`);
      const progress = installSheet(page).getByTestId("install-progress");
      await expect(progress).toHaveAttribute("data-progress", "paused");
      await expect(progress).toContainText("Reading stopped partway.");
      const reconciles = f.attempts.log.reconciles;
      await page.clock.runFor(1_000);
      expect(await mutationDispatches()).toBe(0);
      expect(f.attempts.log.reconciles).toBe(reconciles);
      await expect(page.getByTestId("install-app-header")).toContainText("cloudflare-service");
      await progress.getByRole("button", { name: "Continue", exact: true }).click();
      await waitForPlan(page);
      expect(f.mutations.filter((m) => m === attemptPost)).toHaveLength(1);
    });
    test("the Store does not list unfinished installs; the saved install page can resume or stop", async ({ page }) => {
      const f = await detailFixture(page, base, true);
      await page.goto(sourceUrl);
      await expect(await openInstallSheet(page)).toHaveAttribute("data-install-state", "connections");
      const attemptUrl = page.url();
      const attemptId = new URL(attemptUrl).searchParams.get("installPlan")!;
      const listReads: string[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname.endsWith("/install-plans") && url.searchParams.has("open")) listReads.push(url.pathname);
      });
      await page.goto("/new");
      await expect(page.locator(".iv-catalogue-browse")).toBeVisible();
      await expect(page.getByRole("heading", { name: "Unfinished installs" })).toHaveCount(0);
      expect(listReads).toEqual([]);

      await page.goto(attemptUrl);
      const sheet = installSheet(page);
      await expect(sheet).toBeVisible();
      await sheet.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(sheet).toHaveCount(0);
      expect(f.mutations.filter((m) => m === `DELETE /api/v1/install-plans/${attemptId}`)).toHaveLength(1);
      expect(f.mutations.filter((m) => m === attemptPost)).toHaveLength(1);
    });
    test("opening a Store listing stays read-only with no localStorage ghost receipts while explicit ?installPlan= deep links reopen read-only", async ({ page }) => {
      const module = "deploy/service";
      const git = "https://github.com/example/cloudflare-service.git";
      const store = "https://store.example.test";
      const f = await detailFixture(page, base, true, false, "not_applicable", {
        modules: [{ path: module, providers: ["cloudflare/cloudflare"] }],
      });
      await page.addInitScript((value) => {
        localStorage.setItem("tcs.stores", JSON.stringify([value]));
        localStorage.setItem("takosumi.currentWorkspaceId", "ws_alpha");
      }, store);
      await page.route(`${store}/tcs/v2/listings?**`, (route) => route.fulfill({ json: { items: [{
        id: "tako/service", source: { git, path: module },
        suggestedName: "store-service", name: { en: "Store service" }, createdAt: now, updatedAt: now,
      }] } }));
      await page.route((url) => url.pathname === "/api/v1/apps" &&
        url.searchParams.get("projection") === "installed", (route) => route.fulfill({
        json: { projection: "installed", installedApps: [], complete: true },
      }));
      const detail = `${store}/tcs/v2/listings/tako/service`;
      await page.route(`${detail}/reviews**`, (route) => route.fulfill({ json: { items: [] } }));
      await page.route(detail, (route) => route.fulfill({ json: {
        id: "tako/service", source: { git, path: module }, name: { en: "Store service" }, createdAt: now, updatedAt: now,
      } }));

      const href = `/new?${new URLSearchParams({
        tcsBase: store, tcsListing: "tako/service", git, path: module, ref: sourceCommit,
      })}`;
      await page.goto("/new");
      await page.getByRole("button", { name: "Store service", exact: true }).click();
      await expect(page.getByRole("button", { name: "Install", exact: true })).toBeEnabled();
      expect(new URL(page.url()).searchParams.has("installPlan")).toBe(false);
      expect(f.mutations).toEqual([]);

      await page.goto(href);
      await expect(await openInstallSheet(page)).toHaveAttribute("data-install-state", "connections");
      const attemptUrl = page.url();
      const attemptId = new URL(attemptUrl).searchParams.get("installPlan");
      expect(attemptId).toBeTruthy();
      const mutations = [...f.mutations];
      expect(await page.evaluate(() =>
        Object.keys(localStorage).filter((key) => key.startsWith("takosumi.store-install")))).toEqual([]);

      await page.goto("/new");
      await expect(page.getByRole("button", { name: "Store service", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Install Store service", exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Check status: Store service", exact: true })).toHaveCount(0);

      await page.goto(href);
      await expect(page.getByRole("button", { name: "Install", exact: true })).toBeEnabled();
      expect(new URL(page.url()).searchParams.has("installPlan")).toBe(false);
      expect(f.mutations).toEqual(mutations);

      // Explicit ?installPlan= deep links still reopen honestly (GET-only).
      await page.goto(attemptUrl);
      await expect(installSheet(page)).toHaveAttribute("data-install-state", "connections");
      expect(new URL(page.url()).searchParams.get("installPlan")).toBe(attemptId);
      expect(f.mutations).toEqual(mutations);
      expect(f.mutations.filter((entry) => entry === attemptPost)).toHaveLength(1);
      expect(f.mutations.some((entry) => entry.endsWith("/apply"))).toBe(false);
    });
    test("an expired attempt says so and starts over", async ({ page }) => {
      const f = await detailFixture(page, base, false, false, "estimated");
      await page.goto(sourceUrl);
      await openInstallSheet(page);
      const attemptId = new URL(page.url()).searchParams.get("installPlan")!;
      f.attempts.invalidate(attemptId);
      await page.reload();
      const problem = page.getByTestId("install-attempt-problem");
      await expect(problem).toHaveAttribute("data-install-stage", "invalidated");
      await expect(problem).toContainText("This install expired");
      await problem.getByRole("button", { name: "Start over", exact: true }).click();
      await expect(installSheet(page)).toBeVisible();
      expect(f.mutations.filter((m) => m === attemptPost)).toHaveLength(2);
    });
    test("starting over after reloading recovers the replacement accepted before the response was lost", async ({ page }) => {
      const f = await detailFixture(page, base);
      await page.goto(sourceUrl);
      await openInstallSheet(page);
      const originalUrl = new URL(page.url());
      const originalId = originalUrl.searchParams.get("installPlan")!;
      f.attempts.invalidate(originalId);
      await page.reload();
      const problem = page.getByTestId("install-attempt-problem");
      await expect(problem).toHaveAttribute("data-install-stage", "invalidated");

      const starts: { key: string | undefined; body: string | null; id: string }[] = [];
      await page.route("**/api/v1/install-plans", async (route) => {
        const request = route.request();
        if (request.method() !== "POST") return route.fallback();
        const key = request.headers()["idempotency-key"];
        const body = request.postData();
        const saved = f.attempts.handle({ method: "POST", path: "/api/v1/install-plans", idempotencyKey: key, body: request.postDataJSON() })!;
        expect(saved.status).toBe(starts.length === 0 ? 201 : 200);
        starts.push({ key, body, id: f.attempts.latest()!.id });
        if (starts.length === 1) return route.fulfill({ status: 503, json: { error: "unavailable" } });
        return route.fulfill({ status: saved.status, json: saved.json });
      });

      const retry = problem.getByRole("button", { name: "Start over", exact: true });
      await retry.click();
      await expect(problem).toContainText("Something went wrong");
      expect(starts).toHaveLength(1);
      expect(starts[0]!.key).toBeTruthy();
      expect(starts[0]!.id).not.toBe(originalId);
      await page.reload();
      await expect(problem).toHaveAttribute("data-install-stage", "discarded");
      await expect(retry).toBeEnabled();
      expect(starts).toHaveLength(1);
      await retry.click();
      await expect(installSheet(page)).toBeVisible();
      await expect(page).toHaveURL((url) => url.searchParams.get("installPlan") === starts[0]!.id);
      expect(starts).toEqual([starts[0], starts[0]]);
      expect(f.attempts.log.discards.filter(({ id }) => id === originalId)).toHaveLength(1);
      expect(f.mutations.some((mutation) => /\/(approve|apply)$/u.test(mutation))).toBe(false);
      expect(await page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith("takosumi.install-start:")))).toEqual([]);
      await page.goto(originalUrl.href);
      await expect(problem.getByRole("button", { name: "Install again", exact: true })).toBeEnabled();
      expect(starts).toHaveLength(2);
    });
    test("a saved review never substitutes another Plan for its saved operation", async ({ page }) => {
      const otherPlanId = "run_other_explicit_review";
      const otherApplyId = "run_other_explicit_apply";
      const f = await detailFixture(page, base, false, false, "estimated", {
        planRunIdFor: (sequence) => sequence === 1 ? planId : otherPlanId,
      });
      const errors: string[] = []; page.on("pageerror", (error) => errors.push(error.message));
      let mode: "other_plan" | "other_apply" | "saved" | "accepted" = "other_plan";
      let reads = 0;
      let applyPosts = 0;
      let releaseRead: (() => void) | undefined;
      let pendingRead: Promise<void> | undefined;
      const actual = (id: string, type: "plan" | "apply", parent?: string) => ({
        id, workspaceId: "ws_alpha", capsuleId: capId, type, status: type === "apply" ? "running" : "succeeded",
        ...(parent ? { planRunId: parent } : {}),
        summary: { add: 1, change: 0, destroy: 0 }, policyStatus: "pass", createdBy: "portable-e2e", createdAt: now,
        planResources: [{ address: "fixture.other_operation", type: "cloudflare_workers_script", actions: ["create"] }],
      });
      await page.route(`**/api/v1/capsules/${capId}/app`, async (route) => {
        await pendingRead;
        if (mode === "saved") return route.fallback();
        const id = mode === "other_plan" ? otherPlanId : mode === "other_apply" ? otherApplyId : applyId;
        const type = mode === "other_plan" ? "plan" : "apply";
        const latest = { id, type, status: type === "plan" ? "succeeded" : "running", createdAt: now };
        return route.fulfill({ json: { app: { ...f.appView(), latestRun: latest,
          progress: { revisionPreparing: false, ...(type === "plan"
            ? { review: { runId: id, runType: "plan" } } : { run: latest }) },
        } } });
      });
      await page.route("**/api/v1/runs/*", (route) => {
        const id = new URL(route.request().url()).pathname.split("/").at(-1);
        if (id === otherPlanId) { reads += 1; return route.fulfill({ json: { run: actual(id, "plan") } }); }
        if (id === otherApplyId || id === applyId) return route.fulfill({ json: { run: actual(id, "apply", id === applyId ? planId : otherPlanId) } });
        return route.fallback();
      });
      await page.route(`**/api/v1/runs/${planId}/apply`, (route) => {
        applyPosts += 1;
        mode = "accepted"; // One accepted effect; its response alone is lost.
        return route.fulfill({ status: 503, json: { error: "fixture_lost_answer" } });
      });
      await page.goto(sourceUrl);
      await openInstallSheet(page);
      await waitForPlan(page);
      // Reload into the saved review URL so reopened-review verification runs.
      await page.reload();
      await expect.poll(() => reads).toBeGreaterThan(0);
      // A normal different Plan has no durable link to this saved attempt.
      await expect(page.getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(0);
      const issue = page.getByTestId("install-review-unverified");
      await expect(issue).toBeVisible();
      await expect(issue.getByRole("link", { name: "Technical details", exact: true })).toHaveAttribute("href", `/runs/${otherPlanId}`);
      await expandDetails(page, "install-customization");
      await expect(installSheet(page).getByTestId("install-app-name")).toBeDisabled();
      const mutations = [...f.mutations];
      mode = "other_apply";
      await issue.getByRole("button", { name: "Retry", exact: true }).click();
      await expect(issue.getByRole("link", { name: "Technical details", exact: true })).toHaveAttribute("href", `/runs/${otherApplyId}`);
      await expect(page.getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
      expect(f.mutations).toEqual(mutations);
      expect(applyPosts).toBe(0);
      // A verified fresh saved Plan stays editable; the hold is temporary.
      mode = "saved";
      await issue.getByRole("button", { name: "Retry", exact: true }).click();
      const review = await waitForPlan(page);
      await expect(installSheet(page).getByTestId("install-app-name")).toBeEnabled();
      await review.getByRole("button", { name: "Install", exact: true }).click();
      await expect(page.getByTestId("install-live-status").getByRole("alert")).toContainText("We couldn't confirm the result.");
      expect(applyPosts).toBe(1);
      // A reload first holds the outer sheet too, then follows the exact accepted Apply.
      pendingRead = new Promise<void>((resolve) => { releaseRead = resolve; });
      await page.reload();
      await expect(page.getByTestId("install-review")).toHaveCount(1);
      const reading = page.getByTestId("install-review-reading");
      await expect(reading).toBeVisible();
      expect((await documentPosition(reading)).y).toBeLessThan((await documentPosition(page.getByTestId("install-details"))).y);
      await expandDetails(page, "install-customization");
      await expect(installSheet(page).getByTestId("install-app-name")).toBeDisabled();
      await expect(installSheet(page).getByTestId("install-review-edit")).toBeDisabled();
      await expect(page.getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
      releaseRead!(); pendingRead = undefined;
      await expect(page.getByTestId("install-apply-progress")).toContainText("Installing…");
      await expect(page.getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
      expect(applyPosts).toBe(1);
      expect(f.mutations).toEqual(mutations);
      // A new explicit attempt's own canonical P2 is valid, even though P1 could not adopt it.
      mode = "other_plan";
      await page.goto(sourceUrl);
      await page.getByTestId("install-separate-toggle").click();
      await page.getByRole("button", { name: "Install another", exact: true }).click();
      await expect(installSheet(page)).toBeVisible();
      await expect((await waitForPlan(page)).getByRole("button", { name: "Install", exact: true })).toBeEnabled();
      expect(f.mutations.filter((m) => m === attemptPost)).toHaveLength(2);
      expect(f.mutations.some((m) => m.startsWith("DELETE "))).toBe(false);
      expect(applyPosts).toBe(1);
      // A definitive rejection retains the existing explicit Cancel action.
      await page.route(`**/api/v1/runs/${otherPlanId}/apply`, (route) => route.fulfill({ status: 403, json: { error: "forbidden" } }));
      await planReview(page).getByRole("button", { name: "Install", exact: true }).click();
      const stop = planReview(page).getByRole("button", { name: "Cancel", exact: true });
      await expect(stop).toBeEnabled();
      await stop.click();
      await expect.poll(() => f.mutations.filter((m) => m.startsWith("DELETE ")).length).toBe(1);
      expect(errors).toEqual([]);
    });
    for (const destination of ["another install", "another saved attempt", "current attempt"] as const) {
      test(`a saved attempt read handles 401 when opening ${destination}`, async ({ page }) => {
        const fixture = await detailFixture(page, base);
        const makeAttempt = (key: string) => {
          expect(fixture.attempts.handle({
            method: "POST", path: "/api/v1/install-plans", idempotencyKey: key,
            body: {
              mode: "attempt",
              source: { url: "https://github.com/example/cloudflare-service.git", ref: sourceCommit, path: "." },
              options: { modulePath: "." },
            },
          })?.status).toBe(201);
          return fixture.attempts.latest()!.id;
        };
        const old = makeAttempt("saved-401-old-fixture");
        const current = `${sourceUrl}&installPlan=${old}`;
        const other = destination === "another saved attempt"
          ? `${sourceUrl}&installPlan=${makeAttempt("saved-401-next-fixture")}`
          : sourceUrl.replaceAll("cloudflare-service", "other-service");
        const path = `/api/v1/install-plans/${old}`;
        await page.addInitScript((heldPath) => {
          const original = window.fetch.bind(window);
          window.fetch = async (...args) => {
            const input = args[0];
            const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
            if (url.pathname !== heldPath) return original(...args);
            try {
              return await original(...args);
            } finally {
              requestAnimationFrame(() => requestAnimationFrame(() => {
                document.documentElement.dataset.savedAttemptReadSettled = "true";
              }));
            }
          };
        }, path);
        const read = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        await page.route(`**${path}`, async (route) => {
          read.resolve();
          await release.promise;
          await route.fulfill({ status: 401, json: { error: "invalid_token" } });
        });
        try {
          await page.goto(current, { waitUntil: "domcontentloaded" });
          const status = page.getByTestId("install-starting-progress").getByRole("status");
          await expect(status).toBeVisible();
          await expect(status).toHaveText("Checking the saved app state");
          await expect(page.getByTestId("install-start")).toHaveCount(0);
          await read.promise;
          if (destination !== "current attempt") {
            await page.evaluate((url) => {
              history.pushState(history.state, "", url);
              window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
            }, other);
            await expect(page).toHaveURL((url) => url.pathname + url.search === other);
          }
          if (destination === "current attempt") {
            release.resolve();
            await expect(page).toHaveURL((url) =>
              url.pathname === "/sign-in" && url.searchParams.get("return") === current);
          } else {
            const outcome = Promise.race([
              page.waitForFunction(() => document.documentElement.dataset.savedAttemptReadSettled === "true").then(() => "settled"),
              page.waitForRequest((request) =>
                request.isNavigationRequest() && new URL(request.url()).pathname === "/sign-in").then(() => "redirected"),
            ]);
            release.resolve();
            expect(await outcome).toBe("settled");
            await expect(page).toHaveURL((url) => url.pathname + url.search === other);
          }
          expect(fixture.mutations).toEqual([]);
        } finally {
          release.resolve();
        }
      });
    }
    for (const read of ["app", "candidate", "run", "cost", "logs"] as const) {
      for (const retired of [true, false]) {
        test(`an install review's ${retired ? "retired" : "current"} ${read} read handles 401 in its own view`, async ({ page }) => {
          const fixture = await detailFixture(page, base, false, false, "estimated");
          const appPath = `/api/v1/capsules/${capId}/app`;
          const candidateId = "run_recovering_install";
          const candidatePath = `/api/v1/runs/${candidateId}`;
          const runPath = `/api/v1/runs/${planId}`;
          const failedPath = { app: appPath, candidate: candidatePath, run: runPath,
            cost: `${runPath}/cost`, logs: `${runPath}/logs` }[read];
          await page.addInitScript((path) => {
            const fetch = window.fetch.bind(window);
            window.fetch = async (...args) => {
              const response = await fetch(...args);
              if (response.status === 401 && new URL(response.url).pathname === path) {
                requestAnimationFrame(() => requestAnimationFrame(() => {
                  document.documentElement.dataset.installReviewReadSettled = "true";
                }));
              }
              return response;
            };
          }, failedPath);
          let release!: () => void;
          const held = new Promise<void>((resolve) => { release = resolve; });
          let deniedReads = 0;
          if (read === "candidate") {
            await page.route(`**${appPath}`, (route) => route.fulfill({
              json: { app: { ...fixture.appView(), progress: {
                revisionPreparing: false,
                run: { id: candidateId, type: "apply", status: "running", createdAt: now },
              } } },
            }));
          }
          await page.route(`**${failedPath}`, async (route) => {
            deniedReads += 1;
            await held;
            return route.fulfill({ status: 401, json: { error: "invalid_token" } });
          });
          try {
            await page.goto(sourceUrl);
            await openInstallSheet(page);
            if (read === "app" || read === "candidate") {
              // Fresh sessions skip the redundant GET /capsules/:id/app flash;
              // reloading the saved review URL exercises reopened-review reads.
              await waitForPlan(page);
              await page.reload();
            }
            if (read === "logs") {
              await waitForPlan(page);
              await expandDetails(page, "install-details");
              await page.getByText("Progress and logs", { exact: true }).click();
            }
            await expect.poll(() => deniedReads).toBe(1);
            const current = new URL(page.url());
            const next = sourceUrl.replaceAll("cloudflare-service", "other-service");
            if (retired) {
              await page.evaluate((url) => {
                history.pushState(history.state, "", url);
                window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
              }, next);
              await expect(page.getByTestId("install-app-header")).toContainText("other-service");
              await expect(page.getByTestId("install-review")).toHaveCount(0);
            }
            const settled = Promise.race([
              page.waitForRequest((request) => request.isNavigationRequest() && new URL(request.url()).pathname === "/sign-in").then(() => "redirected"),
              page.waitForFunction(() => document.documentElement.dataset.installReviewReadSettled === "true").then(() => "stayed"),
            ]);
            release();
            expect(await settled).toBe(retired ? "stayed" : "redirected");
            if (retired) {
              await expect(page).toHaveURL(new URL(next, current.origin).href);
              await expect(page.getByTestId("install-app-header")).toContainText("other-service");
            } else {
              await expect(page).toHaveURL((url) => url.pathname === "/sign-in" &&
                url.searchParams.get("return") === current.pathname + current.search + current.hash);
            }
            expect(deniedReads).toBe(1);
            expect(fixture.mutations).not.toContain(applyMutation);
          } finally {
            release();
          }
        });
      }
    }
    test("review blocks Install while the app's current state cannot be read and retries the read", async ({ page }) => {
      const f = await detailFixture(page, base, false, false, "estimated");
      let unavailable = true;
      await page.route(`**/api/v1/capsules/${capId}/app`, (route) => unavailable
        ? route.fulfill({ status: 503, json: { error: "fixture_unavailable" } })
        : route.fallback());
      await page.goto(sourceUrl);
      await openInstallSheet(page);
      await waitForPlan(page);
      await page.reload();
      const issue = page.getByTestId("install-review-read-error");
      await expect(issue).toBeVisible();
      await expect(page.getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
      expect(f.mutations).not.toContain(applyMutation);
      const mutations = [...f.mutations];
      unavailable = false;
      await issue.getByRole("button", { name: "Retry", exact: true }).click();
      const review = await waitForPlan(page);
      await expect(review.getByRole("button", { name: "Install", exact: true })).toBeEnabled();
      await expect(issue).toHaveCount(0);
      expect(f.mutations).toEqual(mutations);
    });
    for (const status of ["waiting_approval", "succeeded"] as const) {
      test(`the app opens its saved recovery plan with a replacement warning and no extra paid action (${status})`, async ({ page }) => {
        const f = await detailFixture(page, base);
        f.fail(true);
        const recoveryId = "plan_restore_existing";
        const actions: string[] = [];
        let cancelled = false;
        const waiting = status === "waiting_approval";
        const types = ["edge_kv_namespace", "edge_object_bucket", "edge_queue", "edge_queue", "edge_sqlite_database"];
        const pending = types.map((type, index) => ({ type, address: `${type}.saved_${index}`, actions: ["delete", "create"] }));
        const plan = {
          id: recoveryId, type: "plan", capsuleId: capId, workspaceId: "ws_alpha", baseStateGeneration: 1,
          status, policyStatus: "pass", requiresApproval: true, sourceSnapshotId: "snap_inline",
          origin: { kind: "rollback", stateVersionId: "sv_inline" }, summary: { add: waiting ? 6 : 2, change: 0, destroy: waiting ? 5 : 1 },
          policyReasons: waiting ? [...new Set(types)].map((resourceType) => ({
            code: "approval_required_change", layer: "action", resourceType,
          })) : undefined,
          planResources: waiting ? [...pending, { type: "site", address: "site.app", actions: ["create"] }] : [
            { type: "storage_data", address: "storage_data.saved", actions: ["delete", "create"] },
            { type: "site", address: "site.app", actions: ["create"] },
          ],
          applyExpected: { planId: recoveryId, capsuleId: capId, currentStateVersionId: "sv_inline",
            runnerId: "default", sourceDigest: "source", variablesDigest: "vars", policyDecisionDigest: "policy",
            planDigest: "plan", planArtifactDigest: "artifact" },
          createdAt: now, createdBy: "portable-e2e",
        };
        await page.route("**/api/v1/**", async route => {
          const req = route.request(), path = new URL(req.url()).pathname;
          if (req.method() !== "GET") actions.push(path);
          if (req.method() === "POST" && path === `/api/v1/runs/${recoveryId}/cancel`) {
            cancelled = true;
            return route.abort("failed"); // Success on the server, reply lost.
          }
          if (cancelled && path === "/api/v1/runs/" + recoveryId) {
            return route.fulfill({ json: { run: { ...plan, status: "cancelled", finishedAt: now } } });
          }
          if (cancelled && path === `/api/v1/capsules/${capId}/app`) {
            return route.fulfill({ json: { app: { ...f.appView(), applied: true, viewerRole: "owner",
              state: "needs_attention", latestRun: { id: recoveryId, type: "plan", status: "cancelled", createdAt: now },
              progress: { revisionPreparing: false } } } });
          }
          if (path === `/api/v1/capsules/${capId}/app`) return route.fulfill({ json: { app: {
            ...f.appView(), applied: true, viewerRole: "owner", state: "needs_attention", primaryAction: "review",
            latestRun: { id: recoveryId, type: "plan", status, requiresApproval: true, createdAt: now },
            problems: [], progress: { revisionPreparing: false, review: { runId: recoveryId, runType: "plan" } },
          } } });
          if (path === "/api/v1/runs/" + recoveryId) return route.fulfill({ json: { run: plan } });
          if (path === `/api/v1/capsules/${capId}/runs`) return route.fulfill({ json: { runs: [plan] } });
          return route.fallback();
        });
        await page.setViewportSize({ width: 375, height: 812 });
        await page.goto(`/apps/${capId}#attention`);
        const review = page.getByTestId("app-review");
        await expect(review).toContainText(`Items to replace (${waiting ? 5 : 1})`, { timeout: 15_000 });
        await expect(review.getByTestId("replacement-targets")).toContainText(waiting ? "Database" : "Storage Data");
        await expect(review.getByTestId("replacement-targets")).not.toContainText("Site");
        await expect(review.getByTestId("install-resource-details")).not.toHaveAttribute("open", "");
        await expect(review).not.toContainText("Version to restore");
        await expect(review).toContainText("lose saved data");
        if (waiting) {
          await expect(review.getByRole("button", { name: "Approve this change", exact: true })).toBeVisible();
          await expect(review.getByTestId("replacement-targets").getByRole("listitem")).toHaveCount(5);
          await expect(review.getByRole("checkbox")).toHaveCount(0);
          await expect(review.getByTestId("policy-reasons")).toBeHidden();
          await expect(review.getByTestId("install-resource-details").getByTestId("policy-reasons")).toHaveCount(1);
          expect(await review.innerText()).not.toContain("edge_kv_namespace");
          await expandDetails(page, "install-resource-details");
          await expect(review.getByTestId("install-plan-resources")).toBeVisible();
          await expect(review.getByTestId("policy-reasons")).toBeVisible();
          await review.getByTestId("install-resource-details").locator(":scope > summary").click();
        } else {
          await expect(review.getByRole("button", { name: "Apply changes", exact: true })).toBeDisabled();
        }
        await expect(page.getByRole("button", { name: /^(Try again|Resume|Retry installation)$/u })).toHaveCount(0);
        await expectNoHorizontalOverflow(page, "saved install with replacements");
        await page.screenshot({ path: test.info().outputPath("saved-recovery-375.png"), fullPage: true });
        await page.reload();
        await expect(review).toContainText(`Items to replace (${waiting ? 5 : 1})`, { timeout: 15_000 });
        if (waiting) {
          await page.getByRole("button", { name: "User menu", exact: true }).click();
          await page.getByRole("button", { name: "日本語", exact: true }).click();
          await page.getByRole("button", { name: "ユーザーメニュー", exact: true }).click();
          await expect(review).toContainText("保存したデータが失われる可能性があります");
          await review.getByTestId("replacement-targets").scrollIntoViewIfNeeded();
          await expectNoHorizontalOverflow(page, "unapproved recovery in Japanese");
          const cancel = review.getByRole("button", { name: "この変更を取り消す", exact: true });
          await cancel.scrollIntoViewIfNeeded();
          await page.screenshot({ path: test.info().outputPath("unapproved-recovery-ja.png") });
          expect(actions).toEqual([]);
          await cancel.click();
          await expect(review).toHaveCount(0);
          expect(actions).toEqual([`/api/v1/runs/${recoveryId}/cancel`]);
        } else {
          await expect(review.getByRole("button", { name: "Cancel these changes" })).toHaveCount(0);
          expect(actions).toEqual([]);
        }
      });
    }
    for (const [provider, entry, missingSource] of [
      ["operator", "install", false], ["customer", "install", false],
      ["operator", "app", false], ["operator", "history", false],
      ["operator", "app", true], ["operator", "install", true], ["operator", "history", true],
      ["operator", "stale-app", true],
    ] as const) {
    test(missingSource
      ? `partial install blocks a generic paid retry without a snapshot on ${entry}`
      : `partial install shows ${provider} terms inline on ${entry} and requests only the remaining review`, async ({ page }) => {
      const f = await detailFixture(page, base);
      const path = "/api/v1/state-versions/sv_inline/rollback-plan-if-current";
      const id = `aer_1766800000000_${"a".repeat(32)}_${"b".repeat(64)}`;
      const quotes: string[] = [];
      const approvals: string[] = [];
      const paid = provider === "operator";
      await page.setViewportSize({ width: paid ? 375 : 1280, height: 860 });
      await page.goto(sourceUrl); await openInstallSheet(page);
      await expect.poll(() => f.mutations.filter((m) => m === applyMutation).length).toBe(1);
      await page.route(`**/api/v1/capsules/${capId}`, (route) => route.fulfill({ json: {
        capsule: entry === "stale-app"
          ? { ...f.capsule(), currentStateGeneration: 0, currentStateVersionId: undefined }
          : f.capsule(),
        graceDays: 7, operatorApprovalRequired: paid, customerApprovalRequired: !paid,
        installConfigReAdoption: { authorityGuard: `sha256:${"c".repeat(64)}` },
      } }));
      await page.route(`**/api/v1/runs/${applyId}`, (route) => route.fulfill({ json: { run: {
        id: applyId, planRunId: planId, capsuleId: capId, workspaceId: "ws_alpha", type: "apply",
        status: "failed", sourceSnapshotId: missingSource ? undefined : "snap_inline", compatibilityReportId,
        createdAt: now, createdBy: "portable-e2e", errorCode: "runner_apply_failed",
        executionEvidence: {
          format: "takosumi.run-execution-evidence/v1", action: "apply", outcome: "provider_failed_state_persisted",
          runId: applyId, planRunId: planId, receipt: { operationId: applyId, version: 1, fence: 1 },
          commit: { stateVersionId: "sv_inline" },
        },
      } } }));
      await page.route(`**${path}-review`, async route => {
        const req = route.request();
        expect(req.method()).toBe("POST");
        expect(req.postData()).toBeNull();
        expect(req.headers()["x-takosumi-execution-approval"]).toBeUndefined();
        quotes.push(req.headers()["idempotency-key"]!);
        return route.fulfill({ json: { executionReview: {
          reviewId: id, action: "rollback", capsuleId: capId, runnerProfileId: "selected",
          computeProvider: provider, destinationLabel: paid ? "Takoserver" : "Connected Cloud",
        } } });
      });
      const rejectedId = "plan_" + "8".repeat(64);
      const tail = entry === "app" && !missingSource;
      if (tail) await page.route(`**/api/v1/capsules/${capId}/app`, route => route.fulfill({ json: {
        app: { ...f.appView(), viewerRole: "owner", latestRun: {
          id: rejectedId, type: "plan", status: "failed", errorCode: "runner_rejected",
          createdAt: now, finishedAt: now,
        } },
      } }));
      const expectedKey = `install-retry:${applyId}` + (tail ? ":after:" + rejectedId : "");
      const showReason = Promise.withResolvers<void>();
      if (tail) await page.route(`**/api/v1/runs/${applyId}/logs*`, async route => {
        await showReason.promise;
        return route.fulfill({ json: { diagnostics: [], auditEvents: [] } });
      });
      const pendingReview = Promise.withResolvers<void>();
      await page.route(`**${path}`, async route => {
        const req = route.request();
        expect(req.headers()["idempotency-key"]).toBe(expectedKey);
        expect(req.postData()).toBeNull();
        approvals.push(req.headers()["x-takosumi-execution-approval"]!);
        if (entry === "app") await pendingReview.promise;
        return route.fallback();
      });
      if (entry === "app") await page.route("**/api/v1/runs/run_retry_fixture_1", async route => {
        await route.fulfill({ json: { run: {
          id: "run_retry_fixture_1", workspaceId: "ws_alpha", capsuleId: capId, type: "plan",
          baseStateGeneration: 1, status: "failed", operation: "update", errorCode: "runner_rejected",
          origin: { kind: "rollback", stateVersionId: "sv_inline" }, createdBy: "portable-e2e", createdAt: now,
        } } });
      });
      f.fail(true);
      f.failRetry(true);
      if (entry === "stale-app") {
        await page.route(`**/api/v1/runs/${planId}`, route => route.fulfill({ status: 503, json: { error: "unavailable" } }));
      }
      if (entry === "app" || entry === "stale-app") await page.goto(`/apps/${capId}#attention`);
      if (entry === "history") await page.goto(`/runs/${applyId}`);
      if (missingSource) {
        const notice = page.getByTestId("retry-terms-unavailable");
        await expect(notice).toBeVisible({ timeout: 15_000 });
        await expect(page.getByRole("button", { name: /^(Retry installation|Review changes again|Try again)$/u })).toHaveCount(0);
        const before = [...f.mutations];
        await notice.getByRole("button").click();
        await expect(notice).toBeVisible();
        expect(approvals).toEqual([]);
        expect(quotes).toEqual([]);
        expect(f.mutations).toEqual(before);
        return;
      }
      const card = page.getByTestId("initial-retry-offer");
      await expect(card).toContainText("Your progress was saved", { timeout: 15_000 });
      const partialFailure = page.getByTestId("app-problems").locator('[data-problem="run_failed"]');
      if (entry === "app") {
        await expect(partialFailure).toContainText("The first install stopped partway through");
        await expect(partialFailure).toHaveClass(/ap-problem-warn/u);
        await expect(partialFailure).not.toContainText("Some resources may already exist");
        await expect(partialFailure).not.toContainText("still running");
      }
      await expect(card).toContainText(`Execution destination: ${paid ? "Takoserver" : "Connected Cloud"}`);
      await expectNoPrice(card);
      const button = card.getByRole("button", { name: "Resume", exact: true });
      await expect(button).toBeVisible();
      if (tail) {
        // The failure reason arrives after the button. It must not rebuild the
        // button, which would request the terms again.
        const shown = await button.elementHandle();
        const answered = page.waitForResponse(`**/api/v1/runs/${applyId}/logs*`);
        showReason.resolve();
        await (await answered).finished();
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve))));
        expect(await shown!.evaluate(el => el.isConnected)).toBe(true);
      }
      expect(await card.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      expect(quotes).toEqual([expectedKey]);
      expect(approvals).toEqual([]);
      const before = [...f.mutations];
      await button.click();
      if (entry === "install") {
        await expect(page.getByTestId("install-live-status").getByRole("link", { name: "Technical details", exact: true }))
          .toHaveAttribute("href", "/runs/run_retry_fixture_1");
      } else {
        await expect.poll(() => approvals.length).toBe(1);
        await expect(page.getByRole("dialog")).toHaveCount(0);
        if (entry === "app") {
          const status = page.locator('[data-progress="remaining-review"]');
          try {
            await expect(status).toBeVisible();
            await expect(partialFailure).toHaveCount(0);
          } finally {
            pendingReview.resolve();
          }
          const review = page.getByTestId("app-review");
          await expect(review).toHaveAttribute("data-review-purpose", "apply");
          await expect(status).toHaveCount(0);
          await expect(review).toContainText("Couldn't check the remaining changes");
          await expect(review).not.toContainText("This app is still running");
          await expect(page.getByRole("button", { name: "Try again with current settings" })).toHaveCount(0);
          await expect(partialFailure).toHaveCount(0);
          await expect(review.getByRole("link", { name: "Technical details", exact: true }))
            .toHaveAttribute("href", "/runs/run_retry_fixture_1");
        }
        if (entry === "history") await expect(page).toHaveURL(/\/runs\/run_retry_fixture_1/u);
      }
      expect(approvals).toEqual([`confirm:${id}`]);
      expect(f.mutations).toEqual([...before, "POST " + path]);
    });
    }
    for (const entry of ["install", "app", "history"] as const) {
    test(`a first install whose version cannot run leads to another version on ${entry}`, async ({ page }) => {
      const f = await detailFixture(page, base);
      const code = entry === "history" ? "worker_missing_queue_handler" : "invalid_bundle";
      const reason = entry === "history" ? "This version of the app does not work at this destination."
        : "The code of this version could not start.";
      await page.setViewportSize({ width: 375, height: 812 });
      await page.goto(sourceUrl); await openInstallSheet(page);
      await expect.poll(() => f.mutations.filter((m) => m === applyMutation).length).toBe(1);
      await page.route(`**/api/v1/capsules/${capId}`, (route) => route.fulfill({ json: {
        capsule: f.capsule(), graceDays: 7, operatorApprovalRequired: false, customerApprovalRequired: true,
        installConfigReAdoption: { authorityGuard: `sha256:${"c".repeat(64)}` },
      } }));
      await page.route(`**/api/v1/runs/${applyId}`, (route) => route.fulfill({ json: { run: {
        id: applyId, planRunId: planId, capsuleId: capId, workspaceId: "ws_alpha", type: "apply",
        status: "failed", sourceSnapshotId: "snap_inline", compatibilityReportId,
        createdAt: now, createdBy: "portable-e2e", errorCode: "apply_failed",
        executionEvidence: {
          format: "takosumi.run-execution-evidence/v1", action: "apply", outcome: "provider_failed_state_persisted",
          runId: applyId, planRunId: planId, receipt: { operationId: applyId, version: 1, fence: 1 },
          commit: { stateVersionId: "sv_inline" },
        },
      } } }));
      await page.route(`**/api/v1/runs/${applyId}/logs*`, route => route.fulfill({ json: { auditEvents: [], diagnostics: [{
        severity: "error", code: "apply_failed", message: "OpenTofu provider execution failed after dispatch",
        detail: `Operation "op_0123456789abcdef" failed (code\n${code}, effect none): Execution failed`,
      }] } }));
      await page.route("**/api/v1/state-versions/sv_inline/rollback-plan-if-current-review", route =>
        route.fulfill({ json: { executionReview: {
          reviewId: `aer_1766800000000_${"a".repeat(32)}_${"b".repeat(64)}`, action: "rollback", capsuleId: capId,
          runnerProfileId: "selected", computeProvider: "customer", destinationLabel: "Connected Cloud",
        } } }));
      f.fail(true);
      if (entry === "app") await page.goto(`/apps/${capId}#attention`);
      if (entry === "history") await page.goto(`/runs/${applyId}`);
      const scope = entry === "app" ? page.getByTestId("app-problems").locator('[data-problem="run_failed"]') : page.locator("main");
      await expect(scope.getByText(reason, { exact: false }).first()).toBeVisible({ timeout: 15_000 });
      // The same attempt stays possible, but it no longer leads.
      await expect(scope.getByRole("button", { name: "Resume", exact: true })).toHaveClass(/tg-btn-secondary/u);
      const choose = scope.getByRole(entry === "app" ? "button" : "link", { name: "Choose another version", exact: true });
      await expect(choose).toHaveClass(/tg-btn-primary/u);
      await expect(scope.locator(".tg-btn-primary")).toHaveCount(1);
      await expect(scope).not.toContainText(code);
      await expectNoHorizontalOverflow(page, `version that cannot run on ${entry}`);
      // Clipped actions do not widen the page, so check that each one is on the screen.
      expect(await scope.locator("a.tg-btn, button.tg-btn").evaluateAll((items) =>
        items.filter((item) => item.getClientRects().length > 0 && item.getBoundingClientRect().right > innerWidth)
          .map((item) => item.textContent))).toEqual([]);
      await page.screenshot({ path: test.info().outputPath(`version-cannot-run-${entry}.png`) });
      const before = [...f.mutations];
      await choose.click();
      await expect(page).toHaveURL((url) => url.pathname === `/apps/${capId}` && url.hash === "#version");
      await expect(page.getByTestId("app-version")).toBeVisible({ timeout: 15_000 });
      expect(f.mutations).toEqual(before);
    });
    }
    test("a first install that saved nothing leads to the app when its version cannot run", async ({ page }) => {
      const f = await detailFixture(page, base);
      await page.goto(sourceUrl); await openInstallSheet(page);
      await expect.poll(() => f.mutations.filter((m) => m === applyMutation).length).toBe(1);
      await page.route(`**/api/v1/runs/${applyId}/logs*`, route => route.fulfill({ json: { auditEvents: [], diagnostics: [{
        severity: "error", code: "apply_failed",
        message: 'Operation "op_0123456789abcdef" failed (code invalid_bundle, effect none): Execution failed',
      }] } }));
      f.fail();
      const main = page.locator("main");
      await expect(main.getByText("The code of this version could not start.", { exact: false }).first()).toBeVisible({ timeout: 15_000 });
      // No version of this app is saved yet, so there is none to choose from.
      await expect(main.getByRole("link", { name: "Choose another version", exact: true })).toHaveCount(0);
      await expect(main.getByRole("link", { name: "Manage app", exact: true })).toHaveClass(/tg-btn-primary/u);
      await expect(main.locator(".tg-btn-primary")).toHaveCount(1);
    });
    for (const refresh of ["succeeds", "fails", "reports the failure"] as const) {
    test(`a resumed first install drops its old failure once applied when the app refresh ${refresh}`, async ({ page }) => {
      const f = await detailFixture(page, base);
      const reviewPath = "/api/v1/state-versions/sv_inline/rollback-plan-if-current";
      const resumePlanId = "plan_" + "7".repeat(64);
      const resumeApplyId = "run_resume_apply_e2e";
      const evidence = (runId: string, planRunId: string, outcome: string, stateVersionId: string) => ({
        format: "takosumi.run-execution-evidence/v1", action: "apply", outcome, runId, planRunId,
        receipt: { operationId: runId, version: 1, fence: 1 }, commit: { stateVersionId },
      });
      const shared = { workspaceId: "ws_alpha", capsuleId: capId, sourceSnapshotId: "snap_inline",
        compatibilityReportId, createdBy: "portable-e2e", createdAt: now };
      const failedApply = { ...shared, id: applyId, planRunId: planId, type: "apply", status: "failed",
        errorCode: "runner_apply_failed",
        executionEvidence: evidence(applyId, planId, "provider_failed_state_persisted", "sv_inline") };
      const resumePlan = { ...shared, id: resumePlanId, type: "plan", status: "succeeded", baseStateGeneration: 1,
        policyStatus: "pass", origin: { kind: "rollback", stateVersionId: "sv_inline" },
        summary: { add: 1, change: 0, destroy: 0 },
        planResources: [{ address: "cloudflare_d1_database.data", type: "cloudflare_d1_database", actions: ["create"] }],
        applyExpected: { planId: resumePlanId, capsuleId: capId, currentStateVersionId: "sv_inline",
          runnerId: "default", sourceDigest: "source", variablesDigest: "vars", policyDecisionDigest: "policy",
          planDigest: "plan", planArtifactDigest: "artifact" } };
      const resumeApply = { ...shared, id: resumeApplyId, planRunId: resumePlanId, type: "apply", status: "succeeded",
        finishedAt: now, executionEvidence: evidence(resumeApplyId, resumePlanId, "committed", "sv_resumed") };
      const version = (id: string, generation: number, createdByRunId: string) => ({
        id, capsuleId: capId, workspaceId: "ws_alpha", environment: "production", generation, createdByRunId, createdAt: now });

      await page.goto(sourceUrl); await openInstallSheet(page);
      await expect.poll(() => f.mutations.filter((m) => m === applyMutation).length).toBe(1);
      f.fail(true);
      const staleView = { ...f.appView(), viewerRole: "owner" };
      f.finish();
      const installedView = { ...f.appView(), viewerRole: "owner" };
      let done = false;
      let refreshes = 0;
      let refused = 0;
      const refreshed = Promise.withResolvers<void>();
      const currentCapsule = () => ({ ...f.capsule(), status: done ? "active" : "error",
        currentStateGeneration: done ? 2 : 1, currentStateVersionId: done ? "sv_resumed" : "sv_inline" });
      await page.route("**/api/v1/**", async route => {
        const req = route.request(), path = new URL(req.url()).pathname;
        if (path === `/api/v1/capsules/${capId}`) return route.fulfill({ json: { capsule: currentCapsule(),
          graceDays: 7, operatorApprovalRequired: true, customerApprovalRequired: false,
          installConfigReAdoption: { authorityGuard: `sha256:${"c".repeat(64)}` } } });
        if (path === `/api/v1/capsules/${capId}/app`) {
          if (!done) return route.fulfill({ json: { app: staleView } });
          const first = refreshes++ === 0;
          if (first) await refreshed.promise;
          if (first && refresh === "fails") return route.fulfill({ status: 503, json: { error: "fixture_unavailable" } });
          return route.fulfill({ json: { app: refresh === "reports the failure" ? staleView : installedView } });
        }
        if (path === `${reviewPath}-review`) {
          // The kept State is no longer the current one once the resume is applied.
          if (done) {
            refused += 1;
            return route.fulfill({ status: 409, json: { error: { code: "failed_precondition", message: "Changed inputs" } } });
          }
          return route.fulfill({ json: { executionReview: {
            reviewId: `aer_1766800000000_${"a".repeat(32)}_${"b".repeat(64)}`, action: "rollback", capsuleId: capId,
            runnerProfileId: "selected", computeProvider: "operator", destinationLabel: "Takoserver",
          } } });
        }
        if (path === reviewPath) return route.fulfill({ status: 201, json: { run: resumePlan } });
        if (path === `/api/v1/runs/${resumePlanId}/apply`) {
          done = true;
          return route.fulfill({ status: 201, json: { run: resumeApply } });
        }
        if (path === `/api/v1/runs/${applyId}`) return route.fulfill({ json: { run: failedApply } });
        if (path === `/api/v1/runs/${resumePlanId}`) return route.fulfill({ json: { run: resumePlan } });
        if (path === `/api/v1/runs/${resumeApplyId}`) return route.fulfill({ json: { run: resumeApply } });
        if (path === "/api/v1/state-versions/sv_resumed") return route.fulfill({
          json: { stateVersion: version("sv_resumed", 2, resumeApplyId) } });
        if (path === `/api/v1/capsules/${capId}/state-versions`) return route.fulfill({ json: { stateVersions: [
          ...(done ? [version("sv_resumed", 2, resumeApplyId)] : []), version("sv_inline", 1, applyId)] } });
        if (path === `/api/v1/capsules/${capId}/runs`) return route.fulfill({ json: { runs: [
          ...(done ? [resumeApply, resumePlan] : []), failedApply] } });
        return route.fallback();
      });

      await page.goto(`/apps/${capId}#attention`);
      const problems = page.getByTestId("app-problems");
      const failure = problems.locator('[data-problem="run_failed"]');
      await expect(failure).toContainText("The first install stopped partway through", { timeout: 15_000 });
      await failure.getByRole("button", { name: "Resume", exact: true }).click();
      await page.getByTestId("app-review").getByRole("button", { name: "Apply changes", exact: true }).click();
      try {
        await expect(problems).toContainText("Change applied.");
        await expect.poll(() => refreshes).toBe(1);
        // The configuration read is already current while the app view is not.
        await page.waitForTimeout(1_000);
        await expect(failure).toHaveCount(0);
        await expect(page.getByTestId("retry-terms-unavailable")).toHaveCount(0);
        await expect(page.getByTestId("app-primary").getByRole("button")).toHaveCount(0);
        await expect(page.getByTestId("app-status-pill")).toHaveCount(0);
        await expect(page.getByTestId("app-state-sentence")).toHaveCount(0);
        expect(refused).toBe(0);
        await page.screenshot({ path: test.info().outputPath("resumed-before-refresh.png") });
      } finally {
        refreshed.resolve();
      }
      const stale = page.getByText("Couldn't fetch the latest state.");
      if (refresh === "fails") {
        await expect(stale).toBeVisible();
        await expect(failure).toHaveCount(0);
        await page.getByRole("button", { name: "Retry", exact: true }).click();
      }
      if (refresh === "reports the failure") {
        await expect(failure).toBeVisible();
        return;
      }
      await expect(stale).toHaveCount(0);
      await expect(page.getByTestId("app-primary").getByRole("link")).toBeVisible();
      await expect(page.getByTestId("app-status-pill")).toHaveText("Installed");
      await expect(failure).toHaveCount(0);
    });
    }
    for (const scenario of ["partial", "initial", "superseded", "concurrent"] as const) {
    test({
      partial: "inline retry reviews the partial state retained by its failed Apply",
      initial: "inline retry sends the reviewed report to the guarded initial retry route",
      superseded: "inline retry refuses a failed Apply after another Apply installs the app",
      concurrent: "inline retry stays on the failed Apply when the server rejects changed partial state",
    }[scenario], async ({ page }) => {
      const f = await detailFixture(page, base);
      const planPath = `/api/v1/capsules/${capId}/retry-initial-plan`;
      const ordinaryPlanPath = `/api/v1/capsules/${capId}/plan`;
      const rollbackPath = "/api/v1/state-versions/sv_inline/rollback-plan-if-current";
      const historicalRollbackPath = "/api/v1/state-versions/sv_inline/rollback-plan";
      const retryRequests: { path: string; body: unknown; idempotencyKey?: string }[] = [];
      page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (request.method() !== "POST" || ![planPath, ordinaryPlanPath, rollbackPath, historicalRollbackPath].includes(path)) return;
        retryRequests.push({ path, body: request.postDataJSON(), idempotencyKey: request.headers()["idempotency-key"] });
      });
      if (scenario === "concurrent") {
        await page.route(`**${rollbackPath}`, (route) => route.fulfill({
          status: 409,
          json: { error: { code: "failed_precondition", message: "Changed inputs", details: { reason: "capsule_configuration_identity_conflict" } } },
        }));
      }
      await page.goto(sourceUrl); await openInstallSheet(page);
      await expect.poll(() => f.mutations.filter((m) => m === applyMutation).length).toBe(1);
      f.fail(scenario === "partial" || scenario === "concurrent");
      f.failRetry(true);
      const review = planReview(page);
      await expect(page.getByTestId("install-live-status").getByRole("button", { name: "Retry installation", exact: true })).toBeVisible({ timeout: 15_000 });
      if (scenario === "superseded") f.problem("active");
      const beforeRetry = [...f.mutations];
      await page.getByTestId("install-live-status").getByRole("button", { name: "Retry installation", exact: true }).click();
      const details = page.getByTestId("install-live-status").getByRole("link", { name: "Technical details", exact: true });
      if (scenario === "superseded") {
        await expect(page.getByTestId("install-live-status").getByRole("alert").filter({ hasText: "Another change was applied first" })).toBeVisible();
        await expect(details).toHaveAttribute("href", `/runs/${applyId}`);
        expect(f.mutations).toEqual(beforeRetry);
        expect(retryRequests).toEqual([]);
        return;
      }
      if (scenario === "concurrent") {
        await expect(page.getByTestId("install-live-status").getByRole("alert").filter({ hasText: "The check result is out of date" })).toBeVisible();
        await expect(details).toHaveAttribute("href", `/runs/${applyId}`);
        expect(retryRequests.map(({ path }) => path)).toEqual([rollbackPath]);
        expect(f.mutations).toEqual(beforeRetry);
        return;
      }
      await expect(details).toHaveAttribute("href", "/runs/run_retry_fixture_1");
      expect(f.mutations).toEqual([...beforeRetry, `POST ${scenario === "partial" ? rollbackPath : planPath}`]);
      expect(retryRequests).toHaveLength(1);
      if (scenario === "partial") {
        expect(retryRequests[0]?.idempotencyKey).toBeTruthy();
      } else {
        expect(retryRequests[0]?.body).toEqual({ compatibilityReportId });
        expect(retryRequests[0]?.idempotencyKey).toBe(`install-retry:${applyId}`);
      }
      expect(f.mutations.filter((m) => m === applyMutation)).toHaveLength(1);
    });
    }
    for (const retired of [true, false]) {
    test(retired
      ? "a late install retry 401 cannot redirect a replacement app page"
      : "a current install retry 401 preserves its review as the sign-in destination", async ({ page }) => {
      const f = await detailFixture(page, base);
      const planPath = "/api/v1/state-versions/sv_inline/rollback-plan-if-current";
      await page.addInitScript((path) => {
        const fetch = window.fetch.bind(window);
        window.fetch = async (...args) => {
          const response = await fetch(...args);
          if (response.status === 401 && new URL(response.url).pathname === path) {
            requestAnimationFrame(() => requestAnimationFrame(() => {
              document.documentElement.dataset.installRetrySettled = "true";
            }));
          }
          return response;
        };
      }, planPath);
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let planPosts = 0;
      await page.route(`**${planPath}`, async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        planPosts += 1;
        await held;
        return route.fulfill({ status: 401, json: { error: "invalid_token" } });
      });
      try {
        await page.goto(sourceUrl);
        await openInstallSheet(page);
        await expect.poll(() => f.mutations.filter((m) => m === applyMutation).length).toBe(1);
        f.fail(true);
        await page.getByTestId("install-live-status").getByRole("button", { name: "Retry installation", exact: true }).click();
        await expect.poll(() => planPosts).toBe(1);
        const current = new URL(page.url());
        const next = sourceUrl.replaceAll("cloudflare-service", "other-service");
        if (retired) {
          await page.evaluate((url) => {
            history.pushState(history.state, "", url);
            window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
          }, next);
          await expect(page.getByTestId("install-app-header")).toContainText("other-service");
          await expect(planReview(page)).toHaveCount(0);
        }
        const settled = Promise.race([
          page.waitForRequest((request) => request.isNavigationRequest() && new URL(request.url()).pathname === "/sign-in").then(() => "redirected"),
          page.waitForFunction(() => document.documentElement.dataset.installRetrySettled === "true").then(() => "stayed"),
        ]);
        release();
        expect(await settled).toBe(retired ? "stayed" : "redirected");
        if (retired) {
          await expect(page).toHaveURL(new URL(next, current.origin).href);
        } else {
          await expect(page).toHaveURL((url) => url.pathname === "/sign-in" &&
            url.searchParams.get("return") === current.pathname + current.search + current.hash);
        }
        expect(planPosts).toBe(1);
        expect(f.mutations.filter((m) => m.endsWith("/apply"))).toEqual([applyMutation]);
      } finally {
        release();
      }
    });
    }
    test("a failed Hosted session check before Apply leaves the installation review available", async ({ page }) => {
      const f = await detailFixture(page, base, false, false, "estimated");
      const readMarker = "x-takosumi-shared-auth-read";
      await page.addInitScript((marker) => {
        const fetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const response = await fetch(input, init);
          if (new Headers(init?.headers).get(marker) !== "1") return response;
          const headers = new Headers(response.headers);
          headers.set(marker, "1");
          return new Response(response.body, { status: response.status, headers });
        };
      }, readMarker);
      await page.route((url) => url.pathname === "/api/v1/apps" &&
        url.searchParams.get("projection") === "installed", (route) => route.fulfill({
        json: { projection: "installed", installedApps: [], complete: true },
      }));
      let sessionUnavailable = false;
      let unavailableReads = 0;
      await page.route("**/auth/oidc/session", (route) => {
        if (!sessionUnavailable) return route.fulfill({ json: { authenticated: true } });
        unavailableReads += 1;
        return route.fulfill({ status: 502, json: { error: "fixture_session_unavailable" } });
      });
      await page.goto(sourceUrl);
      await openInstallSheet(page);
      const review = await waitForPlan(page);
      const install = review.getByRole("button", { name: "Install", exact: true });
      await expect(install).toBeEnabled();
      sessionUnavailable = true;
      await install.press("Enter");
      await expect(page.getByTestId("install-live-status").getByRole("alert")).toContainText("Couldn't load. Please try again in a moment.");
      await expect(install).toBeEnabled();
      expect(unavailableReads).toBeGreaterThan(0);
      expect(f.mutations.filter((entry) => entry === applyMutation)).toEqual([]);
      sessionUnavailable = false;
      await install.press("Enter");
      await expect.poll(() => f.mutations.filter((entry) => entry === applyMutation)).toEqual([applyMutation]);
    });

    test("an unconfirmed Apply is held and reload does not restore consent", async ({ page }) => {
      await detailFixture(page, base, false, false, "estimated");
      let posts = 0;
      await page.route(`**/runs/${planId}/apply`, (route) => { posts += 1; return route.abort("failed"); });
      await page.goto(sourceUrl); await openInstallSheet(page);
      const review = await waitForPlan(page);
      expect(posts).toBe(0);
      await review.getByRole("button", { name: "Install", exact: true }).click();
      await expect(review.getByRole("button", { name: "Install", exact: true })).toBeDisabled();
      const recovery = page.getByTestId("install-live-status").getByRole("alert");
      await expect(recovery).toContainText("We couldn't confirm the result.");
      await recovery.getByRole("button", { name: "Retry", exact: true }).click();
      await expect(recovery.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
      // An Apply that may have started can no longer be discarded from here.
      await expect(review.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(0);
      expect(posts).toBe(1);
      await page.reload();
      await expect(planReview(page).getByRole("button", { name: "Install", exact: true })).toBeEnabled();
      expect(posts).toBe(1);
    });
  });

  test.describe("Installed app page", () => {
    test.skip(mode !== "portable", "controlled API fixture; not production evidence");

    test("an active Apply has one visible progress message and a labelled review section", async ({ page }) => {
      const f = await detailFixture(page, base); f.finish();
      const running = { id: applyId, planRunId: planId, workspaceId: "ws_alpha", capsuleId: capId,
        type: "apply", status: "running", createdAt: now, createdBy: "portable-e2e" };
      await page.route(`**/api/v1/runs/${applyId}`, route => route.fulfill({ json: { run: running } }));
      await page.route(`**/api/v1/capsules/${capId}/app`, route => route.fulfill({ json: { app: {
        ...f.appView(), viewerRole: "owner", state: "updating", primaryAction: "none",
        latestRun: running,
        progress: { revisionPreparing: false,
          run: { id: applyId, type: "apply", status: "running", createdAt: now } },
      } } }));
      await page.goto(`/apps/${capId}#attention`);
      const review = page.getByTestId("app-review");
      await expect(review).toHaveAttribute("data-review-purpose", "apply");
      const progress = review.getByTestId("install-apply-progress");
      await expect(progress).toBeVisible();
      await expect(progress).toHaveAttribute("role", "status");
      await expect(progress).toContainText("Applying");
      await expect(progress).toContainText("This continues if you leave the page.");
      await expect(review.locator(".iv-execution")).toHaveAttribute("aria-labelledby", "iv-review-title");
      await expect(review.locator("#iv-review-title")).toHaveText("Applying");
      await expect(review.locator(".iv-review-head")).toHaveClass(/iv-visually-hidden/u);
      await expect(review.locator(".iv-review-head p")).toHaveCount(0);
      expect(f.mutations.some((mutation) => mutation.endsWith("/apply"))).toBe(false);
    });

    test("a completed Apply notice has a neutral heading after the active review closes", async ({ page }) => {
      const f = await detailFixture(page, base); f.finish();
      let applying = true;
      const run = () => ({ id: applyId, planRunId: planId, workspaceId: "ws_alpha", capsuleId: capId,
        type: "apply", status: applying ? "running" : "succeeded",
        ...(!applying ? { stateVersionId: "sv_inline" } : {}),
        createdAt: now, createdBy: "portable-e2e" });
      await page.route(`**/api/v1/runs/${applyId}`, route => route.fulfill({ json: { run: run() } }));
      await page.route(`**/api/v1/capsules/${capId}/app`, route => route.fulfill({ json: { app: applying
        ? { ...f.appView(), viewerRole: "owner", state: "updating", primaryAction: "none",
          latestRun: run(), progress: { revisionPreparing: false,
            run: { id: applyId, type: "apply", status: "running", createdAt: now } } }
        : { ...f.appView(), viewerRole: "owner" },
      } }));
      await page.goto(`/apps/${capId}#attention`);
      await expect(page.getByTestId("app-review").getByTestId("install-apply-progress")).toBeVisible();
      applying = false;
      await advanceInstallRunPoll(page, `/api/v1/runs/${applyId}`);
      const attention = page.getByTestId("app-problems");
      await expect(attention).toContainText("Change applied.", { timeout: 20_000 });
      await expect(attention).toHaveAccessibleName("Notices");
      await expect(attention).not.toHaveAccessibleName("In progress");
      await page.getByRole("button", { name: "User menu", exact: true }).click();
      await page.getByRole("button", { name: "日本語", exact: true }).click();
      await expect(attention).toHaveAccessibleName("お知らせ");
      await expect(attention).toContainText("変更を適用しました。");
    });

    async function openUninstall(page: Page): Promise<Locator> {
      const management = page.getByTestId("app-management");
      const row = management.locator('[data-app-section-link="danger"]');
      await expect(row).toBeVisible();
      await row.click();
      await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-section", "danger");
      const section = page.getByTestId("app-uninstall");
      await expect(section).toBeVisible();
      return section;
    }

    async function scheduleRemovalButton(section: Locator): Promise<Locator> {
      const details = section.getByTestId("app-uninstall-schedule-options");
      if ((await details.getAttribute("open")) === null) {
        await details.locator(":scope > summary").click();
      }
      return section.getByRole("button", { name: "Schedule removal in 7 days (with data export)", exact: true });
    }

    test("Uninstall confirms once, restores its real reservation, and supports cancellation", async ({ page }) => {
      const f = await detailFixture(page, base); f.finish();
      // The reservation uses this fixture's fixed timestamps, not today's date.
      await page.clock.setFixedTime(new Date(now));
      // An old install-page locator opens the app's own page.
      await page.goto(`/new?capsule=${capId}`);
      await expect(page).toHaveURL(new RegExp(`/apps/${capId}$`, "u"));
      const appPage = page.getByTestId("app-page");
      const section = await openUninstall(page);
      // The grace period shows before anything is scheduled.
      await (await scheduleRemovalButton(section)).click();
      await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
      expect(f.mutations.some((m) => m.startsWith("DELETE"))).toBe(false);
      await (await scheduleRemovalButton(section)).click();

      // This server omits viewerRole. Deliver the new capsule first while
      // the app read is still pending. The Workspace and the owner did not
      // change, so neither a new role lookup nor a lost receipt is expected.
      const releaseApp = Promise.withResolvers<void>();
      let appHeld = false;
      let roleLookups = 0;
      await page.route((url) => url.pathname === `/api/v1/capsules/${capId}/app`, async (route) => {
        if (!appHeld && f.capsule().uninstall?.phase === "scheduled") {
          appHeld = true;
          await releaseApp.promise;
        }
        await route.fallback();
      });
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === "/api/v1/apps") roleLookups++;
      });
      const context = page.waitForResponse((response) => response.request().method() === "GET" &&
        new URL(response.url()).pathname === `/api/v1/capsules/${capId}` && f.capsule().uninstall?.phase === "scheduled");
      try {
        await page.getByRole("dialog").getByRole("button", { name: "Schedule removal", exact: true }).click();
        await (await context).finished();
        await expect.poll(() => appHeld).toBe(true);
        await page.evaluate(() => new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      } finally {
        releaseApp.resolve();
      }
      await expect(appPage).toHaveAttribute("data-app-state", "uninstall_scheduled");
      expect(roleLookups).toBe(0);
      await expect(page.getByTestId("app-uninstall-recovery")).toHaveCount(0);
      await page.reload(); await expect(appPage).toHaveAttribute("data-app-state", "uninstall_scheduled");
      expect(f.mutations.filter((m) => m === `DELETE /api/v1/capsules/${capId}`)).toHaveLength(1);
      // The scheduled uninstall is this app's problem until it runs.
      const scheduled = page.getByTestId("app-problems").locator('[data-problem="uninstall"]');
      await expect(scheduled).toContainText("will be uninstalled on");
      await expect(page.getByTestId("app-uninstall")).toHaveCount(0);
      await page.getByTestId("app-section-back").click();
      await expect(appPage).toHaveAttribute("data-app-section", "overview");
      await expect(page.locator('[data-app-section-link="danger"]')).toHaveCount(0);
      const cancellation = page.waitForRequest((request) => request.method() === "POST" &&
        new URL(request.url()).pathname === cancelUninstallPath);
      await page.getByTestId("app-header").getByRole("button", { name: "Cancel uninstall", exact: true }).click();
      expect((await cancellation).postDataJSON()).toEqual({ expectedUninstallId: f.capsule().uninstall?.id });
      await expect(page.getByRole("link", { name: "Open", exact: true })).toBeVisible();
      f.destroy(); await page.reload();
      await expect(appPage).toHaveAttribute("data-app-state", "uninstalled");
      // This fixture has no retained Git coordinates for the removed app.
      const header = page.getByTestId("app-header");
      await expect(header.getByRole("link", { name: "Store", exact: true })).toHaveAttribute("href", "/new");
      await expect(header.getByRole("link", { name: "Install again", exact: true })).toHaveCount(0);
    });
    test("an acknowledged uninstall offers a read-only refresh when its app read is unavailable", async ({ page }) => {
      const f = await detailFixture(page, base); f.finish();
      await page.clock.setFixedTime(new Date(now));
      let unavailable = true;
      await page.route(`**/api/v1/capsules/${capId}/app`, (route) => {
        if (!unavailable || f.capsule().uninstall?.phase !== "scheduled") return route.fallback();
        return route.fulfill({ status: 503, json: { error: "fixture_read_unavailable" } });
      });
      await page.goto(`/apps/${capId}`);
      const section = await openUninstall(page);
      await (await scheduleRemovalButton(section)).click();
      const receipt = page.waitForResponse((response) => response.request().method() === "DELETE" &&
        new URL(response.url()).pathname === `/api/v1/capsules/${capId}`);
      await page.getByRole("dialog").getByRole("button", { name: "Schedule removal", exact: true }).click();
      expect((await receipt).ok()).toBe(true);
      const recovery = page.getByTestId("app-uninstall-recovery");
      await expect(recovery).toBeVisible();
      await expect(section.getByRole("button", { name: "Uninstall", exact: true })).toBeDisabled();

      unavailable = false;
      await recovery.getByRole("button", { name: "Refresh", exact: true }).click();
      await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-state", "uninstall_scheduled");
      await expect(recovery).toHaveCount(0);
      expect(f.mutations).toEqual([`DELETE /api/v1/capsules/${capId}`]);
    });
    for (const loadedHistory of [false, true]) test(loadedHistory
      ? "an acknowledged cancellation keeps app history after its refresh deadline"
      : "an acknowledged cancellation restores app actions while a history refresh is pending", async ({ page }) => {
      const f = await detailFixture(page, base); f.finish();
      await page.clock.setFixedTime(new Date(now));
      let heldHistory: Route | undefined;
      const cursors: (string | null)[] = [];
      const firstRun = { id: applyId, capsuleId: capId, workspaceId: "ws_alpha", type: "apply", status: "succeeded", createdAt: now };
      const olderRun = { ...firstRun, id: "run_history_before_cancellation", status: "failed", createdAt: "2026-10-26T01:00:00.000Z" };
      await page.route(`**/api/v1/capsules/${capId}/runs?*`, (route) => {
        const cursor = new URL(route.request().url()).searchParams.get("cursor");
        cursors.push(cursor);
        if (f.capsule().uninstall?.phase === "cancelled") {
          heldHistory = route;
          return;
        }
        if (!loadedHistory) return route.fallback();
        return route.fulfill({ json: cursor === "earlier"
          ? { runs: [olderRun], nextCursor: "oldest" }
          : { runs: [firstRun], nextCursor: "earlier" } });
      });
      await page.goto(`/apps/${capId}`);
      const section = await openUninstall(page);
      await (await scheduleRemovalButton(section)).click();
      await page.getByRole("dialog").getByRole("button", { name: "Schedule removal", exact: true }).click();
      await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-state", "uninstall_scheduled");
      await page.getByTestId("app-section-back").click();
      const history = page.getByTestId("app-management").locator('[data-app-section-link="history"]');
      const firstHistory = page.waitForResponse((response) =>
        new URL(response.url()).pathname === `/api/v1/capsules/${capId}/runs`);
      await history.click();
      expect((await firstHistory).ok()).toBe(true);
      const events = page.getByTestId("app-history");
      const firstLink = events.locator(`a[href="/runs/${firstRun.id}?from=app-history"]`);
      const olderLink = events.locator(`a[href="/runs/${olderRun.id}?from=app-history"]`);
      const more = events.getByRole("button", { name: "Show more", exact: true });
      if (loadedHistory) {
        await expect(firstLink).toBeVisible();
        await more.click();
        await expect(olderLink).toBeVisible();
      } else {
        await page.getByTestId("app-section-back").click();
      }

      const receipt = page.waitForResponse((response) => response.request().method() === "POST" &&
        new URL(response.url()).pathname === cancelUninstallPath);
      await page.getByTestId("app-header").getByRole("button", { name: "Cancel uninstall", exact: true }).click();
      expect((await receipt).ok()).toBe(true);
      try {
        await expect.poll(() => heldHistory !== undefined).toBe(true);
        await expect(page.getByRole("link", { name: "Open", exact: true })).toBeVisible();
        if (loadedHistory) {
          await expect(events.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
          await expect(firstLink).toBeVisible();
          await expect(olderLink).toBeVisible();
          await expect(more).toBeEnabled();
          expect(cursors).toEqual([null, "earlier", null]);
          await page.getByTestId("app-section-back").click();
        }
        const restoredSection = await openUninstall(page);
        await expect(await scheduleRemovalButton(restoredSection)).toBeEnabled();
        expect(f.mutations).toEqual([`DELETE /api/v1/capsules/${capId}`, `POST ${cancelUninstallPath}`]);
      } finally {
        await heldHistory?.abort("failed").catch(() => undefined);
      }
    });
    test("a changed reservation identity requests a refresh before sending a cancellation", async ({ page }) => {
      const f = await detailFixture(page, base); f.finish();
      await page.clock.setFixedTime(new Date(now));
      await page.route(`**/api/v1/capsules/${capId}`, (route) => {
        if (route.request().method() !== "GET" || f.capsule().uninstall?.phase !== "scheduled") return route.fallback();
        const current = f.capsule();
        return route.fulfill({ json: {
          capsule: { ...current, uninstall: { ...current.uninstall!, id: "another_reservation" } },
          installConfigReAdoption: { authorityGuard: `sha256:${"c".repeat(64)}` },
        } });
      });
      await page.goto(`/apps/${capId}`);
      const section = await openUninstall(page);
      await (await scheduleRemovalButton(section)).click();
      await page.getByRole("dialog").getByRole("button", { name: "Schedule removal", exact: true }).click();
      await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-state", "uninstall_scheduled");
      await expect(page.getByTestId("app-uninstall-recovery")).toBeVisible();
      await page.getByTestId("app-section-back").click();
      const reread = page.waitForResponse((response) => response.request().method() === "GET" &&
        new URL(response.url()).pathname === `/api/v1/capsules/${capId}/app`);
      await page.getByTestId("app-header").getByRole("button", { name: "Cancel uninstall", exact: true }).click();
      await expect(page.getByTestId("app-uninstall-error")).toContainText("Check the current reservation before cancelling.");
      expect((await reread).ok()).toBe(true);
      expect(f.mutations).toEqual([`DELETE /api/v1/capsules/${capId}`]);
    });
    test("a late cancellation read cannot redirect the replacement app", async ({ page }) => {
      const f = await detailFixture(page, base); f.finish();
      await page.clock.setFixedTime(new Date(now));
      const appPath = `/api/v1/capsules/${capId}/app`;
      const replacement = PORTABLE_CAPSULES.ws_beta[0];
      await page.addInitScript((path) => {
        const fetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input, location.href);
          // Simulate a transport that can deliver a late response after local abort.
          const response = await fetch(input, url.pathname === path ? { ...init, signal: null } : init);
          if (response.status === 401 && new URL(response.url).pathname === path) {
            requestAnimationFrame(() => requestAnimationFrame(() => {
              document.documentElement.dataset.cancelReadSettled = "true";
            }));
          }
          return response;
        };
      }, appPath);
      let waitingRead = false;
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      await page.route(`**${appPath}`, async (route) => {
        if (f.capsule().uninstall?.phase !== "cancelled") return route.fallback();
        waitingRead = true;
        await held;
        return route.fulfill({ status: 401, json: { error: "unauthenticated" } });
      });
      try {
        await page.goto(`/apps/${capId}`);
        const section = await openUninstall(page);
        await (await scheduleRemovalButton(section)).click();
        await page.getByRole("dialog").getByRole("button", { name: "Schedule removal", exact: true }).click();
        await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-state", "uninstall_scheduled");
        await page.getByTestId("app-section-back").click();
        await page.getByTestId("app-header").getByRole("button", { name: "Cancel uninstall", exact: true }).click();
        await expect.poll(() => waitingRead).toBe(true);
        await page.evaluate((id) => {
          history.pushState(null, "", `/apps/${id}`);
          window.dispatchEvent(new PopStateEvent("popstate"));
        }, replacement.id);
        const heading = page.getByRole("heading", { level: 1, name: replacement.name });
        await expect(heading).toBeVisible();
        const settled = Promise.race([
          page.waitForRequest((request) => request.isNavigationRequest() &&
            new URL(request.url()).pathname === "/sign-in").then(() => "redirected"),
          page.waitForFunction(() => document.documentElement.dataset.cancelReadSettled === "true").then(() => "stayed"),
        ]);
        release();
        expect(await settled).toBe("stayed");
        await expect(heading).toBeVisible();
        expect(f.mutations).toEqual([`DELETE /api/v1/capsules/${capId}`, `POST ${cancelUninstallPath}`]);
      } finally {
        release();
      }
    });
    test("a confirmed uninstall does not dispatch after the app changes during Hosted preflight", async ({ page }) => {
      const f = await detailFixture(page, base); f.finish();
      await page.addInitScript((readMarker) => {
        const fetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const response = await fetch(input, init);
          if (new Headers(init?.headers).get(readMarker) !== "1") return response;
          const headers = new Headers(response.headers);
          headers.set(readMarker, "1");
          return new Response(response.body, { status: response.status, headers });
        };
      }, "x-takosumi-shared-auth-read");
      let holdNextProbe = false;
      let heldProbe: Route | undefined;
      const authenticated = { json: { authenticated: true } };
      await page.route("**/auth/oidc/session", (route) => {
        if (holdNextProbe && !heldProbe) {
          heldProbe = route;
          return;
        }
        return route.fulfill(authenticated);
      });
      try {
        await page.goto(`/apps/${capId}`);
        const section = await openUninstall(page);
        await (await scheduleRemovalButton(section)).click();
        holdNextProbe = true;
        await page.getByRole("dialog").getByRole("button", { name: "Schedule removal", exact: true }).click();
        await expect.poll(() => Boolean(heldProbe)).toBe(true);
        const otherApp = PORTABLE_CAPSULES.ws_beta[0];
        await page.evaluate((id) => {
          history.pushState(null, "", `/apps/${id}`);
          window.dispatchEvent(new PopStateEvent("popstate"));
        }, otherApp.id);
        await expect(page).toHaveURL(new RegExp(`/apps/${otherApp.id}$`, "u"));
        await heldProbe!.fulfill(authenticated);
        heldProbe = undefined;
        holdNextProbe = false;
        await expect(page.getByRole("heading", { level: 1, name: otherApp.name })).toBeVisible();
        expect(f.mutations).toEqual([]);
        expect(f.capsule().uninstall).toBeUndefined();
      } finally {
        await heldProbe?.abort("failed").catch(() => undefined);
      }
    });
    for (const stalled of [false, true]) test(`${stalled ? "stalled" : "lost"} uninstall and cancellation answers recover the current reservation without resending`, async ({ page }) => {
      const f = await detailFixture(page, base); f.finish(); f.loseRemovalAnswer(); f.loseCancellationAnswer();
      const capsulePath = `/api/v1/capsules/${capId}`;
      if (stalled) {
        await page.clock.install({ time: new Date(now) });
        await page.addInitScript(({ capsulePath, cancelPath }) => {
          const fetch = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            const response = await fetch(input, init);
            const path = new URL(response.url).pathname;
            if ((init?.method === "DELETE" && path === capsulePath) ||
              (init?.method === "POST" && path === cancelPath)) {
              return new Promise<Response>(() => {});
            }
            return response;
          };
        }, { capsulePath, cancelPath: cancelUninstallPath });
      } else {
        await page.clock.setFixedTime(new Date(now));
      }
      let contextReads = 0;
      let metadata: "normal" | "other" | "missing" | "unavailable" = "normal";
      await page.route(`**/api/v1/capsules/${capId}`, (route) => {
        if (route.request().method() !== "GET" || f.capsule().uninstall?.phase !== "cancelled") return route.fallback();
        if (metadata === "unavailable") return route.fulfill({ status: 503, json: { error: "fixture_read_unavailable" } });
        const value = f.capsule();
        return route.fulfill({ json: { capsule: { ...value, uninstall: metadata === "missing" ? undefined :
          metadata === "other" ? { ...value.uninstall!, id: "other_reservation" } : value.uninstall },
          installConfigReAdoption: { authorityGuard: `sha256:${"c".repeat(64)}` } } });
      });
      page.on("request", (request) => {
        if (request.method() === "GET" && new URL(request.url()).pathname === `/api/v1/capsules/${capId}`) contextReads += 1;
      });
      await page.goto(`/apps/${capId}`);
      const section = await openUninstall(page);
      await (await scheduleRemovalButton(section)).click();
      await page.getByRole("dialog").getByRole("button", { name: "Schedule removal", exact: true }).click();
      if (stalled) {
        await expect.poll(() => f.capsule().uninstall?.phase).toBe("scheduled");
        await page.clock.fastForward(30_001);
      }
      const appPage = page.getByTestId("app-page");
      await expect(appPage).toHaveAttribute("data-app-state", "uninstall_scheduled");
      // This is the current reservation, not proof of who created it.
      const scheduled = f.capsule().uninstall!;
      expect(scheduled).toMatchObject({ id: "uninstall_inline", phase: "scheduled", revision: 1 });
      await expect(page.getByTestId("app-header").getByRole("button", { name: "Cancel uninstall", exact: true })).toBeEnabled();
      const scheduleErrors = await appPage.locator('[role="alert"].wa-error').allTextContents();
      const before = contextReads;
      metadata = "other";
      await page.getByTestId("app-section-back").click();
      await page.getByTestId("app-header").getByRole("button", { name: "Cancel uninstall", exact: true }).click();
      // The server committed exactly one cancellation, although its answer was lost.
      await expect.poll(() => f.mutations.filter((m) => m === `POST ${cancelUninstallPath}`).length).toBe(1);
      expect(f.capsule().uninstall).toMatchObject({ id: scheduled.id, revision: 2, phase: "cancelled" });
      if (stalled) await page.clock.fastForward(30_001);
      await expect(appPage).toHaveAttribute("data-app-state", "installed");
      await expect(page.getByRole("link", { name: "Open", exact: true })).toBeVisible();
      expect(contextReads).toBeGreaterThan(before);
      const recovery = page.getByTestId("app-uninstall-recovery");
      await expect(recovery).toBeVisible(); // A different cancelled record cannot confirm this cancellation.
      for (const incomplete of ["missing", "unavailable"] as const) {
        metadata = incomplete;
        const count = contextReads;
        await recovery.getByRole("button", { name: "Refresh", exact: true }).click();
        await expect.poll(() => contextReads).toBeGreaterThan(count);
        await expect(recovery).toBeVisible();
      }
      metadata = "normal";
      await recovery.getByRole("button", { name: "Refresh", exact: true }).click();
      await expect(recovery).toHaveCount(0);
      expect(scheduleErrors).toEqual([]);
      await expect(appPage.locator('[role="alert"].wa-error')).toHaveCount(0);
      expect(f.mutations.filter((m) => m === `DELETE /api/v1/capsules/${capId}`)).toHaveLength(1);
      expect(f.mutations.filter((m) => m === `POST ${cancelUninstallPath}`)).toHaveLength(1);
    });
    test("a refused cancellation stays visible when a later read shows the app restored", async ({ page }) => {
      const f = await detailFixture(page, base); f.finish();
      await page.clock.setFixedTime(new Date(now));
      let refused = false;
      let cancellations = 0;
      await page.route(`**${cancelUninstallPath}`, (route) => {
        cancellations += 1; refused = true;
        return route.fulfill({ status: 403, json: { error: { code: "forbidden", message: "Cancellation was refused." } } });
      });
      // Later public facts may change, but they cannot turn the explicit rejection into success.
      await page.route(`**/api/v1/capsules/${capId}`, (route) => {
        if (!refused || route.request().method() !== "GET") return route.fallback();
        const current = f.capsule();
        return route.fulfill({ json: { capsule: { ...current, status: "active", uninstall: {
          ...current.uninstall!, revision: current.uninstall!.revision + 1, phase: "cancelled", cancelledAt: "2026-10-27T01:02:00Z",
        } }, installConfigReAdoption: { authorityGuard: `sha256:${"c".repeat(64)}` } } });
      });
      await page.route(`**/api/v1/capsules/${capId}/app`, (route) => !refused ? route.fallback() : route.fulfill({ json: { app: {
        ...f.appView(), status: "active", state: "installed", primaryAction: "none", problems: [],
        uninstall: { mode: "scheduled", graceDays: 7, impact: { usedBy: [] } },
      } } }));
      await page.goto(`/apps/${capId}`);
      const section = await openUninstall(page);
      await (await scheduleRemovalButton(section)).click();
      await page.getByRole("dialog").getByRole("button", { name: "Schedule removal", exact: true }).click();
      const appPage = page.getByTestId("app-page");
      await expect(appPage).toHaveAttribute("data-app-state", "uninstall_scheduled");
      await page.getByTestId("app-section-back").click();
      await page.getByTestId("app-header").getByRole("button", { name: "Cancel uninstall", exact: true }).click();
      await expect(appPage).toHaveAttribute("data-app-state", "installed");
      const rejection = appPage.getByRole("alert");
      await expect(rejection).toHaveCount(1);
      await expect(rejection).toBeVisible();
      await expect(rejection).not.toBeEmpty();
      await expect(page.getByTestId("app-uninstall-recovery")).toHaveCount(0);
      expect(cancellations).toBe(1);
      expect(f.mutations.filter((m) => m === `DELETE /api/v1/capsules/${capId}`)).toHaveLength(1);
    });
    test("returning to Store exits the installed detail without replaying any action", async ({ page }) => {
      const f = await detailFixture(page, base); f.finish();
      await page.goto(`/new?capsule=${capId}`);
      await expect(page.getByRole("link", { name: "Open", exact: true })).toBeVisible();
      await page.getByRole("link", { name: "Store", exact: true }).first().click();
      await expect(page).toHaveURL(/\/new$/u);
      await expect(page.getByTestId("install-app-header")).toHaveCount(0);
      await expect(page.getByRole("heading", { level: 1, name: "Store" })).toBeVisible();
      await expect(page.locator('input[name="storeSearch"]')).toBeVisible();
      expect(f.mutations).toEqual([]);
    });
    test("launch read failure is retryable and a later failed update retains management", async ({ page }) => {
      const f = await detailFixture(page, base); f.finish(); f.screensUnreadable(true);
      await page.goto(`/apps/${capId}`);
      const header = page.getByTestId("app-header");
      // Screens the server could not read are named, never silently absent.
      await expect(header.getByRole("alert")).toContainText("Couldn't read its screens.");
      await expect(header.getByRole("link", { name: "Open", exact: true })).toHaveCount(0);
      f.screensUnreadable(false);
      await header.getByRole("button", { name: "Reload screens", exact: true }).click();
      await expect(header.getByRole("link", { name: "Open", exact: true })).toBeVisible();
      await expect(header.getByRole("alert")).toHaveCount(0);
      // A later problem is this app's, with the server's next step; the app
      // stays manageable.
      f.problem("error"); await page.reload();
      await expect(page.getByTestId("app-problems").locator('[data-problem="capsule_error"]')).toContainText("Action didn't finish");
      await expect(page.getByTestId("app-problems").getByRole("button", { name: "Try again with current settings", exact: true })).toBeVisible();
      await expect((await openUninstall(page)).getByRole("button", { name: "Uninstall", exact: true })).toBeVisible();
      await page.getByTestId("app-section-back").click();
      await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-section", "overview");
      f.problem("disabled"); await page.reload();
      await expect(page.getByTestId("app-state-sentence")).toHaveText("Stopped.");
      await expect(page.getByRole("link", { name: "Open", exact: true })).toHaveCount(0);
      // A stopped app cannot be scheduled for uninstall; it is removed by a
      // reviewed plan instead.
      await expect((await openUninstall(page)).getByRole("button", { name: "Uninstall", exact: true })).toBeVisible();
    });
    /** Uninstall a never-applied app from its page; the dialog promises an immediate removal. */
    async function uninstallNeverApplied(page: Page): Promise<void> {
      await page.goto(`/apps/${capId}`);
      await expect(page.getByTestId("app-page")).toHaveAttribute("data-app-state", "installing");
      const section = await openUninstall(page);
      await expect(section).toContainText("hasn't created anything in your cloud yet");
      await section.getByRole("button", { name: "Uninstall", exact: true }).click();
      const dialog = page.getByRole("dialog");
      await expect(dialog).toContainText("so it is removed right away");
      await dialog.getByRole("button", { name: "Uninstall", exact: true }).click();
    }
    /** Home, loaded, without the removed app (the account's app list was re-read). */
    async function expectHomeWithoutRemovedApp(page: Page): Promise<void> {
      await expect(page).toHaveURL(/\/$/u);
      await expect(page.getByTestId("app-page")).toHaveCount(0);
      await expect(page.getByRole("region", { name: "First app" })).toBeVisible();
      await expect(page.locator(`[data-testid="home-app"][data-capsule-id="${capId}"]`)).toHaveCount(0);
    }
    test("uninstalling a never-applied app removes it at once and returns home", async ({ page }) => {
      const f = await detailFixture(page, base);
      await uninstallNeverApplied(page);
      // The removal is immediate, so the page must not stay on the removed app
      // with its old content and an enabled Uninstall button, and Home must
      // not list it from the app list the page had just read.
      await expectHomeWithoutRemovedApp(page);
      expect(f.mutations).toEqual([`POST /api/v1/capsules/${capId}/abandon`]);
    });
    test("a removal whose answer is lost re-reads the app and still returns home", async ({ page }) => {
      const f = await detailFixture(page, base); f.loseRemovalAnswer();
      await uninstallNeverApplied(page);
      // The server committed the removal; the page re-reads the app instead of
      // keeping the removed app's old content on screen.
      await expectHomeWithoutRemovedApp(page);
      expect(f.mutations).toEqual([`POST /api/v1/capsules/${capId}/abandon`]);
    });
    test("uninstall confirmation does not claim retired app dependencies", async ({ page }) => {
      const f = await detailFixture(page, base); f.finish();
      await page.goto(`/new?capsule=${capId}`);
      const section = await openUninstall(page);
      await expect(section).not.toContainText("Linked apps");
      await (await scheduleRemovalButton(section)).click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await expect(page.getByRole("dialog")).not.toContainText("Dependent app");
      await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click();
      expect(f.mutations.some((m) => m.startsWith("DELETE"))).toBe(false);
    });
  });
}
