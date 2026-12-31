import { resolve } from "node:path";
import { withPortableDashboardBuild } from "./dashboard-browser-e2e/portable-build.ts";
import {
  dashboardBrowserSpec,
  resolveExternalStorageState,
  validateExpectedWorkerVersionId,
} from "./dashboard-browser-e2e/live-inputs.ts";

const selectedMode = process.argv[2] ?? "";
const installReturnProfile = selectedMode === "shared-auth-install-return";
const sharedStagingSignedOut = selectedMode === "shared-staging-signed-out";
const mode = installReturnProfile ? "live" : sharedStagingSignedOut ? "public-live" : selectedMode;
if (mode !== "portable" && mode !== "live" && mode !== "public-live") {
  throw new Error(
    "usage: bun scripts/run-dashboard-browser-e2e.ts <portable|live|public-live> [-- --playwright-args] | shared-auth-install-return | shared-staging-signed-out",
  );
}

const repoRoot = resolve(import.meta.dir, "..");
const spec = `tests/dashboard/e2e/${dashboardBrowserSpec(mode, selectedMode)}`;
const config = "tests/dashboard/e2e/playwright.config.ts";
const extraArgs = process.argv.slice(3);
if (extraArgs[0] === "--") extraArgs.shift();
if ((installReturnProfile || sharedStagingSignedOut) && extraArgs.length > 0) {
  throw new Error(`${selectedMode} uses a fixed single-test selection and accepts no Playwright arguments`);
}

/** Allow the read-only public profile to be run without shell env mutation. */
if (mode === "public-live") {
  const publicArgs: string[] = [];
  for (let index = 0; index < extraArgs.length; index += 1) {
    const arg = extraArgs[index]!;
    const match = arg.match(
      /^--(?:base-url|expected-worker-version-id|worker-version-id)=(.*)$/u,
    );
    if (match) {
      const key = arg.startsWith("--base-url")
        ? "TAKOSUMI_E2E_BASE_URL"
        : "TAKOSUMI_E2E_EXPECTED_WORKER_VERSION_ID";
      process.env[key] = match[1];
      continue;
    }
    if (
      arg === "--base-url" ||
      arg === "--expected-worker-version-id" ||
      arg === "--worker-version-id"
    ) {
      const value = extraArgs[index + 1];
      if (!value || value.startsWith("--")) {
        throw new Error(`${arg} requires a value`);
      }
      process.env[
        arg === "--base-url"
          ? "TAKOSUMI_E2E_BASE_URL"
          : "TAKOSUMI_E2E_EXPECTED_WORKER_VERSION_ID"
      ] = value;
      index += 1;
      continue;
    }
    publicArgs.push(arg);
  }
  extraArgs.splice(0, extraArgs.length, ...publicArgs);
}

