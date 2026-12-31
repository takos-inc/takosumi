import { expect, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { dashboardBrowserSpec, resolveExternalStorageState } from "../../../scripts/dashboard-browser-e2e/live-inputs.ts";
import { withPortableDashboardBuild } from "../../../scripts/dashboard-browser-e2e/portable-build.ts";
import {
  isExpectedPublicBootstrapDenial,
  isPublicLiveTelemetryRequest,
  requiresLiveWorkerVersionHeader,
  shouldRecordControlPlaneMutation,
  shouldRecordRequestFailure,
  shouldRecordResponseFailure,
  workerVersionHeaderFailure,
} from "./traffic-policy.ts";
import {
  assertExpectedResponseUrl,
  assertExpectedRouteStatus,
  assertExpectedWorkerVersionId,
} from "../../../scripts/dashboard-browser-e2e/version-contract.ts";

const repoRoot = resolve(import.meta.dir, "../../..");

test("only the selected shared-auth live profile loads its dedicated browser spec", () => {
  const profile = "shared-auth-install-return";
  expect(dashboardBrowserSpec("live", profile)).toBe("shared_auth_install_return_test.ts");
  expect(dashboardBrowserSpec("live", undefined)).toBe("dashboard_test.ts");
  expect(dashboardBrowserSpec("portable", profile)).toBe("dashboard_test.ts");
  expect(dashboardBrowserSpec("public-live", profile)).toBe("dashboard_test.ts");
});

test("portable builds stay distinct concurrently and each run removes only its own dist", async () => {
  const directory = await mkdtemp(join(tmpdir(), "takosumi-portable-build-test-"));
  const untouched = join(directory, "other-output");
  await writeFile(untouched, "leave this alone\n", "utf8");
  const rendezvous = Promise.withResolvers<void>();
  const results = new Map<string, string>();
  let ready = 0;
  const build = async (distRoot: string, value: string) => {
    await mkdir(distRoot, { recursive: true });
    await writeFile(join(distRoot, "index.html"), value, "utf8");
  };
  const run = async (distRoot: string) => {
    results.set(distRoot, await readFile(join(distRoot, "index.html"), "utf8"));
    ready++;
    if (ready === 2) rendezvous.resolve();
    await rendezvous.promise;
    expect(existsSync(distRoot)).toBe(true);
    return distRoot;
  };
  try {
    const [first, second] = await Promise.all([
      withPortableDashboardBuild({ temporaryRoot: directory, build: distRoot => build(distRoot, "first"), run }),
      withPortableDashboardBuild({ temporaryRoot: directory, build: distRoot => build(distRoot, "second"), run }),
    ]);
    expect(first).not.toBe(second);
    expect(results.size).toBe(2);
    expect(new Set(results.values())).toEqual(new Set(["first", "second"]));
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(false);
    expect(await readFile(untouched, "utf8")).toBe("leave this alone\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("portable build failures and browser failures clean only their own dist", async () => {
  const directory = await mkdtemp(join(tmpdir(), "takosumi-portable-build-error-test-"));
  const untouched = join(directory, "other-output");
  await writeFile(untouched, "leave this alone\n", "utf8");
  let failedBuildRoot = "";
  let failedRunRoot = "";
  try {
    await expect(withPortableDashboardBuild({
      temporaryRoot: directory,
      build: async distRoot => { failedBuildRoot = dirname(distRoot); await mkdir(distRoot); throw new Error("synthetic build failure"); },
      run: () => { throw new Error("build failure must not run browser"); },
    })).rejects.toThrow("synthetic build failure");
    expect(existsSync(failedBuildRoot)).toBe(false);
    await expect(withPortableDashboardBuild({
      temporaryRoot: directory,
      build: async distRoot => {
        failedRunRoot = dirname(distRoot);
        await mkdir(distRoot);
        await writeFile(join(distRoot, "index.html"), "synthetic dashboard", "utf8");
      },
      run: () => { throw new Error("synthetic browser failure"); },
    })).rejects.toThrow("synthetic browser failure");
    expect(existsSync(failedRunRoot)).toBe(false);
    expect(await readFile(untouched, "utf8")).toBe("leave this alone\n");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("live storage state rejects repository-local files and symlink escapes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "takosumi-dashboard-e2e-"));
  const repositoryDirectory = await mkdtemp(
    join(repoRoot, ".tmp-dashboard-e2e-"),
  );
  try {
    const externalState = join(directory, "storage-state.json");
    await writeFile(externalState, "{}\n", "utf8");
    expect(resolveExternalStorageState(repoRoot, externalState)).toBe(
      realpathSync(externalState),
    );

    const repositoryState = join(repositoryDirectory, "storage-state.json");
    await writeFile(repositoryState, "{}\n", "utf8");
    expect(() => resolveExternalStorageState(repoRoot, repositoryState)).toThrow(
      /outside the repository\/worktree/u,
    );

    const symlinkState = join(directory, "symlink-state.json");
    await symlink(externalState, symlinkState);
    expect(() => resolveExternalStorageState(repoRoot, symlinkState)).toThrow(
      /must not use a symlink/u,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
    await rm(repositoryDirectory, {
      recursive: true,
      force: true,
    });
  }
});

test("traffic policy keeps live optional probes but fails required routes and 5xx", () => {
  const origin = "https://dashboard.example.test";
  expect(
    shouldRecordResponseFailure(
      "portable",
      origin,
      `${origin}/api/v1/unexpected-404`,
      404,
    ),
  ).toBe(true);
  expect(
    shouldRecordResponseFailure(
      "portable",
      origin,
      `${origin}/assets/missing.js`,
      404,
    ),
  ).toBe(true);
  expect(
    shouldRecordResponseFailure(
      "live",
      origin,
      `${origin}/v1/optional-capability-probe`,
      404,
    ),
  ).toBe(false);
  expect(
    shouldRecordResponseFailure(
      "live",
      origin,
      `${origin}/api/v1/dashboard/bootstrap?includeWorkspaces=true`,
      404,
    ),
  ).toBe(true);
  expect(
    shouldRecordResponseFailure(
      "live",
      origin,
      "https://api.example.test/health",
      503,
    ),
  ).toBe(true);
  expect(shouldRecordRequestFailure("https://dashboard.example.test/api")).toBe(
    true,
  );
  expect(shouldRecordRequestFailure("data:text/plain,offline")).toBe(false);
});

test("mutation telemetry ignores external RUM and non-control-plane requests", () => {
  const origin = "https://app-staging.takosumi.com";
  expect(
    shouldRecordControlPlaneMutation(
      "live",
      origin,
      `${origin}/cdn-cgi/rum`,
      "POST",
    ),
  ).toBe(false);
  expect(
    shouldRecordControlPlaneMutation(
      "live",
      origin,
      `${origin}/api/v1/sources`,
      "POST",
    ),
  ).toBe(true);
  expect(
    shouldRecordControlPlaneMutation(
      "live",
      origin,
      `${origin}/v1/optional-mutation-probe`,
      "DELETE",
    ),
  ).toBe(true);
  expect(
    shouldRecordControlPlaneMutation(
      "live",
      origin,
      "https://store.example.test/api/v1/sources",
      "POST",
    ),
  ).toBe(false);
  expect(
    shouldRecordControlPlaneMutation(
      "live",
      origin,
      `${origin}/api/v1/workspaces`,
      "GET",
    ),
  ).toBe(false);
});

test("live Version evidence rejects missing and substituted response headers", () => {
  const origin = "https://app-staging.takosumi.com";
  const expected = "00000000-0000-4000-8000-000000000001";
  expect(
    requiresLiveWorkerVersionHeader(
      "live",
      origin,
      `${origin}/api/v1/workspaces`,
      "xhr",
    ),
  ).toBe(true);
  expect(
    requiresLiveWorkerVersionHeader(
      "public-live",
      origin,
      `${origin}/cdn-cgi/rum`,
      "fetch",
    ),
  ).toBe(false);
  expect(
    isPublicLiveTelemetryRequest(origin, `${origin}/cdn-cgi/rum?`),
  ).toBe(true);
  expect(
    workerVersionHeaderFailure({
      mode: "live",
      origin,
      url: `${origin}/api/v1/workspaces`,
      resourceType: "xhr",
      expectedWorkerVersionId: expected,
      observedWorkerVersionId: null,
    }),
  ).toMatch(/observed <missing>/u);
  expect(
    workerVersionHeaderFailure({
      mode: "live",
      origin,
      url: `${origin}/api/v1/workspaces`,
      resourceType: "xhr",
      expectedWorkerVersionId: expected,
      observedWorkerVersionId: "00000000-0000-4000-8000-000000000002",
    }),
  ).toMatch(/expected x-takosumi-version-id/u);
  expect(
    workerVersionHeaderFailure({
      mode: "live",
      origin,
      url: `${origin}/assets/app-12345678.js`,
      resourceType: "script",
      expectedWorkerVersionId: expected,
      observedWorkerVersionId: null,
    }),
  ).toBeUndefined();
});

test("public-live binds every official-origin response to the exact Version", () => {
  const origin = "https://app.takosumi.com";
  const expected = "00000000-0000-4000-8000-000000000001";
  expect(
    requiresLiveWorkerVersionHeader(
      "public-live",
      origin,
      `${origin}/assets/app.js`,
      "script",
    ),
  ).toBe(true);
  expect(
    shouldRecordResponseFailure(
      "public-live",
      origin,
      `${origin}/missing.css`,
      404,
    ),
  ).toBe(true);
  expect(
    shouldRecordResponseFailure(
      "public-live",
      origin,
      `${origin}/sign-in`,
      302,
    ),
  ).toBe(true);
  expect(
    shouldRecordResponseFailure(
      "public-live",
      origin,
      `${origin}/api/v1/dashboard/bootstrap`,
      401,
    ),
  ).toBe(true);
  expect(
    isExpectedPublicBootstrapDenial({
      origin,
      urlValue: `${origin}/api/v1/dashboard/bootstrap?includeWorkspaces=false`,
      status: 401,
      contentType: "application/json; charset=utf-8",
    }),
  ).toBe(true);
  expect(
    isExpectedPublicBootstrapDenial({
      origin,
      urlValue: `${origin}/api/v1/dashboard/bootstrap?includeWorkspaces=true&workspaceLimit=50`,
      status: 401,
      contentType: "application/json",
    }),
  ).toBe(true);
  expect(
    isExpectedPublicBootstrapDenial({
      origin,
      urlValue: `${origin}/api/v1/dashboard/bootstrap?includeWorkspaces=true&workspaceLimit=51`,
      status: 401,
      contentType: "application/json",
    }),
  ).toBe(false);
  expect(
    isExpectedPublicBootstrapDenial({
      origin,
      urlValue: `${origin}/api/v1/dashboard/bootstrap`,
      status: 401,
      contentType: "application/json",
    }),
  ).toBe(false);
  expect(
    isExpectedPublicBootstrapDenial({
      origin,
      urlValue: `${origin}/api/v1/dashboard/bootstrap?includeWorkspaces=false`,
      status: 401,
      contentType: "text/html",
    }),
  ).toBe(false);
  expect(
    shouldRecordControlPlaneMutation(
      "public-live",
      origin,
      `${origin}/oauth/upstream/callback?code=one&state=two`,
      "GET",
    ),
  ).toBe(true);
  expect(
    shouldRecordControlPlaneMutation(
      "public-live",
      origin,
      `${origin}/api/v1/connections/oauth/helper/callback?code=one&state=two`,
      "GET",
    ),
  ).toBe(true);
  expect(
    shouldRecordControlPlaneMutation(
      "public-live",
      origin,
      `${origin}/api/v1/dashboard/bootstrap?includeWorkspaces=false`,
      "GET",
    ),
  ).toBe(false);
  expect(
    shouldRecordControlPlaneMutation(
      "public-live",
      origin,
      `${origin}/api/v1/dashboard/bootstrap?includeWorkspaces=true&workspaceLimit=50`,
      "GET",
    ),
  ).toBe(false);
  expect(
    shouldRecordControlPlaneMutation(
      "public-live",
      origin,
      `${origin}/api/v1/dashboard/bootstrap?includeWorkspaces=true&workspaceLimit=51`,
      "GET",
    ),
  ).toBe(true);
  expect(
    shouldRecordControlPlaneMutation(
      "public-live",
      origin,
      `${origin}/api/v1/dashboard/bootstrap`,
      "GET",
    ),
  ).toBe(true);
  expect(
    workerVersionHeaderFailure({
      mode: "public-live",
      origin,
      url: `${origin}/assets/app.js`,
      resourceType: "script",
      expectedWorkerVersionId: expected,
      observedWorkerVersionId: expected,
    }),
  ).toBeUndefined();
  expect(
    workerVersionHeaderFailure({
      mode: "public-live",
      origin,
      url: `${origin}/assets/app.js`,
      resourceType: "script",
      expectedWorkerVersionId: expected,
      observedWorkerVersionId: null,
    }),
  ).toMatch(/expected x-takosumi-version-id/u);
});

test("live OIDC and unauthenticated API evidence rejects the wrong response", () => {
  expect(() =>
    assertExpectedResponseUrl({
      route: "/.well-known/openid-configuration",
      expectedUrl:
        "https://app-staging.takosumi.com/.well-known/openid-configuration",
      observedUrl: "https://app-staging.takosumi.com/sign-in",
    }),
  ).toThrow(/expected response URL .*observed .*sign-in/u);
  expect(() =>
    assertExpectedRouteStatus({
      route: "/.well-known/openid-configuration",
      expectedStatus: 200,
      observedStatus: 401,
    }),
  ).toThrow(/expected status 200, observed 401/u);
  expect(() =>
    assertExpectedRouteStatus({
      route: "/api/v1/dashboard/bootstrap",
      expectedStatus: 401,
      observedStatus: 200,
    }),
  ).toThrow(/expected status 401, observed 200/u);
  expect(() =>
    assertExpectedWorkerVersionId({
      route: "/oauth/jwks",
      expectedWorkerVersionId: "00000000-0000-4000-8000-000000000001",
      observedWorkerVersionId: null,
    }),
  ).toThrow(/missing x-takosumi-version-id/u);
});