if (mode === "live") {
  const required = [
    "TAKOSUMI_E2E_BASE_URL",
    "TAKOSUMI_E2E_STORAGE_STATE",
    ...(installReturnProfile ? [] : [
      "TAKOSUMI_E2E_WORKSPACE_NAME",
      "TAKOSUMI_E2E_SWITCH_WORKSPACE_NAME",
      "TAKOSUMI_E2E_APP_NAME",
      "TAKOSUMI_E2E_APP_URL",
      "TAKOSUMI_E2E_OBJECT_BUCKET_NAME",
    ]),
    "TAKOSUMI_E2E_EXPECTED_WORKER_VERSION_ID",
  ];
  const missing = required.filter((name) => !process.env[name]?.trim());
  if (missing.length > 0) {
    throw new Error(
      `live dashboard browser E2E is fail-closed; missing: ${missing.join(", ")}`,
    );
  }
  const storageState = resolveExternalStorageState(
    repoRoot,
    process.env.TAKOSUMI_E2E_STORAGE_STATE!.trim(),
  );
  process.env.TAKOSUMI_E2E_STORAGE_STATE = storageState;
  process.env.TAKOSUMI_E2E_EXPECTED_WORKER_VERSION_ID =
    validateExpectedWorkerVersionId(
      process.env.TAKOSUMI_E2E_EXPECTED_WORKER_VERSION_ID!.trim(),
    );
  if (installReturnProfile) {
    const required = [
      "TAKOSUMI_E2E_SHARED_AUTH_ISSUER_ORIGIN",
      "TAKOSUMI_E2E_EXPECTED_ISSUER_VERSION_ID",
      "TAKOSUMI_E2E_EXPECTED_ACCOUNT_ID",
      "TAKOSUMI_E2E_INSTALL_RETURN_QUERY",
    ];
    const missing = required.filter((name) => !process.env[name]?.trim());
    if (missing.length > 0) {
      throw new Error(
        `shared-auth-install-return is fail-closed; missing: ${missing.join(", ")}`,
      );
    }
    const baseUrl = process.env.TAKOSUMI_E2E_BASE_URL!.trim();
    if (!["https://app-staging.takosumi.com", "https://app-staging.takosumi.com/"].includes(baseUrl) ||
      process.env.TAKOSUMI_E2E_SHARED_AUTH_ISSUER_ORIGIN!.trim() !== "https://auth-staging.takos.jp") {
      throw new Error("shared-auth-install-return requires the pinned staging app and issuer origins");
    }
    validateExpectedWorkerVersionId(
      process.env.TAKOSUMI_E2E_EXPECTED_ISSUER_VERSION_ID!.trim(),
    );
  }
} else if (mode === "public-live") {
  const required = [
    "TAKOSUMI_E2E_BASE_URL",
    "TAKOSUMI_E2E_EXPECTED_WORKER_VERSION_ID",
  ];
  const missing = required.filter((name) => !process.env[name]?.trim());
  if (missing.length > 0) {
    throw new Error(
      `public live dashboard browser E2E is fail-closed; missing: ${missing.join(", ")}`,
    );
  }
  let baseUrl: URL;
  try {
    baseUrl = new URL(process.env.TAKOSUMI_E2E_BASE_URL!.trim());
  } catch {
    throw new Error("TAKOSUMI_E2E_BASE_URL must be an absolute http(s) URL");
  }
  if (baseUrl.protocol !== "http:" && baseUrl.protocol !== "https:") {
    throw new Error("TAKOSUMI_E2E_BASE_URL must use http or https");
  }
  if (baseUrl.username || baseUrl.password) {
    throw new Error(
      "TAKOSUMI_E2E_BASE_URL must not contain credentials; public live is unauthenticated",
    );
  }
  process.env.TAKOSUMI_E2E_BASE_URL = baseUrl.toString().replace(/\/$/u, "");
  process.env.TAKOSUMI_E2E_EXPECTED_WORKER_VERSION_ID =
    validateExpectedWorkerVersionId(
      process.env.TAKOSUMI_E2E_EXPECTED_WORKER_VERSION_ID!.trim(),
    );
  if (sharedStagingSignedOut) {
    const issuer = process.env.TAKOSUMI_E2E_SHARED_AUTH_ISSUER_ORIGIN?.trim();
    const issuerVersion = process.env.TAKOSUMI_E2E_EXPECTED_ISSUER_VERSION_ID?.trim();
    if (!issuer || !issuerVersion) {
      throw new Error("shared-staging-signed-out requires TAKOSUMI_E2E_SHARED_AUTH_ISSUER_ORIGIN and TAKOSUMI_E2E_EXPECTED_ISSUER_VERSION_ID");
    }
    if (baseUrl.href !== "https://app-staging.takosumi.com/" || issuer !== "https://auth-staging.takos.jp") {
      throw new Error("shared-staging-signed-out requires the exact staging app and issuer origins");
    }
    process.env.TAKOSUMI_E2E_EXPECTED_ISSUER_VERSION_ID =
      validateExpectedWorkerVersionId(issuerVersion, "TAKOSUMI_E2E_EXPECTED_ISSUER_VERSION_ID");
  }
}

async function runPlaywright(portableDistRoot?: string): Promise<number> {
  const child = Bun.spawn(
    [
      "bunx",
      "playwright",
      "test",
      spec,
      `--config=${config}`,
      `--project=${mode}`,
      ...(installReturnProfile || sharedStagingSignedOut
        ? ["--grep", installReturnProfile
            ? "a new RP login from existing issuer SSO returns the exact install context"
            : "shared staging signed-out public OIDC handoff"]
        : extraArgs),
    ],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        ...(portableDistRoot ? { TAKOSUMI_E2E_DIST_ROOT: portableDistRoot } : {}),
        TAKOSUMI_E2E_MODE: mode,
        TAKOSUMI_E2E_INSTALL_RETURN_PROFILE: installReturnProfile
          ? "shared-auth-install-return"
          : "",
        TAKOSUMI_E2E_SHARED_STAGING_SIGNED_OUT_PROFILE: sharedStagingSignedOut ? "1" : "",
      },
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  return await child.exited;
}

function buildPortableDashboard(distRoot: string): void {
  const build = Bun.spawnSync(
    [process.execPath, "run", "build", "--", "--outDir", distRoot],
    {
      cwd: resolve(repoRoot, "dashboard"),
      env: process.env,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (build.exitCode !== 0) {
    process.stdout.write(build.stdout);
    process.stderr.write(build.stderr);
    throw new Error(`portable dashboard browser build failed (exit ${build.exitCode})`);
  }
}

process.exitCode = mode === "portable"
  ? await withPortableDashboardBuild({ build: buildPortableDashboard, run: runPlaywright })
  : await runPlaywright();
