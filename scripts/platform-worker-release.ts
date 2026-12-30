import { stableInstallReleases, stagingInstallReleases } from "../deploy/platform/reviewed-store-installations.ts";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  chmodSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  type BigIntStats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { isCredentialRecipeRenewableEnv } from "../contract/credential-recipes.ts";
import { parseTakoformV1PresetHosts } from "../core/api/takoform_v1_direct_login.ts";
import { parseStandaloneAccountOrigin } from "../deploy/platform/browser-billing.ts";
import { platformExtensionRoutes } from "../deploy/platform/platform_extensions.ts";
import { REFERENCE_PROVIDER_RENEWABLE_ENV_CAPABILITIES } from "../providers/credential-recipes.generated.ts";
import { lineageVerdict } from "./lib/deploy-lineage.ts";
import {
  assertCustomerRunnerDependencyVersions,
  customerRunnerPinFromConfig,
  customerRunnerPinsFromConfig,
  customerRunnerPlatformControlDatabase,
  customerRunnerPredecessorSource,
  CUSTOMER_RUNNER_AUTHORITY_SERVICE,
  CUSTOMER_RUNNER_HOST_SERVICE,
  CUSTOMER_RUNNER_PLATFORM_BINDING,
} from "./platform-customer-runner.ts";
import {
  assertPlatformLoginAdmission,
  PlatformLoginStartReadbackError,
  platformLoginAdmissionPredecessorSource,
  platformRateLimitBindings,
  verifyPlatformLoginStart,
} from "./platform-login-admission.ts";
import { AUTH_PRODUCTION_ISSUER, AUTH_PRODUCTION_WORKER, AUTH_STAGING_ISSUER, AUTH_STAGING_WORKER } from "../deploy/accounts-cloudflare/src/staging-target.ts";
import { AUTH_PRODUCTION_HOSTED_CLIENT, AUTH_PRODUCTION_PUBLIC_CLIENTS,
  AUTH_STAGING_HOSTED_CLIENT, AUTH_STAGING_PUBLIC_CLIENTS } from "../deploy/accounts-cloudflare/src/auth-target.ts";
import {
  assertPlatformReleaseConfigPathless,
  assertPlatformReleaseSourcePinMatchesCheckout,
  injectPlatformSourcePaths,
  platformReleaseSourceAuthorityDigest,
  platformReleaseSourcePinPath,
  readPlatformReleaseSourcePin,
  resolvePlatformReleaseSourceAuthority,
  sameGitRemote,
  type PlatformReleaseSourcePin,
} from "./lib/platform-release-source.ts";
import {
  PLATFORM_BINDINGS,
  platformBindingNames,
} from "../deploy/accounts-cloudflare/src/bindings-check.ts";
import {
  isPublishedRunnerImageBuildRecord,
  isRunnerImageRuntimeInputPlanProof,
  runnerImageRuntimeInputPlanProofFromBuildRecord,
  type RunnerImageRuntimeInputPlanProof,
} from "./runner-image-release-contract.ts";
import {
  assertStageTopologyProtectedBindings,
  assertStageTopologyTarget,
} from "./platform-stage-topology.ts";
import { assertServingStateExportReviewClass, assertStateExportReviewConfigTransition, assertStateExportReviewVersionTransition, verifyStateExportReviewReadback } from "./platform-state-export-review.ts";

export {
  injectPlatformSourcePaths,
  parsePlatformReleaseSourcePin,
  platformReleaseSourcePinPath,
  readPlatformReleaseSourcePin,
  sameGitRemote,
} from "./lib/platform-release-source.ts";
export type { PlatformReleaseSourcePin } from "./lib/platform-release-source.ts";
export { customerRunnerPredecessorSource } from "./platform-customer-runner.ts";

const ROOT = resolve(import.meta.dir, "..");
const WRANGLER = resolve(ROOT, "node_modules/.bin/wrangler");
const MAX_OUTPUT = 64 * 1024 * 1024;
const NATIVE_CONTAINER_MAX_OUTPUT = 1024 * 1024;
const NATIVE_CONTAINER_TIMEOUT_MS = 20_000;
const CLOUDFLARE_API_ORIGIN = "https://api.cloudflare.com";
// Dashboard bundling can legitimately exceed three minutes on the production
// operator host while the portable suite and Wrangler share the same filesystem.
// Keep the release bounded, but do not turn a slow, otherwise successful build
// into an opaque pre-mutation refusal.
const COMMAND_TIMEOUT_MS = 600_000;
const SHA256 = /^sha256:[0-9a-f]{64}$/u;
const COMMIT = /^[0-9a-f]{40}$/u;
const VERSION = /^[0-9a-f]{8}-[0-9a-f-]{27,}$/u;
const RUNNER_IMAGE =
  /^registry\.cloudflare\.com\/[0-9a-f]{32}\/takosumi-runner@sha256:[0-9a-f]{64}$/u;
// Projected from the one binding authority, not restated. This list used to
// hold six names and neither R2 nor the Durable Objects, and nothing compared
// it with the readiness list, the shipped template, or the local substrate.
const REQUIRED_BINDINGS = platformBindingNames("officialRelease");

export type DashboardAssetSeal = Readonly<{
  digest: string;
  entries: readonly Readonly<{
    path: string;
    size: number;
    sha256: string;
  }>[];
}>;

export type DashboardAssetSealRuntime = Readonly<{
  afterFileOpen?: (path: string) => void;
}>;

export type PlatformMutationFence = Readonly<{
  outcome: "unknown" | "accepted";
  versionId: string | null;
}>;

export type PlatformContainerState = Readonly<{
  id: string;
  name: string;
  state: string;
  image: string;
  version: string | number;
  hasActiveRollout: boolean;
  health: Readonly<{
    failed: number;
    starting: number;
    scheduling: number;
    errorCount: number;
  }>;
}>;

export type PlatformExecutionEvidenceReleasePins = Readonly<{
  readonly controllerArtifactDigest: `sha256:${string}`;
  readonly runnerArtifactDigest: `sha256:${string}`;
  readonly executorArtifactDigest: `sha256:${string}`;
}>;

const EXECUTION_EVIDENCE_DIGEST_ENV_NAMES = [
  "TAKOSUMI_CONTROLLER_ARTIFACT_DIGEST",
  "TAKOSUMI_RUNNER_ARTIFACT_DIGEST",
  "TAKOSUMI_EXECUTOR_ARTIFACT_DIGEST",
] as const;

export function dashboardAssetTreeSeal(
  root: string,
  runtime: DashboardAssetSealRuntime = {},
): DashboardAssetSeal {
  const absoluteRoot = resolve(root);
  let rootInfo: ReturnType<typeof lstatSync>;
  try {
    rootInfo = lstatSync(absoluteRoot);
  } catch {
    throw new Error("platform_worker_release_asset_tree_invalid");
  }
  if (
    rootInfo.isSymbolicLink() ||
    !rootInfo.isDirectory() ||
    realpathSync(absoluteRoot) !== absoluteRoot
  ) {
    throw new Error("platform_worker_release_asset_tree_invalid");
  }
  const entries: Array<{
    path: string;
    size: number;
    sha256: string;
  }> = [];
  const visitDirectory = (directory: string): void => {
    const before = lstatSync(directory, { bigint: true });
    if (
      before.isSymbolicLink() ||
      !before.isDirectory() ||
      realpathSync(directory) !== directory
    ) {
      throw new Error("platform_worker_release_asset_tree_invalid");
    }
    const names = readdirSync(directory).sort(codePointCompare);
    for (const name of names) {
      const path = resolve(directory, name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) {
        throw new Error("platform_worker_release_asset_tree_invalid");
      }
      if (info.isDirectory()) {
        visitDirectory(path);
        continue;
      }
      if (!info.isFile() || realpathSync(path) !== path) {
        throw new Error("platform_worker_release_asset_tree_invalid");
      }
      const bytes = readStablePhysicalAsset(path, runtime);
      entries.push({
        path: relative(absoluteRoot, path).replaceAll("\\", "/"),
        size: bytes.byteLength,
        sha256: digest(bytes),
      });
    }
    const after = lstatSync(directory, { bigint: true });
    if (!samePhysicalIdentity(before, after)) {
      throw new Error("platform_worker_release_asset_tree_invalid");
    }
  };
  visitDirectory(absoluteRoot);
  entries.sort((left, right) => codePointCompare(left.path, right.path));
  if (entries.length === 0) {
    throw new Error("platform_worker_release_asset_tree_invalid");
  }
  return {
    digest: digest(
      new TextEncoder().encode(
        JSON.stringify({
          kind: "takosumi.dashboard-asset-tree@v1",
          entries,
        }),
      ),
    ),
    entries,
  };
}

function readStablePhysicalAsset(
  path: string,
  runtime: DashboardAssetSealRuntime,
): Uint8Array {
  const pathBefore = lstatSync(path, { bigint: true });
  if (
    pathBefore.isSymbolicLink() ||
    !pathBefore.isFile() ||
    pathBefore.nlink !== 1n
  ) {
    throw new Error("platform_worker_release_asset_tree_invalid");
  }
  const descriptor = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    const openedBefore = fstatSync(descriptor, { bigint: true });
    if (
      !openedBefore.isFile() ||
      !samePhysicalIdentity(pathBefore, openedBefore)
    ) {
      throw new Error("platform_worker_release_asset_tree_invalid");
    }
    runtime.afterFileOpen?.(path);
    const bytes = readFileSync(descriptor);
    const openedAfter = fstatSync(descriptor, { bigint: true });
    const pathAfter = lstatSync(path, { bigint: true });
    if (
      BigInt(bytes.byteLength) !== openedBefore.size ||
      !samePhysicalIdentity(openedBefore, openedAfter) ||
      !samePhysicalIdentity(openedAfter, pathAfter) ||
      realpathSync(path) !== path
    ) {
      throw new Error("platform_worker_release_asset_tree_invalid");
    }
    return bytes;
  } finally {
    closeSync(descriptor);
  }
}

function samePhysicalIdentity(
  left: BigIntStats,
  right: BigIntStats,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function codePointCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function parseDeployedVersion(output: string): string {
  const matches = [
    ...output.matchAll(
      /(?:^|\n)Current Version ID:\s*([0-9a-f]{8}-[0-9a-f-]{27,})(?:\r?$)/gmu,
    ),
  ];
  if (
    matches.length !== 1 ||
    typeof matches[0]?.[1] !== "string" ||
    !VERSION.test(matches[0][1])
  ) {
    throw new Error("platform_worker_release_emitted_version_invalid");
  }
  return matches[0][1];
}

export function parseUploadedVersion(output: string): string {
  const matches = [
    ...output.matchAll(
      /(?:^|\n)Worker Version ID:\s*([0-9a-f]{8}-[0-9a-f-]{27,})(?:\r?$)/gmu,
    ),
  ];
  if (
    matches.length !== 1 ||
    typeof matches[0]?.[1] !== "string" ||
    !VERSION.test(matches[0][1])
  ) {
    throw new Error("platform_worker_code_emitted_version_invalid");
  }
  return matches[0][1];
}

export function platformMutationAction(
  fence: PlatformMutationFence | null,
): "deploy" | "reconcile" {
  return fence === null ? "deploy" : "reconcile";
}

export function platformWorkerDeployArguments(
  configPath: string,
  releaseTag: string,
  releaseMessage: string,
  sealedEntrypointPath?: string,
): readonly string[] {
  const forwardIdentity =
    /^tks-(?:stg|prod)-[0-9a-f]{48}$/u.test(releaseTag) &&
    /^takosumi-platform-release sha256:[0-9a-f]{64}$/u.test(releaseMessage);
  const restoreIdentity =
    /^tks-rst-[0-9a-f]{48}$/u.test(releaseTag) &&
    /^takosumi-platform-restore sha256:[0-9a-f]{64}$/u.test(releaseMessage);
  if (
    !isAbsolute(configPath) ||
    (!forwardIdentity && !restoreIdentity) ||
    (sealedEntrypointPath !== undefined && !isAbsolute(sealedEntrypointPath))
  ) {
    throw new Error("platform_worker_release_deploy_identity_invalid");
  }
  return [
    WRANGLER,
    "deploy",
    ...(sealedEntrypointPath
      ? [sealedEntrypointPath, "--no-bundle"]
      : []),
    "--config",
    configPath,
    "--tag",
    releaseTag,
    "--message",
    releaseMessage,
    "--containers-rollout",
    "immediate",
    "--strict",
  ];
}

/**
 * Refuse to release from a checkout that is not the pinned source.
 *
 * This is what makes `ROOT` derive from the pinned commit rather than from
 * `import.meta.dir`: a tool running in the wrong tree stops here and is told
 * the exact command that materializes the right one, instead of quietly
 * publishing whatever happened to be beside it.
 */
export function assertPinnedSourceRoot(pin: PlatformReleaseSourcePin): void {
  const head = git(["rev-parse", "HEAD"]).trim();
  const origin = git(["remote", "get-url", "origin"]).trim();
  assertPlatformReleaseSourcePinMatchesCheckout(pin, {
    repository: origin,
    commit: head,
  });
}

/**
 * Materialize the pinned remote default branch as a fresh disposable checkout.
 *
 * The remote default branch tip must be the pinned commit. The checkout remains
 * attached to that tracking branch because the release lineage guard refuses a
 * detached HEAD; an older commit or a synthetic local branch cannot bypass it.
 * The build toolchain still has to be installed there, which is why this is a
 * separate step an operator runs rather than something the release does silently
 * mid-plan.
 */
export async function materializePinnedSource(
  pin: PlatformReleaseSourcePin,
  into: string,
): Promise<void> {
  if (!isAbsolute(into)) {
    throw new Error("platform_worker_release_source_materialize_invalid");
  }
  if (existsSync(into) && readdirSync(into).length !== 0) {
    throw new Error("platform_worker_release_source_materialize_invalid");
  }
  mkdirSync(into, { recursive: true, mode: 0o700 });
  await requiredCommand(["git", "init", "--quiet", into]);
  await requiredCommand(["git", "-C", into, "remote", "add", "origin", pin.repository]);
  const remoteHead = parseRemoteDefaultBranch(
    (
      await requiredCommand([
        "git",
        "-C",
        into,
        "ls-remote",
        "--symref",
        "origin",
        "HEAD",
      ])
    ).stdout,
  );
  if (remoteHead.commit !== pin.commit) {
    throw new Error("platform_worker_release_source_materialize_invalid");
  }
  await requiredCommand([
    "git",
    "-C",
    into,
    "check-ref-format",
    "--branch",
    remoteHead.branch,
  ]);
  await requiredCommand([
    "git",
    "-C",
    into,
    "fetch",
    "--quiet",
    "--depth",
    "1",
    "--no-tags",
    "origin",
    `${remoteHead.ref}:refs/remotes/origin/${remoteHead.branch}`,
  ]);
  const fetchedTip = (
    await requiredCommand([
      "git",
      "-C",
      into,
      "rev-parse",
      `refs/remotes/origin/${remoteHead.branch}`,
    ])
  ).stdout.trim();
  if (fetchedTip !== pin.commit) {
    throw new Error("platform_worker_release_source_materialize_invalid");
  }
  await requiredCommand([
    "git",
    "-C",
    into,
    "checkout",
    "--quiet",
    "--track",
    "-b",
    remoteHead.branch,
    `refs/remotes/origin/${remoteHead.branch}`,
  ]);
  const head = (
    await requiredCommand(["git", "-C", into, "rev-parse", "HEAD"])
  ).stdout.trim();
  const branch = (
    await requiredCommand(["git", "-C", into, "symbolic-ref", "--short", "HEAD"])
  ).stdout.trim();
  const upstream = (
    await requiredCommand([
      "git",
      "-C",
      into,
      "rev-parse",
      "--abbrev-ref",
      "--symbolic-full-name",
      "@{upstream}",
    ])
  ).stdout.trim();
  const status = (
    await requiredCommand([
      "git",
      "-C",
      into,
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
    ])
  ).stdout.trim();
  const currentRemoteHead = parseRemoteDefaultBranch(
    (
      await requiredCommand([
        "git",
        "-C",
        into,
        "ls-remote",
        "--symref",
        "origin",
        "HEAD",
      ])
    ).stdout,
  );
  if (
    head !== pin.commit ||
    branch !== remoteHead.branch ||
    upstream !== `origin/${remoteHead.branch}` ||
    status !== "" ||
    currentRemoteHead.ref !== remoteHead.ref ||
    currentRemoteHead.commit !== pin.commit
  ) {
    throw new Error("platform_worker_release_source_materialize_invalid");
  }
}

function parseRemoteDefaultBranch(output: string): Readonly<{
  ref: string;
  branch: string;
  commit: string;
}> {
  const lines = output.trim().split("\n");
  const symrefs = lines.flatMap((line) => {
    const match = /^ref:\s+(refs\/heads\/(\S+))\s+HEAD$/u.exec(line.trim());
    return match ? [{ ref: match[1]!, branch: match[2]! }] : [];
  });
  const commits = lines.flatMap((line) => {
    const match = /^([0-9a-f]{40})\s+HEAD$/u.exec(line.trim());
    return match ? [match[1]!] : [];
  });
  if (symrefs.length !== 1 || commits.length !== 1) {
    throw new Error("platform_worker_release_source_materialize_invalid");
  }
  return { ...symrefs[0]!, commit: commits[0]! };
}

export function platformSealedConfigProjection(
  source: string,
  originalConfigPath: string,
  sealedConfigPath: string,
  sealedEntrypointPath: string,
  sealedAssetsPath: string,
): string {
  for (const path of [
    originalConfigPath,
    sealedConfigPath,
    sealedEntrypointPath,
    sealedAssetsPath,
  ]) {
    if (!isAbsolute(path)) {
      throw new Error("platform_worker_release_sealed_config_invalid");
    }
  }
  const entry = relative(dirname(sealedConfigPath), sealedEntrypointPath);
  const assets = relative(dirname(sealedConfigPath), sealedAssetsPath);
  if (
    entry === "" ||
    assets === "" ||
    entry.startsWith("..") ||
    assets.startsWith("..") ||
    isAbsolute(entry) ||
    isAbsolute(assets)
  ) {
    throw new Error("platform_worker_release_sealed_config_invalid");
  }
  return injectPlatformSourcePaths(source, entry, assets);
}

/**
 * Bind terminal-mutation evidence to the exact release closure. The first two
 * identities intentionally share the SHA-256 of the sealed Worker entry
 * bytes; the executor identity is the immutable OCI digest of the runner image
 * declared by the realized config. No labels, mutable tags, or Worker Version
 * UUIDs are accepted here.
 */
export function platformExecutionEvidenceReleasePins(
  sealedEntrypointBytes: Uint8Array,
  runnerImage: string,
): PlatformExecutionEvidenceReleasePins {
  if (
    sealedEntrypointBytes.byteLength === 0 ||
    !RUNNER_IMAGE.test(runnerImage)
  ) {
    throw new Error(
      "platform_worker_release_execution_evidence_authority_invalid",
    );
  }
  const executorArtifactDigest = runnerImage.slice(
    runnerImage.lastIndexOf("@") + 1,
  );
  if (!SHA256.test(executorArtifactDigest)) {
    throw new Error(
      "platform_worker_release_execution_evidence_authority_invalid",
    );
  }
  const sealedEntrypointDigest = digest(
    sealedEntrypointBytes,
  ) as `sha256:${string}`;
  return {
    controllerArtifactDigest: sealedEntrypointDigest,
    runnerArtifactDigest: sealedEntrypointDigest,
    executorArtifactDigest: executorArtifactDigest as `sha256:${string}`,
  };
}

/**
 * Add release-tool evidence pins to a private projected config. A realized
 * operator config may not hand-author these identities: doing so would let a
 * mutable claim outlive the closure that is actually uploaded.
 */
export function injectPlatformExecutionEvidencePins(
  source: string,
  pins: PlatformExecutionEvidenceReleasePins,
): string {
  for (const name of EXECUTION_EVIDENCE_DIGEST_ENV_NAMES) {
    if (new RegExp(`^${name}\\s*=`, "mu").test(source)) {
      throw new Error(
        "platform_worker_release_execution_evidence_authority_input_invalid",
      );
    }
  }
  const values = [
    pins.controllerArtifactDigest,
    pins.runnerArtifactDigest,
    pins.executorArtifactDigest,
  ] as const;
  const lines = EXECUTION_EVIDENCE_DIGEST_ENV_NAMES.map((name, index) => {
    const digestValue = values[index]!;
    if (!SHA256.test(digestValue)) {
      throw new Error(
        "platform_worker_release_execution_evidence_authority_invalid",
      );
    }
    return `${name} = ${JSON.stringify(digestValue)}`;
  }).join("\n");
  const varsHeading = /^\[vars\]\s*$/mu.exec(source);
  if (!varsHeading) {
    return `${source.trimEnd()}\n\n[vars]\n${lines}\n`;
  }
  const insertAt = varsHeading.index! + varsHeading[0].length;
  return `${source.slice(0, insertAt)}\n${lines}${source.slice(insertAt)}`;
}

function runnerImageForExecutionEvidence(source: string): string | undefined {
  if (!/^\[\[containers\]\]\s*$/mu.test(source)) return undefined;
  return platformRunnerImageRange(source).image;
}

/** The external staging Host still needs immutable execution evidence. Its
 * executor is the reviewed GHCR OpenTofu image, not the customer's Container
 * image or a fabricated local Container attachment. */
function customerRunnerExternalImageForEvidence(source: string): string | undefined {
  let config: unknown;
  try { config = Bun.TOML.parse(source); } catch {
    throw new Error("platform_worker_release_execution_evidence_authority_invalid");
  }
  if (!record(config)) return undefined;
  const pin = customerRunnerPinFromConfig(config, "staging");
  if (!pin) return undefined;
  if (!executionHostConfigured(config, "staging") || config.containers !== undefined ||
    !record(config.vars) || typeof config.vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE !== "string" ||
    !ghcrRunnerImage.test(config.vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE)) {
    throw new Error("platform_worker_release_execution_evidence_authority_invalid");
  }
  return config.vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE;
}

function executionEvidenceImageForSource(source: string): string | undefined {
  return runnerImageForExecutionEvidence(source) ?? customerRunnerExternalImageForEvidence(source);
}

function executionEvidencePinsForSource(source: string, sealedBytes: Uint8Array): PlatformExecutionEvidenceReleasePins | undefined {
  const local = runnerImageForExecutionEvidence(source);
  if (local) return platformExecutionEvidenceReleasePins(sealedBytes, local);
  const external = customerRunnerExternalImageForEvidence(source);
  if (!external) return undefined;
  if (sealedBytes.byteLength === 0) throw new Error("platform_worker_release_execution_evidence_authority_invalid");
  const sealedDigest = digest(sealedBytes) as `sha256:${string}`;
  return { controllerArtifactDigest: sealedDigest, runnerArtifactDigest: sealedDigest,
    executorArtifactDigest: external.slice(external.lastIndexOf("@") + 1) as `sha256:${string}` };
}

function executionEvidencePinsPresent(source: string): boolean {
  return EXECUTION_EVIDENCE_DIGEST_ENV_NAMES.every((name) =>
    new RegExp(`^${name}\\s*=`, "mu").test(source),
  );
}

function expectedPlatformSealedConfigSource(input: Readonly<{
  readonly source: string;
  readonly originalConfigPath: string;
  readonly sealedConfigPath: string;
  readonly sealedEntrypointPath: string;
  readonly sealedAssetsPath: string;
  readonly uploadEntrypointPath: string;
  readonly hasExecutionEvidencePins: boolean;
}>): string {
  if (!input.hasExecutionEvidencePins) {
    return platformSealedConfigProjection(
      input.source,
      input.originalConfigPath,
      input.sealedConfigPath,
      input.sealedEntrypointPath,
      input.sealedAssetsPath,
    );
  }
  const pins = executionEvidencePinsForSource(input.source, readStablePhysicalBytes(
    input.uploadEntrypointPath,
    "platform_worker_release_execution_evidence_authority_invalid",
  ));
  if (!pins) {
    throw new Error(
      "platform_worker_release_execution_evidence_authority_invalid",
    );
  }
  return platformSealedConfigProjection(
    injectPlatformExecutionEvidencePins(input.source, pins),
    input.originalConfigPath,
    input.sealedConfigPath,
    input.sealedEntrypointPath,
    input.sealedAssetsPath,
  );
}

/** Project exactly one OpenTofuRunnerObject image literal for reviewed restore. */
export function platformRestoreConfigProjection(
  source: string,
  predecessorImage: string,
): string {
  if (!RUNNER_IMAGE.test(predecessorImage)) {
    throw new Error("platform_worker_release_restore_image_invalid");
  }
  const image = platformRunnerImageRange(source);
  return `${source.slice(0, image.valueStart)}${predecessorImage}${source.slice(image.valueEnd)}`;
}

function platformRunnerImageRange(source: string): Readonly<{
  valueStart: number;
  valueEnd: number;
  image: string;
}> {
  const headings = [...source.matchAll(/^\[\[?[^\]\r\n]+\]?\]\s*$/gmu)];
  const runners: Array<{ start: number; end: number; body: string }> = [];
  for (const [index, heading] of headings.entries()) {
    if (heading[0] !== "[[containers]]") continue;
    const start = heading.index!;
    const end = headings[index + 1]?.index ?? source.length;
    const body = source.slice(start, end);
    if (/^class_name\s*=\s*"OpenTofuRunnerObject"\s*$/mu.test(body)) {
      runners.push({ start, end, body });
    }
  }
  if (runners.length !== 1) {
    throw new Error("platform_worker_release_restore_image_invalid");
  }
  const imageMatches = [
    ...runners[0]!.body.matchAll(/^image\s*=\s*"([^"]+)"\s*$/gmu),
  ];
  if (
    imageMatches.length !== 1 ||
    !RUNNER_IMAGE.test(imageMatches[0]![1]!)
  ) {
    throw new Error("platform_worker_release_restore_image_invalid");
  }
  const image = imageMatches[0]!;
  const valueStart = runners[0]!.start + image.index! + image[0].indexOf('"') + 1;
  const valueEnd = valueStart + image[1]!.length;
  return { valueStart, valueEnd, image: image[1]! };
}

export function assertPlatformRunnerImageProof(
  configSource: string,
  proof: unknown,
): asserts proof is RunnerImageRuntimeInputPlanProof {
  const image = platformRunnerImageRange(configSource).image;
  if (!isRunnerImageRuntimeInputPlanProof(proof, image)) {
    throw new Error("platform_worker_release_runner_image_proof_invalid");
  }
}

type PlatformMutationCheckpointRecord = Readonly<{
  kind: "takosumi.platform-worker-mutation-checkpoint@v1";
  planConfirmation: string;
  recordedAt: string;
  outcome: "unknown" | "accepted";
  versionId: string | null;
}>;

type PlatformRestoreCheckpointRecord = Readonly<{
  kind: "takosumi.platform-worker-restore-checkpoint@v1";
  planConfirmation: string;
  recordedAt: string;
  stage: "container" | "worker";
  outcome: "unknown" | "accepted";
  versionId: string | null;
}>;

export type PlatformRestoreFence = Readonly<{
  container?: PlatformMutationFence;
  worker?: PlatformMutationFence;
}>;

export function platformMutationCheckpointPath(
  planPath: string,
  confirmation: string,
): string {
  if (!isAbsolute(planPath) || !SHA256.test(confirmation)) {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  const canonicalPlan = realpathSync(planPath);
  assertPrivateFile(canonicalPlan);
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        readStablePhysicalBytes(
          canonicalPlan,
          "platform_worker_release_checkpoint_invalid",
        ),
      ),
    ) as unknown;
  } catch {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  if (
    !record(value) ||
    typeof value.checkpointPath !== "string" ||
    !isAbsolute(value.checkpointPath)
  ) {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  const checkpoint = resolve(value.checkpointPath);
  if (insideRoot(checkpoint)) {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  assertOutsideGitWorktree(checkpoint);
  return checkpoint;
}

export function platformRestoreCheckpointPath(
  planPath: string,
  confirmation: string,
): string {
  return `${platformMutationCheckpointPath(planPath, confirmation)}.restore`;
}

type PlatformRestoreLockIdentity = Readonly<{
  scope: string;
  directory: string;
  lockPath: string;
}>;

type PlatformRestoreLockFileIdentity = Readonly<{
  dev: string;
  ino: string;
  birthtimeNs: string;
}>;

type PlatformRestoreHostIdentity = Readonly<{
  machineIdSha256: string;
  pidNamespaceDev: string;
  pidNamespaceIno: string;
}>;

function platformRestoreLockIdentity(
  planPath: string,
  confirmation: string,
): PlatformRestoreLockIdentity {
  const checkpointPath = platformMutationCheckpointPath(planPath, confirmation);
  const scope = digest(
    new TextEncoder().encode(
      JSON.stringify({
        kind: "takosumi.platform-worker-restore-lock-scope@v1",
        checkpointPath,
        planConfirmation: confirmation,
      }),
    ),
  );
  return {
    scope,
    directory: dirname(checkpointPath),
    lockPath: `${checkpointPath}.restore-${scope.slice("sha256:".length)}.lock`,
  };
}

export function platformRestoreLockPath(
  planPath: string,
  confirmation: string,
): string {
  return platformRestoreLockIdentity(planPath, confirmation).lockPath;
}

/** Hold the plan-scoped restore authority across checkpoint and provider work. */
export async function withPlatformRestoreLock<T>(
  planPath: string,
  confirmation: string,
  operation: () => Promise<T>,
): Promise<T> {
  const identity = platformRestoreLockIdentity(planPath, confirmation);
  ensurePrivateCheckpointDirectory(identity.directory);
  const descriptor = acquirePlatformRestoreLock(identity, confirmation);
  const seal = fstatSync(descriptor, { bigint: true });
  try {
    return await operation();
  } finally {
    const opened = fstatSync(descriptor, { bigint: true });
    let linked: BigIntStats | null = null;
    try {
      linked = lstatSync(identity.lockPath, { bigint: true });
    } catch (error) {
      if (!fileSystemError(error, "ENOENT")) throw error;
    }
    closeSync(descriptor);
    if (
      linked === null ||
      !sameRestoreLockStatus(seal, opened) ||
      !sameRestoreLockStatus(opened, linked) ||
      opened.nlink !== 1n
    ) {
      throw new Error("platform_worker_restore_lock_invalid");
    }
    unlinkSync(identity.lockPath);
    syncDirectory(identity.directory);
  }
}

function acquirePlatformRestoreLock(
  identity: PlatformRestoreLockIdentity,
  confirmation: string,
): number {
  for (;;) {
    const pendingName = `${basename(identity.lockPath)}.pending-${process.pid}-${randomBytes(16).toString("hex")}`;
    const pendingPath = join(identity.directory, pendingName);
    const descriptor = openSync(
      pendingPath,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    let descriptorOpen = true;
    let canonicalLinked = false;
    let fileIdentity: PlatformRestoreLockFileIdentity | null = null;
    try {
      const processIdentity = platformRestoreProcessIdentity(process.pid);
      const hostIdentity = platformRestoreHostIdentity();
      fchmodSync(descriptor, 0o600);
      const prepared = fstatSync(descriptor, { bigint: true });
      fileIdentity = platformRestoreLockFileIdentity(prepared);
      writeFileSync(
        descriptor,
        new TextEncoder().encode(
          `${JSON.stringify({
            kind: "takosumi.platform-worker-restore-lock@v1",
            scope: identity.scope,
            planConfirmation: confirmation,
            lockPath: identity.lockPath,
            pendingName,
            fileIdentity,
            hostIdentity,
            pid: process.pid,
            bootId: processIdentity.bootId,
            processStartTicks: processIdentity.processStartTicks,
            acquiredAt: new Date().toISOString(),
          })}\n`,
        ),
      );
      fsyncSync(descriptor);
      const complete = fstatSync(descriptor, { bigint: true });
      assertPlatformRestoreLockFileIdentity(
        complete,
        fileIdentity,
        [1n],
      );
      try {
        linkSync(pendingPath, identity.lockPath);
        canonicalLinked = true;
      } catch (error) {
        if (!fileSystemError(error, "EEXIST")) throw error;
        closeSync(descriptor);
        descriptorOpen = false;
        unlinkSync(pendingPath);
        syncDirectory(identity.directory);
        if (reclaimStalePlatformRestoreLock(identity, confirmation)) continue;
        throw new Error("platform_worker_restore_locked");
      }
      // Publish only a complete, fsynced owner record. The hard link is the
      // single atomic no-overwrite transition into canonical lock ownership.
      syncDirectory(identity.directory);
      const canonical = lstatSync(identity.lockPath, { bigint: true });
      const pending = lstatSync(pendingPath, { bigint: true });
      if (
        !sameRestoreLockStatus(canonical, pending) ||
        canonical.nlink !== 2n
      ) {
        throw new Error("platform_worker_restore_lock_invalid");
      }
      unlinkSync(pendingPath);
      syncDirectory(identity.directory);
      const opened = fstatSync(descriptor, { bigint: true });
      const linked = lstatSync(identity.lockPath, { bigint: true });
      if (
        !sameRestoreLockStatus(opened, linked) ||
        opened.nlink !== 1n
      ) {
        throw new Error("platform_worker_restore_lock_invalid");
      }
      return descriptor;
    } catch (error) {
      if (descriptorOpen) closeSync(descriptor);
      if (canonicalLinked && fileIdentity) {
        const canonical = optionalBigIntLstat(identity.lockPath);
        if (
          canonical &&
          platformRestoreLockStatusMatchesIdentity(canonical, fileIdentity)
        ) {
          try {
            unlinkSync(identity.lockPath);
          } catch (unlinkError) {
            if (!fileSystemError(unlinkError, "ENOENT")) throw unlinkError;
          }
        }
      }
      try {
        unlinkSync(pendingPath);
      } catch (unlinkError) {
        if (!fileSystemError(unlinkError, "ENOENT")) throw unlinkError;
      }
      syncDirectory(identity.directory);
      throw error;
    }
  }
}

function reclaimStalePlatformRestoreLock(
  identity: PlatformRestoreLockIdentity,
  confirmation: string,
): boolean {
  let lock: Readonly<{ bytes: Uint8Array; status: BigIntStats }>;
  try {
    lock = readStablePlatformRestoreLock(identity.lockPath);
  } catch (error) {
    if (fileSystemError(error, "ENOENT")) return true;
    throw new Error("platform_worker_restore_lock_invalid", { cause: error });
  }
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(lock.bytes),
    ) as unknown;
  } catch (error) {
    throw new Error("platform_worker_restore_lock_invalid", { cause: error });
  }
  if (
    !record(value) ||
    JSON.stringify(Object.keys(value).sort()) !==
      JSON.stringify(
        [
          "acquiredAt",
          "bootId",
          "fileIdentity",
          "hostIdentity",
          "kind",
          "lockPath",
          "pendingName",
          "pid",
          "planConfirmation",
          "processStartTicks",
          "scope",
        ].sort(),
      ) ||
    value.kind !== "takosumi.platform-worker-restore-lock@v1" ||
    value.scope !== identity.scope ||
    value.planConfirmation !== confirmation ||
    value.lockPath !== identity.lockPath ||
    typeof value.pendingName !== "string" ||
    !platformRestorePendingLockName(identity, value.pendingName) ||
    !validPlatformRestoreLockFileIdentity(value.fileIdentity) ||
    !validPlatformRestoreHostIdentity(value.hostIdentity) ||
    !Number.isSafeInteger(value.pid) ||
    (value.pid as number) <= 0 ||
    typeof value.bootId !== "string" ||
    !/^[0-9a-f-]{36}$/u.test(value.bootId) ||
    typeof value.processStartTicks !== "string" ||
    !/^[0-9]+$/u.test(value.processStartTicks) ||
    typeof value.acquiredAt !== "string" ||
    !Number.isFinite(Date.parse(value.acquiredAt))
  ) {
    throw new Error("platform_worker_restore_lock_invalid");
  }
  assertPlatformRestoreLockFileIdentity(
    lock.status,
    value.fileIdentity,
    [1n, 2n],
  );
  const currentHost = platformRestoreHostIdentity();
  const currentProcess = platformRestoreProcessIdentity(process.pid);
  if (!samePlatformRestoreHostIdentity(value.hostIdentity, currentHost)) {
    throw new Error("platform_worker_restore_lock_foreign_host");
  }
  if (value.bootId !== currentProcess.bootId) {
    throw new Error("platform_worker_restore_lock_foreign_boot");
  }
  assertPlatformRestorePendingLink(identity, value.pendingName, lock.status);
  if (
    platformRestoreProcessStillOwnsLock(
      value.pid as number,
      value.processStartTicks,
    )
  ) {
    return false;
  }
  const linked = optionalBigIntLstat(identity.lockPath);
  if (linked === null) return true;
  if (!sameRestoreLockStatus(lock.status, linked)) {
    throw new Error("platform_worker_restore_lock_invalid");
  }
  unlinkSync(identity.lockPath);
  const pendingPath = join(identity.directory, value.pendingName);
  const pending = optionalBigIntLstat(pendingPath);
  if (pending) {
    if (!platformRestoreLockStatusMatchesIdentity(pending, value.fileIdentity)) {
      throw new Error("platform_worker_restore_lock_invalid");
    }
    assertPlatformRestoreLockFile(pending, [1n]);
    unlinkSync(pendingPath);
  }
  syncDirectory(identity.directory);
  return true;
}

function readStablePlatformRestoreLock(
  path: string,
): Readonly<{ bytes: Uint8Array; status: BigIntStats }> {
  const before = lstatSync(path, { bigint: true });
  assertPlatformRestoreLockFile(before, [1n, 2n]);
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (!sameRestoreLockStatus(before, opened)) {
      throw new Error("platform_worker_restore_lock_invalid");
    }
    const bytes = readFileSync(descriptor);
    const after = fstatSync(descriptor, { bigint: true });
    const linked = lstatSync(path, { bigint: true });
    if (
      !sameRestoreLockStatus(opened, after) ||
      !sameRestoreLockStatus(after, linked)
    ) {
      throw new Error("platform_worker_restore_lock_invalid");
    }
    return { bytes, status: after };
  } finally {
    closeSync(descriptor);
  }
}

function platformRestoreLockFileIdentity(
  status: BigIntStats,
): PlatformRestoreLockFileIdentity {
  assertPlatformRestoreLockFile(status, [1n]);
  return {
    dev: status.dev.toString(),
    ino: status.ino.toString(),
    birthtimeNs: status.birthtimeNs.toString(),
  };
}

function validPlatformRestoreLockFileIdentity(
  value: unknown,
): value is PlatformRestoreLockFileIdentity {
  return (
    record(value) &&
    JSON.stringify(Object.keys(value).sort()) ===
      JSON.stringify(["birthtimeNs", "dev", "ino"]) &&
    typeof value.dev === "string" &&
    /^[0-9]+$/u.test(value.dev) &&
    typeof value.ino === "string" &&
    /^[0-9]+$/u.test(value.ino) &&
    typeof value.birthtimeNs === "string" &&
    /^[0-9]+$/u.test(value.birthtimeNs)
  );
}

function assertPlatformRestoreLockFileIdentity(
  status: BigIntStats,
  expected: PlatformRestoreLockFileIdentity,
  allowedLinkCounts: readonly bigint[],
): void {
  assertPlatformRestoreLockFile(status, allowedLinkCounts);
  if (!platformRestoreLockStatusMatchesIdentity(status, expected)) {
    throw new Error("platform_worker_restore_lock_invalid");
  }
}

function platformRestoreLockStatusMatchesIdentity(
  status: BigIntStats,
  expected: PlatformRestoreLockFileIdentity,
): boolean {
  return (
    status.dev.toString() === expected.dev &&
    status.ino.toString() === expected.ino &&
    status.birthtimeNs.toString() === expected.birthtimeNs
  );
}

function assertPlatformRestoreLockFile(
  status: BigIntStats,
  allowedLinkCounts: readonly bigint[],
): void {
  if (
    status.isSymbolicLink() ||
    !status.isFile() ||
    !allowedLinkCounts.includes(status.nlink) ||
    (process.getuid && status.uid !== BigInt(process.getuid())) ||
    (status.mode & 0o777n) !== 0o600n
  ) {
    throw new Error("platform_worker_restore_lock_invalid");
  }
}

function sameRestoreLockStatus(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.uid === right.uid &&
    left.size === right.size &&
    left.birthtimeNs === right.birthtimeNs &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function platformRestoreHostIdentity(): PlatformRestoreHostIdentity {
  const machineId = readFileSync("/etc/machine-id", "utf8").trim();
  const pidNamespace = statSync("/proc/self/ns/pid", { bigint: true });
  if (!/^[0-9a-f]{32}$/u.test(machineId) || !pidNamespace.isFile()) {
    throw new Error("platform_worker_restore_lock_host_identity_invalid");
  }
  return {
    machineIdSha256: digest(new TextEncoder().encode(machineId)),
    pidNamespaceDev: pidNamespace.dev.toString(),
    pidNamespaceIno: pidNamespace.ino.toString(),
  };
}

function validPlatformRestoreHostIdentity(
  value: unknown,
): value is PlatformRestoreHostIdentity {
  return (
    record(value) &&
    JSON.stringify(Object.keys(value).sort()) ===
      JSON.stringify(
        ["machineIdSha256", "pidNamespaceDev", "pidNamespaceIno"].sort(),
      ) &&
    typeof value.machineIdSha256 === "string" &&
    SHA256.test(value.machineIdSha256) &&
    typeof value.pidNamespaceDev === "string" &&
    /^[0-9]+$/u.test(value.pidNamespaceDev) &&
    typeof value.pidNamespaceIno === "string" &&
    /^[0-9]+$/u.test(value.pidNamespaceIno)
  );
}

function samePlatformRestoreHostIdentity(
  left: PlatformRestoreHostIdentity,
  right: PlatformRestoreHostIdentity,
): boolean {
  return (
    left.machineIdSha256 === right.machineIdSha256 &&
    left.pidNamespaceDev === right.pidNamespaceDev &&
    left.pidNamespaceIno === right.pidNamespaceIno
  );
}

function platformRestoreProcessIdentity(
  pid: number,
): Readonly<{ bootId: string; processStartTicks: string }> {
  const bootId = readFileSync(
    "/proc/sys/kernel/random/boot_id",
    "utf8",
  ).trim();
  const statSource = readFileSync(`/proc/${pid}/stat`, "utf8");
  const close = statSource.lastIndexOf(")");
  const fields =
    close === -1 ? [] : statSource.slice(close + 1).trim().split(/\s+/u);
  const processStartTicks = fields[19];
  if (
    !/^[0-9a-f-]{36}$/u.test(bootId) ||
    typeof processStartTicks !== "string" ||
    !/^[0-9]+$/u.test(processStartTicks)
  ) {
    throw new Error("platform_worker_restore_lock_process_invalid");
  }
  return { bootId, processStartTicks };
}

function platformRestoreProcessStillOwnsLock(
  pid: number,
  processStartTicks: string,
): boolean {
  let observed: Readonly<{ bootId: string; processStartTicks: string }>;
  try {
    observed = platformRestoreProcessIdentity(pid);
  } catch (error) {
    if (fileSystemError(error, "ENOENT")) return false;
    throw new Error("platform_worker_restore_lock_liveness_unknown", {
      cause: error,
    });
  }
  return observed.processStartTicks === processStartTicks;
}

function platformRestorePendingLockName(
  identity: PlatformRestoreLockIdentity,
  value: string,
): boolean {
  const prefix = `${basename(identity.lockPath)}.pending-`;
  return (
    value.startsWith(prefix) &&
    /^[0-9]+-[0-9a-f]{32}$/u.test(value.slice(prefix.length))
  );
}

function assertPlatformRestorePendingLink(
  identity: PlatformRestoreLockIdentity,
  pendingName: string,
  lockStatus: BigIntStats,
): void {
  if (lockStatus.nlink === 1n) return;
  if (lockStatus.nlink !== 2n) {
    throw new Error("platform_worker_restore_lock_invalid");
  }
  const pending = optionalBigIntLstat(join(identity.directory, pendingName));
  if (!pending || !sameRestoreLockStatus(lockStatus, pending)) {
    throw new Error("platform_worker_restore_lock_invalid");
  }
}

function optionalBigIntLstat(path: string): BigIntStats | null {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if (fileSystemError(error, "ENOENT")) return null;
    throw error;
  }
}

export function readPlatformRestoreFence(
  planPath: string,
  confirmation: string,
): PlatformRestoreFence {
  const path = platformRestoreCheckpointPath(planPath, confirmation);
  try {
    lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const bytes = readStablePhysicalBytes(
    path,
    "platform_worker_restore_checkpoint_invalid",
  );
  assertPrivateFile(path);
  const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (!source.endsWith("\n")) {
    throw new Error("platform_worker_restore_checkpoint_invalid");
  }
  const records = source
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line): PlatformRestoreCheckpointRecord => {
      let value: unknown;
      try {
        value = JSON.parse(line) as unknown;
      } catch {
        throw new Error("platform_worker_restore_checkpoint_invalid");
      }
      if (
        !record(value) ||
        value.kind !== "takosumi.platform-worker-restore-checkpoint@v1" ||
        value.planConfirmation !== confirmation ||
        typeof value.recordedAt !== "string" ||
        !Number.isFinite(Date.parse(value.recordedAt)) ||
        (value.stage !== "container" && value.stage !== "worker") ||
        (value.outcome !== "unknown" && value.outcome !== "accepted") ||
        (value.outcome === "unknown"
          ? value.versionId !== null
          : typeof value.versionId !== "string" || !VERSION.test(value.versionId))
      ) {
        throw new Error("platform_worker_restore_checkpoint_invalid");
      }
      return value as unknown as PlatformRestoreCheckpointRecord;
    });
  const expected = [
    ["container", "unknown"],
    ["container", "accepted"],
    ["worker", "unknown"],
    ["worker", "accepted"],
  ] as const;
  if (
    records.length > expected.length ||
    records.some(
      (entry, index) =>
        entry.stage !== expected[index]![0] ||
        entry.outcome !== expected[index]![1],
    )
  ) {
    throw new Error("platform_worker_restore_checkpoint_invalid");
  }
  const acceptedContainer = records.find(
    (entry) => entry.stage === "container" && entry.outcome === "accepted",
  );
  const acceptedWorker = records.find(
    (entry) => entry.stage === "worker" && entry.outcome === "accepted",
  );
  return {
    ...(records.some((entry) => entry.stage === "container")
      ? {
          container: acceptedContainer
            ? { outcome: "accepted" as const, versionId: acceptedContainer.versionId }
            : { outcome: "unknown" as const, versionId: null },
        }
      : {}),
    ...(records.some((entry) => entry.stage === "worker")
      ? {
          worker: acceptedWorker
            ? { outcome: "accepted" as const, versionId: acceptedWorker.versionId }
            : { outcome: "unknown" as const, versionId: null },
        }
      : {}),
  };
}

export function platformRestoreFailureState(
  planPath: string,
  confirmation: string,
): Readonly<{
  mutationOutcome: "not-started" | "unknown" | "accepted";
  failureBoundary:
    | "pre-mutation"
    | "post-mutation-unknown"
    | "post-mutation-readback";
}> {
  try {
    const fence = readPlatformRestoreFence(planPath, confirmation);
    const latest = fence.worker ?? fence.container;
    const outcome = latest?.outcome ?? "not-started";
    return {
      mutationOutcome: outcome,
      failureBoundary:
        outcome === "not-started"
          ? "pre-mutation"
          : outcome === "unknown"
            ? "post-mutation-unknown"
            : "post-mutation-readback",
    };
  } catch {
    // A malformed or torn staged checkpoint may be the durable pre-command
    // fence itself. It can never prove that restore did not touch the target.
    return {
      mutationOutcome: "unknown",
      failureBoundary: "post-mutation-unknown",
    };
  }
}

export function appendPlatformRestoreFence(
  planPath: string,
  confirmation: string,
  stage: "container" | "worker",
  fence: PlatformMutationFence,
): void {
  const current = readPlatformRestoreFence(planPath, confirmation);
  const validTransition =
    stage === "container"
      ? fence.outcome === "unknown"
        ? current.container === undefined && current.worker === undefined
        : current.container?.outcome === "unknown" && current.worker === undefined
      : fence.outcome === "unknown"
        ? current.container?.outcome === "accepted" && current.worker === undefined
        : current.container?.outcome === "accepted" &&
          current.worker?.outcome === "unknown";
  if (!validTransition) {
    throw new Error("platform_worker_restore_checkpoint_invalid");
  }
  const path = platformRestoreCheckpointPath(planPath, confirmation);
  ensurePrivateCheckpointDirectory(dirname(path));
  const recordValue: PlatformRestoreCheckpointRecord = {
    kind: "takosumi.platform-worker-restore-checkpoint@v1",
    planConfirmation: confirmation,
    recordedAt: new Date().toISOString(),
    stage,
    outcome: fence.outcome,
    versionId: fence.versionId,
  };
  const flags =
    stage === "container" && fence.outcome === "unknown"
      ? constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW
      : constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW;
  const descriptor = openSync(path, flags, 0o600);
  try {
    fchmodSync(descriptor, 0o600);
    const before = fstatSync(descriptor, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) {
      throw new Error("platform_worker_restore_checkpoint_invalid");
    }
    writeFileSync(
      descriptor,
      new TextEncoder().encode(`${JSON.stringify(recordValue)}\n`),
    );
    fsyncSync(descriptor);
    const after = fstatSync(descriptor, { bigint: true });
    const linked = lstatSync(path, { bigint: true });
    if (!sameInodeIdentity(before, after) || !samePhysicalIdentity(after, linked)) {
      throw new Error("platform_worker_restore_checkpoint_invalid");
    }
  } finally {
    closeSync(descriptor);
  }
  if (stage === "container" && fence.outcome === "unknown") {
    syncDirectory(dirname(path));
  }
}

export function readPlatformMutationFence(
  planPath: string,
  confirmation: string,
): PlatformMutationFence | null {
  const path = platformMutationCheckpointPath(planPath, confirmation);
  let status: ReturnType<typeof lstatSync>;
  try {
    status = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (
    !status.isFile() ||
    status.isSymbolicLink() ||
    status.nlink !== 1 ||
    status.uid !== process.getuid?.() ||
    (status.mode & 0o777) !== 0o600 ||
    realpathSync(path) !== path
  ) {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  const lines = new TextDecoder("utf-8", { fatal: true })
    .decode(
      readStablePhysicalBytes(
        path,
        "platform_worker_release_checkpoint_invalid",
      ),
    );
  if (!lines.endsWith("\n")) {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  const recordsSource = lines
    .split(/\r?\n/u)
    .filter(Boolean);
  if (recordsSource.length === 0) {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  const records = recordsSource.map((line) => {
    let value: unknown;
    try {
      value = JSON.parse(line) as unknown;
    } catch {
      throw new Error("platform_worker_release_checkpoint_invalid");
    }
    if (
      !record(value) ||
      JSON.stringify(Object.keys(value).sort()) !==
        JSON.stringify(
          [
            "kind",
            "planConfirmation",
            "recordedAt",
            "outcome",
            "versionId",
          ].sort(),
        ) ||
      value.kind !== "takosumi.platform-worker-mutation-checkpoint@v1" ||
      value.planConfirmation !== confirmation ||
      typeof value.recordedAt !== "string" ||
      !Number.isFinite(Date.parse(value.recordedAt)) ||
      (value.outcome !== "unknown" && value.outcome !== "accepted") ||
      (value.outcome === "unknown"
        ? value.versionId !== null
        : typeof value.versionId !== "string" || !VERSION.test(value.versionId))
    ) {
      throw new Error("platform_worker_release_checkpoint_invalid");
    }
    return value as PlatformMutationCheckpointRecord;
  });
  if (records[0]?.outcome !== "unknown") {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  const accepted = records.slice(1);
  if (
    accepted.some((entry) => entry.outcome !== "accepted") ||
    new Set(accepted.map((entry) => entry.versionId)).size > 1
  ) {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  return accepted.length === 0
    ? { outcome: "unknown", versionId: null }
    : { outcome: "accepted", versionId: accepted[0]!.versionId };
}

export function platformMutationFailureState(
  planPath: string,
  confirmation: string,
): Readonly<{
  mutationOutcome: "not-started" | "unknown" | "accepted";
  failureBoundary:
    | "pre-mutation"
    | "post-mutation-unknown"
    | "post-mutation-readback";
}> {
  try {
    const outcome = readPlatformMutationFence(planPath, confirmation)?.outcome ??
      "not-started";
    return {
      mutationOutcome: outcome,
      failureBoundary:
        outcome === "not-started"
          ? "pre-mutation"
          : outcome === "unknown"
            ? "post-mutation-unknown"
            : "post-mutation-readback",
    };
  } catch {
    // A malformed/torn checkpoint may itself be the remains of the durable
    // pre-command write. Treat it as post-touch ambiguity, never as proof that
    // mutation did not start.
    return {
      mutationOutcome: "unknown",
      failureBoundary: "post-mutation-unknown",
    };
  }
}

export function appendPlatformMutationFence(
  planPath: string,
  confirmation: string,
  fence: PlatformMutationFence,
  recordedAt = new Date().toISOString(),
): void {
  if (
    !Number.isFinite(Date.parse(recordedAt)) ||
    (fence.outcome === "unknown"
      ? fence.versionId !== null
      : typeof fence.versionId !== "string" || !VERSION.test(fence.versionId))
  ) {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  const path = platformMutationCheckpointPath(planPath, confirmation);
  ensurePrivateCheckpointDirectory(dirname(path));
  const recordValue: PlatformMutationCheckpointRecord = {
    kind: "takosumi.platform-worker-mutation-checkpoint@v1",
    planConfirmation: confirmation,
    recordedAt,
    outcome: fence.outcome,
    versionId: fence.versionId,
  };
  const bytes = new TextEncoder().encode(`${JSON.stringify(recordValue)}\n`);
  if (fence.outcome === "unknown") {
    const descriptor = openSync(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      fchmodSync(descriptor, 0o600);
      writeFileSync(descriptor, bytes);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    assertPrivateFile(path);
    syncDirectory(dirname(path));
    return;
  }
  const current = readPlatformMutationFence(planPath, confirmation);
  if (current?.outcome === "accepted") {
    if (current.versionId !== fence.versionId) {
      throw new Error("platform_worker_release_checkpoint_invalid");
    }
    return;
  }
  if (current?.outcome !== "unknown") {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  const descriptor = openSync(
    path,
    constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW,
  );
  try {
    const before = fstatSync(descriptor, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) {
      throw new Error("platform_worker_release_checkpoint_invalid");
    }
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
    const after = fstatSync(descriptor, { bigint: true });
    const pathAfter = lstatSync(path, { bigint: true });
    if (
      !sameInodeIdentity(before, after) ||
      !samePhysicalIdentity(after, pathAfter)
    ) {
      throw new Error("platform_worker_release_checkpoint_invalid");
    }
  } finally {
    closeSync(descriptor);
  }
}

function sameInodeIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.uid === right.uid
  );
}

function ensurePrivateCheckpointDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
    syncDirectory(dirname(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const status = lstatSync(path);
  if (
    !status.isDirectory() ||
    status.isSymbolicLink() ||
    status.uid !== process.getuid?.() ||
    (status.mode & 0o777) !== 0o700 ||
    realpathSync(path) !== path
  ) {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
}

function syncDirectory(path: string): void {
  const descriptor = openSync(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

export type PlatformEnvironment = "staging" | "production";

const TARGETS = {
  staging: {
    origin: "https://app-staging.takosumi.com",
    workerName: "takosumi-staging",
    hostedService: "takosumi-hosted-staging",
  },
  production: {
    origin: "https://app.takosumi.com",
    workerName: "takosumi",
    hostedService: "takosumi-hosted",
  },
} as const satisfies Record<
  PlatformEnvironment,
  {
    readonly origin: string;
    readonly workerName: string;
    readonly hostedService: string;
  }
>;

const DASHBOARD_STORE_ORIGINS = {
  staging: "https://store-staging.takosumi.com",
  production: "https://store.takosumi.com",
} as const satisfies Record<PlatformEnvironment, string>;

export function platformTargetForEnvironment(environment: PlatformEnvironment) {
  return TARGETS[environment];
}

/**
 * Official hosted builds pin one environment-matched discovery Store. The OSS
 * dashboard build remains neutral when it is invoked outside this owner
 * release path, and users may still add other TCS servers at runtime.
 */
export function platformDashboardBuildEnvironment(
  environment: PlatformEnvironment,
): Record<string, string> {
  return {
    ...childEnvironment(),
    VITE_TAKOSUMI_TCS_STORE_URL: DASHBOARD_STORE_ORIGINS[environment],
    VITE_TAKOSUMI_STORE_RELEASES: JSON.stringify({
      origin: TARGETS[environment].origin, store: DASHBOARD_STORE_ORIGINS[environment],
      candidates: stableInstallReleases.map(({ listing, git, path, tag, commit, installerMcp }) => ({
        listing, git, path, tag, commit, ...(installerMcp ? { installerMcp: true } : {}),
      })),
    }),
    // Rehearsal only. The catalogue itself never selects an executable version.
    ...(environment === "staging" ? {
      VITE_TAKOSUMI_STORE_CANDIDATES: JSON.stringify({
        origin: TARGETS.staging.origin, store: DASHBOARD_STORE_ORIGINS.staging,
        candidates: stagingInstallReleases.map((release) => ({
          listing: release.listing, git: release.git, path: release.path, commit: release.commit,
          ...("installerMcp" in release ? { installerMcp: true } : {}),
        })),
      }),
    } : {}),
  };
}

export interface PlatformReleasePlan {
  readonly kind: "takosumi.platform-worker-release-plan@v6";
  readonly createdAt: string;
  readonly environment: PlatformEnvironment;
  readonly sourceRepository: string;
  readonly sourceCommit: string;
  readonly sourceAuthoritySha256: string;
  readonly runnerImageProof: RunnerImageRuntimeInputPlanProof;
  readonly releaseNonce: string;
  readonly configPath: string;
  readonly configSha256: string;
  readonly closurePath: string;
  readonly closure: DashboardAssetSeal;
  readonly sealedConfigPath: string;
  readonly sealedConfigSha256: string;
  readonly uploadEntrypointPath: string;
  readonly checkpointPath: string;
  readonly restoreClosurePath: string;
  readonly restoreClosure: DashboardAssetSeal;
  readonly restoreSealedConfigPath: string;
  readonly restoreSealedConfigSha256: string;
  readonly restoreUploadEntrypointPath: string;
  readonly restoreDryRun: DashboardAssetSeal;
  readonly dashboardAssets: DashboardAssetSeal;
  readonly dryRun: DashboardAssetSeal;
  readonly secretNamesSha256: string;
  readonly predecessorVersionId: string;
  readonly predecessorContainer: PlatformContainerState;
  readonly releaseTag: string;
  readonly confirmation: string;
}

export type PlatformReleasePlanIdentity = Omit<
  PlatformReleasePlan,
  "releaseTag" | "confirmation"
>;

/**
 * Produce the exact immutable plan envelope written by the production planner.
 * Keeping tag and confirmation derivation here lets composition tests consume
 * production output instead of restating the runner-visible identity fields.
 */
export function createPlatformReleasePlan(
  identity: PlatformReleasePlanIdentity,
): PlatformReleasePlan {
  if (
    !isRunnerImageRuntimeInputPlanProof(
      identity.runnerImageProof,
      identity.runnerImageProof.image,
    ) ||
    identity.sourceAuthoritySha256 !==
    platformReleaseSourceAuthorityDigest({
      kind: "takosumi.platform-release-source@v1",
      repository: identity.sourceRepository,
      commit: identity.sourceCommit,
    })
  ) {
    throw new Error("platform_worker_release_plan_invalid");
  }
  const subject = {
    ...identity,
    releaseTag: platformReleaseTag(identity),
  };
  return {
    ...subject,
    confirmation: digest(new TextEncoder().encode(JSON.stringify(subject))),
  };
}

export type PlatformReadyEvidenceInput = Readonly<{
  plan: PlatformReleasePlan;
  completedAt: string;
  deployedVersionId: string;
  deployedContainer: PlatformContainerState;
  reviewer: string;
  lostAcknowledgement: boolean;
  recoverySource?: PlatformActionSource;
}>;

/** The exact ready-evidence envelope written after production readback. */
export function createPlatformReadyEvidence(
  input: PlatformReadyEvidenceInput,
) {
  const { plan } = input;
  return {
    kind: "takosumi.platform-worker-release-evidence@v3",
    status: "ready",
    completedAt: input.completedAt,
    environment: plan.environment,
    sourceRepository: plan.sourceRepository,
    sourceCommit: plan.sourceCommit,
    sourceAuthoritySha256: plan.sourceAuthoritySha256,
    ...(input.recoverySource
      ? {
          recoverySourceRepository: input.recoverySource.repository,
          recoverySourceCommit: input.recoverySource.commit,
          recoverySourceAuthoritySha256: input.recoverySource.authoritySha256,
        }
      : {}),
    configPath: plan.configPath,
    configSha256: plan.configSha256,
    sealedConfigSha256: plan.sealedConfigSha256,
    closureSha256: plan.closure.digest,
    dashboardAssetsSha256: plan.dashboardAssets.digest,
    dryRunSha256: plan.dryRun.digest,
    secretNamesSha256: plan.secretNamesSha256,
    predecessorVersionId: plan.predecessorVersionId,
    predecessorContainer: plan.predecessorContainer,
    deployedVersionId: input.deployedVersionId,
    deployedContainer: input.deployedContainer,
    releaseTag: plan.releaseTag,
    planConfirmation: plan.confirmation,
    reviewer: input.reviewer,
    lostAcknowledgement: input.lostAcknowledgement,
    reversal: {
      surface:
        plan.environment === "staging"
          ? "takosumi-platform-staging"
          : "takosumi-platform",
      action: "restore",
      planConfirmation: plan.confirmation,
      predecessorVersionId: plan.predecessorVersionId,
      predecessorContainer: plan.predecessorContainer,
    },
  } as const;
}

type Options =
  | {
      readonly action: "status";
      readonly config: string;
    }
  | {
      readonly action: "plan";
      readonly config: string;
      readonly runnerBuildEvidence: string;
      readonly planOut: string;
    }
  | {
      readonly action: "materialize-source";
      readonly config: string;
      readonly into: string;
    }
  | {
      readonly action: "execute";
      readonly plan: string;
      readonly confirmation: string;
      readonly reviewer: string;
      readonly evidence: string;
    }
  | {
      readonly action: "recover";
      readonly plan: string;
      readonly confirmation: string;
      readonly reviewer: string;
      readonly evidence: string;
    }
  | {
      readonly action: "restore";
      readonly plan: string;
      readonly confirmation: string;
      readonly reviewer: string;
      readonly evidence: string;
    };

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type PlatformReleaseCommand = (
  argv: readonly string[],
  stdin?: Uint8Array,
  cwd?: string,
  environment?: Record<string, string>,
) => Promise<CommandResult>;

export type PlatformReleasePlanClosureInput = Readonly<{
  closurePath: string;
  configSource: string;
  originalConfigPath: string;
  dashboardAssets: DashboardAssetSeal;
  sourceCommit: string;
  pathCustodyRoot: string;
}>;

/**
 * Programmatic plan dependencies. The CLI never accepts these; the explicit
 * seam lets tests exercise the production plan action without provider or
 * production filesystem authority.
 */
export type PlatformReleasePlanRuntime = Readonly<{
  repositoryRoot: string;
  assertCleanAndPushed: (environment: PlatformEnvironment) => Promise<void>;
  checkoutIdentity: () => Readonly<{ repository: string; commit: string }>;
  buildDashboard: (
    environment: PlatformEnvironment,
  ) => Promise<DashboardAssetSeal>;
  readPredecessor: (
    configSource: string,
    configPath: string,
    repositoryRoot: string,
    environment: PlatformEnvironment,
  ) => Promise<Readonly<{
    versionId: string;
    container: PlatformContainerState;
  }>>;
  createClosure: (
    input: PlatformReleasePlanClosureInput,
  ) => Promise<Awaited<ReturnType<typeof createPlatformDeployClosure>>>;
  readSecretNames: (configPath: string) => Promise<readonly string[]>;
  now: () => Date;
  nonce: () => string;
}>;

/**
 * Read-only status dependencies. The CLI uses the production command runner;
 * tests inject the same bounded command seam used by the release readbacks.
 * No Git, build, plan, or mutation capability belongs in this runtime.
 */
export type PlatformWorkerStatusRuntime = Readonly<{
  command: PlatformReleaseCommand;
  repositoryRoot?: string;
}>;

export type PlatformWorkerStatusReport = Readonly<{
  kind: "takosumi.platform-worker-status@v1";
  status: "ready";
  environment: PlatformEnvironment;
  workerName: string;
  versionId: string;
  hostedService: string;
  fetchHandler: true;
  bindings: readonly Readonly<{ name: string; type: string }>[];
  configSha256: string;
  runnerImage?: string;
  container?: Readonly<{
    id: string;
    name: string;
    state: string;
    version: string | number;
    image: string;
    ready: true;
    hasActiveRollout: false;
    health: Readonly<{
      failed: 0;
      starting: 0;
      scheduling: 0;
      errorCount: 0;
    }>;
  }>;
  sourcePin?: Readonly<{
    repository: string;
    commit: string;
    authoritySha256: string;
  }>;
}>;

export async function runPlatformWorkerRelease(
  argv: readonly string[],
  environment: PlatformEnvironment = "staging",
  planRuntime?: PlatformReleasePlanRuntime,
  statusRuntime?: PlatformWorkerStatusRuntime,
): Promise<void> {
  const options = parsePlatformWorkerReleaseArgs(argv);
  if (options.action === "status") {
    const report = await inspectPlatformWorkerStatus(
      options,
      environment,
      statusRuntime ?? { command: requiredCommand },
    );
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (options.action === "plan") {
    await plan(
      options,
      environment,
      planRuntime ?? productionPlatformReleasePlanRuntime(),
    );
  } else if (options.action === "materialize-source") {
    const pin = readPlatformReleaseSourcePin(options.config);
    await materializePinnedSource(pin, options.into);
    process.stdout.write(
      `${JSON.stringify(
        {
          kind: "takosumi.platform-release-source-materialized@v1",
          repository: pin.repository,
          commit: pin.commit,
          root: options.into,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    platformReadbackHeaders(environment);
    if (options.action === "execute") await execute(options, environment);
    else if (options.action === "recover") await recover(options, environment);
    else await restore(options, environment);
  }
}

export type PlatformWorkerCodeNativeRead = (
  path: string,
) => Promise<Readonly<{ result: unknown; resultInfo: unknown }>>;

export type PlatformWorkerCodeRuntime = Readonly<{
  command?: PlatformReleaseCommand;
  repositoryRoot?: string;
  assertSelectedSource?: (configPath: string) => void;
  buildDashboard?: (
    environment: PlatformEnvironment,
  ) => Promise<DashboardAssetSeal>;
  runScopedGate?: () => Promise<void>;
  nativeRead?: PlatformWorkerCodeNativeRead;
  waitForVersionViewRetry?: (milliseconds: number) => Promise<void>;
  waitForServingVersionRetry?: (milliseconds: number) => Promise<void>;
  waitForRunnerStartupRetry?: (milliseconds: number) => Promise<void>;
  publicReadback?: (
    environment: PlatformEnvironment,
    versionId: string,
  ) => Promise<void>;
  loginStartReadback?: (versionId: string, predecessorVersionId?: string) => Promise<void>;
  apiKeyIssuerReadback?: (versionId: string) => Promise<void>;
  stateExportReadbackFetch?: (url: string, init: RequestInit) => Promise<Response>;
  nonce?: () => string;
}>;

type PlatformWorkerCodeAuthority = Readonly<{
  versionId: string;
  version: PlatformWorkerCodeVersionAuthority;
  secrets: readonly string[];
  container: PlatformContainerState | null;
  topology: PlatformWorkerCodeTopology;
}>;

type PlatformWorkerCodeAuthoritySection = keyof PlatformWorkerCodeAuthority;

class PlatformWorkerCodeAuthorityDriftError extends Error {
  constructor(
    readonly sections: readonly PlatformWorkerCodeAuthoritySection[],
    readonly containerFields?: readonly string[],
  ) {
    super("platform_worker_code_authority_drift");
  }
}

/**
 * One staging-only ADR 0045 transition. The old serving Version is the source
 * of truth because its historic operator config no longer describes it. This
 * lane never plans against production and never changes a D1, R2 or DO ID.
 */
export async function runPlatformStageTopologyRelease(
  argv: readonly string[],
  runtime: PlatformWorkerCodeRuntime = {},
): Promise<void> {
  const action = argv[0];
  if (action !== "plan" && action !== "apply") throw new Error("platform_stage_topology_action_invalid");
  const args = new Map<string, string>();
  for (let index = 1; index < argv.length; index += 2) {
    const key = argv[index], value = argv[index + 1];
    if (!key || !value || args.has(key) || !["--config", "--predecessor", "--issuer-version", "--confirmation", "--reviewer", "--resume-version", "--resume-tag"].includes(key)) {
      throw new Error("platform_stage_topology_arguments_invalid");
    }
    args.set(key, value);
  }
  const configPath = args.get("--config");
  const predecessor = args.get("--predecessor");
  const issuerVersion = args.get("--issuer-version");
  const resumeVersion = args.get("--resume-version");
  const resumeTag = args.get("--resume-tag");
  const resumeFields = resumeVersion ? 2 : 0;
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
  if (!configPath || !isAbsolute(configPath) || !predecessor || !uuid.test(predecessor) ||
    !issuerVersion || !uuid.test(issuerVersion) ||
    (Boolean(resumeVersion) !== Boolean(resumeTag)) ||
    (resumeVersion && (!uuid.test(resumeVersion) || resumeVersion === predecessor ||
      !/^tks-stg-topology-[a-f0-9]{32}$/u.test(resumeTag!))) ||
    (action === "plan" && (args.has("--confirmation") || args.has("--reviewer") || args.size !== 3 + resumeFields)) ||
    (action === "apply" && (args.size !== 5 + resumeFields || !SHA256.test(args.get("--confirmation") ?? "") ||
      !/^operator:[A-Za-z0-9._@-]{3,128}$/u.test(args.get("--reviewer") ?? "")))) {
    throw new Error("platform_stage_topology_arguments_invalid");
  }
  const root = runtime.repositoryRoot ?? ROOT;
  const command = runtime.command ?? requiredCommand;
  const configBytes = readStablePhysicalBytes(configPath, "platform_stage_topology_config_invalid");
  const source = new TextDecoder("utf-8", { fatal: true }).decode(configBytes);
  assertConfigTargetsSource(source, "staging");
  assertStageTopologyTarget(source);
  const pin = readPlatformReleaseSourcePin(configPath);
  if (!runtime.assertSelectedSource) {
    assertPinnedSourceRoot(pin);
    await assertCleanAndPushed(root, "staging");
  }
  else runtime.assertSelectedSource(configPath);
  const projection = createPlatformDryRunConfig(source, configPath, root);
  let output: string | undefined;
  let secondOutput: string | undefined;
  let activationConfig: PlatformDryRunConfig | undefined;
  let mutation: "none" | "upload" | "activate" = "none";
  let tag: string | undefined;
  let candidateVersionId: string | undefined;
  try {
    const accountId = platformContainerAccountIdFromConfig(projection.path);
    const workerName = platformTargetForEnvironment("staging").workerName;
    const issuerPath = `/workers/scripts/${AUTH_STAGING_WORKER}/versions/${issuerVersion}`;
    const nativeRead = runtime.nativeRead ?? await platformWorkerCodeNativeReader(
      projection.path, accountId, workerName, command, "capsule-owner-subject", issuerPath,
    );
    const readTopologyFence = async () => {
      const encoded = encodeURIComponent(workerName);
      const [scripts, settings, subdomain, schedules, domains] = await Promise.all([
        nativeRead("/workers/scripts"),
        nativeRead(`/workers/scripts/${encoded}/script-settings`),
        nativeRead(`/workers/scripts/${encoded}/subdomain`),
        nativeRead(`/workers/scripts/${encoded}/schedules`),
        nativeRead(`/workers/domains?service=${encoded}&environment=production`),
      ]);
      const entries = scripts.result;
      if (!Array.isArray(entries) || entries.filter((item) => record(item) && item.id === workerName).length !== 1) {
        throw new Error("platform_stage_topology_provider_shape_invalid");
      }
      const script = entries.find((item) => record(item) && item.id === workerName);
      if (!record(script) || !Array.isArray(script.routes)) throw new Error("platform_stage_topology_provider_shape_invalid");
      return { routes: script.routes, settings: settings.result, subdomain: subdomain.result,
        schedules: schedules.result, domains: domains.result };
    };
    const assertIssuer = async () => {
      const deployments = (await nativeRead(apiKeyIssuerDeployments)).result;
      if (!hasCapsuleOwnerHandler((await nativeRead(issuerPath)).result, issuerVersion) ||
        !record(deployments) || !Array.isArray(deployments.deployments) ||
        !record(deployments.deployments[0]) ||
        parseServingVersion(JSON.stringify(deployments.deployments[0])) !== issuerVersion) {
        throw new Error("platform_stage_topology_issuer_changed");
      }
    };
    await assertIssuer();
    const serving = await readServingVersion(projection.path, command);
    if (serving !== predecessor) throw new Error("platform_stage_topology_predecessor_changed");
    const beforeSource = await readPlatformWorkerCodeVersion(projection.path, serving, command);
    const before = JSON.parse(beforeSource) as unknown;
    const topologyFence = await readTopologyFence();
    assertPublishedVersion(beforeSource, platformTargetForEnvironment("staging").hostedService);
    if (!record(before) || before.id !== predecessor) throw new Error("platform_stage_topology_predecessor_invalid");
    const expectedMigrationTag = (Bun.TOML.parse(source) as Record<string, any>).migrations?.at(-1)?.tag;
    if (!record(before) || !record(before.resources) || !record(before.resources.script_runtime) ||
      before.resources.script_runtime.migration_tag !== expectedMigrationTag ||
      !Array.isArray(before.resources.script_runtime.containers) ||
      before.resources.script_runtime.containers.length !== 1) {
      throw new Error("platform_stage_topology_migration_predecessor_invalid");
    }
    const secrets = await readSecretNames(projection.path, command);
    if (!secrets.includes("TAKOSUMI_ACCOUNTS_HOSTED_STAGE_CLIENT_SECRET") ||
      !secrets.includes("TAKOSUMI_SHARED_AUTH_SESSION_SECRET")) {
      throw new Error("platform_stage_topology_rp_secrets_missing");
    }
    await (runtime.runScopedGate ?? (() => runPlatformWorkerCodeGate(command, root)))();
    const dashboard = await (runtime.buildDashboard ?? ((selected) => buildPlatformDashboardOnce(selected, command, root)))("staging");
    output = createGlobalTransientDirectory("takosumi-stage-topology-");
    const dryRun = await buildPlatformWorkerCodeDryRunSeal(projection.path, output, command, root);
    const entryPath = platformWorkerCodeEntrypoint(dryRun, output);
    const entryDigest = digest(readStablePhysicalBytes(entryPath, "platform_stage_topology_bundle_invalid"));
    secondOutput = createGlobalTransientDirectory("takosumi-stage-topology-check-");
    const secondDryRun = await buildPlatformWorkerCodeDryRunSeal(projection.path, secondOutput, command, root);
    const secondEntry = platformWorkerCodeEntrypoint(secondDryRun, secondOutput);
    if (!samePlatformWorkerUpload(dryRun, secondDryRun, source) ||
      entryDigest !== digest(readStablePhysicalBytes(secondEntry, "platform_stage_topology_bundle_invalid"))) {
      throw new Error("platform_stage_topology_bundle_not_reproducible");
    }
    const verifyCandidate = async (id: string, expectedTag: string) => {
      const raw = await readPlatformWorkerCodeVersion(projection.path, id, command);
      assertPublishedVersion(raw, platformTargetForEnvironment("staging").hostedService, id, expectedTag, `takosumi-stage-topology ${entryDigest}`);
      assertPlatformWorkerCodeVersionMatchesConfig(raw, source, platformTargetForEnvironment("staging").hostedService, secrets);
      assertStageTopologyProtectedBindings(before, JSON.parse(raw));
    };
    if (resumeVersion && resumeTag) await verifyCandidate(resumeVersion, resumeTag);
    const confirmation = digest(new TextEncoder().encode(JSON.stringify({
      kind: "takosumi.platform-stage-topology@v1", configSha256: digest(configBytes),
      sourceAuthoritySha256: platformReleaseSourceAuthorityDigest(pin),
      predecessor, issuerVersion, entryDigest, dashboardDigest: dashboard.digest,
      resumeVersion, resumeTag,
      predecessorBindingsSha256: digest(new TextEncoder().encode(JSON.stringify((before as any).resources.bindings))),
      secretNamesSha256: digest(new TextEncoder().encode(JSON.stringify(secrets))),
    })));
    if (action === "plan") {
      process.stdout.write(`${JSON.stringify({ kind: "takosumi.platform-stage-topology-plan@v1", status: "planned", confirmation, predecessorVersionId: predecessor, issuerVersionId: issuerVersion, resumeVersion, resumeTag, entryDigest, dashboardDigest: dashboard.digest, configSha256: digest(configBytes) })}\n`);
      return;
    }
    if (args.get("--confirmation") !== confirmation) throw new Error("platform_stage_topology_confirmation_mismatch");
    if (await readServingVersion(projection.path, command) !== predecessor ||
      JSON.stringify(secrets) !== JSON.stringify(await readSecretNames(projection.path, command)) ||
      !platformWorkerCodeEqual(topologyFence, await readTopologyFence()) ||
      JSON.stringify(before) !== JSON.stringify(JSON.parse(await readPlatformWorkerCodeVersion(projection.path, predecessor, command)))) {
      throw new Error("platform_stage_topology_predecessor_changed");
    }
    await assertIssuer();
    assertPlatformWorkerCodeInputUnchanged(configPath, configBytes);
    projection.assertUnchanged();
    if (!platformWorkerCodeEqual(dryRun, dashboardAssetTreeSeal(output))) throw new Error("platform_stage_topology_bundle_drift");
    if (!platformWorkerCodeEqual(dashboard, dashboardAssetTreeSeal(resolve(root, "dashboard/dist")))) {
      throw new Error("platform_stage_topology_dashboard_drift");
    }
    if (resumeVersion && resumeTag) {
      // Reconcile an upload whose readback failed. Do not publish a new
      // Version or allow a switch from a different serving predecessor.
      candidateVersionId = resumeVersion;
      tag = resumeTag;
    } else {
      tag = `tks-stg-topology-${randomBytes(16).toString("hex")}`;
      mutation = "upload";
      const uploaded = await command([WRANGLER, "versions", "upload", entryPath, "--no-bundle", "--config", projection.path, "--tag", tag, "--message", `takosumi-stage-topology ${entryDigest}`, "--strict"], undefined, root);
      candidateVersionId = parseUploadedVersion(`${uploaded.stdout}\n${uploaded.stderr}`);
    }
    await verifyCandidate(candidateVersionId, tag);
    if (await readServingVersion(projection.path, command) !== predecessor ||
      !platformWorkerCodeEqual(topologyFence, await readTopologyFence())) throw new Error("platform_stage_topology_predecessor_changed");
    await assertIssuer();
    activationConfig = createPlatformWorkerCodeActivationConfig(workerName, accountId);
    mutation = "activate";
    await command([WRANGLER, "versions", "deploy", `${candidateVersionId}@100%`, "--config", activationConfig.path, "--message", `takosumi-stage-topology ${entryDigest}`, "--yes"], undefined, root);
    if (await readServingVersion(projection.path, command) !== candidateVersionId) throw new Error("platform_stage_topology_activation_readback_mismatch");
    const activeSource = await readPlatformWorkerCodeVersion(projection.path, candidateVersionId, command);
    assertStageTopologyProtectedBindings(before, JSON.parse(activeSource));
    assertPlatformWorkerCodeVersionMatchesConfig(activeSource, source, platformTargetForEnvironment("staging").hostedService, secrets);
    await readPlatformWorkerCodeTopology(source, workerName, nativeRead);
    if (!platformWorkerCodeEqual(topologyFence, await readTopologyFence())) throw new Error("platform_stage_topology_nonversioned_drift");
    await readPlatformWorkerCodePublicEndpoints("staging", candidateVersionId, true, runtime, false);
    await assertIssuer();
    if (await readServingVersion(projection.path, command) !== candidateVersionId) throw new Error("platform_stage_topology_activation_readback_mismatch");
    process.stdout.write(`${JSON.stringify({ kind: "takosumi.platform-stage-topology-result@v1", status: "ready", predecessorVersionId: predecessor, deployedVersionId: candidateVersionId, releaseTag: tag, entryDigest, dashboardDigest: dashboard.digest, reviewer: args.get("--reviewer") })}\n`);
  } catch (error) {
    if (mutation === "none") throw error;
    process.stdout.write(`${JSON.stringify({ kind: "takosumi.platform-stage-topology-result@v1", status: "incomplete", mutation, predecessorVersionId: predecessor, candidateVersionId, releaseTag: tag, recovery: "inspect immutable Version and deployment history; do not retry upload or activation" })}\n`);
    throw new Error("platform_stage_topology_incomplete", { cause: error });
  } finally {
    activationConfig?.dispose();
    projection.dispose();
    if (output) rmSync(output, { recursive: true, force: true });
    if (secondOutput) rmSync(secondOutput, { recursive: true, force: true });
  }
}

/**
 * Register the SQLite review class with export disabled. Cloudflare only
 * applies the migration on a direct deployment. Later changes on this
 * surface can toggle the opt-in and cannot remove the durable class.
 */
export async function runPlatformStateExportReviewRelease(
  argv: readonly string[], runtime: PlatformWorkerCodeRuntime = {},
): Promise<void> {
  const [action, configKey, configPath, previousKey, previousPath, versionKey, predecessor,
    issuerKey, issuer, dashboardKey, expectedDashboard, confirmationKey, approved, reviewerKey, reviewer] = argv;
  const apply = action === "apply";
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
  if ((!apply && action !== "plan") || argv.length !== (apply ? 15 : 11) ||
    configKey !== "--config" || !configPath || !isAbsolute(configPath) ||
    previousKey !== "--previous-config" || !previousPath || !isAbsolute(previousPath) || configPath === previousPath ||
    versionKey !== "--predecessor" || !predecessor || !uuid.test(predecessor) ||
    issuerKey !== "--issuer-version" || !issuer || !uuid.test(issuer) ||
    dashboardKey !== "--dashboard-digest" || !expectedDashboard || !SHA256.test(expectedDashboard) ||
    (apply && (confirmationKey !== "--confirmation" || !approved || !SHA256.test(approved) ||
      reviewerKey !== "--reviewer" || !reviewer || !/^(?:operator|agent):[A-Za-z0-9._@-]{3,128}$/u.test(reviewer)))) {
    throw new Error("platform_state_export_review_arguments_invalid");
  }
  const root = runtime.repositoryRoot ?? ROOT;
  const command = runtime.command ?? requiredCommand;
  const nextBytes = readStablePhysicalBytes(configPath, "platform_state_export_review_config_invalid");
  const previousBytes = readStablePhysicalBytes(previousPath, "platform_state_export_review_previous_invalid");
  const nextSource = new TextDecoder("utf-8", { fatal: true }).decode(nextBytes);
  const previousSource = new TextDecoder("utf-8", { fatal: true }).decode(previousBytes);
  assertConfigTargetsSource(nextSource, "staging");
  assertConfigTargetsSource(previousSource, "staging");
  const transition = assertStateExportReviewConfigTransition(nextSource, previousSource);
  const pin = readPlatformReleaseSourcePin(configPath);
  const assertSource = () => {
    if (runtime.assertSelectedSource) runtime.assertSelectedSource(configPath);
    else {
      assertPinnedSourceRoot(pin);
      if (!cleanStagingCodeSource(root, configPath, digest(nextBytes))) {
        throw new Error("platform_state_export_review_source_drift");
      }
    }
    if (!platformWorkerCodeEqual(pin, readPlatformReleaseSourcePin(configPath)) ||
      !platformWorkerCodeEqual(pin, readPlatformReleaseSourcePin(previousPath))) {
      throw new Error("platform_state_export_review_source_drift");
    }
    assertPlatformWorkerCodeInputUnchanged(configPath, nextBytes);
    assertPlatformWorkerCodeInputUnchanged(previousPath, previousBytes);
  };
  assertSource();
  const projection = createPlatformDryRunConfig(nextSource, configPath, root);
  let finalConfig: PlatformDryRunConfig | undefined;
  let scratch: string | undefined;
  let mutationStarted = false;
  let deployedVersionId: string | undefined;
  let releaseTag: string | undefined;
  try {
    const { workerName, hostedService } = platformTargetForEnvironment("staging");
    const issuerPath = "/workers/scripts/" + AUTH_STAGING_WORKER + "/versions/" + issuer;
    const nativeRead = runtime.nativeRead ?? await platformWorkerCodeNativeReader(
      projection.path, platformContainerAccountIdFromConfig(projection.path), workerName, command,
      "state-export-review", issuerPath,
    );
    const guard = async (expected?: string) => {
      const deployments = (await nativeRead(apiKeyIssuerDeployments)).result;
      if (!record(deployments) || !Array.isArray(deployments.deployments) ||
        !record(deployments.deployments[0]) ||
        parseServingVersion(JSON.stringify(deployments.deployments[0])) !== issuer ||
        !hasFederatedAssertionHandler((await nativeRead(issuerPath)).result, issuer)) {
        throw new Error("platform_state_export_review_issuer_changed");
      }
      assertPinnedPlatformActivationUploadHistory(
        (await nativeRead(pinnedPlatformActivationVersions)).result, predecessor, expected,
        "platform_state_export_review_history_changed",
      );
      if (await readServingVersion(projection.path, command) !== (expected ?? predecessor)) {
        throw new Error("platform_state_export_review_predecessor_changed");
      }
    };
    await guard();
    const previousVersion = await readPlatformWorkerCodeVersion(projection.path, predecessor, command);
    const parsed = JSON.parse(previousVersion) as unknown;
    if (!record(parsed) || parsed.id !== predecessor) throw new Error("platform_state_export_review_predecessor_changed");
    const secrets = await readSecretNames(projection.path, command);
    const topology = await readPlatformWorkerCodeTopology(previousSource, workerName, nativeRead);
    const prior = assertPlatformWorkerCodeVersionMatchesConfig(
      previousVersion, previousSource, hostedService, secrets, { allowPriorPins: true },
    );
    assertServingStateExportReviewClass(prior.namedHandlers);
    await (runtime.runScopedGate ?? (() => runPlatformWorkerCodeGate(command, root)))();
    const dashboard = await (runtime.buildDashboard ?? ((selected) =>
      buildPlatformDashboardOnce(selected, command, root)))("staging");
    if (dashboard.digest !== expectedDashboard) throw new Error("platform_state_export_review_assets_changed");
    scratch = createGlobalTransientDirectory("takosumi-export-registration-");
    const assets = join(scratch, "dashboard");
    copyExactAssetTree(resolve(root, "dashboard/dist"), assets, dashboard);
    const firstDir = join(scratch, "first");
    const finalDir = join(scratch, "final");
    const first = await buildDryRunSeal(projection.path, firstDir, false, command, root);
    const firstEntry = platformWorkerCodeEntrypoint(first, firstDir);
    const pins = executionEvidencePinsForSource(nextSource,
      readStablePhysicalBytes(firstEntry, "platform_state_export_review_bundle_invalid"));
    if (!pins) throw new Error("platform_state_export_review_execution_evidence_missing");
    // Code and dashboard must already be serving. This change must not
    // introduce a new execution image or alter an unrelated binding.
    assertPlatformWorkerCodeVersionMatchesConfig(previousVersion,
      injectPlatformExecutionEvidencePins(previousSource, pins), hostedService, secrets);
    const finalSource = injectPlatformExecutionEvidencePins(nextSource, pins);
    finalConfig = createPlatformDryRunConfigForPaths(finalSource, configPath,
      resolve(root, "deploy/platform/entry-worker.ts"), assets);
    const final = await buildDryRunSeal(finalConfig.path, finalDir, false, command, root);
    const entry = platformWorkerCodeEntrypoint(final, finalDir);
    const entryDigest = digest(readStablePhysicalBytes(entry, "platform_state_export_review_bundle_invalid"));
    if (entryDigest !== pins.controllerArtifactDigest || !samePlatformWorkerUpload(first, final, finalSource)) {
      throw new Error("platform_state_export_review_bundle_not_reproducible");
    }
    const identities = {
      kind: "takosumi.platform-state-export-review@v1", sourceCommit: pin.commit,
      sourceAuthoritySha256: platformReleaseSourceAuthorityDigest(pin), transition: transition.action,
      configSha256: digest(nextBytes), previousConfigSha256: digest(previousBytes),
      predecessorVersionId: predecessor, issuerVersionId: issuer, entryDigest, dashboardDigest: dashboard.digest,
      predecessorSha256: digest(new TextEncoder().encode(previousVersion)),
      secretNamesSha256: digest(new TextEncoder().encode(JSON.stringify(secrets))),
      topologySha256: digest(new TextEncoder().encode(JSON.stringify(topology))),
    };
    const confirmation = digest(new TextEncoder().encode(JSON.stringify(identities)));
    if (apply && approved !== confirmation) throw new Error("platform_state_export_review_approval_mismatch");
    const verifyEnvironment = async (source: string, version?: string) => {
      if (!platformWorkerCodeEqual(topology, await readPlatformWorkerCodeTopology(source, workerName, nativeRead)) ||
        !platformWorkerCodeEqual(secrets, await readSecretNames(projection.path, command))) {
        throw new Error("platform_state_export_review_environment_changed");
      }
      await guard(version);
      assertSource();
      projection.assertUnchanged();
      finalConfig!.assertUnchanged();
      if (dashboardAssetTreeSeal(assets).digest !== dashboard.digest || dashboardAssetTreeSeal(finalDir).digest !== final.digest) {
        throw new Error("platform_state_export_review_build_drift");
      }
    };
    if (previousVersion !== await readPlatformWorkerCodeVersion(projection.path, predecessor, command)) {
      throw new Error("platform_state_export_review_predecessor_changed");
    }
    await verifyEnvironment(previousSource);
    if (!apply) {
      process.stdout.write(JSON.stringify({ ...identities, status: "planned", mutation: false,
        activationAuthorized: false, confirmation }) + "\n");
      return;
    }
    releaseTag = "tks-export-" + confirmation.slice(7, 55);
    const message = "takosumi-state-export " + transition.action + " " + confirmation;
    mutationStarted = true;
    const publication = await command([WRANGLER, "deploy", entry, "--no-bundle", "--config", finalConfig.path,
      "--tag", releaseTag, "--message", message, "--strict"], undefined, root);
    if (publication.exitCode !== 0) throw new Error("platform_state_export_publication_failed");
    deployedVersionId = parseDeployedVersion(publication.stdout + "\n" + publication.stderr);
    if (deployedVersionId === predecessor) throw new Error("platform_state_export_review_version_unchanged");
    await waitForExactServingVersion(finalConfig.path, deployedVersionId, predecessor, command, {
      delays: [1_000, 2_000, 4_000, 8_000, 15_000], wait: runtime.waitForServingVersionRetry,
    });
    const deployed = await readPlatformWorkerCodeVersionWithRetry(finalConfig.path, deployedVersionId, command,
      runtime.waitForVersionViewRetry ?? Bun.sleep);
    assertPublishedVersion(deployed.source, hostedService, deployedVersionId, releaseTag, message);
    assertPlatformWorkerCodeVersionMatchesConfig(deployed.source, finalSource, hostedService, secrets);
    assertStateExportReviewVersionTransition(parsed, JSON.parse(deployed.source), transition);
    await verifyEnvironment(nextSource, deployedVersionId);
    await readPlatformWorkerCodePublicEndpoints("staging", deployedVersionId, true, runtime,
      configExpectsHostedExtensions(nextSource), predecessor);
    await verifyStateExportReviewReadback(deployedVersionId, transition.action === "enable",
      platformReadbackHeaders("staging"), runtime.stateExportReadbackFetch);
    await guard(deployedVersionId);
    process.stdout.write(JSON.stringify({ ...identities, status: "ready", mutation: true, reviewer,
      releaseTag, deployedVersionId, confirmation, migrationTag: "v10", enabled: transition.action === "enable" }) + "\n");
  } catch (failure) {
    if (!mutationStarted) throw failure;
    process.stdout.write(JSON.stringify({ kind: "takosumi.platform-state-export-review@v1", status: "incomplete",
      releaseTag, deployedVersionId, predecessorVersionId: predecessor, transition: transition.action,
      recovery: "Check the serving deployment and v10 class before forward repair. Never delete the namespace or repeat a write on an unknown outcome." }) + "\n");
    throw new Error("platform_state_export_review_incomplete", { cause: failure });
  } finally {
    finalConfig?.dispose();
    projection.dispose();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}

/** Fixed integration-only lane. Full config/image release remains separate. */
export async function runPlatformWorkerCodeRelease(
  argv: readonly string[],
  environment: PlatformEnvironment = "staging",
  runtime: PlatformWorkerCodeRuntime = {},
): Promise<void> {
  if (argv[0] === "confirm") {
    if (environment !== "staging") throw new Error("platform_worker_code_action_invalid");
    return confirmPlatformWorkerCode(argv.slice(1), runtime);
  }
  return runPlatformWorkerCodePublication(argv, environment, runtime);
}

/** Staging may add the private Host once, or rotate only its pinned image.
 * Production may only package local artifact pins. The optional reviewed
 * checkout origin adds the separate Web billing binding to that dry run. */
export async function runPlatformExecutionHostActivation(
  argv: readonly string[],
  environment: PlatformEnvironment = "staging",
  runtime: PlatformWorkerCodeRuntime = {},
): Promise<void> {
  const invalid = () => new Error("platform_worker_execution_host_activation_arguments_invalid");
  const action = argv[0];
  const rotation = action === "rotate-plan" || action === "rotate-apply";
  const apply = action === "apply" || action === "rotate-apply";
  const includeBilling = environment === "production" && action === "plan" && argv.includes("--checkout-origin");
  if ((environment !== "staging" && environment !== "production") ||
    (action !== "plan" && action !== "apply" && action !== "rotate-plan" && action !== "rotate-apply") ||
    (environment === "production" && action !== "plan") ||
    argv.length !== (includeBilling ? 13 : rotation ? (apply ? 19 : 13) : (apply ? 17 : 11))) throw invalid();
  const options = new Map<string, string>();
  for (let index = 1; index < argv.length; index += 2) {
    const key = argv[index], value = argv[index + 1];
    if (!key || !value || options.has(key) || value.startsWith("--")) throw invalid();
    options.set(key, value);
  }
  const keys = ["--config", "--previous-config", "--predecessor", "--control-version", "--runner-image",
    ...(rotation ? ["--compute-version"] : []),
    ...(includeBilling ? ["--checkout-origin"] : []),
    ...(apply ? ["--entry-digest", "--dashboard-digest", "--reviewer"] : [])];
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
  if (options.size !== keys.length || [...options.keys()].some(key => !keys.includes(key)) ||
    !isAbsolute(options.get("--config") ?? "") || !isAbsolute(options.get("--previous-config") ?? "") ||
    options.get("--config") === options.get("--previous-config") ||
    !uuid.test(options.get("--predecessor") ?? "") || !uuid.test(options.get("--control-version") ?? "") ||
    (rotation && !uuid.test(options.get("--compute-version") ?? "")) ||
    (includeBilling && !validWebBillingCheckoutOrigin(options.get("--checkout-origin"), "production")) ||
    !ghcrRunnerImage.test(options.get("--runner-image") ?? "") ||
    (apply && (!SHA256.test(options.get("--entry-digest") ?? "") ||
      !SHA256.test(options.get("--dashboard-digest") ?? "") ||
      !/^operator:[A-Za-z0-9._@-]{3,128}$/u.test(options.get("--reviewer") ?? "")))) throw invalid();
  if (!apply) return planPlatformExecutionHostActivation(options, environment, runtime, rotation);
  return runPlatformWorkerCodePublication(["apply", "--config", options.get("--config")!], environment, runtime, {
    kind: "execution-host",
    rotation,
    computeVersion: options.get("--compute-version"),
    priorConfig: options.get("--previous-config")!,
    reviewedImage: options.get("--runner-image")!,
    predecessor: options.get("--predecessor")!,
    dependencyVersion: options.get("--control-version")!,
    entryDigest: options.get("--entry-digest")!,
    dashboardDigest: options.get("--dashboard-digest")!,
    reviewer: options.get("--reviewer")!,
  });
}

/** Add the dedicated first-party Web billing RPC, without changing execution. */
export async function runPlatformWebBillingActivation(
  argv: readonly string[],
  environment: PlatformEnvironment = "staging",
  runtime: PlatformWorkerCodeRuntime = {},
): Promise<void> {
  const invalid = () => new Error("platform_worker_web_billing_activation_arguments_invalid");
  const action = argv[0];
  const apply = action === "apply";
  if (environment !== "staging" || (action !== "plan" && !apply) ||
      argv.length !== (apply ? 17 : 11)) throw invalid();
  const options = new Map<string, string>();
  for (let index = 1; index < argv.length; index += 2) {
    const key = argv[index], value = argv[index + 1];
    if (!key || !value || options.has(key) || value.startsWith("--")) throw invalid();
    options.set(key, value);
  }
  const keys = ["--config", "--previous-config", "--predecessor", "--control-version", "--checkout-origin",
    ...(apply ? ["--entry-digest", "--dashboard-digest", "--reviewer"] : [])];
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
  if (options.size !== keys.length || [...options.keys()].some(key => !keys.includes(key)) ||
    !isAbsolute(options.get("--config") ?? "") || !isAbsolute(options.get("--previous-config") ?? "") ||
    options.get("--config") === options.get("--previous-config") ||
    !uuid.test(options.get("--predecessor") ?? "") || !uuid.test(options.get("--control-version") ?? "") ||
    !validWebBillingCheckoutOrigin(options.get("--checkout-origin"), "staging") ||
    (apply && (!SHA256.test(options.get("--entry-digest") ?? "") ||
      !SHA256.test(options.get("--dashboard-digest") ?? "") ||
      !/^(?:operator:[A-Za-z0-9._@-]{3,128}|agent:[A-Za-z0-9._@/-]{3,128}|agent-[A-Za-z0-9._@-]{3,128})$/u.test(options.get("--reviewer") ?? "")))) throw invalid();
  if (!apply) return planPlatformWebBillingActivation(options, runtime);
  return runPlatformWorkerCodePublication(["apply", "--config", options.get("--config")!], environment, runtime, {
    kind: "web-billing",
    priorConfig: options.get("--previous-config")!,
    reviewedOrigin: options.get("--checkout-origin")!,
    predecessor: options.get("--predecessor")!,
    dependencyVersion: options.get("--control-version")!,
    entryDigest: options.get("--entry-digest")!,
    dashboardDigest: options.get("--dashboard-digest")!,
    reviewer: options.get("--reviewer")!,
  });
}

async function planPlatformWebBillingActivation(
  options: ReadonlyMap<string, string>, runtime: PlatformWorkerCodeRuntime,
): Promise<void> {
  const config = options.get("--config")!;
  const previous = options.get("--previous-config")!;
  const root = runtime.repositoryRoot ?? ROOT;
  const command = runtime.command ?? requiredCommand;
  const configBytes = readStablePhysicalBytes(config, "platform_worker_web_billing_config_invalid");
  const source = new TextDecoder("utf-8", { fatal: true }).decode(configBytes);
  const prior = new TextDecoder("utf-8", { fatal: true }).decode(
    readStablePhysicalBytes(previous, "platform_worker_web_billing_predecessor_invalid"));
  webBillingPredecessorSource(source, prior, options.get("--checkout-origin")!);
  if (!runtime.assertSelectedSource) {
    assertPinnedSourceRoot(readPlatformReleaseSourcePin(config));
    if (!cleanStagingCodeSource(root, config, digest(configBytes))) {
      throw new Error("platform_worker_web_billing_source_drift");
    }
  } else runtime.assertSelectedSource(config);
  const projected = createPlatformDryRunConfig(platformWorkerCodeWithoutMigrations(source), config, root);
  let output: string | undefined;
  let checkOutput: string | undefined;
  try {
    await (runtime.runScopedGate ?? (() => runPlatformWorkerCodeGate(command, root)))();
    const dashboard = await (runtime.buildDashboard ??
      ((selected) => buildPlatformDashboardOnce(selected, command, root)))("staging");
    output = createGlobalTransientDirectory("takosumi-web-billing-plan-");
    const first = await buildPlatformWorkerCodeDryRunSeal(projected.path, output, command, root);
    const entryDigest = digest(readStablePhysicalBytes(platformWorkerCodeEntrypoint(first, output),
      "platform_worker_web_billing_bundle_invalid"));
    checkOutput = createGlobalTransientDirectory("takosumi-web-billing-plan-check-");
    const second = await buildPlatformWorkerCodeDryRunSeal(projected.path, checkOutput, command, root);
    if (!samePlatformWorkerUpload(first, second, source) ||
      entryDigest !== digest(readStablePhysicalBytes(platformWorkerCodeEntrypoint(second, checkOutput),
        "platform_worker_web_billing_bundle_invalid"))) {
      throw new Error("platform_worker_web_billing_bundle_not_reproducible");
    }
    assertPlatformWorkerCodeInputUnchanged(config, configBytes);
    projected.assertUnchanged();
    process.stdout.write(`${JSON.stringify({
      kind: "takosumi.platform-web-billing-artifact-pins@v1", status: "local-artifact-pins",
      predecessorVersionId: options.get("--predecessor"), controlVersionId: options.get("--control-version"),
      checkoutOrigin: options.get("--checkout-origin"), configSha256: digest(configBytes),
      entryDigest, dashboardDigest: dashboard.digest,
    })}\n`);
  } finally {
    projected.dispose();
    if (output) rmSync(output, { recursive: true, force: true });
    if (checkOutput) rmSync(checkOutput, { recursive: true, force: true });
  }
}

/** Attach exactly one privately provisioned customer Cloudflare host to staging. */
export async function runPlatformCustomerRunnerActivation(
  argv: readonly string[],
  runtime: PlatformWorkerCodeRuntime = {},
): Promise<void> {
  const invalid = () => new Error("platform_customer_runner_activation_arguments_invalid");
  const action = argv[0];
  const apply = action === "apply";
  if (!record(runtime) || (action !== "plan" && !apply) ||
    argv.length !== (apply ? 17 : 11)) throw invalid();
  const options = new Map<string, string>();
  for (let index = 1; index < argv.length; index += 2) {
    const key = argv[index], value = argv[index + 1];
    if (!key || !value || options.has(key) || value.startsWith("--")) throw invalid();
    options.set(key, value);
  }
  const keys = ["--config", "--previous-config", "--predecessor", "--host-version", "--authority-version",
    ...(apply ? ["--entry-digest", "--dashboard-digest", "--reviewer"] : [])];
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
  if (options.size !== keys.length || [...options.keys()].some(key => !keys.includes(key)) ||
    !isAbsolute(options.get("--config") ?? "") || !isAbsolute(options.get("--previous-config") ?? "") ||
    options.get("--config") === options.get("--previous-config") ||
    !uuid.test(options.get("--predecessor") ?? "") ||
    !uuid.test(options.get("--host-version") ?? "") ||
    !uuid.test(options.get("--authority-version") ?? "") ||
    (apply && (!SHA256.test(options.get("--entry-digest") ?? "") ||
      !SHA256.test(options.get("--dashboard-digest") ?? "") ||
      !/^operator:[A-Za-z0-9._@-]{3,128}$/u.test(options.get("--reviewer") ?? "")))) throw invalid();
  try {
    if (!apply) return await planPlatformCustomerRunnerActivation(options, runtime);
    return await runPlatformWorkerCodePublication(["apply", "--config", options.get("--config")!], "staging", runtime, {
      kind: "customer-runner",
      priorConfig: options.get("--previous-config")!,
      predecessor: options.get("--predecessor")!,
      dependencyVersion: options.get("--host-version")!,
      authorityVersion: options.get("--authority-version")!,
      entryDigest: options.get("--entry-digest")!,
      dashboardDigest: options.get("--dashboard-digest")!,
      reviewer: options.get("--reviewer")!,
    });
  } catch (error) {
    // Wrangler and local build failures can echo a plain-text pin. Retain only
    // bounded machine error codes; never chain an untrusted cause to the CLI.
    const message = error instanceof Error ? error.message : "";
    throw new Error(/^(?:platform|takosumi)_[a-z0-9_]{1,120}$/u.test(message)
      ? message : "platform_customer_runner_activation_failed");
  }
}

async function planPlatformCustomerRunnerActivation(
  options: ReadonlyMap<string, string>, runtime: PlatformWorkerCodeRuntime,
): Promise<void> {
  const config = options.get("--config")!;
  const previous = options.get("--previous-config")!;
  const root = runtime.repositoryRoot ?? ROOT;
  const command = runtime.command ?? requiredCommand;
  const configBytes = readStablePhysicalBytes(config, "platform_customer_runner_config_invalid");
  const source = new TextDecoder("utf-8", { fatal: true }).decode(configBytes);
  const prior = new TextDecoder("utf-8", { fatal: true }).decode(
    readStablePhysicalBytes(previous, "platform_customer_runner_predecessor_invalid"));
  assertConfigTargetsSource(source, "staging");
  customerRunnerPredecessorSource(source, prior);
  if (!runtime.assertSelectedSource) {
    assertPinnedSourceRoot(readPlatformReleaseSourcePin(config));
    if (!cleanStagingCodeSource(root, config, digest(configBytes))) {
      throw new Error("platform_customer_runner_source_drift");
    }
  } else runtime.assertSelectedSource(config);
  const projected = createPlatformDryRunConfig(platformWorkerCodeWithoutMigrations(source), config, root);
  let output: string | undefined;
  let checkOutput: string | undefined;
  try {
    await (runtime.runScopedGate ?? (() => runPlatformWorkerCodeGate(command, root)))();
    const dashboard = await (runtime.buildDashboard ??
      ((selected) => buildPlatformDashboardOnce(selected, command, root)))("staging");
    output = createGlobalTransientDirectory("takosumi-customer-runner-plan-");
    const first = await buildPlatformWorkerCodeDryRunSeal(projected.path, output, command, root);
    const entryDigest = digest(readStablePhysicalBytes(platformWorkerCodeEntrypoint(first, output),
      "platform_customer_runner_bundle_invalid"));
    checkOutput = createGlobalTransientDirectory("takosumi-customer-runner-plan-check-");
    const second = await buildPlatformWorkerCodeDryRunSeal(projected.path, checkOutput, command, root);
    if (!samePlatformWorkerUpload(first, second, source) ||
      entryDigest !== digest(readStablePhysicalBytes(platformWorkerCodeEntrypoint(second, checkOutput),
        "platform_customer_runner_bundle_invalid"))) {
      throw new Error("platform_customer_runner_bundle_not_reproducible");
    }
    assertPlatformWorkerCodeInputUnchanged(config, configBytes);
    projected.assertUnchanged();
    process.stdout.write(`${JSON.stringify({
      kind: "takosumi.platform-customer-runner-artifact-pins@v1", status: "local-artifact-pins",
      environment: "staging", predecessorVersionId: options.get("--predecessor"),
      hostVersionId: options.get("--host-version"), authorityVersionId: options.get("--authority-version"),
      configSha256: digest(configBytes), entryDigest, dashboardDigest: dashboard.digest,
    })}\n`);
  } finally {
    projected.dispose();
    if (output) rmSync(output, { recursive: true, force: true });
    if (checkOutput) rmSync(checkOutput, { recursive: true, force: true });
  }
}

async function planPlatformExecutionHostActivation(
  options: ReadonlyMap<string, string>,
  environment: PlatformEnvironment,
  runtime: PlatformWorkerCodeRuntime,
  rotation = false,
): Promise<void> {
  const config = options.get("--config")!;
  const previous = options.get("--previous-config")!;
  const root = runtime.repositoryRoot ?? ROOT;
  const command = runtime.command ?? requiredCommand;
  const configBytes = readStablePhysicalBytes(config, "platform_worker_execution_host_config_invalid");
  const source = new TextDecoder("utf-8", { fatal: true }).decode(configBytes);
  const prior = new TextDecoder("utf-8", { fatal: true }).decode(
    readStablePhysicalBytes(previous, "platform_worker_execution_host_predecessor_invalid"));
  if (environment === "staging") {
    if (rotation) executionHostRotationPredecessorSource(source, prior, options.get("--runner-image")!);
    else executionHostPredecessorSource(source, prior, options.get("--runner-image")!);
  }
  else productionExecutionHostPredecessorSource(source, prior, options.get("--runner-image")!,
    options.get("--checkout-origin"));
  if (!runtime.assertSelectedSource) {
    assertPinnedSourceRoot(readPlatformReleaseSourcePin(config));
    if (!cleanStagingCodeSource(root, config, digest(configBytes))) {
      throw new Error("platform_worker_execution_host_source_drift");
    }
  } else runtime.assertSelectedSource(config);
  const projected = createPlatformDryRunConfig(platformWorkerCodeWithoutMigrations(source), config, root);
  let output: string | undefined;
  let checkOutput: string | undefined;
  try {
    await (runtime.runScopedGate ?? (() => runPlatformWorkerCodeGate(command, root)))();
    const dashboard = await (runtime.buildDashboard ??
      ((selected) => buildPlatformDashboardOnce(selected, command, root)))(environment);
    output = createGlobalTransientDirectory("takosumi-execution-host-plan-");
    const first = await buildPlatformWorkerCodeDryRunSeal(projected.path, output, command, root);
    const entryDigest = digest(readStablePhysicalBytes(platformWorkerCodeEntrypoint(first, output),
      "platform_worker_execution_host_bundle_invalid"));
    checkOutput = createGlobalTransientDirectory("takosumi-execution-host-plan-check-");
    const second = await buildPlatformWorkerCodeDryRunSeal(projected.path, checkOutput, command, root);
    if (!samePlatformWorkerUpload(first, second, source) ||
      entryDigest !== digest(readStablePhysicalBytes(platformWorkerCodeEntrypoint(second, checkOutput),
        "platform_worker_execution_host_bundle_invalid"))) {
      throw new Error("platform_worker_execution_host_bundle_not_reproducible");
    }
    assertPlatformWorkerCodeInputUnchanged(config, configBytes);
    projected.assertUnchanged();
    process.stdout.write(`${JSON.stringify({
      kind: "takosumi.platform-execution-host-artifact-pins@v1", status: "local-artifact-pins",
      environment,
      ...(options.has("--checkout-origin") ? {
        checkoutOrigin: options.get("--checkout-origin"), mutation: false, activationAuthorized: false,
      } : {}),
      predecessorVersionId: options.get("--predecessor"),
      controlVersionId: options.get("--control-version"),
      ...(rotation ? { computeVersionId: options.get("--compute-version") } : {}),
      reviewedRunnerImage: options.get("--runner-image"),
      configSha256: digest(configBytes), entryDigest, dashboardDigest: dashboard.digest,
    })}\n`);
  } finally {
    projected.dispose();
    if (output) rmSync(output, { recursive: true, force: true });
    if (checkOutput) rmSync(checkOutput, { recursive: true, force: true });
  }
}

/** Explicit two-binding authority transition; normal code-only keeps exact preservation. */
export async function runPlatformWorkerLoginAdmissionRelease(
  argv: readonly string[],
  environment: PlatformEnvironment = "staging",
  runtime: PlatformWorkerCodeRuntime = {},
): Promise<void> {
  return runPlatformWorkerCodePublication(argv, environment, runtime, "login-admission");
}

/** Add only the read-only directory RPC. Routine code releases still forbid any handler change. */
export async function runPlatformWorkspaceDirectoryRelease(
  argv: readonly string[],
  environment: PlatformEnvironment = "staging",
  runtime: PlatformWorkerCodeRuntime = {},
): Promise<void> {
  return publishStagingHandlers(argv, environment, runtime, "workspace-directory");
}

/** Register Next exports without adding any service binding, namespace or migration. */
export async function runPlatformNextHandlersRelease(
  argv: readonly string[],
  environment: PlatformEnvironment = "staging",
  runtime: PlatformWorkerCodeRuntime = {},
): Promise<void> {
  return publishStagingHandlers(argv, environment, runtime, "next-handlers");
}

export async function runPlatformRunnerReaderRelease(
  argv: readonly string[],
  environment: PlatformEnvironment = "staging",
  runtime: PlatformWorkerCodeRuntime = {},
): Promise<void> {
  return publishStagingHandlers(argv, environment, runtime, "runner-reader");
}

const workspaceDirectoryName = "PrivateWorkspaceBindingWorker";
const stagingHandlerSets = {
  "runner-reader": [
    { name: "PrivateRunnerObservationWorker", handlers: ["fetch", "readClosedRunnerRequests", "readRunnerExecution"] },
  ],
  "workspace-directory": [{ name: workspaceDirectoryName, handlers: ["currentWorkspace", "fetch"] }],
  "next-handlers": [
    { name: "PrivateRunnerExecutionWorker", handlers: ["fetch", "readClosedRunnerRequests", "readRunnerExecution", "resumeRunnerPlan"] },
    { name: "StateExportReviewObject", handlers: ["class"] },
  ],
} as const;
type HandlerTransition = { kind: keyof typeof stagingHandlerSets; predecessor: string };

async function publishStagingHandlers(
  argv: readonly string[],
  environment: PlatformEnvironment,
  runtime: PlatformWorkerCodeRuntime,
  kind: HandlerTransition["kind"],
): Promise<void> {
  if (environment !== "staging" || argv.length !== 5 || argv[0] !== "apply" ||
    argv[1] !== "--config" || !isAbsolute(argv[2]!) || argv[3] !== "--predecessor" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(argv[4]!)) {
    throw new Error(`platform_${kind.replace("-", "_")}_arguments_invalid`);
  }
  return runPlatformWorkerCodePublication(argv.slice(0, 3), environment, runtime,
    { kind, predecessor: argv[4]! });
}

function withStagingHandlers(
  kind: HandlerTransition["kind"],
  baseline: PlatformWorkerCodeVersionAuthority,
  uploaded: PlatformWorkerCodeVersionAuthority,
): PlatformWorkerCodeVersionAuthority {
  const additions = stagingHandlerSets[kind].map(({ name, handlers }) => {
    const entries = uploaded.namedHandlers.filter((item) => record(item) && item.name === name);
    const added = entries[0];
    if (entries.length !== 1 || !record(added) || !Array.isArray(added.handlers) ||
      !platformWorkerCodeEqual([...added.handlers].sort(), handlers)) {
      throw new Error(`platform_${kind.replace("-", "_")}_handlers_invalid`);
    }
    return added;
  });
  const namedHandlers = [...baseline.namedHandlers, ...additions].sort((a, b) =>
    codePointCompare((a as { name: string }).name, (b as { name: string }).name));
  return { ...baseline, namedHandlers };
}

type PinnedPlatformActivation = Readonly<{
  kind: "api-key" | "hosted-auth-maintenance" | "next-account" | "checkout-origin" | "host-preset" | "runner-billing" | "capsule-owner-subject" | "federated-assertion-issuer" | "execution-host" | "customer-runner" | "web-billing";
  runnerWorkspaceId?: string;
  reviewedOrigin?: string;
  hostPreset?: Readonly<{ id: string; label: string }>;
  predecessor: string;
  dependencyVersion: string;
  entryDigest: string;
  dashboardDigest: string;
  priorConfig?: string;
  reviewedImage?: string;
  rotation?: boolean;
  computeVersion?: string;
  authorityVersion?: string;
  reviewer?: string;
}>;

type InstallLimitsActivation = Pick<PinnedPlatformActivation, "predecessor" | "entryDigest" | "dashboardDigest"> & {
  kind: "install-limits";
  change: "apply" | "apply-daily-runs" | "remove-run-counts" | "apply-tls-provider" | "use-native-providers";
  priorConfig?: string;
};

export async function runPlatformInstallLimitsActivation(
  argv: readonly string[],
  environment: PlatformEnvironment = "staging",
  runtime: PlatformWorkerCodeRuntime = {},
): Promise<void> {
  const [action, configFlag, config, priorFlag, predecessor, entryFlag, entryDigest, dashboardFlag, dashboardDigest,
    previousFlag, previous] = argv;
  const native = action === "use-native-providers";
  if (environment !== "staging" || (native
    ? argv.length !== 11 || previousFlag !== "--previous-config" || !previous || !isAbsolute(previous) || previous === config
    : argv.length !== 9 || (action !== "apply" && action !== "apply-daily-runs" && action !== "remove-run-counts" && action !== "apply-tls-provider")) ||
    configFlag !== "--config" || !config || !isAbsolute(config) ||
    priorFlag !== "--predecessor" || !predecessor || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(predecessor) ||
    entryFlag !== "--entry-digest" || !entryDigest || !SHA256.test(entryDigest) ||
    dashboardFlag !== "--dashboard-digest" || !dashboardDigest || !SHA256.test(dashboardDigest)) {
    throw new Error("platform_worker_install_limits_arguments_invalid");
  }
  return runPlatformWorkerCodePublication(["apply", "--config", config], environment, runtime,
    { kind: "install-limits", change: action, predecessor, entryDigest, dashboardDigest,
      ...(native ? { priorConfig: previous } : {}) });
}

/** For the dedicated staging Runner, replace only the pinned OCI image and
 * the old provider ceiling. No network, identity, approval or resource
 * binding can be changed by this operation. The standard activation lane
 * compares this predecessor to the serving Version before any upload. */
export function nativeProviderPredecessorSource(target: string, previous: string): string {
  const invalid = () => new Error("platform_worker_native_providers_transition_invalid");
  assertConfigTargetsSource(target, "staging");
  assertConfigTargetsSource(previous, "staging");
  const before = Bun.TOML.parse(previous);
  const next = Bun.TOML.parse(target);
  if (!record(before) || !record(next) || !record(before.vars) || !record(next.vars)) throw invalid();
  const vars = next.vars;
  const old = before.vars;
  const image = /^ghcr\.io\/takos-inc\/takosumi-runner@sha256:[0-9a-f]{64}$/u;
  const allowed = old.TAKOSUMI_ALLOWED_PROVIDERS;
  if (typeof allowed !== "string" || !allowed.trim() || allowed.includes("*") ||
      typeof old.TAKOSUMI_TAKOFORM_RUNNER_IMAGE !== "string" || !image.test(old.TAKOSUMI_TAKOFORM_RUNNER_IMAGE) ||
      typeof vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE !== "string" || !image.test(vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE) ||
      old.TAKOSUMI_TAKOFORM_RUNNER_IMAGE === vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE ||
      Object.hasOwn(vars, "TAKOSUMI_ALLOWED_PROVIDERS") || Object.hasOwn(vars, "TAKOSUMI_PROVIDER_MIRROR_ONLY") ||
      vars.TAKOSUMI_FORBID_LOCAL_EXEC !== "true" || vars.TAKOSUMI_TAKOFORM_RUNNER_MODE !== "required" ||
      vars.TAKOSUMI_RUN_QUOTA_MAX_CONCURRENT !== "1" || vars.TAKOSUMI_RUN_QUOTA_MAX_DURATION_MS !== "600000" ||
      vars.TAKOSUMI_SHARED_AUTH_ISSUER !== AUTH_STAGING_ISSUER || next.containers !== undefined ||
      next.workers_dev !== false || next.preview_urls !== false || !federatedAssertionConfigured(next, "staging")) {
    throw invalid();
  }
  const priorVars = { ...vars, TAKOSUMI_ALLOWED_PROVIDERS: allowed,
    TAKOSUMI_TAKOFORM_RUNNER_IMAGE: old.TAKOSUMI_TAKOFORM_RUNNER_IMAGE };
  if (!platformWorkerCodeEqual(before, { ...next, vars: priorVars })) throw invalid();
  return previous;
}

const executionHostService = {
  binding: "TAKOSUMI_EXECUTION_HOST",
  service: "takoserver-control-staging",
  entrypoint: "TakosumiExecutionHost",
} as const;
const productionExecutionHostService = {
  binding: "TAKOSUMI_EXECUTION_HOST",
  service: "takoserver-control",
  entrypoint: "TakosumiExecutionHost",
} as const;
const webBillingService = {
  binding: "TAKOSUMI_WEB_BILLING",
  service: "takoserver-control-staging",
  entrypoint: "TakosumiWebBilling",
} as const;
const productionWebBillingService = {
  binding: "TAKOSUMI_WEB_BILLING",
  service: "takoserver-control",
  entrypoint: "TakosumiWebBilling",
} as const;

function isWebBillingBinding(entry: unknown): boolean {
  return record(entry) && (entry.binding === webBillingService.binding ||
    entry.name === webBillingService.binding || entry.entrypoint === webBillingService.entrypoint);
}

const webBillingCheckoutOriginVar = "TAKOSUMI_WEB_BILLING_CHECKOUT_ORIGIN";

function validWebBillingCheckoutOrigin(value: unknown, environment: PlatformEnvironment): value is string {
  if (typeof value !== "string" ||
    parseStandaloneAccountOrigin(value, platformTargetForEnvironment(environment).origin) !== value) return false;
  const url = new URL(value);
  const accountOrigins = [AUTH_STAGING_PUBLIC_CLIENTS, AUTH_PRODUCTION_PUBLIC_CLIENTS]
    .map(clients => new URL(clients[0].redirectUris[0]).origin);
  return url.port === "" && url.pathname === "/" && !url.hostname.includes("*") &&
    ![platformTargetForEnvironment("staging").origin, platformTargetForEnvironment("production").origin,
      AUTH_STAGING_ISSUER, AUTH_PRODUCTION_ISSUER, ...accountOrigins,
      "https://takosumi.com"].includes(value);
}

function webBillingConfigured(config: Record<string, unknown>, environment: PlatformEnvironment): boolean {
  const vars = record(config.vars) ? config.vars : {};
  const matches = Array.isArray(config.services) ? config.services.filter(isWebBillingBinding) : [];
  if (!matches.length && !(webBillingService.binding in vars) && !(webBillingCheckoutOriginVar in vars)) return false;
  const expected = environment === "production" ? productionWebBillingService : webBillingService;
  const accountOrigin = new URL((environment === "production"
    ? AUTH_PRODUCTION_PUBLIC_CLIENTS : AUTH_STAGING_PUBLIC_CLIENTS)[0].redirectUris[0]).origin;
  const clientId = (environment === "production"
    ? AUTH_PRODUCTION_HOSTED_CLIENT : AUTH_STAGING_HOSTED_CLIENT).clientId;
  if (vars.TAKOSUMI_ENVIRONMENT !== environment ||
      vars.TAKOSUMI_SHARED_AUTH_PROFILE !== "shared-account" ||
      vars.TAKOSUMI_SHARED_AUTH_ORIGIN !== platformTargetForEnvironment(environment).origin ||
      vars.TAKOSUMI_SHARED_AUTH_ISSUER !== (environment === "production" ? AUTH_PRODUCTION_ISSUER : AUTH_STAGING_ISSUER) ||
      (vars.TAKOSUMI_ACCOUNTS_ISSUER !== undefined && vars.TAKOSUMI_ACCOUNTS_ISSUER !== vars.TAKOSUMI_SHARED_AUTH_ISSUER) ||
      vars.TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN !== accountOrigin ||
      (vars.TAKOSUMI_SHARED_AUTH_CLIENT_ID !== undefined && vars.TAKOSUMI_SHARED_AUTH_CLIENT_ID !== clientId) ||
      (vars.TAKOSUMI_SHARED_AUTH_CLIENT_AUTH_METHOD !== undefined &&
        vars.TAKOSUMI_SHARED_AUTH_CLIENT_AUTH_METHOD !== "client_secret_basic") ||
      !validWebBillingCheckoutOrigin(vars[webBillingCheckoutOriginVar], environment) ||
      vars.TAKOSUMI_PAYMENT_METHOD_CHECKOUT_ORIGIN !== undefined ||
      webBillingService.binding in vars || !platformWorkerCodeEqual(matches, [expected])) {
    throw new Error("platform_worker_web_billing_config_invalid");
  }
  return true;
}

/** Admit only the named private billing service and its reviewed checkout origin. */
export function webBillingPredecessorSource(target: string, previous: string, reviewedOrigin: string): string {
  const invalid = () => new Error("platform_worker_web_billing_transition_invalid");
  assertConfigTargetsSource(target, "staging");
  assertConfigTargetsSource(previous, "staging");
  const before = Bun.TOML.parse(previous);
  const after = Bun.TOML.parse(target);
  if (!record(before) || !record(after) || !Array.isArray(before.services) ||
      !Array.isArray(after.services) || !record(before.vars) || !record(after.vars) ||
      !validWebBillingCheckoutOrigin(reviewedOrigin, "staging") ||
      before.vars.TAKOSUMI_PAYMENT_METHOD_CHECKOUT_ORIGIN !== undefined ||
      webBillingCheckoutOriginVar in before.vars || webBillingConfigured(before, "staging") ||
      after.vars[webBillingCheckoutOriginVar] !== reviewedOrigin ||
      !webBillingConfigured(after, "staging")) throw invalid();
  const services = after.services.filter(entry => !isWebBillingBinding(entry));
  const vars = { ...after.vars };
  delete vars[webBillingCheckoutOriginVar];
  if (!platformWorkerCodeEqual(before, { ...after, services, vars })) throw invalid();
  return previous;
}
const executionHostPriorImage =
  "ghcr.io/takos-inc/takosumi-runner@sha256:0e69447790555c8cae35fc2cd0d979395dabb38caeae60539da0ab6558b216a4";
const ghcrRunnerImage = /^ghcr\.io\/takos-inc\/takosumi-runner@sha256:[0-9a-f]{64}$/u;

function isExecutionHostBinding(entry: unknown): boolean {
  return record(entry) && (entry.binding === executionHostService.binding ||
    entry.name === executionHostService.binding || entry.entrypoint === executionHostService.entrypoint);
}

function executionHostConfigured(config: Record<string, unknown>, environment: PlatformEnvironment): boolean {
  const services = Array.isArray(config.services) ? config.services : [];
  const matches = services.filter(isExecutionHostBinding);
  const vars = record(config.vars) ? config.vars : {};
  if (matches.length === 0 && !(executionHostService.binding in vars)) return false;
  const expected = environment === "production" ? productionExecutionHostService : executionHostService;
  if (vars.TAKOSUMI_ENVIRONMENT !== environment ||
    executionHostService.binding in vars || !platformWorkerCodeEqual(matches, [expected])) {
    throw new Error("platform_worker_execution_host_config_invalid");
  }
  if (environment === "production" &&
    (config.workers_dev !== false || config.preview_urls !== false ||
      config.containers !== undefined ||
      vars.TAKOSUMI_SHARED_AUTH_ISSUER !== AUTH_PRODUCTION_ISSUER ||
      vars.TAKOSUMI_SHARED_AUTH_ORIGIN !== TARGETS.production.origin ||
      vars.TAKOSUMI_TAKOFORM_RUNNER_MODE !== "required" ||
      vars.TAKOSUMI_FORBID_LOCAL_EXEC !== "true" ||
      typeof vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE !== "string" ||
      !ghcrRunnerImage.test(vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE))) {
    throw new Error("platform_worker_execution_host_config_invalid");
  }
  return true;
}

/** One staging transition: the private Service Binding and reviewed GHCR digest only. */
export function executionHostPredecessorSource(target: string, previous: string, reviewedImage: string): string {
  const invalid = () => new Error("platform_worker_execution_host_transition_invalid");
  assertConfigTargetsSource(target, "staging");
  assertConfigTargetsSource(previous, "staging");
  const before = Bun.TOML.parse(previous);
  const after = Bun.TOML.parse(target);
  if (!record(before) || !record(after) || !record(before.vars) || !record(after.vars) ||
    !Array.isArray(before.services) || !Array.isArray(after.services) ||
    before.containers !== undefined || after.containers !== undefined ||
    before.workers_dev !== false || after.workers_dev !== false ||
    before.preview_urls !== false || after.preview_urls !== false ||
    before.vars.TAKOSUMI_TAKOFORM_RUNNER_MODE !== "required" ||
    before.vars.TAKOSUMI_FORBID_LOCAL_EXEC !== "true" ||
    typeof before.vars.TAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST !== "string" ||
    !before.vars.TAKOSUMI_ACCOUNTS_LOGIN_EMAIL_ALLOWLIST.trim() ||
    ["TAKOSUMI_ALLOWED_PROVIDERS", "TAKOSUMI_PROVIDER_MIRROR_ONLY",
      "TAKOSUMI_RUN_QUOTA_MAX_PER_DAY", "TAKOSUMI_RUN_QUOTA_MAX_PER_MONTH"].some(name =>
        Object.hasOwn(before.vars as object, name) || Object.hasOwn(after.vars as object, name)) ||
    before.vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE !== executionHostPriorImage ||
    !ghcrRunnerImage.test(reviewedImage) || reviewedImage === executionHostPriorImage ||
    after.vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE !== reviewedImage ||
    executionHostConfigured(before, "staging") || !executionHostConfigured(after, "staging")) throw invalid();
  const services = after.services.filter((entry) => !isExecutionHostBinding(entry));
  const vars = { ...after.vars, TAKOSUMI_TAKOFORM_RUNNER_IMAGE: executionHostPriorImage };
  if (!platformWorkerCodeEqual(before, { ...after, services, vars })) throw invalid();
  return previous;
}

/** A repeat update retains the same private Host and changes only its pinned image. */
export function executionHostRotationPredecessorSource(target: string, previous: string, reviewedImage: string): string {
  const invalid = () => new Error("platform_worker_execution_host_rotation_invalid");
  assertConfigTargetsSource(target, "staging");
  assertConfigTargetsSource(previous, "staging");
  const before = Bun.TOML.parse(previous);
  const after = Bun.TOML.parse(target);
  if (!record(before) || !record(after) || !record(before.vars) || !record(after.vars) ||
    !Array.isArray(before.services) || !Array.isArray(after.services) ||
    before.containers !== undefined || after.containers !== undefined ||
    before.workers_dev !== false || after.workers_dev !== false ||
    before.preview_urls !== false || after.preview_urls !== false ||
    before.vars.TAKOSUMI_TAKOFORM_RUNNER_MODE !== "required" ||
    before.vars.TAKOSUMI_FORBID_LOCAL_EXEC !== "true" ||
    ["TAKOSUMI_ALLOWED_PROVIDERS", "TAKOSUMI_PROVIDER_MIRROR_ONLY",
      "TAKOSUMI_RUN_QUOTA_MAX_PER_DAY", "TAKOSUMI_RUN_QUOTA_MAX_PER_MONTH"].some(name =>
        Object.hasOwn(before.vars as object, name) || Object.hasOwn(after.vars as object, name)) ||
    typeof before.vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE !== "string" ||
    !ghcrRunnerImage.test(before.vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE) ||
    !ghcrRunnerImage.test(reviewedImage) ||
    before.vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE === reviewedImage ||
    after.vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE !== reviewedImage ||
    !executionHostConfigured(before, "staging") || !executionHostConfigured(after, "staging")) throw invalid();
  const vars = { ...after.vars, TAKOSUMI_TAKOFORM_RUNNER_IMAGE: before.vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE };
  if (!platformWorkerCodeEqual(before, { ...after, vars })) throw invalid();
  return previous;
}

/** Compare the entire offline proposal with the real production predecessor.
 * Adding Web checkout is opt-in and cannot be folded into a staging upload. */
export function productionExecutionHostPredecessorSource(
  target: string, previous: string, reviewedImage: string, reviewedCheckoutOrigin?: string,
): string {
  const invalid = () => new Error("platform_worker_production_execution_host_transition_invalid");
  assertConfigTargetsSource(target, "production");
  assertConfigTargetsSource(previous, "production");
  const before = Bun.TOML.parse(previous);
  const after = Bun.TOML.parse(target);
  if (!record(before) || !record(after) || !record(before.vars) || !record(after.vars) ||
    !Array.isArray(before.services) || !Array.isArray(after.services) ||
    before.containers !== undefined || after.containers !== undefined ||
    before.workers_dev !== false || after.workers_dev !== false ||
    before.preview_urls !== false || after.preview_urls !== false ||
    before.vars.TAKOSUMI_ENVIRONMENT !== "production" ||
    after.vars.TAKOSUMI_ENVIRONMENT !== "production" ||
    before.vars.TAKOSUMI_SHARED_AUTH_ISSUER !== AUTH_PRODUCTION_ISSUER ||
    after.vars.TAKOSUMI_SHARED_AUTH_ISSUER !== AUTH_PRODUCTION_ISSUER ||
    before.vars.TAKOSUMI_SHARED_AUTH_ORIGIN !== TARGETS.production.origin ||
    after.vars.TAKOSUMI_SHARED_AUTH_ORIGIN !== TARGETS.production.origin ||
    before.vars.TAKOSUMI_TAKOFORM_RUNNER_MODE !== "required" ||
    before.vars.TAKOSUMI_FORBID_LOCAL_EXEC !== "true" ||
    ["TAKOSUMI_ALLOWED_PROVIDERS", "TAKOSUMI_PROVIDER_MIRROR_ONLY",
      "TAKOSUMI_RUN_QUOTA_MAX_PER_DAY", "TAKOSUMI_RUN_QUOTA_MAX_PER_MONTH"].some(name =>
        Object.hasOwn(before.vars as object, name) || Object.hasOwn(after.vars as object, name)) ||
    !ghcrRunnerImage.test(reviewedImage) ||
    after.vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE !== reviewedImage ||
    (before.vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE !== undefined &&
      (typeof before.vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE !== "string" ||
        !ghcrRunnerImage.test(before.vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE))) ||
    executionHostConfigured(before, "production") ||
    !executionHostConfigured(after, "production")) throw invalid();
  const vars = { ...after.vars };
  if (reviewedCheckoutOrigin !== undefined) {
    if (webBillingConfigured(before, "production") ||
      before.vars.TAKOSUMI_PAYMENT_METHOD_CHECKOUT_ORIGIN !== undefined ||
      !validWebBillingCheckoutOrigin(reviewedCheckoutOrigin, "production") ||
      !webBillingConfigured(after, "production") ||
      vars[webBillingCheckoutOriginVar] !== reviewedCheckoutOrigin) throw invalid();
    delete vars[webBillingCheckoutOriginVar];
  }
  const services = after.services.filter((entry) => !isExecutionHostBinding(entry) &&
    (reviewedCheckoutOrigin === undefined || !isWebBillingBinding(entry)));
  if (before.vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE === undefined)
    delete vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE;
  else vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE = before.vars.TAKOSUMI_TAKOFORM_RUNNER_IMAGE;
  if (!platformWorkerCodeEqual(before, { ...after, services, vars })) throw invalid();
  return previous;
}

function installLimitsPredecessorSource(source: string, change: InstallLimitsActivation["change"]): string {
  const config = Bun.TOML.parse(source);
  const invalid = () => new Error("platform_worker_install_limits_config_invalid");
  if (!record(config) || !record(config.vars) || config.vars.TAKOSUMI_ENVIRONMENT !== "staging" ||
    config.vars.TAKOSUMI_SHARED_AUTH_PROFILE !== "shared-account" ||
    config.vars.TAKOSUMI_SHARED_AUTH_ORIGIN !== platformTargetForEnvironment("staging").origin ||
    config.vars.TAKOSUMI_FREE_MAX_CAPSULES !== "25" || config.vars.TAKOSUMI_FREE_MAX_SOURCES !== "50") {
    throw invalid();
  }
  if (change === "apply-tls-provider") {
    // Only a registry-qualified addition to the existing restricted set.
    const value = config.vars.TAKOSUMI_ALLOWED_PROVIDERS;
    const extra = "registry.opentofu.org/hashicorp/tls";
    if (typeof value !== "string" || !value.endsWith(`,${extra}`)) throw invalid();
    const original = value.slice(0, -extra.length - 1);
    const entries = original.split(",");
    if (entries.some((entry) => !/^[a-z0-9-]+\/[a-z0-9-]+$/u.test(entry) || entry === "hashicorp/tls") ||
      !entries.includes("takos-inc/edge")) throw invalid();
    const before = source.replace(
      /^([ \t]*TAKOSUMI_ALLOWED_PROVIDERS[ \t]*=[ \t]*)"[^"\r\n]+"/mu,
      (_, prefix: string) => prefix + JSON.stringify(original),
    );
    const vars = { ...config.vars, TAKOSUMI_ALLOWED_PROVIDERS: original };
    if (!platformWorkerCodeEqual(Bun.TOML.parse(before), { ...config, vars })) throw invalid();
    return before;
  }
  if (change === "remove-run-counts") {
    if (Object.hasOwn(config.vars, "TAKOSUMI_RUN_QUOTA_MAX_PER_DAY") ||
      Object.hasOwn(config.vars, "TAKOSUMI_RUN_QUOTA_MAX_PER_MONTH") ||
      config.vars.TAKOSUMI_RUN_QUOTA_MAX_CONCURRENT !== "1" ||
      config.vars.TAKOSUMI_RUN_QUOTA_MAX_DURATION_MS !== "600000") throw invalid();
    // Reconstruct the complete expected serving config from the reviewed candidate.
    const before = source.replace(/^[ \t]*TAKOSUMI_RUN_QUOTA_MAX_CONCURRENT[ \t]*=/mu,
      'TAKOSUMI_RUN_QUOTA_MAX_PER_DAY = "60"\nTAKOSUMI_RUN_QUOTA_MAX_PER_MONTH = "200"\n$&');
    const vars = { ...config.vars, TAKOSUMI_RUN_QUOTA_MAX_PER_DAY: "60", TAKOSUMI_RUN_QUOTA_MAX_PER_MONTH: "200" };
    if (!platformWorkerCodeEqual(Bun.TOML.parse(before), { ...config, vars })) throw invalid();
    return before;
  }
  if (change === "apply-daily-runs") {
    if (config.vars.TAKOSUMI_RUN_QUOTA_MAX_PER_DAY !== "60" ||
      config.vars.TAKOSUMI_RUN_QUOTA_MAX_PER_MONTH !== "200" ||
      config.vars.TAKOSUMI_RUN_QUOTA_MAX_CONCURRENT !== "1" ||
      config.vars.TAKOSUMI_RUN_QUOTA_MAX_DURATION_MS !== "600000") throw invalid();
    const before = source.replace(/^([ \t]*TAKOSUMI_RUN_QUOTA_MAX_PER_DAY[ \t]*=[ \t]*)"60"/mu, '$1"30"');
    const vars = { ...config.vars, TAKOSUMI_RUN_QUOTA_MAX_PER_DAY: "30" };
    if (!platformWorkerCodeEqual(Bun.TOML.parse(before), { ...config, vars })) throw invalid();
    return before;
  }
  const before = source
    .replace(/^([ \t]*TAKOSUMI_FREE_MAX_CAPSULES[ \t]*=[ \t]*)"25"/mu, '$1"5"')
    .replace(/^([ \t]*TAKOSUMI_FREE_MAX_SOURCES[ \t]*=[ \t]*)"50"/mu, '$1"10"');
  const vars = { ...config.vars, TAKOSUMI_FREE_MAX_CAPSULES: "5", TAKOSUMI_FREE_MAX_SOURCES: "10" };
  if (!platformWorkerCodeEqual(Bun.TOML.parse(before), { ...config, vars })) throw invalid();
  return before;
}

const hostedAuthMaintenanceFlag = "TAKOSUMI_HOSTED_AUTH_MAINTENANCE_ENABLED";

/** Exact already-deployed code, with only the staging shared API-key switch added. */
export async function runPlatformWorkerApiKeyActivation(
  argv: readonly string[],
  environment: PlatformEnvironment = "staging",
  runtime: PlatformWorkerCodeRuntime = {},
): Promise<void> {
  const { config, ...pins } = parsePinnedPlatformActivationArgs(
    argv, environment, "--issuer-version", "platform_worker_api_key_activation_arguments_invalid",
  );
  return runPlatformWorkerCodePublication(
    ["apply", "--config", config], environment, runtime, { kind: "api-key", ...pins },
  );
}

/** Exact already-deployed code, with only the staging Hosted maintenance switch added. */
export async function runPlatformWorkerHostedAuthMaintenanceActivation(
  argv: readonly string[],
  environment: PlatformEnvironment = "staging",
  runtime: PlatformWorkerCodeRuntime = {},
): Promise<void> {
  const { config, ...pins } = parsePinnedPlatformActivationArgs(
    argv, environment, "--hosted-version", "platform_worker_hosted_auth_maintenance_activation_arguments_invalid",
  );
  return runPlatformWorkerCodePublication(
    ["apply", "--config", config], environment, runtime, { kind: "hosted-auth-maintenance", ...pins },
  );
}

const checkoutOriginFlag = "TAKOSUMI_PAYMENT_METHOD_CHECKOUT_ORIGIN";

/** Add the Account link first. A separate pinned action permits redirects to the reviewed checkout origin. */
export async function runPlatformNextAccountActivation(
  argv: readonly string[],
  environment: PlatformEnvironment = "staging",
  runtime: PlatformWorkerCodeRuntime = {},
): Promise<void> {
  const checkout = argv[0] === "allow-checkout";
  const host = argv[0] === "add-host";
  const reviewedOrigin = checkout || host ? argv[2] : undefined;
  const invalid = () => new Error("platform_worker_next_account_activation_arguments_invalid");
  if ((checkout || host) && (argv[1] !== (host ? "--host-origin" : "--checkout-origin") || !reviewedOrigin ||
    !/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(reviewedOrigin) ||
    /\.(?:localhost|local|internal)$/u.test(reviewedOrigin) || !URL.canParse(reviewedOrigin) ||
    new URL(reviewedOrigin).origin !== reviewedOrigin ||
    reviewedOrigin === platformTargetForEnvironment(environment).origin)) throw invalid();
  const hostPreset = host ? { id: argv[4] ?? "", label: argv[6] ?? "" } : undefined;
  if (hostPreset && (argv[3] !== "--host-id" || argv[5] !== "--host-label" ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(hostPreset.id) ||
    !/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,119}$/u.test(hostPreset.label) ||
    hostPreset.label.trim() !== hostPreset.label)) throw invalid();
  if (hostPreset && reviewedOrigin) {
    try {
      parseTakoformV1PresetHosts(
        JSON.stringify([{ ...hostPreset, endpoint: reviewedOrigin }]),
        { allowWorkersDev: environment === "staging" },
      );
    } catch {
      throw invalid();
    }
  }
  const { config, ...pins } = parsePinnedPlatformActivationArgs(
    host || checkout ? ["apply", ...argv.slice(host ? 7 : 3)] : argv, environment, "--hosted-version",
    "platform_worker_next_account_activation_arguments_invalid",
  );
  return runPlatformWorkerCodePublication(
    ["apply", "--config", config], environment, runtime, {
      kind: host ? "host-preset" : checkout ? "checkout-origin" : "next-account", ...pins,
      ...(reviewedOrigin ? { reviewedOrigin } : {}), ...(hostPreset ? { hostPreset } : {}),
    },
  );
}

const capsuleOwnerService = {
  binding: "TAKOSUMI_CAPSULE_OWNER_SUBJECT",
  service: AUTH_STAGING_WORKER,
  entrypoint: "CapsuleOwnerSubject",
} as const;

const productionCapsuleOwnerService = {
  binding: "TAKOSUMI_CAPSULE_OWNER_SUBJECT",
  service: AUTH_PRODUCTION_WORKER,
  entrypoint: "CapsuleOwnerSubject",
} as const;

const federatedAssertionService = {
  binding: "TAKOSUMI_FEDERATED_ASSERTION_ISSUER",
  service: AUTH_STAGING_WORKER,
  entrypoint: "AccountsFederatedAssertion",
} as const;

export async function runPlatformFederatedAssertionActivation(
  argv: readonly string[],
  environment: PlatformEnvironment = "staging",
  runtime: PlatformWorkerCodeRuntime = {},
): Promise<void> {
  if (argv[0] === "plan") {
    const [action, configFlag, config, predecessorFlag, predecessor, issuerFlag, issuerVersion] = argv;
    const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
    if (environment !== "staging" || action !== "plan" || argv.length !== 7 ||
        configFlag !== "--config" || !config || !isAbsolute(config) ||
        predecessorFlag !== "--predecessor" || !predecessor || !uuid.test(predecessor) ||
        issuerFlag !== "--issuer-version" || !issuerVersion || !uuid.test(issuerVersion)) {
      throw new Error("platform_worker_federated_assertion_plan_arguments_invalid");
    }
    const root = runtime.repositoryRoot ?? ROOT;
    const command = runtime.command ?? requiredCommand;
    const configBytes = readStablePhysicalBytes(config, "platform_worker_federated_assertion_config_invalid");
    const source = new TextDecoder("utf-8", { fatal: true }).decode(configBytes);
    assertConfigTargetsSource(source, "staging");
    federatedAssertionPredecessor(source);
    if (!runtime.assertSelectedSource) {
      assertPinnedSourceRoot(readPlatformReleaseSourcePin(config));
      if (!cleanStagingCodeSource(root, config, digest(configBytes))) {
        throw new Error("platform_worker_federated_assertion_source_drift");
      }
    } else runtime.assertSelectedSource(config);
    const projected = createPlatformDryRunConfig(platformWorkerCodeWithoutMigrations(source), config, root);
    let output: string | undefined;
    let checkOutput: string | undefined;
    try {
      await (runtime.runScopedGate ?? (() => runPlatformWorkerCodeGate(command, root)))();
      const dashboard = await (runtime.buildDashboard ??
        ((selected) => buildPlatformDashboardOnce(selected, command, root)))("staging");
      output = createGlobalTransientDirectory("takosumi-federated-assertion-plan-");
      const first = await buildPlatformWorkerCodeDryRunSeal(projected.path, output, command, root);
      const entryDigest = digest(readStablePhysicalBytes(platformWorkerCodeEntrypoint(first, output),
        "platform_worker_federated_assertion_bundle_invalid"));
      checkOutput = createGlobalTransientDirectory("takosumi-federated-assertion-plan-check-");
      const second = await buildPlatformWorkerCodeDryRunSeal(projected.path, checkOutput, command, root);
      if (!samePlatformWorkerUpload(first, second, source) ||
          entryDigest !== digest(readStablePhysicalBytes(platformWorkerCodeEntrypoint(second, checkOutput),
            "platform_worker_federated_assertion_bundle_invalid"))) {
        throw new Error("platform_worker_federated_assertion_bundle_not_reproducible");
      }
      assertPlatformWorkerCodeInputUnchanged(config, configBytes);
      projected.assertUnchanged();
      process.stdout.write(`${JSON.stringify({
        kind: "takosumi.platform-federated-assertion-artifact-pins@v1",
        status: "local-artifact-pins",
        predecessorVersionId: predecessor,
        issuerVersionId: issuerVersion,
        configSha256: digest(configBytes),
        entryDigest,
        dashboardDigest: dashboard.digest,
      })}\n`);
    } finally {
      projected.dispose();
      if (output) rmSync(output, { recursive: true, force: true });
      if (checkOutput) rmSync(checkOutput, { recursive: true, force: true });
    }
    return;
  }
  const { config, ...pins } = parsePinnedPlatformActivationArgs(
    argv, environment, "--issuer-version", "platform_worker_federated_assertion_activation_arguments_invalid",
  );
  return runPlatformWorkerCodePublication(["apply", "--config", config], environment, runtime,
    { kind: "federated-assertion-issuer", ...pins });
}

function isFederatedAssertionBinding(entry: unknown): boolean {
  return record(entry) && (entry.name === federatedAssertionService.binding ||
    entry.binding === federatedAssertionService.binding || entry.entrypoint === federatedAssertionService.entrypoint);
}

function federatedAssertionConfigured(config: Record<string, unknown>, environment: PlatformEnvironment): boolean {
  const vars = record(config.vars) ? config.vars : {};
  const matches = Array.isArray(config.services) ? config.services.filter(isFederatedAssertionBinding) : [];
  if (!matches.length && !(federatedAssertionService.binding in vars)) return false;
  const production = environment === "production";
  const expected = production
    ? { ...federatedAssertionService, service: AUTH_PRODUCTION_WORKER }
    : federatedAssertionService;
  if (vars.TAKOSUMI_ENVIRONMENT !== environment ||
      vars.TAKOSUMI_SHARED_AUTH_ORIGIN !== platformTargetForEnvironment(environment).origin ||
      vars.TAKOSUMI_SHARED_AUTH_ISSUER !== (production ? AUTH_PRODUCTION_ISSUER : AUTH_STAGING_ISSUER) ||
      federatedAssertionService.binding in vars ||
      !platformWorkerCodeEqual(matches, [expected])) {
    throw new Error("platform_worker_federated_assertion_config_invalid");
  }
  return true;
}

function federatedAssertionPredecessor(source: string): string {
  const config = Bun.TOML.parse(source);
  const invalid = () => new Error("platform_worker_federated_assertion_activation_config_invalid");
  if (!record(config) || !Array.isArray(config.services) ||
      !capsuleOwnerConfigured(config, "staging") || !federatedAssertionConfigured(config, "staging")) throw invalid();
  const block = /^\[\[services\]\][ \t]*\r?\nbinding[ \t]*=[ \t]*"TAKOSUMI_FEDERATED_ASSERTION_ISSUER"[ \t]*\r?\nservice[ \t]*=[ \t]*"takosumi-auth-staging"[ \t]*\r?\nentrypoint[ \t]*=[ \t]*"AccountsFederatedAssertion"[ \t]*(?:\r?\n|$)/gmu;
  if (Array.from(source.matchAll(block)).length !== 1) throw invalid();
  const before = source.replace(block, "");
  const services = config.services.filter((entry) => !isFederatedAssertionBinding(entry));
  if (!platformWorkerCodeEqual(Bun.TOML.parse(before), { ...config, services })) throw invalid();
  return before;
}

export function hasFederatedAssertionHandler(version: unknown, expected: string): boolean {
  if (!hasCapsuleOwnerHandler(version, expected) || !record(version) || !record(version.resources) ||
      !record(version.resources.script) || !Array.isArray(version.resources.script.named_handlers)) return false;
  const matches = version.resources.script.named_handlers.filter((entry) =>
    record(entry) && entry.name === federatedAssertionService.entrypoint);
  const handler = matches[0];
  return matches.length === 1 && record(handler) && Array.isArray(handler.handlers) &&
    platformWorkerCodeEqual([...handler.handlers].sort(codePointCompare),
      ["isHostedGrantCurrent", "issueForHostedSession", "revokeHostedGrantForSession"]);
}

export async function runPlatformCapsuleOwnerSubjectActivation(
  argv: readonly string[],
  environment: PlatformEnvironment = "staging",
  runtime: PlatformWorkerCodeRuntime = {},
): Promise<void> {
  const { config, ...pins } = parsePinnedPlatformActivationArgs(
    argv, environment, "--issuer-version", "platform_worker_capsule_owner_subject_activation_arguments_invalid",
  );
  return runPlatformWorkerCodePublication(["apply", "--config", config], environment, runtime,
    { kind: "capsule-owner-subject", ...pins });
}

function isCapsuleOwnerBinding(entry: unknown): boolean {
  return record(entry) && (entry.name === capsuleOwnerService.binding ||
    entry.binding === capsuleOwnerService.binding || entry.entrypoint === capsuleOwnerService.entrypoint);
}

function capsuleOwnerConfigured(config: Record<string, unknown>, environment: PlatformEnvironment): boolean {
  const vars = record(config.vars) ? config.vars : {};
  const matches = Array.isArray(config.services) ? config.services.filter(isCapsuleOwnerBinding) : [];
  if (!matches.length && !(capsuleOwnerService.binding in vars)) return false;
  const expectedService = environment === "production" ? productionCapsuleOwnerService : capsuleOwnerService;
  const expectedOrigin = platformTargetForEnvironment(environment).origin;
  const directOidc = vars.TAKOSUMI_SHARED_AUTH_ISSUER === (environment === "staging" ? AUTH_STAGING_ISSUER : AUTH_PRODUCTION_ISSUER) &&
    vars.TAKOSUMI_SHARED_AUTH_ORIGIN === expectedOrigin;
  const legacyShared = vars.TAKOSUMI_SHARED_AUTH_PROFILE === "shared-account" &&
    vars.TAKOSUMI_SHARED_AUTH_ORIGIN === expectedOrigin;
  if (vars.TAKOSUMI_ENVIRONMENT !== environment ||
      !(directOidc || legacyShared) ||
      capsuleOwnerService.binding in vars || !platformWorkerCodeEqual(matches, [expectedService])) {
    throw new Error("platform_worker_capsule_owner_subject_config_invalid");
  }
  return true;
}

function capsuleOwnerPredecessor(source: string): string {
  const config = Bun.TOML.parse(source);
  const invalid = () => new Error("platform_worker_capsule_owner_subject_activation_config_invalid");
  if (!record(config) || !Array.isArray(config.services) || !capsuleOwnerConfigured(config, "staging")) throw invalid();
  const block = /^\[\[services\]\][ \t]*\r?\nbinding[ \t]*=[ \t]*"TAKOSUMI_CAPSULE_OWNER_SUBJECT"[ \t]*\r?\nservice[ \t]*=[ \t]*"takosumi-auth-staging"[ \t]*\r?\nentrypoint[ \t]*=[ \t]*"CapsuleOwnerSubject"[ \t]*(?:\r?\n|$)/gmu;
  if (Array.from(source.matchAll(block)).length !== 1) throw invalid();
  const before = source.replace(block, "");
  const services = config.services.filter(entry => !isCapsuleOwnerBinding(entry));
  if (!platformWorkerCodeEqual(Bun.TOML.parse(before), { ...config, services })) throw invalid();
  return before;
}

function hasCapsuleOwnerHandler(version: unknown, expected: string): boolean {
  if (!record(version) || version.id !== expected || !record(version.resources) ||
      !record(version.resources.script) || !Array.isArray(version.resources.script.named_handlers)) return false;
  const matches = version.resources.script.named_handlers.filter(entry =>
    record(entry) && entry.name === capsuleOwnerService.entrypoint);
  const handler = matches[0];
  return matches.length === 1 && record(handler) && platformWorkerCodeEqual(handler.handlers, ["ownerSubject"]);
}

export function hasExecutionHostEntrypoint(version: unknown, expected: string): boolean {
  if (!record(version) || version.id !== expected || !record(version.resources) ||
      !record(version.resources.script) || !Array.isArray(version.resources.script.named_handlers)) return false;
  const matches = version.resources.script.named_handlers.filter(entry =>
    record(entry) && entry.name === executionHostService.entrypoint);
  const handler = matches[0];
  return matches.length === 1 && record(handler) &&
    platformWorkerCodeEqual(handler.handlers, ["fetch"]);
}

export function hasWebBillingEntrypoint(version: unknown, expected: string): boolean {
  if (!record(version) || version.id !== expected || !record(version.resources) ||
      !record(version.resources.script) || !Array.isArray(version.resources.script.named_handlers)) return false;
  const matches = version.resources.script.named_handlers.filter(entry =>
    record(entry) && entry.name === webBillingService.entrypoint);
  const handler = matches[0];
  return matches.length === 1 && record(handler) && Array.isArray(handler.handlers) &&
    (platformWorkerCodeEqual(handler.handlers, ["webBilling"]) ||
      platformWorkerCodeEqual([...handler.handlers].sort(codePointCompare), ["fetch", "webBilling"]));
}

function hasStagingComputeDependency(
  control: unknown, controlVersion: string, compute: unknown, computeVersion: string, reviewedImage: string | undefined,
): boolean {
  if (!reviewedImage || !ghcrRunnerImage.test(reviewedImage)) return false;
  const bindings = (value: unknown, id: string): unknown[] | null =>
    record(value) && value.id === id && record(value.resources) && Array.isArray(value.resources.bindings)
      ? value.resources.bindings : null;
  const controlBindings = bindings(control, controlVersion);
  const computeBindings = bindings(compute, computeVersion);
  if (!controlBindings || !computeBindings || !record(control) || !record(control.resources) ||
    !record(control.resources.script) || !Array.isArray(control.resources.script.named_handlers) ||
    !record(compute) || !record(compute.resources) || !record(compute.resources.script) ||
    !platformWorkerCodeEqual(compute.resources.script.handlers, ["fetch"]) ||
    !record(compute.resources.script_runtime) || !Array.isArray(compute.resources.script_runtime.containers)) return false;
  const controlHost = control.resources.script.named_handlers.filter(entry =>
    record(entry) && entry.name === "ComputeFundedHost");
  const runtimeContainers = compute.resources.script_runtime.containers.filter(entry =>
    record(entry) && entry.class_name === "TakoserverComputeContainerObject" &&
      entry.name === "takoserver-compute-staging" && record(entry.images) &&
      typeof entry.images.runner === "string" &&
      Object.keys(entry.images).length === 1 &&
      /^registry\.cloudflare\.com\/[a-f0-9]{32}\/takoserver-staging-runner@sha256:[a-f0-9]{64}$/u.test(entry.images.runner));
  if (controlHost.length !== 1 || !record(controlHost[0]) ||
    !platformWorkerCodeEqual(controlHost[0].handlers, ["fetch"]) || runtimeContainers.length !== 1 ||
    compute.resources.script_runtime.containers.length !== 1) return false;
  const image = (runtimeContainers[0] as { images: { runner: string } }).images.runner;
  const actorBindings = computeBindings.filter(entry => record(entry) && entry.name === "COMPUTE_CONTAINER_DO");
  if (actorBindings.length !== 1 || !record(actorBindings[0]) ||
    actorBindings[0].type !== "durable_object_namespace" ||
    actorBindings[0].class_name !== "TakoserverComputeContainerObject" ||
    typeof actorBindings[0].namespace_id !== "string" ||
    !/^[a-f0-9]{32}$/u.test(actorBindings[0].namespace_id)) return false;
  const exact = (entries: unknown[], name: string, service: string, entrypoint?: string): boolean => {
    const matches = entries.filter(entry => record(entry) && entry.name === name);
    return matches.length === 1 && record(matches[0]) && matches[0].type === "service" &&
      matches[0].service === service && matches[0].environment === "production" &&
      (entrypoint === undefined ? matches[0].entrypoint === undefined : matches[0].entrypoint === entrypoint);
  };
  const plain = (entries: unknown[], name: string, value: string): boolean => {
    const matches = entries.filter(entry => record(entry) && entry.name === name);
    return matches.length === 1 && record(matches[0]) && matches[0].type === "plain_text" && matches[0].text === value;
  };
  const instance = computeBindings.find(entry => record(entry) && entry.name === "COMPUTE_INSTANCE");
  if (!record(instance) || (instance.text !== "lite" && instance.text !== "basic")) return false;
  const mirrorDigest = image.slice(image.lastIndexOf("@") + 1);
  // The two protected Versions select the same runtime shape and mirror.
  // The reviewed GHCR index and its Cloudflare amd64 child have different digests.
  return exact(controlBindings, "COMPUTE_CONTAINER", "takoserver-compute-staging") &&
    plain(controlBindings, "DEPLOY_ENVIRONMENT", "staging") &&
    plain(controlBindings, "WORKER_SURFACE", "takoserver-control-staging") &&
    plain(controlBindings, "COMPUTE_RUNNER_DIGEST", reviewedImage.split("@")[1]!) &&
    plain(controlBindings, "COMPUTE_IMAGE_DIGEST", mirrorDigest) &&
    plain(controlBindings, "COMPUTE_INSTANCE", instance.text) &&
    plain(controlBindings, "COMPUTE_ENABLE_INTERNET", "true") &&
    !controlBindings.some(entry => record(entry) && entry.name === "COMPUTE_ADMISSION_PAUSED") &&
    exact(computeBindings, "COMPUTE_FUNDED_HOST", executionHostService.service, "ComputeFundedHost") &&
    plain(computeBindings, "DEPLOY_ENVIRONMENT", "staging") &&
    plain(computeBindings, "WORKER_SURFACE", "takoserver-compute-staging") &&
    plain(computeBindings, "COMPUTE_IMAGE_NAME", "runner") &&
    plain(computeBindings, "COMPUTE_IMAGE_DIGEST", mirrorDigest) &&
    plain(computeBindings, "COMPUTE_INSTANCE", instance.text) &&
    plain(computeBindings, "COMPUTE_ENABLE_INTERNET", "true");
}

const runnerBillingService = {
  binding: "TAKOSUMI_BILLING",
  service: "takosumi-hosted-staging",
  entrypoint: "HostedBillingEntrypoint",
} as const;
const runnerBillingVars = [
  "TAKOSUMI_BILLING_REQUIRED", "TAKOSUMI_RUNNER_REQUEST_OBSERVATIONS", "TAKOSUMI_STAGING_RUNNER_WORKSPACE_ID",
] as const;
const runnerBillingNames = new Set<string>([runnerBillingService.binding, ...runnerBillingVars]);
const runnerWorkspacePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u;

export async function runPlatformRunnerBillingActivation(
  argv: readonly string[],
  environment: PlatformEnvironment = "staging",
  runtime: PlatformWorkerCodeRuntime = {},
): Promise<void> {
  const error = "platform_worker_runner_billing_activation_arguments_invalid";
  const runnerWorkspaceId = argv[2];
  if (argv[0] !== "apply" || argv[1] !== "--workspace-id" ||
      !runnerWorkspaceId || !runnerWorkspacePattern.test(runnerWorkspaceId)) throw new Error(error);
  const { config, ...pins } = parsePinnedPlatformActivationArgs(
    ["apply", ...argv.slice(3)], environment, "--hosted-version", error,
  );
  return runPlatformWorkerCodePublication(["apply", "--config", config], environment, runtime,
    { kind: "runner-billing", ...pins, runnerWorkspaceId });
}

// Validate both the activation proposal and every subsequent code/status read.
function runnerBillingScope(config: Record<string, unknown>, environment: PlatformEnvironment): string | undefined {
  const vars = record(config.vars) ? config.vars : {};
  const services = Array.isArray(config.services) ? config.services : [];
  const bindings = services.filter(entry => record(entry) &&
    (runnerBillingNames.has(String(entry.binding)) || entry.entrypoint === runnerBillingService.entrypoint));
  if (!bindings.length && !Object.keys(vars).some(name => runnerBillingNames.has(name))) return;
  const workspaceId = vars.TAKOSUMI_STAGING_RUNNER_WORKSPACE_ID;
  if (environment !== "staging" || vars.TAKOSUMI_ENVIRONMENT !== "staging" ||
      vars.TAKOSUMI_SHARED_AUTH_PROFILE !== "shared-account" ||
      vars.TAKOSUMI_SHARED_AUTH_ORIGIN !== platformTargetForEnvironment("staging").origin ||
      !nextAccountOnly(JSON.parse(String(vars.TAKOSUMI_PLATFORM_EXTENSIONS))) ||
      vars.TAKOSUMI_BILLING_REQUIRED !== "1" || vars.TAKOSUMI_RUNNER_REQUEST_OBSERVATIONS !== "1" ||
      typeof workspaceId !== "string" || !runnerWorkspacePattern.test(workspaceId) ||
      "TAKOSUMI_NEXT_MANAGEMENT_AUTHORIZATION" in vars || "TAKOSUMI_BILLING" in vars ||
      "TAKOSUMI_BILLING_EXTENSION_FACTORY" in vars ||
      !platformWorkerCodeEqual(bindings, [runnerBillingService])) {
    throw new Error("platform_worker_runner_billing_config_invalid");
  }
  return workspaceId;
}

function hasRunnerBillingHandlers(handlers: readonly unknown[]): boolean {
  return [stagingHandlerSets["runner-reader"][0], stagingHandlerSets["next-handlers"][0]].every(expected => {
    const matches = handlers.filter(item => record(item) && item.name === expected.name);
    const entry = matches[0];
    return matches.length === 1 && record(entry) && Array.isArray(entry.handlers) &&
      platformWorkerCodeEqual([...entry.handlers].sort(), expected.handlers);
  });
}

function runnerBillingPredecessor(source: string, workspaceId: string): string {
  const invalid = () => new Error("platform_worker_runner_billing_activation_config_invalid");
  const config = Bun.TOML.parse(source);
  if (!record(config) || !record(config.vars) || !Array.isArray(config.services) ||
      runnerBillingScope(config, "staging") !== workspaceId) throw invalid();
  const vars = { ...config.vars };
  let before = source;
  for (const name of runnerBillingVars) {
    const line = new RegExp(`^${name}[ \t]*=[ \t]*"[^"\r\n]+"[ \t]*\r?\n`, "gmu");
    if (Array.from(before.matchAll(line)).length !== 1) throw invalid();
    before = before.replace(line, "");
    delete vars[name];
  }
  const block = /^\[\[services\]\][ \t]*\r?\nbinding[ \t]*=[ \t]*"TAKOSUMI_BILLING"[ \t]*\r?\nservice[ \t]*=[ \t]*"takosumi-hosted-staging"[ \t]*\r?\nentrypoint[ \t]*=[ \t]*"HostedBillingEntrypoint"[ \t]*(?:\r?\n|$)/gmu;
  if (Array.from(before.matchAll(block)).length !== 1) throw invalid();
  before = before.replace(block, "");
  const services = config.services.filter(entry => !record(entry) || entry.binding !== runnerBillingService.binding);
  if (!platformWorkerCodeEqual(Bun.TOML.parse(before), { ...config, vars, services })) throw invalid();
  return before;
}

function parsePinnedPlatformActivationArgs(
  argv: readonly string[],
  environment: PlatformEnvironment,
  dependencyFlag: "--issuer-version" | "--hosted-version",
  errorCode: string,
): Omit<PinnedPlatformActivation, "kind"> & { readonly config: string } {
  const [action, ...args] = argv;
  const options = new Map<string, string>();
  const invalid = () => new Error(errorCode);
  if (action !== "apply" || environment !== "staging" || args.length !== 10) throw invalid();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index]!;
    if (options.has(flag)) throw invalid();
    options.set(flag, args[index + 1]!);
  }
  const config = options.get("--config") ?? "";
  const predecessor = options.get("--predecessor") ?? "";
  const dependencyVersion = options.get(dependencyFlag) ?? "";
  const entryDigest = options.get("--entry-digest") ?? "";
  const dashboardDigest = options.get("--dashboard-digest") ?? "";
  const versionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
  if (!isAbsolute(config) || !versionId.test(predecessor) || !versionId.test(dependencyVersion) ||
    !SHA256.test(entryDigest) || !SHA256.test(dashboardDigest)) throw invalid();
  return { config, predecessor, dependencyVersion, entryDigest, dashboardDigest };
}

function platformPinnedActivationPredecessorSource(
  source: string,
  kind: PinnedPlatformActivation["kind"],
  errorCode: string,
  reviewedOrigin?: string,
  hostPreset?: PinnedPlatformActivation["hostPreset"],
): string {
  const apiKey = kind === "api-key";
  const name = apiKey ? "TAKOSUMI_SHARED_AUTH_API_KEYS" : hostedAuthMaintenanceFlag;
  const value = apiKey ? "enabled" : "1";
  const invalid = () => new Error(errorCode);
  const parse = (text: string): unknown => {
    try { return Bun.TOML.parse(text); } catch { throw invalid(); }
  };
  const config = parse(source);
  const origin = platformTargetForEnvironment("staging").origin;
  if (kind === "next-account" || kind === "checkout-origin" || kind === "host-preset") {
    if (!record(config) || !record(config.vars) || config.vars.TAKOSUMI_ENVIRONMENT !== "staging" ||
      config.vars.TAKOSUMI_SHARED_AUTH_PROFILE !== "shared-account" ||
      config.vars.TAKOSUMI_SHARED_AUTH_ORIGIN !== origin ||
      !nextAccountOnly(JSON.parse(String(config.vars.TAKOSUMI_PLATFORM_EXTENSIONS)))) throw invalid();
    if (kind === "host-preset") {
      const key = "TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS";
      const raw = config.vars[key];
      if (!hostPreset || !reviewedOrigin || typeof raw !== "string" ||
        reviewedOrigin === config.vars[checkoutOriginFlag]) throw invalid();
      try {
        parseTakoformV1PresetHosts(raw, {
          allowWorkersDev: config.vars.TAKOSUMI_ENVIRONMENT === "staging",
        });
      } catch {
        throw invalid();
      }
      let presets: unknown;
      try { presets = JSON.parse(raw); } catch { throw invalid(); }
      if (!Array.isArray(presets) || JSON.stringify(presets) !== raw ||
        !platformWorkerCodeEqual(presets.at(-1), {
          ...hostPreset, endpoint: reviewedOrigin,
        })) throw invalid();
      const previous = presets.slice(0, -1);
      for (const preset of previous) {
        if (!record(preset) || typeof preset.id !== "string" || preset.id.trim() === hostPreset.id ||
          typeof preset.endpoint !== "string" || !URL.canParse(preset.endpoint) ||
          new URL(preset.endpoint).origin === reviewedOrigin) throw invalid();
      }
      const prior = JSON.stringify(previous);
      const before = source.replace(/^TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS[ \t]*=[ \t]*'[^'\r\n]*'[ \t]*$/mu,
        () => `${key} = '${prior}'`);
      if (!platformWorkerCodeEqual(parse(before), { ...config, vars: { ...config.vars, [key]: prior } })) throw invalid();
      return before;
    }
    if (kind === "checkout-origin") {
      if (!reviewedOrigin || config.vars[checkoutOriginFlag] !== reviewedOrigin) throw invalid();
      const before = source.replace(/^TAKOSUMI_PAYMENT_METHOD_CHECKOUT_ORIGIN[ \t]*=[ \t]*"([^"\r\n]+)"[ \t]*\r?\n/mu,
        (line, value) => value === reviewedOrigin ? "" : line);
      const vars = { ...config.vars };
      delete vars[checkoutOriginFlag];
      if (!platformWorkerCodeEqual(parse(before), { ...config, vars })) throw invalid();
      return before;
    }
    if (checkoutOriginFlag in config.vars) throw invalid();
    const before = source.replace(/^TAKOSUMI_PLATFORM_EXTENSIONS[ \t]*=[ \t]*'[^'\r\n]+'[ \t]*$/mu,
      'TAKOSUMI_PLATFORM_EXTENSIONS = "[]"');
    const vars = { ...config.vars, TAKOSUMI_PLATFORM_EXTENSIONS: "[]" };
    if (!platformWorkerCodeEqual(parse(before), { ...config, vars })) throw invalid();
    return before;
  }
  if (!record(config) || !record(config.vars) || config.vars.TAKOSUMI_ENVIRONMENT !== "staging" ||
    config.vars.TAKOSUMI_SHARED_AUTH_PROFILE !== "shared-account" ||
    config.vars.TAKOSUMI_SHARED_AUTH_ORIGIN !== origin ||
    (apiKey && config.vars.TAKOSUMI_ACCOUNTS_ISSUER !== origin) || config.vars[name] !== value) {
    throw invalid();
  }
  if (!apiKey && (!record(config.triggers) || !Array.isArray(config.triggers.crons) ||
    !config.triggers.crons.includes("*/5 * * * *"))) {
    throw invalid();
  }
  const lines = new RegExp(`^${name}[ \\t]*=[ \\t]*"${value}"[ \\t]*\\r?\\n`, "gmu");
  if (Array.from(source.matchAll(lines)).length !== 1) throw invalid();
  const before = source.replace(lines, "");
  const vars = { ...config.vars };
  delete vars[name];
  if (!platformWorkerCodeEqual(parse(before), { ...config, vars })) throw invalid();
  return before;
}

async function verifyPlatformApiKeyIssuer(version: string): Promise<void> {
  const response = await fetch(`${AUTH_STAGING_ISSUER}/readyz`, {
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || response.headers.get("x-takosumi-worker-version") !== version ||
    response.headers.has("set-cookie")) {
    await response.body?.cancel().catch(() => {});
    throw new Error("platform_worker_api_key_activation_issuer_changed");
  }
  const readiness: unknown = await response.json();
  if (!record(readiness) || readiness.ok !== true || readiness.accountsSchemaHead !== 5) {
    throw new Error("platform_worker_api_key_activation_issuer_unready");
  }
}

const apiKeyIssuerDeployments = `/workers/scripts/${AUTH_STAGING_WORKER}/deployments`;
const hostedAuthMaintenanceDeployments = "/workers/scripts/takosumi-hosted-staging/deployments";
const executionHostDeployments = `/workers/scripts/${executionHostService.service}/deployments`;
const executionHostComputeDeployments = "/workers/scripts/takoserver-compute-staging/deployments";
const customerRunnerHostDeployments = `/workers/scripts/${CUSTOMER_RUNNER_HOST_SERVICE}/deployments`;
const customerRunnerAuthorityDeployments = `/workers/scripts/${CUSTOMER_RUNNER_AUTHORITY_SERVICE}/deployments`;
const pinnedPlatformActivationVersions = "/workers/scripts/takosumi-staging/versions?page=1&per_page=2";

function parseStagingCodeVersionArgs(args: readonly string[], action: "resume" | "confirm") {
  const extraFlag = action === "resume" ? "--predecessor" : "--entry-digest";
  const keys = new Set(["--config", "--version", "--tag", extraFlag]);
  const invalid = () => new Error(`platform_worker_code_${action}_arguments_invalid`);
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!key || !keys.has(key) || values.has(key) || !value || value.startsWith("--")) throw invalid();
    values.set(key, value);
  }
  const config = values.get("--config");
  const version = values.get("--version");
  const tag = values.get("--tag");
  const expected = values.get(extraFlag);
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
  if (!config || !version || !uuid.test(version) || !expected ||
    (action === "resume" ? !uuid.test(expected) || expected === version : !SHA256.test(expected)) ||
    !tag || !/^tks-stg-code-[0-9a-f]{32}$/u.test(tag)) throw invalid();
  return { config: absolute(config), version, tag, expected };
}

async function confirmPlatformWorkerCode(args: readonly string[], runtime: PlatformWorkerCodeRuntime): Promise<void> {
  const { config, version, tag, expected } = parseStagingCodeVersionArgs(args, "confirm");
  const entryDigest = expected as `sha256:${string}`;
  const environment = "staging";
  const target = platformTargetForEnvironment(environment);
  const command = runtime.command ?? requiredCommand;
  const configBytes = readStablePhysicalBytes(config, "platform_worker_code_config_invalid");
  const source = new TextDecoder("utf-8", { fatal: true }).decode(configBytes);
  assertConfigTargetsSource(source, environment);
  const requiresLoginAdmission = assertPlatformLoginAdmission(source);
  const projection = createPlatformDryRunConfig(
    platformWorkerCodeWithoutMigrations(source),
    config,
    runtime.repositoryRoot ?? ROOT,
  );
  try {
    const assertServing = async () => {
      if (await readServingVersion(projection.path, command) !== version) {
        throw new Error("platform_worker_code_confirm_version_mismatch");
      }
    };
    await assertServing();
    const versionSource = await readPlatformWorkerCodeVersion(projection.path, version, command);
    assertPublishedVersion(versionSource, target.hostedService, version, tag, `takosumi-platform-staging-code ${entryDigest}`);
    const runnerImage = runnerImageForExecutionEvidence(source);
    const evidenceImage = executionEvidenceImageForSource(source);
    const expectedSource = evidenceImage ? injectPlatformExecutionEvidencePins(source, {
      controllerArtifactDigest: entryDigest,
      runnerArtifactDigest: entryDigest,
      executorArtifactDigest: evidenceImage.slice(evidenceImage.lastIndexOf("@") + 1) as `sha256:${string}`,
    }) : source;
    const nativeRead = runtime.nativeRead ?? await platformWorkerCodeNativeReader(
      projection.path, platformContainerAccountIdFromConfig(projection.path), target.workerName, command,
    );
    const authority = await readPlatformWorkerCodeAuthority(
      projection.path, expectedSource, environment, false, command, nativeRead, { id: version, source: versionSource },
    );
    if (runnerImage && authority.container) assertPlatformContainerComplete(authority.container, runnerImage);
    await readPlatformWorkerCodePublicEndpoints(
      environment,
      version,
      requiresLoginAdmission,
      runtime,
      configExpectsHostedExtensions(source),
    );
    await assertServing();
    assertPlatformWorkerCodeInputUnchanged(config, configBytes);
    projection.assertUnchanged();
    process.stdout.write(`${JSON.stringify({
      kind: "takosumi.platform-worker-staging-code-confirmation@v1",
      status: "verified",
      versionId: version,
      releaseTag: tag,
      entryDigest,
      configSha256: digest(configBytes),
      loginStartVerified: requiresLoginAdmission,
    })}\n`);
  } finally {
    projection.dispose();
  }
}

async function readPlatformWorkerCodePublicEndpoints(
  environment: "staging",
  version: string,
  requiresLoginAdmission: boolean,
  runtime: PlatformWorkerCodeRuntime,
  expectHostedDiscovery = true,
  predecessorVersionId?: string,
): Promise<void> {
  if (runtime.publicReadback) {
    await runtime.publicReadback(environment, version);
  } else {
    await verifyPublicReadback(environment, version, fetch, process.env, {
      expectHostedDiscovery,
    });
  }
  if (requiresLoginAdmission) {
    await (runtime.loginStartReadback ?? ((versionId, predecessor) => verifyPlatformLoginStart({
      origin: platformTargetForEnvironment(environment).origin,
      issuer: AUTH_STAGING_ISSUER,
      versionId,
      ...(predecessor ? { predecessorVersionId: predecessor } : {}),
      headers: platformReadbackHeaders(environment),
    })))(version, predecessorVersionId);
  }
}

/**
 * A later recovery runner may execute from a descendant of the source pin,
 * but it may not change any input to the Worker or dashboard build.
 */
function assertStagingCodeResumeSource(configPath: string): string {
  const pin = readPlatformReleaseSourcePin(configPath);
  const checkout = platformActionSourceRuntime.checkoutIdentity();
  if (!sameGitRemote(pin.repository, checkout.repository) ||
    !isAncestor(pin.commit, checkout.commit)) {
    throw new Error("platform_worker_code_resume_source_drift");
  }
  const toolPaths = new Set([
    "scripts/deploy.mjs",
    "scripts/platform-worker-release.ts",
    "tests/scripts/platform_worker_release_test.ts",
  ]);
  const files = [
    ...git(["--no-replace-objects", "diff", "--no-renames", "--name-only", "-z", pin.commit, "--"]).split("\0"),
    ...git(["ls-files", "--others", "--exclude-standard", "-z"]).split("\0"),
  ];
  if (files.some((path) => path && !toolPaths.has(path))) {
    throw new Error("platform_worker_code_resume_source_drift");
  }
  return `${platformReleaseSourceAuthorityDigest(pin)}:${checkout.commit}`;
}

export function cleanStagingCodeSource(
  root: string,
  configPath: string,
  configSha256: string,
): Readonly<{
  sourceCommit: string;
  sourceTree: string;
  sourceAuthoritySha256: string;
  configSha256: string;
}> | undefined {
  try {
    const pin = readPlatformReleaseSourcePin(configPath);
    const gitSource = (...args: string[]) =>
      gitAt(root, ["--no-replace-objects", "--no-optional-locks", ...args]);
    if (
      gitSource("rev-parse", "HEAD").trim() !== pin.commit ||
      !sameGitRemote(gitSource("remote", "get-url", "origin").trim(), pin.repository) ||
      gitSource("for-each-ref", "--format=%(refname)", "refs/replace").trim() ||
      // Skip-worktree and assume-unchanged entries can hide different bytes.
      gitSource("ls-files", "-v", "-z").split("\0").some(
        (entry) => entry && !entry.startsWith("H "),
      ) ||
      gitSource(
        "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
        "-c", "core.filemode=true", "-c", "core.symlinks=true",
        "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none",
      ).trim()
    ) return undefined;
    const sourceTree = gitSource("rev-parse", `${pin.commit}^{tree}`).trim();
    if (!/^[0-9a-f]{40}$/u.test(sourceTree)) return undefined;
    return {
      sourceCommit: pin.commit,
      sourceTree,
      sourceAuthoritySha256: platformReleaseSourceAuthorityDigest(pin),
      configSha256,
    };
  } catch {
    // Integration code publication also supports dirty or unprovable source.
    return undefined;
  }
}

async function runPlatformWorkerCodePublication(
  argv: readonly string[],
  environment: PlatformEnvironment,
  runtime: PlatformWorkerCodeRuntime,
  transition?: "login-admission" | PinnedPlatformActivation | InstallLimitsActivation | HandlerTransition,
): Promise<void> {
  const addLoginAdmission = transition === "login-admission";
  const handlerChange = typeof transition === "object" && "predecessor" in transition &&
    !("entryDigest" in transition) ? transition : undefined;
  const activation = typeof transition === "object" && "entryDigest" in transition ? transition : undefined;
  const installLimits = activation?.kind === "install-limits";
  const nextAccount = activation?.kind === "next-account";
  const hostedMaintenance = activation?.kind === "hosted-auth-maintenance";
  const checkoutOrigin = activation?.kind === "checkout-origin";
  const hostPreset = activation?.kind === "host-preset";
  const capsuleOwner = activation?.kind === "capsule-owner-subject";
  const federatedAssertion = activation?.kind === "federated-assertion-issuer";
  const runnerBilling = activation?.kind === "runner-billing";
  const executionHost = activation?.kind === "execution-host";
  const webBilling = activation?.kind === "web-billing";
  const customerRunner = activation?.kind === "customer-runner";
  const hostedDependency = hostedMaintenance || nextAccount || checkoutOrigin || hostPreset || runnerBilling;
  const sealThroughHistory = capsuleOwner || federatedAssertion || hostedDependency || installLimits || executionHost || webBilling || customerRunner || !!handlerChange;
  const resultKind = installLimits ? "takosumi.platform-worker-staging-install-limits@v1"
    : executionHost ? "takosumi.platform-worker-staging-execution-host@v1"
    : webBilling ? "takosumi.platform-worker-staging-web-billing@v1"
    : customerRunner ? "takosumi.platform-worker-staging-customer-runner@v1"
    : handlerChange ? `takosumi.platform-worker-staging-${handlerChange.kind}@v1`
    : capsuleOwner ? "takosumi.platform-worker-staging-capsule-owner-subject@v1"
    : federatedAssertion ? "takosumi.platform-worker-staging-federated-assertion@v1"
    : runnerBilling ? "takosumi.platform-worker-staging-runner-billing@v1"
    : hostPreset ? "takosumi.platform-worker-staging-host-preset@v1"
    : checkoutOrigin ? "takosumi.platform-worker-staging-checkout-origin@v1"
    : nextAccount ? "takosumi.platform-worker-staging-next-account@v1"
    : hostedMaintenance ? "takosumi.platform-worker-staging-hosted-auth-maintenance@v1"
    : activation ? "takosumi.platform-worker-staging-api-keys@v1"
    : addLoginAdmission ? "takosumi.platform-worker-staging-login-admission@v1" : "takosumi.platform-worker-staging-code@v1";
  const activationError = (reason: string) => handlerChange ? `platform_${handlerChange.kind.replace("-", "_")}_${reason}` : `platform_worker_${
    installLimits ? "install_limits" : executionHost ? "execution_host" : webBilling ? "web_billing" : customerRunner ? "customer_runner" : capsuleOwner ? "capsule_owner_subject" : federatedAssertion ? "federated_assertion" : runnerBilling ? "runner_billing" : hostPreset ? "host_preset" : checkoutOrigin ? "checkout_origin" : nextAccount ? "next_account" : hostedMaintenance ? "hosted_auth_maintenance" : "api_key"
  }_activation_${reason}`;
  if (environment !== "staging" ||
    (argv[0] !== "apply" && (argv[0] !== "resume" || transition))) {
    throw new Error("platform_worker_code_action_invalid");
  }
  platformReadbackHeaders(environment);
  const resume = argv[0] === "resume" ? parseStagingCodeVersionArgs(argv.slice(1), "resume") : undefined;
  const parsed = resume ?? parsePlatformWorkerReleaseArgs(["status", ...argv.slice(1)]);
  if ("action" in parsed && parsed.action !== "status") {
    throw new Error("platform_worker_code_arguments_invalid");
  }
  const command = runtime.command ?? requiredCommand;
  const waitForVersionViewRetry = runtime.waitForVersionViewRetry ?? Bun.sleep;
  const root = runtime.repositoryRoot ?? ROOT;
  const configBytes = readStablePhysicalBytes(
    parsed.config,
    "platform_worker_code_config_invalid",
  );
  const configSource = new TextDecoder("utf-8", { fatal: true }).decode(
    configBytes,
  );
  assertConfigTargetsSource(configSource, environment);
  const customerConfig = customerRunner ? Bun.TOML.parse(configSource) as Record<string, unknown> : undefined;
  const customerPins = customerConfig ? customerRunnerPinsFromConfig(customerConfig, "staging") : undefined;
  const customerPin = customerPins?.[0];
  const customerControlDatabase = customerConfig ? customerRunnerPlatformControlDatabase(customerConfig) : undefined;
  const requiresLoginAdmission = assertPlatformLoginAdmission(configSource);
  const predecessorSource = addLoginAdmission
    ? platformLoginAdmissionPredecessorSource(configSource, platformTargetForEnvironment(environment).origin)
    : capsuleOwner ? capsuleOwnerPredecessor(configSource)
    : federatedAssertion ? federatedAssertionPredecessor(configSource)
    : runnerBilling ? runnerBillingPredecessor(configSource, activation.runnerWorkspaceId!)
    : webBilling ? webBillingPredecessorSource(configSource, new TextDecoder("utf-8", { fatal: true }).decode(
      readStablePhysicalBytes(activation.priorConfig!, "platform_worker_web_billing_predecessor_invalid")), activation.reviewedOrigin!)
    : executionHost ? (activation.rotation ? executionHostRotationPredecessorSource : executionHostPredecessorSource)(configSource, new TextDecoder("utf-8", { fatal: true }).decode(
      readStablePhysicalBytes(activation.priorConfig!, "platform_worker_execution_host_predecessor_invalid")), activation.reviewedImage!)
    : customerRunner ? customerRunnerPredecessorSource(configSource, new TextDecoder("utf-8", { fatal: true }).decode(
      readStablePhysicalBytes(activation.priorConfig!, "platform_customer_runner_predecessor_invalid")))
    : installLimits && activation.change === "use-native-providers"
    ? nativeProviderPredecessorSource(configSource, new TextDecoder("utf-8", { fatal: true }).decode(
      readStablePhysicalBytes(activation.priorConfig!, "platform_worker_native_providers_predecessor_invalid")))
    : installLimits ? installLimitsPredecessorSource(configSource, activation.change)
    : activation
    ? platformPinnedActivationPredecessorSource(configSource, activation.kind, activationError("config_invalid"), activation.reviewedOrigin, activation.hostPreset)
    : configSource;
  const assertSource = () => {
    if (runtime.assertSelectedSource) return runtime.assertSelectedSource(parsed.config);
    if (resume) return assertStagingCodeResumeSource(parsed.config);
    const pin = readPlatformReleaseSourcePin(parsed.config);
    assertPinnedSourceRoot(pin);
    return pin.commit;
  };
  const sourceFence = assertSource();
  const configSha256 = digest(configBytes);
  const readCleanSource = () => cleanStagingCodeSource(root, parsed.config, configSha256);
  let sourceProvenance = !resume && !addLoginAdmission ? readCleanSource() : undefined;
  const retainSourceProvenance = () => {
    if (sourceProvenance && !platformWorkerCodeEqual(sourceProvenance, readCleanSource())) {
      sourceProvenance = undefined;
    }
    if ((activation || handlerChange) && !runtime.assertSelectedSource && !sourceProvenance) {
      throw new Error(activationError("source_drift"));
    }
  };
  if ((activation || handlerChange) && !runtime.assertSelectedSource && !sourceProvenance) {
    throw new Error(activationError("source_drift"));
  }

  const initialConfig = createPlatformDryRunConfig(
    platformWorkerCodeWithoutMigrations(configSource),
    parsed.config,
    root,
  );
  let finalConfig: PlatformDryRunConfig | undefined;
  let activationConfig: PlatformDryRunConfig | undefined;
  let initialOutput: string | undefined;
  let finalOutput: string | undefined;
  let assetsCustody: string | undefined;
  let assertAssetsUnchanged = () => {};
  let mutation: "none" | "upload" | "activate" = "none";
  let predecessorVersionId = "unknown";
  let releaseTag = "unknown";
  let artifacts: { entryDigest: string; dashboardDigest: string } | undefined;
  let candidateVersionId: string | undefined;
  let observedServingVersionId: string | undefined;
  try {
    const runnerImage = runnerImageForExecutionEvidence(configSource);
    const workerName = platformTargetForEnvironment(environment).workerName;
    const issuerVersionPath = capsuleOwner || federatedAssertion || executionHost || webBilling || customerRunner
      ? `/workers/scripts/${customerRunner ? CUSTOMER_RUNNER_HOST_SERVICE : executionHost || webBilling ? executionHostService.service : AUTH_STAGING_WORKER}/versions/${activation.dependencyVersion}`
      : undefined;
    const nativeRead =
      runtime.nativeRead ??
      (await platformWorkerCodeNativeReader(
        initialConfig.path,
        platformContainerAccountIdFromConfig(initialConfig.path),
        workerName,
        command,
        handlerChange?.kind ?? activation?.kind,
        issuerVersionPath,
        executionHost && activation.rotation ? activation.computeVersion : undefined,
        customerRunner ? activation.authorityVersion : undefined,
      ));
    const assertActivationDependency = async () => {
      if (!activation || activation.kind === "install-limits") return;
      if (customerRunner) {
        if (!issuerVersionPath || !activation.authorityVersion || !customerPins || !customerPin || !customerControlDatabase) {
          throw new Error(activationError("config_invalid"));
        }
        const authorityPath = `/workers/scripts/${CUSTOMER_RUNNER_AUTHORITY_SERVICE}/versions/${activation.authorityVersion}`;
        const [host, authority, hostLive, authorityLive] = await Promise.all([
          nativeRead(issuerVersionPath), nativeRead(authorityPath),
          nativeRead(customerRunnerHostDeployments), nativeRead(customerRunnerAuthorityDeployments),
        ]);
        try {
          assertCustomerRunnerDependencyVersions({ host: host.result,
            hostVersion: activation.dependencyVersion, authority: authority.result,
            authorityVersion: activation.authorityVersion, pin: customerPins.length === 1 ? customerPin : customerPins,
            controlDatabaseId: customerControlDatabase });
        } catch { throw new Error(activationError("dependency_invalid")); }
        const live = (value: unknown, version: string): boolean => record(value) &&
          Array.isArray(value.deployments) && record(value.deployments[0]) &&
          parseServingVersion(JSON.stringify(value.deployments[0])) === version;
        if (!live(hostLive.result, activation.dependencyVersion) ||
          !live(authorityLive.result, activation.authorityVersion)) {
          throw new Error(activationError("dependency_changed"));
        }
        return;
      }
      if (activation.kind === "api-key") {
        await (runtime.apiKeyIssuerReadback ?? verifyPlatformApiKeyIssuer)(activation.dependencyVersion);
      }
      let controlVersion: unknown;
      if (issuerVersionPath) {
        const issuer = (await nativeRead(issuerVersionPath)).result;
        if (executionHost) controlVersion = issuer;
        if (!(webBilling
          ? hasWebBillingEntrypoint(issuer, activation.dependencyVersion)
          : executionHost
          ? hasExecutionHostEntrypoint(issuer, activation.dependencyVersion)
          : federatedAssertion
          ? hasFederatedAssertionHandler(issuer, activation.dependencyVersion)
          : hasCapsuleOwnerHandler(issuer, activation.dependencyVersion))) {
          throw new Error(activationError("issuer_handler_invalid"));
        }
      }
      const { result: live } = await nativeRead(executionHost || webBilling ? executionHostDeployments : hostedDependency ? hostedAuthMaintenanceDeployments : apiKeyIssuerDeployments);
      if (!record(live) || !Array.isArray(live.deployments) ||
        !record(live.deployments[0]) ||
        parseServingVersion(JSON.stringify(live.deployments[0])) !== activation.dependencyVersion) {
        throw new Error(activationError(executionHost || webBilling ? "control_changed" : hostedDependency ? "hosted_changed" : "issuer_changed"));
      }
      if (executionHost && activation.rotation) {
        const computeId = activation.computeVersion;
        if (!computeId || !controlVersion) throw new Error(activationError("compute_invalid"));
        const compute = (await nativeRead(`/workers/scripts/takoserver-compute-staging/versions/${computeId}`)).result;
        const computeLive = (await nativeRead(executionHostComputeDeployments)).result;
        if (!hasStagingComputeDependency(controlVersion, activation.dependencyVersion, compute, computeId, activation.reviewedImage) ||
          !record(computeLive) || !Array.isArray(computeLive.deployments) ||
          !record(computeLive.deployments[0]) ||
          parseServingVersion(JSON.stringify(computeLive.deployments[0])) !== computeId) {
          throw new Error(activationError("compute_changed"));
        }
      }
    };
    const readAuthority = (
      path: string,
      source: string,
      priorPins: boolean,
      servingVersion?: Readonly<{ id: string; source: string }>,
    ) =>
      readPlatformWorkerCodeAuthority(
        path,
        source,
        environment,
        priorPins,
        command,
        nativeRead,
        servingVersion,
        priorPins && activation && runnerImage
          ? [activation.entryDigest, activation.entryDigest, runnerImage.slice(runnerImage.lastIndexOf("@") + 1)]
          : undefined,
      );
    let baseline = await readAuthority(initialConfig.path, predecessorSource, true);
    predecessorVersionId = baseline.versionId;
    if (handlerChange && (handlerChange.predecessor !== baseline.versionId ||
      stagingHandlerSets[handlerChange.kind].some(({ name }) =>
        baseline.version.namedHandlers.some(item => record(item) && item.name === name)) ||
      (handlerChange.kind === "runner-reader" &&
        !baseline.version.namedHandlers.some(item => record(item) && item.name === "PrivateRunnerExecutionWorker")) ||
      (handlerChange.kind === "next-handlers" &&
        !baseline.version.namedHandlers.some(item => record(item) && item.name === workspaceDirectoryName)))) {
      throw new Error(activationError("predecessor_invalid"));
    }
    if (!transition && !resume && baseline.container && runnerImage && isPlatformCodeRunnerStarting(baseline.container, runnerImage)) {
      const ready = await waitForPlatformCodeRunnerStartup(
        initialConfig.path,
        baseline.container,
        runnerImage,
        runtime.command,
        runtime.waitForRunnerStartupRetry ?? Bun.sleep,
      );
      const current = await readAuthority(initialConfig.path, predecessorSource, true);
      assertPlatformWorkerCodeAuthorityUnchanged({ ...baseline, container: ready }, current, true);
      assertPlatformWorkerCodeInputUnchanged(parsed.config, configBytes);
      if (assertSource() !== sourceFence) throw new Error("platform_worker_code_startup_source_drift");
      baseline = current;
    }
    if (resume && predecessorVersionId !== resume.expected) {
      throw new Error("platform_worker_code_resume_predecessor_changed");
    }
    if (activation && (predecessorVersionId !== activation.predecessor ||
      (capsuleOwner && baseline.secrets.includes(capsuleOwnerService.binding)) ||
      (federatedAssertion && baseline.secrets.includes(federatedAssertionService.binding)) ||
      (executionHost && baseline.secrets.includes(executionHostService.binding)) ||
      (webBilling && (baseline.secrets.includes(webBillingService.binding) ||
        baseline.secrets.includes(webBillingCheckoutOriginVar))) ||
      (runnerBilling && (baseline.secrets.some(name => runnerBillingNames.has(name) ||
        name === "TAKOSUMI_NEXT_MANAGEMENT_AUTHORIZATION" || name === "TAKOSUMI_BILLING_EXTENSION_FACTORY") ||
        !hasRunnerBillingHandlers(baseline.version.namedHandlers))) ||
      (hostPreset && baseline.secrets.includes("TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS")) ||
      (checkoutOrigin && baseline.secrets.includes(checkoutOriginFlag)) ||
      (hostedMaintenance && baseline.secrets.includes(hostedAuthMaintenanceFlag)))) {
      throw new Error(activationError("predecessor_changed"));
    }
    await assertActivationDependency();
    if (runnerImage && baseline.container) assertPlatformContainerComplete(baseline.container, runnerImage);
    if (Boolean(runnerImage) !== Boolean(baseline.container)) throw new Error("platform_worker_code_container_mismatch");

    await (runtime.runScopedGate ??
      (() => runPlatformWorkerCodeGate(command, root)))();
    const dashboard = await (runtime.buildDashboard ??
      ((selected) => buildPlatformDashboardOnce(selected, command, root)))(
      environment,
    );
    if (activation) {
      if (dashboard.digest !== activation.dashboardDigest) {
        throw new Error(activationError("artifact_changed"));
      }
      assetsCustody = createGlobalTransientDirectory("takosumi-code-asset-custody-");
    }
    const uploadAssets = assetsCustody ? join(assetsCustody, "dashboard") : resolve(root, "dashboard/dist");
    if (assetsCustody) {
      copyExactAssetTree(resolve(root, "dashboard/dist"), uploadAssets, dashboard);
      const identity = physicalTreeIdentitySeal(uploadAssets);
      assertAssetsUnchanged = () => {
        if (!platformWorkerCodeEqual(identity, physicalTreeIdentitySeal(uploadAssets))) {
          throw new Error(activationError("artifact_changed"));
        }
      };
    }

    initialOutput = createGlobalTransientDirectory("takosumi-code-dry-run-");
    const initialSeal = await buildPlatformWorkerCodeDryRunSeal(
      initialConfig.path,
      initialOutput,
      command,
      root,
    );
    const initialEntry = platformWorkerCodeEntrypoint(
      initialSeal,
      initialOutput,
    );
    const initialBytes = readStablePhysicalBytes(initialEntry, "platform_worker_code_bundle_invalid");
    const pins = executionEvidencePinsForSource(configSource, initialBytes);
    const finalSource = pins ? injectPlatformExecutionEvidencePins(configSource, pins) : configSource;
    finalConfig = createPlatformDryRunConfigForPaths(
      platformWorkerCodeWithoutMigrations(finalSource),
      parsed.config,
      resolve(root, "deploy/platform/entry-worker.ts"),
      uploadAssets,
    );
    const bundleOutput = createGlobalTransientDirectory("takosumi-code-sealed-");
    finalOutput = bundleOutput;
    const finalSeal = await buildPlatformWorkerCodeDryRunSeal(
      finalConfig.path,
      bundleOutput,
      command,
      root,
    );
    const bundleIdentity = hostedDependency || installLimits || executionHost || webBilling || customerRunner ? physicalTreeIdentitySeal(bundleOutput) : undefined;
    const assertBundleUnchanged = () => {
      if (bundleIdentity && !platformWorkerCodeEqual(bundleIdentity, physicalTreeIdentitySeal(bundleOutput))) {
        throw new Error(activationError("artifact_changed"));
      }
    };
    const finalEntry = platformWorkerCodeEntrypoint(finalSeal, bundleOutput);
    const finalBytes = readStablePhysicalBytes(
      finalEntry,
      "platform_worker_code_bundle_invalid",
    );
    const entryDigest = digest(finalBytes);
    if (pins && entryDigest !== pins.controllerArtifactDigest) {
      throw new Error("platform_worker_code_bundle_digest_drift");
    }
    if (!pins && !samePlatformWorkerUpload(initialSeal, finalSeal, finalSource)) {
      throw new Error("platform_worker_code_bundle_digest_drift");
    }
    if (activation && entryDigest !== activation.entryDigest) {
      throw new Error(activationError("artifact_changed"));
    }
    artifacts = { entryDigest, dashboardDigest: dashboard.digest };

    const assertLocalReleaseInputsUnchanged = () => {
      assertPlatformWorkerCodeInputUnchanged(parsed.config, configBytes);
      initialConfig.assertUnchanged();
      finalConfig!.assertUnchanged();
      retainSourceProvenance();
      assertAssetsUnchanged();
    };
    const assertPredecessorUnchanged = async () => {
      const immediate = await readAuthority(initialConfig.path, predecessorSource, true);
      assertPlatformWorkerCodeAuthorityUnchanged(baseline, immediate, true);
      if (resume && assertSource() !== sourceFence) {
        throw new Error("platform_worker_code_resume_source_drift");
      }
      if ((activation || handlerChange) && assertSource() !== sourceFence) {
        throw new Error(activationError("source_drift"));
      }
      await assertActivationDependency();
      if (!hostedDependency) assertLocalReleaseInputsUnchanged();
      if (activation && await readServingVersion(initialConfig.path, command) !== baseline.versionId) {
        throw new Error(activationError("predecessor_changed"));
      }
    };

    const releaseMessage = `takosumi-platform-staging-code ${entryDigest}`;
    const assertActivationUploadHistory = async (candidate?: string) => {
      const pinned = activation ?? handlerChange;
      if (!pinned) return;
      const { result: versions } = await nativeRead(pinnedPlatformActivationVersions);
      assertPinnedPlatformActivationUploadHistory(
        versions, pinned.predecessor, candidate, activationError("secret_predecessor_changed"),
      );
    };
    let deployedVersionId: string;
    if (resume) {
      releaseTag = resume.tag;
      deployedVersionId = resume.version;
    } else {
      if (!sealThroughHistory) await assertActivationUploadHistory();
      await assertPredecessorUnchanged();
      const nonce = (runtime.nonce ?? (() => randomBytes(16).toString("hex")))();
      if (!/^[0-9a-f]{32}$/u.test(nonce)) {
        throw new Error("platform_worker_code_nonce_invalid");
      }
      releaseTag = `tks-stg-code-${nonce}`;
      // Secret inheritance follows the latest upload. Read Version history last.
      if (sealThroughHistory) {
        await assertActivationUploadHistory();
        assertLocalReleaseInputsUnchanged();
      }
      assertBundleUnchanged();
      mutation = "upload";
      const upload = await command(
        [
          WRANGLER,
          "versions",
          "upload",
          finalEntry,
          "--no-bundle",
          "--config",
          finalConfig.path,
          "--tag",
          releaseTag,
          "--message",
          releaseMessage,
          "--strict",
        ],
        undefined,
        root,
      );
      deployedVersionId = parseUploadedVersion(`${upload.stdout}\n${upload.stderr}`);
      candidateVersionId = deployedVersionId;
    }
    const candidate = resume
      ? {
          source: await readPlatformWorkerCodeVersion(finalConfig.path, deployedVersionId, command),
          retried: false,
        }
      : await readPlatformWorkerCodeVersionWithRetry(
          finalConfig.path,
          deployedVersionId,
          command,
          waitForVersionViewRetry,
        );
    const uploaded = assertPlatformWorkerCodeVersionMatchesConfig(
      candidate.source,
      finalSource,
      platformTargetForEnvironment(environment).hostedService,
      baseline.secrets,
    );
    assertPublishedVersion(
      candidate.source,
      platformTargetForEnvironment(environment).hostedService,
      deployedVersionId,
      releaseTag,
      releaseMessage,
    );
    const expectedVersion = handlerChange ? withStagingHandlers(handlerChange.kind, baseline.version, uploaded) : baseline.version;
    assertPlatformWorkerCodeStableVersion(expectedVersion, uploaded);
    candidateVersionId = deployedVersionId;
    // Resume and delayed upload readback can outlive the preceding authority check.
    if (!sealThroughHistory) await assertActivationUploadHistory(deployedVersionId);
    if (resume || activation || handlerChange || candidate.retried) await assertPredecessorUnchanged();

    activationConfig = createPlatformWorkerCodeActivationConfig(
      workerName,
      platformContainerAccountIdFromConfig(initialConfig.path),
    );
    if (sealThroughHistory) {
      await assertActivationUploadHistory(deployedVersionId);
      assertLocalReleaseInputsUnchanged();
      activationConfig.assertUnchanged();
    }
    assertBundleUnchanged();
    mutation = "activate";
    await command(
      [
        WRANGLER,
        "versions",
        "deploy",
        `${deployedVersionId}@100%`,
        "--config",
        activationConfig.path,
        "--message",
        releaseMessage,
        "--yes",
      ],
      undefined,
      root,
    );
    const servingVersionId = await waitForExactServingVersion(
      finalConfig.path,
      deployedVersionId,
      predecessorVersionId,
      command,
      {
        delays: [1_000, 2_000, 4_000, 8_000, ...Array<number>(11).fill(15_000)],
        wait: runtime.waitForServingVersionRetry,
      },
    );
    const activatedVersion = await readPlatformWorkerCodeVersionWithRetry(
      finalConfig.path,
      servingVersionId,
      command,
      waitForVersionViewRetry,
    );
    const deployed = await readAuthority(finalConfig.path, finalSource, false, {
      id: servingVersionId, source: activatedVersion.source,
    });
    observedServingVersionId = deployed.versionId;
    assertPlatformWorkerCodeAuthorityUnchanged({ ...baseline, version: expectedVersion }, deployed, false);
    if (activatedVersion.retried) {
      observedServingVersionId = await readServingVersion(finalConfig.path, command);
      if (observedServingVersionId !== servingVersionId) {
        throw new Error("platform_worker_release_concurrent_version");
      }
    }
    assertPlatformWorkerCodeInputUnchanged(parsed.config, configBytes);
    activationConfig.assertUnchanged();
    await readPlatformWorkerCodePublicEndpoints(
      environment,
      deployedVersionId,
      requiresLoginAdmission && !hostedMaintenance,
      runtime,
      configExpectsHostedExtensions(configSource),
      predecessorVersionId,
    );
    await assertActivationDependency();
    assertAssetsUnchanged();
    retainSourceProvenance();
    if (activation && await readServingVersion(finalConfig.path, command) !== deployedVersionId) {
      throw new Error("platform_worker_release_concurrent_version");
    }
    assertBundleUnchanged();
    process.stdout.write(
      `${JSON.stringify({
        kind: resultKind,
        status: "ready",
        predecessorVersionId,
        deployedVersionId,
        releaseTag,
        entryDigest,
        dashboardDigest: dashboard.digest,
        ...(capsuleOwner || federatedAssertion ? { issuerVersionId: activation.dependencyVersion } : {}),
        ...(hostedDependency ? { hostedVersionId: activation.dependencyVersion } : {}),
        ...(executionHost ? { controlVersionId: activation.dependencyVersion, ...(activation.rotation ? { computeVersionId: activation.computeVersion } : {}), reviewedRunnerImage: activation.reviewedImage, reviewer: activation.reviewer } : {}),
        ...(webBilling ? { controlVersionId: activation.dependencyVersion,
          checkoutOrigin: activation.reviewedOrigin, configSha256, reviewer: activation.reviewer } : {}),
        ...(customerRunner ? { hostVersionId: activation.dependencyVersion,
          authorityVersionId: activation.authorityVersion, reviewer: activation.reviewer } : {}),
        ...(sourceProvenance ? { sourceProvenance } : {}),
        ...(resume ? { resumedUpload: true } : {}),
        historicalRollbackOwner: "takosumi-platform-staging",
      })}\n`,
    );
  } catch (error) {
    if (mutation === "none") throw error;
    process.stdout.write(
      `${JSON.stringify({
        kind: resultKind,
        status: "incomplete",
        predecessorVersionId,
        releaseTag,
        mutation,
        ...artifacts,
        ...(capsuleOwner || federatedAssertion ? { expectedIssuerVersionId: activation.dependencyVersion } : {}),
        ...(hostedDependency ? { expectedHostedVersionId: activation.dependencyVersion } : {}),
        ...(executionHost ? { expectedControlVersionId: activation.dependencyVersion, ...(activation.rotation ? { expectedComputeVersionId: activation.computeVersion } : {}), reviewedRunnerImage: activation.reviewedImage } : {}),
        ...(webBilling ? { expectedControlVersionId: activation.dependencyVersion,
          checkoutOrigin: activation.reviewedOrigin, configSha256 } : {}),
        ...(customerRunner ? { expectedHostVersionId: activation.dependencyVersion,
          expectedAuthorityVersionId: activation.authorityVersion } : {}),
        candidateVersionId,
        observedServingVersionId,
        authorityDrift: error instanceof PlatformWorkerCodeAuthorityDriftError
          ? error.sections
          : undefined,
        containerDriftFields: error instanceof PlatformWorkerCodeAuthorityDriftError
          ? error.containerFields
          : undefined,
        loginStartFailure: error instanceof PlatformLoginStartReadbackError
          ? error.diagnostic
          : undefined,
        recoveryStatus:
          "read the tagged Version and deployment history before rollback or forward repair; no mutation was retried",
        historicalRollbackOwner: "takosumi-platform-staging",
      })}\n`,
    );
    throw new Error("platform_worker_code_release_incomplete", { cause: error });
  } finally {
    activationConfig?.dispose();
    finalConfig?.dispose();
    initialConfig.dispose();
    if (initialOutput) rmSync(initialOutput, { recursive: true, force: true });
    if (finalOutput) rmSync(finalOutput, { recursive: true, force: true });
    if (assetsCustody) rmSync(assetsCustody, { recursive: true, force: true });
  }
}

/** Wrangler inherits secrets from the prior upload. Refuse any intervening Version. */
function assertPinnedPlatformActivationUploadHistory(
  history: unknown, predecessor: string, candidate: string | undefined, errorCode: string,
): void {
  const invalid = () => new Error(errorCode);
  if (!record(history) || !Array.isArray(history.items) || history.items.length < 1 || history.items.length > 2) {
    throw invalid();
  }
  const [latest, previous] = history.items;
  if (!record(latest) || latest.id !== (candidate ?? predecessor) ||
    typeof latest.number !== "number" || !Number.isSafeInteger(latest.number) || latest.number < 1) throw invalid();
  if (previous !== undefined && (!record(previous) || typeof previous.id !== "string" ||
    !VERSION.test(previous.id) || previous.id === latest.id || previous.number !== latest.number - 1)) throw invalid();
  if (candidate !== undefined && (!record(previous) || previous.id !== predecessor)) throw invalid();
}

async function readPlatformWorkerCodeAuthority(
  configPath: string,
  source: string,
  environment: "staging",
  allowPriorPins: boolean,
  command: PlatformReleaseCommand,
  nativeRead: PlatformWorkerCodeNativeRead,
  servingVersion?: Readonly<{ id: string; source: string }>,
  expectedPriorPins?: readonly string[],
): Promise<PlatformWorkerCodeAuthority> {
  const topology = await readPlatformWorkerCodeTopology(
    source,
    platformTargetForEnvironment(environment).workerName,
    nativeRead,
  );
  const versionId = servingVersion?.id ?? await readServingVersion(configPath, command);
  const [versionSource, secrets, container] = await Promise.all([
    servingVersion?.source ?? readPlatformWorkerCodeVersion(configPath, versionId, command),
    readSecretNames(configPath, command),
    runnerImageForExecutionEvidence(source)
      ? readPlatformContainer(configPath, environment, command)
      : Promise.resolve(null),
  ]);
  const externalCustomerPins = customerRunnerExternalImageForEvidence(source) !== undefined;
  return {
    versionId,
    version: assertPlatformWorkerCodeVersionMatchesConfig(
      versionSource,
      source,
      platformTargetForEnvironment(environment).hostedService,
      secrets,
      { allowPriorPins: allowPriorPins && (container !== null || externalCustomerPins), expectedPriorPins },
    ),
    secrets,
    container,
    topology,
  };
}

async function readPlatformWorkerCodeVersion(
  configPath: string,
  versionId: string,
  command: PlatformReleaseCommand,
): Promise<string> {
  return (
    await command([
      WRANGLER,
      "versions",
      "view",
      versionId,
      "--config",
      configPath,
      "--json",
    ])
  ).stdout;
}

async function readPlatformWorkerCodeVersionWithRetry(
  configPath: string,
  versionId: string,
  command: PlatformReleaseCommand,
  wait: (milliseconds: number) => Promise<void>,
): Promise<{ source: string; retried: boolean }> {
  const delays = [1_000, 2_000, 4_000, 8_000, ...Array<number>(7).fill(15_000)];
  const viewCommand = [WRANGLER, "versions", "view", versionId].join(" ").slice(0, 256);
  for (let attempt = 0; ; attempt += 1) {
    try {
      const source = await readPlatformWorkerCodeVersion(configPath, versionId, command);
      return { source, retried: attempt > 0 };
    } catch (error) {
      const delay = delays[attempt];
      if (
        delay === undefined ||
        !(error instanceof PlatformCommandError) ||
        error.command !== viewCommand ||
        error.exitCode !== 1 ||
        error.timedOut ||
        !/\[code: 100146\]/u.test(error.stderr)
      ) {
        throw error;
      }
      await wait(delay);
    }
  }
}

function assertPlatformWorkerCodeStableVersion(
  baseline: PlatformWorkerCodeVersionAuthority,
  current: PlatformWorkerCodeVersionAuthority,
): void {
  if (!platformWorkerCodeEqual(baseline, current)) {
    throw new PlatformWorkerCodeAuthorityDriftError(["version"]);
  }
}

function assertPlatformWorkerCodeAuthorityUnchanged(
  baseline: PlatformWorkerCodeAuthority,
  current: PlatformWorkerCodeAuthority,
  sameVersion: boolean,
): void {
  const sections: PlatformWorkerCodeAuthoritySection[] = [];
  if (sameVersion && baseline.versionId !== current.versionId) {
    sections.push("versionId");
  }
  for (const section of ["secrets", "container", "topology", "version"] as const) {
    if (!platformWorkerCodeEqual(baseline[section], current[section])) {
      sections.push(section);
    }
  }
  if (sections.length > 0) {
    const containerFields = sections.includes("container") && baseline.container && current.container
      ? platformContainerDriftFields(baseline.container, current.container)
      : undefined;
    throw new PlatformWorkerCodeAuthorityDriftError(sections, containerFields);
  }
}

function platformContainerDriftFields(
  baseline: PlatformContainerState,
  current: PlatformContainerState,
): string[] {
  const details = ["id", "name", "state", "image", "version", "hasActiveRollout"] as const;
  const health = ["failed", "starting", "scheduling", "errorCount"] as const;
  return [
    ...details.filter((field) => !Object.is(baseline[field], current[field])),
    ...health.filter((field) => !Object.is(baseline.health[field], current.health[field]))
      .map((field) => `health.${field}`),
  ];
}

function isPlatformCodeRunnerStarting(container: PlatformContainerState, image: string): boolean {
  const { failed, starting, scheduling, errorCount } = container.health;
  return container.image === image &&
    (container.state === "active" || container.state === "ready" || container.state === "provisioning") &&
    !container.hasActiveRollout && failed === 0 && errorCount === 0 &&
    (starting > 0 || scheduling > 0);
}

/** Wait before any build, and only while the original Runner is starting. */
async function waitForPlatformCodeRunnerStartup(
  configPath: string,
  original: PlatformContainerState,
  image: string,
  command: PlatformReleaseCommand | undefined,
  wait: (milliseconds: number) => Promise<void>,
): Promise<PlatformContainerState> {
  const deadline = performance.now() + 120_000;
  const deadlineError = () => new Error("platform_worker_code_runner_startup_timeout");
  const read: PlatformReleaseCommand = (argv, stdin, cwd, environment) => {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw deadlineError();
    return command
      ? command(argv, stdin, cwd, environment)
      : runPlatformStartupRead(argv, remaining, cwd, environment);
  };
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await wait(Math.min(15_000, remaining));
    if (performance.now() >= deadline) break;
    // Require the ordinary list/detail pair to agree during startup; a
    // rollout bridge is not evidence that the original Runner merely started.
    const summary = await readPlatformContainerSummary(configPath, original.name, read);
    if (summary.id !== original.id || summary.version !== original.version || summary.image !== image) {
      throw new Error("platform_worker_code_startup_runner_drift");
    }
    const detail = await readPlatformContainerInfo(configPath, original.id, read);
    const current = parsePlatformContainerDetail(summary, detail);
    if (performance.now() >= deadline) break;
    if (isPlatformCodeRunnerStarting(current, image)) continue;
    assertPlatformContainerComplete(current, image);
    return current;
  }
  throw deadlineError();
}

function assertPlatformWorkerCodeInputUnchanged(
  configPath: string,
  expected: Uint8Array,
): void {
  if (
    digest(
      readStablePhysicalBytes(
        configPath,
        "platform_worker_code_config_invalid",
      ),
    ) !== digest(expected)
  ) {
    throw new Error("platform_worker_code_config_drift");
  }
}

function platformWorkerCodeWithoutMigrations(source: string): string {
  let removed = 0;
  let skipping = false;
  const projected = source
    .split(/(?<=\n)/u)
    .filter((line) => {
      const heading =
        /^\s*(\[\[?[^\]\r\n]+\]?\])\s*(?:#.*)?$/u.exec(line);
      if (heading) {
        skipping = heading[1] === "[[migrations]]";
        if (skipping) removed += 1;
      }
      return !skipping;
    })
    .join("");
  if (removed === 0 || /\[\[migrations\]\]/u.test(projected)) {
    throw new Error("platform_worker_code_migration_projection_invalid");
  }
  return projected;
}

function createPlatformWorkerCodeActivationConfig(
  workerName: string,
  accountId: string,
): PlatformDryRunConfig {
  if (
    !/^[a-z0-9-]{1,64}$/u.test(workerName) ||
    !/^[0-9a-f]{32}$/u.test(accountId)
  ) {
    throw new Error("platform_worker_code_activation_config_invalid");
  }
  const directory = createGlobalTransientDirectory("takosumi-code-activate-");
  const path = join(directory, "wrangler.toml");
  writePrivate(
    path,
    new TextEncoder().encode(
      `name = ${JSON.stringify(workerName)}\naccount_id = ${JSON.stringify(accountId)}\n`,
    ),
  );
  chmodSync(path, 0o400);
  const expected = digest(
    readStablePhysicalBytes(
      path,
      "platform_worker_code_activation_config_invalid",
    ),
  );
  return {
    path,
    assertUnchanged: () => {
      if (
        digest(
          readStablePhysicalBytes(
            path,
            "platform_worker_code_activation_config_invalid",
          ),
        ) !== expected
      ) {
        throw new Error("platform_worker_code_activation_config_invalid");
      }
    },
    dispose: () => rmSync(directory, { recursive: true, force: true }),
  };
}

async function buildPlatformWorkerCodeDryRunSeal(
  configPath: string,
  output: string,
  command: PlatformReleaseCommand,
  root: string,
): Promise<DashboardAssetSeal> {
  await command(
    [
      WRANGLER,
      "versions",
      "upload",
      "--dry-run",
      "--outdir",
      output,
      "--strict",
      "--config",
      configPath,
    ],
    undefined,
    root,
  );
  return dashboardAssetTreeSeal(output);
}

// Wrangler writes a timestamped README and a source map containing transient
// paths. Neither is sent by a single-entry --no-bundle upload unless maps are
// requested. Keep the entire original seal for the pre-upload drift check.
export function samePlatformWorkerUpload(left: DashboardAssetSeal, right: DashboardAssetSeal, source: string): boolean {
  const config = Bun.TOML.parse(source);
  const entry = left.entries.filter((item) => !item.path.includes("/") && item.path.endsWith(".js"));
  if (entry.length !== 1 || !platformWorkerCodeEqual(left.entries.map((item) => item.path), right.entries.map((item) => item.path))) return false;
  const map = entry[0]!.path + ".map";
  const included = (item: DashboardAssetSeal["entries"][number]) =>
    item.path !== "README.md" && (item.path !== map || config.upload_source_maps !== undefined && config.upload_source_maps !== false);
  return platformWorkerCodeEqual(left.entries.filter(included), right.entries.filter(included));
}

function platformWorkerCodeEntrypoint(
  seal: DashboardAssetSeal,
  output: string,
): string {
  const entries = seal.entries.filter(
    (entry) => !entry.path.includes("/") && entry.path.endsWith(".js"),
  );
  if (entries.length !== 1) {
    throw new Error("platform_worker_code_dry_run_entrypoint_invalid");
  }
  return join(output, entries[0]!.path);
}

async function runPlatformWorkerCodeGate(
  command: PlatformReleaseCommand,
  root: string,
): Promise<void> {
  await command(
    ["bun", "run", "check:cloudflare-worker-build"],
    undefined,
    root,
  );
}

export async function buildPlatformDashboardOnce(
  environment: PlatformEnvironment,
  command: PlatformReleaseCommand,
  root: string,
): Promise<DashboardAssetSeal> {
  // Both the official deterministic plan and routine code lane enter here.
  // Refuse before building anything; dependency installation is preparation.
  try {
    accessSync(resolve(root, "docs/node_modules/.bin/vitepress"), constants.X_OK);
  } catch {
    throw new Error(
      "platform_worker_release_docs_dependencies_missing: run npm ci --prefix docs --include=dev --no-audit --no-fund before release",
    );
  }
  await command(
    ["bun", "run", "build"],
    undefined,
    resolve(root, "dashboard"),
    platformDashboardBuildEnvironment(environment),
  );
  await command(["bun", "run", "app-docs:build"], undefined, root);
  return dashboardAssetTreeSeal(resolve(root, "dashboard/dist"));
}

function productionPlatformReleasePlanRuntime(): PlatformReleasePlanRuntime {
  return {
    repositoryRoot: ROOT,
    assertCleanAndPushed: (environment) => assertCleanAndPushed(ROOT, environment),
    checkoutIdentity: () => ({
      repository: gitAt(ROOT, ["remote", "get-url", "origin"]).trim(),
      commit: gitAt(ROOT, ["rev-parse", "HEAD"]).trim(),
    }),
    buildDashboard: buildDeterministicDashboard,
    readPredecessor: async (
      configSource,
      configPath,
      repositoryRoot,
      environment,
    ) => {
      const operatorConfig = createPlatformDryRunConfig(
        configSource,
        configPath,
        repositoryRoot,
      );
      try {
        return {
          versionId: await readServingVersion(operatorConfig.path),
          container: await readPlatformContainer(
            operatorConfig.path,
            environment,
          ),
        };
      } finally {
        operatorConfig.dispose();
      }
    },
    createClosure: (input) =>
      createPlatformDeployClosure(
        input.closurePath,
        input.configSource,
        input.originalConfigPath,
        input.dashboardAssets,
        input.sourceCommit,
        { pathCustodyRoot: input.pathCustodyRoot },
      ),
    readSecretNames,
    now: () => new Date(),
    nonce: () => randomBytes(16).toString("hex"),
  };
}

export function parsePlatformWorkerReleaseArgs(
  argv: readonly string[],
): Options {
  const [action, ...rest] = argv;
  if (
    action !== "status" &&
    action !== "plan" &&
    action !== "materialize-source" &&
    action !== "execute" &&
    action !== "recover" &&
    action !== "restore"
  ) {
    throw new Error("platform_worker_release_action_invalid");
  }
  const values = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const key = rest[index];
    const value = rest[index + 1];
    if (
      !key?.startsWith("--") ||
      value === undefined ||
      value.startsWith("--")
    ) {
      throw new Error("platform_worker_release_arguments_invalid");
    }
    if (values.has(key))
      throw new Error("platform_worker_release_argument_duplicate");
    values.set(key, value);
  }
  const allowed =
    action === "status"
      ? ["--config"]
      : action === "plan"
        ? ["--config", "--runner-build-evidence", "--plan-out"]
        : action === "materialize-source"
          ? ["--config", "--into"]
          : ["--plan", "--confirm", "--review", "--evidence"];
  if (action === "plan" && !values.has("--runner-build-evidence")) {
    throw new Error("platform_worker_release_runner_image_proof_required");
  }
  if (
    values.size !== allowed.length ||
    allowed.some((key) => !values.has(key)) ||
    [...values.keys()].some((key) => !allowed.includes(key))
  ) {
    throw new Error("platform_worker_release_arguments_invalid");
  }
  if (action === "plan") {
    return {
      action,
      config: absolute(values.get("--config")!),
      runnerBuildEvidence: absolute(values.get("--runner-build-evidence")!),
      planOut: absolute(values.get("--plan-out")!),
    };
  }
  if (action === "status") {
    return {
      action,
      config: absolute(values.get("--config")!),
    };
  }
  if (action === "materialize-source") {
    return {
      action,
      config: absolute(values.get("--config")!),
      into: absolute(values.get("--into")!),
    };
  }
  const common = {
    plan: absolute(values.get("--plan")!),
    confirmation: values.get("--confirm")!,
    reviewer: values.get("--review")!,
    evidence: absolute(values.get("--evidence")!),
  };
  return action === "execute"
    ? { ...common, action: "execute" }
    : action === "recover"
      ? { ...common, action: "recover" }
      : { ...common, action: "restore" };
}

export function platformWorkerRestoreVersionArguments(
  configPath: string,
  predecessorVersionId: string,
  message: string,
): readonly string[] {
  if (
    !isAbsolute(configPath) ||
    !VERSION.test(predecessorVersionId) ||
    message.length === 0 ||
    message.length > 256
  ) {
    throw new Error("platform_worker_release_restore_arguments_invalid");
  }
  return [
    WRANGLER,
    "versions",
    "deploy",
    `${predecessorVersionId}@100%`,
    "--config",
    configPath,
    "--message",
    message,
    "--yes",
  ];
}

function readRunnerImagePlanProof(
  path: string,
  image: string,
  repository: string,
): RunnerImageRuntimeInputPlanProof {
  try {
    assertPrivateFile(path);
    const bytes = readStablePhysicalBytes(
      path,
      "platform_worker_release_runner_image_proof_invalid",
    );
    const matches = new Map<string, RunnerImageRuntimeInputPlanProof>();
    for (const line of new TextDecoder("utf-8", { fatal: true })
      .decode(bytes)
      .split(/\r?\n/u)
      .filter(Boolean)) {
      const value = JSON.parse(line) as unknown;
      if (
        !record(value) ||
        (value.kind !== "takosumi.runner-image-release@v3" && value.kind !== "takosumi.runner-image-release@v4") ||
        value.operation !== "build" ||
        value.status !== "published" ||
        !record(value.image) ||
        value.image.immutableRef !== image
      ) {
        continue;
      }
      if (!isPublishedRunnerImageBuildRecord(value)) {
        throw new Error("platform_worker_release_runner_image_proof_invalid");
      }
      if (!sameGitRemote(value.source.repository, repository)) {
        throw new Error("platform_worker_release_runner_image_proof_invalid");
      }
      if (value.kind === "takosumi.runner-image-release@v4") {
        throw new Error("platform_worker_release_metered_activation_unavailable");
      }
      const proof = runnerImageRuntimeInputPlanProofFromBuildRecord(value, image);
      if (proof === null) {
        continue;
      }
      matches.set(JSON.stringify([proof.kind, proof.image]), proof);
    }
    if (matches.size !== 1) {
      throw new Error("platform_worker_release_runner_image_proof_invalid");
    }
    return matches.values().next().value!;
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === "platform_worker_release_runner_image_proof_invalid" ||
        error.message === "platform_worker_release_metered_activation_unavailable")
    ) {
      throw error;
    }
    throw new Error("platform_worker_release_runner_image_proof_invalid", {
      cause: error,
    });
  }
}

/**
 * Read the realized Worker, immutable serving Version, and runner Container.
 * This is deliberately separate from plan/execute: status never consults Git,
 * builds the dashboard, creates a release plan, or invokes a mutating command.
 */
export async function inspectPlatformWorkerStatus(
  options: Extract<Options, { action: "status" }> | string,
  environment: PlatformEnvironment = "staging",
  runtime: PlatformWorkerStatusRuntime = { command: requiredCommand },
): Promise<PlatformWorkerStatusReport> {
  const configPath =
    typeof options === "string" ? options : options.config;
  if (!isAbsolute(configPath)) {
    throw new Error("platform_worker_release_config_invalid");
  }
  assertReadableConfig(configPath);
  const configBytes = readStablePhysicalBytes(
    configPath,
    "platform_worker_release_config_invalid",
  );
  const configSource = new TextDecoder("utf-8", { fatal: true }).decode(
    configBytes,
  );
  assertConfigTargetsSource(configSource, environment);

  let sourcePin: PlatformWorkerStatusReport["sourcePin"];
  const pinPath = platformReleaseSourcePinPath(configPath);
  if (existsSync(pinPath)) {
    const pin = readPlatformReleaseSourcePin(configPath);
    sourcePin = {
      repository: pin.repository,
      commit: pin.commit,
      authoritySha256: platformReleaseSourceAuthorityDigest(pin),
    };
  }

  const projection = createPlatformDryRunConfig(
    configSource,
    configPath,
    runtime.repositoryRoot ?? ROOT,
  );
  try {
    const runnerImage = runnerImageForExecutionEvidence(configSource);
    const servingVersionId = await readServingVersion(
      projection.path,
      runtime.command,
    );
    const immutableVersion = await runtime.command([
      WRANGLER,
      "versions",
      "view",
      servingVersionId,
      "--config",
      projection.path,
      "--json",
    ]);
    const bindings = assertPlatformWorkerStatusVersion(
      immutableVersion.stdout,
      platformTargetForEnvironment(environment).hostedService,
      servingVersionId,
      configSource,
    );
    const container = runnerImage
      ? await readPlatformContainer(projection.path, environment, runtime.command)
      : null;
    if (container && runnerImage) assertPlatformContainerComplete(container, runnerImage);
    const finalServingVersionId = await readServingVersion(
      projection.path,
      runtime.command,
    );
    if (finalServingVersionId !== servingVersionId) {
      throw new Error("platform_worker_release_status_version_drift");
    }
    projection.assertUnchanged();

    const rereadConfig = readStablePhysicalBytes(
      configPath,
      "platform_worker_release_config_drift",
    );
    if (digest(rereadConfig) !== digest(configBytes)) {
      throw new Error("platform_worker_release_config_drift");
    }

    return {
      kind: "takosumi.platform-worker-status@v1",
      status: "ready",
      environment,
      workerName: platformTargetForEnvironment(environment).workerName,
      versionId: servingVersionId,
      hostedService: platformTargetForEnvironment(environment).hostedService,
      fetchHandler: true,
      bindings,
      configSha256: digest(configBytes),
      ...(runnerImage ? { runnerImage } : {}),
      ...(container ? { container: {
        id: container.id,
        name: container.name,
        state: container.state,
        version: container.version,
        image: container.image,
        ready: true,
        hasActiveRollout: false,
        health: {
          failed: 0,
          starting: 0,
          scheduling: 0,
          errorCount: 0,
        },
      } } : {}),
      ...(sourcePin === undefined ? {} : { sourcePin }),
    };
  } finally {
    projection.dispose();
  }
}

async function plan(
  options: Extract<Options, { action: "plan" }>,
  environment: PlatformEnvironment,
  runtime: PlatformReleasePlanRuntime,
): Promise<void> {
  await runtime.assertCleanAndPushed(environment);
  assertReadableConfig(options.config);
  assertExternalAbsent(options.planOut);
  const closurePath = `${options.planOut}.closure`;
  const restoreClosurePath = `${options.planOut}.restore-closure`;
  const checkpointPath = `${options.planOut}.checkpoint.jsonl`;
  assertExternalAbsent(closurePath);
  assertExternalAbsent(restoreClosurePath);
  assertExternalAbsent(checkpointPath);
  assertExternalAbsent(`${checkpointPath}.restore`);
  const config = readStablePhysicalBytes(
    options.config,
    "platform_worker_release_config_invalid",
  );
  const configSource = new TextDecoder("utf-8", { fatal: true }).decode(config);
  assertConfigTargetsSource(configSource, environment);
  // The full release changes code and infrastructure together. Scoped billing
  // is admitted only by its pinned transition and preserved by the code lane.
  const releaseConfig = Bun.TOML.parse(configSource) as Record<string, unknown>;
  if (environment === "staging" && capsuleOwnerConfigured(releaseConfig, environment)) {
    throw new Error("platform_worker_capsule_owner_subject_requires_staging_code_lane");
  }
  if (runnerBillingScope(releaseConfig, environment)) {
    throw new Error("platform_worker_runner_billing_requires_staging_code_lane");
  }
  // The config names a commit; this checkout has to BE that commit. Everything
  // below — the dashboard build, the git archive, the injected paths — is then
  // derived from the pinned identity rather than from wherever this script sits.
  const checkout = runtime.checkoutIdentity();
  const sourceAuthority = resolvePlatformReleaseSourceAuthority({
    configPath: options.config,
    configSource,
    repositoryRoot: runtime.repositoryRoot,
    checkoutRepository: checkout.repository,
    checkoutCommit: checkout.commit,
  });
  const runnerImageProof = readRunnerImagePlanProof(
    options.runnerBuildEvidence,
    platformRunnerImageRange(configSource).image,
    sourceAuthority.pin.repository,
  );
  const dashboardAssets = await runtime.buildDashboard(environment);
  const sourceCommit = sourceAuthority.pin.commit;
  // Provider reads need a runnable config, and the realized one deliberately
  // is not: project the pinned source paths into a transient private copy.
  const predecessor = await runtime.readPredecessor(
    configSource,
    options.config,
    sourceAuthority.repositoryRoot,
    environment,
  );
  const predecessorVersionId = predecessor.versionId;
  const predecessorContainer = predecessor.container;
  assertPlatformContainerComplete(predecessorContainer);
  const restoreConfigSource = platformRestoreConfigProjection(
    configSource,
    predecessorContainer.image,
  );
  let sealed: Awaited<ReturnType<typeof createPlatformDeployClosure>>;
  let restoreSealed: Awaited<ReturnType<typeof createPlatformDeployClosure>>;
  try {
    sealed = await runtime.createClosure({
      closurePath,
      configSource,
      originalConfigPath: options.config,
      dashboardAssets,
      sourceCommit,
      pathCustodyRoot: dirname(options.planOut),
    });
    restoreSealed = await runtime.createClosure({
      closurePath: restoreClosurePath,
      configSource: restoreConfigSource,
      originalConfigPath: options.config,
      dashboardAssets,
      sourceCommit,
      pathCustodyRoot: dirname(options.planOut),
    });
  } catch (error) {
    rmSync(closurePath, { recursive: true, force: true });
    rmSync(restoreClosurePath, { recursive: true, force: true });
    throw error;
  }
  const secrets = await runtime.readSecretNames(sealed.configPath);
  await runtime.assertCleanAndPushed(environment);

  const releasePlan = createPlatformReleasePlan({
    kind: "takosumi.platform-worker-release-plan@v6" as const,
    createdAt: runtime.now().toISOString(),
    environment,
    sourceRepository: sourceAuthority.pin.repository,
    sourceCommit,
    sourceAuthoritySha256: sourceAuthority.authoritySha256,
    runnerImageProof,
    releaseNonce: runtime.nonce(),
    configPath: options.config,
    configSha256: digest(config),
    closurePath,
    closure: sealed.closure,
    sealedConfigPath: sealed.configPath,
    sealedConfigSha256: sealed.configSha256,
    uploadEntrypointPath: sealed.uploadEntrypointPath,
    checkpointPath,
    restoreClosurePath,
    restoreClosure: restoreSealed.closure,
    restoreSealedConfigPath: restoreSealed.configPath,
    restoreSealedConfigSha256: restoreSealed.configSha256,
    restoreUploadEntrypointPath: restoreSealed.uploadEntrypointPath,
    restoreDryRun: restoreSealed.dryRun,
    dashboardAssets,
    dryRun: sealed.dryRun,
    secretNamesSha256: digest(
      new TextEncoder().encode(JSON.stringify(secrets)),
    ),
    predecessorVersionId,
    predecessorContainer,
  });
  writePrivate(
    options.planOut,
    new TextEncoder().encode(`${JSON.stringify(releasePlan, null, 2)}\n`),
  );
  process.stdout.write(
    `${JSON.stringify({ kind: releasePlan.kind, status: "planned", confirmation: releasePlan.confirmation, predecessorVersionId })}\n`,
  );
}

async function execute(
  options: Extract<Options, { action: "execute" }>,
  environment: PlatformEnvironment,
): Promise<void> {
  assertExternalAbsent(options.evidence);
  let releasePlan: PlatformReleasePlan | undefined;
  try {
    await assertCleanAndPushed(ROOT, environment);
    assertPrivateFile(options.plan);
    if (!/^operator:[A-Za-z0-9._@-]{3,128}$/u.test(options.reviewer)) {
      throw new Error("platform_worker_release_reviewer_invalid");
    }
    releasePlan = parsePlan(
      readStablePhysicalBytes(
        options.plan,
        "platform_worker_release_plan_invalid",
      ),
      options.confirmation,
      environment,
    );
    assertPlatformActionSource(releasePlan, "execute");
    await assertPlanClosure(releasePlan);
    await completeRelease(options, releasePlan, true);
  } catch (error) {
    writePlatformFailureIfAbsent(options, environment, releasePlan, error);
    throw error;
  }
}

async function recover(
  options: Extract<Options, { action: "recover" }>,
  environment: PlatformEnvironment,
): Promise<void> {
  assertExternalAbsent(options.evidence);
  let releasePlan: PlatformReleasePlan | undefined;
  try {
    await assertCleanAndPushed(ROOT, environment);
    assertPrivateFile(options.plan);
    if (!/^operator:[A-Za-z0-9._@-]{3,128}$/u.test(options.reviewer)) {
      throw new Error("platform_worker_release_reviewer_invalid");
    }
    releasePlan = parsePlan(
      readStablePhysicalBytes(
        options.plan,
        "platform_worker_release_plan_invalid",
      ),
      options.confirmation,
      environment,
    );
    const source = assertPlatformActionSource(releasePlan, "recover");
    await assertPlanClosure(releasePlan);
    await completeRelease(options, releasePlan, false, source.commit);
  } catch (error) {
    writePlatformFailureIfAbsent(options, environment, releasePlan, error);
    throw error;
  }
}

async function restore(
  options: Extract<Options, { action: "restore" }>,
  environment: PlatformEnvironment,
): Promise<void> {
  assertExternalAbsent(options.evidence);
  let releasePlan: PlatformReleasePlan | undefined;
  try {
    await assertCleanAndPushed(ROOT, environment);
    assertPrivateFile(options.plan);
    if (!/^operator:[A-Za-z0-9._@-]{3,128}$/u.test(options.reviewer)) {
      throw new Error("platform_worker_release_reviewer_invalid");
    }
    releasePlan = parsePlan(
      readStablePhysicalBytes(
        options.plan,
        "platform_worker_release_plan_invalid",
      ),
      options.confirmation,
      environment,
    );
    const source = assertPlatformActionSource(releasePlan, "restore");
    assertPlatformRestorePathGraph(options, releasePlan);
    await assertPlanClosure(releasePlan);
    await withPlatformRestoreLock(
      options.plan,
      releasePlan.confirmation,
      () => completeRestore(options, releasePlan!, source.commit),
    );
  } catch (error) {
    const restoreState = releasePlan
      ? platformRestoreFailureState(options.plan, releasePlan.confirmation)
      : {
          mutationOutcome: "not-started" as const,
          failureBoundary: "pre-mutation" as const,
        };
    const evidence = {
      kind: "takosumi.platform-worker-restore-evidence@v1",
      status: "incomplete",
      completedAt: new Date().toISOString(),
      environment,
      ...(releasePlan
        ? {
            sourceCommit: releasePlan.sourceCommit,
            planConfirmation: releasePlan.confirmation,
            predecessorVersionId: releasePlan.predecessorVersionId,
            predecessorContainer: releasePlan.predecessorContainer,
          }
        : {}),
      reviewer: /^operator:[A-Za-z0-9._@-]{3,128}$/u.test(options.reviewer)
        ? options.reviewer
        : null,
      mutationOutcome: restoreState.mutationOutcome,
      failureBoundary: restoreState.failureBoundary,
      diagnostic: platformFailureDiagnostic(error),
      failureCode: "platform_worker_restore_incomplete",
    } as const;
    if (
      !(error instanceof Error) ||
      error.message !== "platform_worker_restore_path_alias"
    ) {
      try {
        writePrivate(
          options.evidence,
          new TextEncoder().encode(`${JSON.stringify(evidence, null, 2)}\n`),
        );
      } catch {
        // Preserve the primary restore failure when evidence itself is unusable.
      }
    }
    throw error;
  }
}

function writePlatformFailureIfAbsent(
  options: Extract<Options, { action: "execute" | "recover" }>,
  environment: PlatformEnvironment,
  plan: PlatformReleasePlan | undefined,
  error: unknown,
): void {
  try {
    lstatSync(options.evidence);
    return;
  } catch (readError) {
    if ((readError as NodeJS.ErrnoException).code !== "ENOENT") return;
  }
  let mutationOutcome: "not-started" | "unknown" | "accepted" = "not-started";
  let failureBoundary:
    | "pre-mutation"
    | "post-mutation-unknown"
    | "post-mutation-readback" = "pre-mutation";
  if (plan) {
    const state = platformMutationFailureState(
      options.plan,
      plan.confirmation,
    );
    mutationOutcome = state.mutationOutcome;
    failureBoundary = state.failureBoundary;
  }
  writePrivate(
    options.evidence,
    new TextEncoder().encode(
      `${JSON.stringify(
        {
          kind: "takosumi.platform-worker-release-evidence@v3",
          status: "incomplete",
          completedAt: new Date().toISOString(),
          environment,
          ...(plan
            ? {
                sourceRepository: plan.sourceRepository,
                sourceCommit: plan.sourceCommit,
                sourceAuthoritySha256: plan.sourceAuthoritySha256,
                configPath: plan.configPath,
                configSha256: plan.configSha256,
                sealedConfigSha256: plan.sealedConfigSha256,
                closureSha256: plan.closure.digest,
                planConfirmation: plan.confirmation,
              }
            : {}),
          reviewer: /^operator:[A-Za-z0-9._@-]{3,128}$/u.test(options.reviewer)
            ? options.reviewer
            : null,
          mutationOutcome,
          failureBoundary,
          diagnostic: platformFailureDiagnostic(error),
          failureCode: "platform_worker_release_incomplete",
        },
        null,
        2,
      )}\n`,
    ),
  );
}

export async function buildDeterministicDashboard(
  environment: PlatformEnvironment,
  command: PlatformReleaseCommand = requiredCommand,
  root: string = ROOT,
): Promise<DashboardAssetSeal> {
  const first = await buildPlatformDashboardOnce(environment, command, root);
  const second = await buildPlatformDashboardOnce(environment, command, root);
  if (JSON.stringify(first) !== JSON.stringify(second)) {
    throw new Error("platform_worker_release_dashboard_nondeterministic");
  }
  return second;
}

type PlatformDryRunConfig = Readonly<{
  path: string;
  assertUnchanged: () => void;
  dispose: () => void;
}>;

type PlatformClosureDependencies = Readonly<{
  evidence: Uint8Array;
  assertUnchanged: () => void;
  dispose: () => void;
}>;

type PhysicalTreeIdentitySeal = readonly Readonly<{
  path: string;
  kind: "directory" | "file";
  device: string;
  inode: string;
  mode: string;
  links: string;
  size: string;
  modifiedNanoseconds: string;
  changedNanoseconds: string;
}>[];

type PhysicalFileContentSeal = Readonly<{
  size: number;
  sha256: string;
}>;

type PhysicalDirectoryIdentitySeal = PhysicalTreeIdentitySeal[number];

type PhysicalDirectoryPathCustodySeal = readonly Readonly<{
  path: string;
  identity: PhysicalDirectoryIdentitySeal;
}>[];

export function createPlatformDryRunConfig(
  source: string,
  originalConfigPath: string,
  pinnedRoot: string = ROOT,
): PlatformDryRunConfig {
  if (!isAbsolute(pinnedRoot)) {
    throw new Error("platform_worker_release_dry_run_config_invalid");
  }
  return createPlatformDryRunConfigForPaths(
    source,
    originalConfigPath,
    resolve(pinnedRoot, "deploy/platform/entry-worker.ts"),
    resolve(pinnedRoot, "dashboard/dist"),
  );
}

function createPlatformDryRunConfigForPaths(
  source: string,
  originalConfigPath: string,
  entryPath: string,
  assetsPath: string,
): PlatformDryRunConfig {
  if (
    !isAbsolute(originalConfigPath) ||
    !isAbsolute(entryPath) ||
    !isAbsolute(assetsPath)
  ) {
    throw new Error("platform_worker_release_dry_run_config_invalid");
  }
  const workspace = createGlobalTransientDirectory(
    "takosumi-platform-dry-run-config-",
  );
  const path = join(workspace, "wrangler.toml");
  try {
    assertExternalAbsent(path);
    writePrivate(
      path,
      new TextEncoder().encode(
        platformDryRunConfigProjection(
          source,
          originalConfigPath,
          entryPath,
          assetsPath,
        ),
      ),
    );
    chmodSync(path, 0o400);
    // Wrangler creates its local scratch tree beside the selected config.
    // Pre-create that direct child so legitimate writes below it do not alter
    // the workspace directory identity that guards path resolution.
    mkdirSync(join(workspace, ".wrangler/tmp"), {
      recursive: true,
      mode: 0o700,
    });
    const bytes = readStablePhysicalBytes(
      path,
      "platform_worker_release_dry_run_config_invalid",
    );
    const content = { size: bytes.byteLength, sha256: digest(bytes) };
    const identity = physicalTreeIdentitySeal(path);
    const workspaceIdentity = physicalDirectoryIdentitySeal(workspace);
    let disposed = false;
    const assertUnchanged = (): void => {
      if (disposed) {
        throw new Error("platform_worker_release_dry_run_config_drift");
      }
      assertPhysicalDirectoryUnchanged(
        workspace,
        workspaceIdentity,
        "platform_worker_release_dry_run_config_drift",
      );
      assertPhysicalFileUnchanged(
        path,
        content,
        identity,
        "platform_worker_release_dry_run_config_drift",
      );
      assertPhysicalDirectoryUnchanged(
        workspace,
        workspaceIdentity,
        "platform_worker_release_dry_run_config_drift",
      );
    };
    return {
      path,
      assertUnchanged,
      dispose: () => {
        if (disposed) return;
        try {
          assertUnchanged();
        } finally {
          disposed = true;
          try {
            if (existsSync(workspace)) {
              makePhysicalTreeDirectoriesWritable(workspace);
            }
          } finally {
            rmSync(workspace, { recursive: true, force: true });
          }
        }
      },
    };
  } catch (error) {
    try {
      if (existsSync(workspace)) {
        makePhysicalTreeDirectoriesWritable(workspace);
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
    throw error;
  }
}

/**
 * Project the realized config into a wrangler-usable one that points at an
 * explicitly selected pinned source tree.
 *
 * The realized config declares no source path, so this is what makes it
 * runnable at all. Provider reads select the pinned checkout; deploy closures
 * select their private archived source and copied dashboard. Neither path is
 * inferred from wherever this script happens to live.
 */
function platformDryRunConfigProjection(
  source: string,
  originalConfigPath: string,
  entryPath: string,
  assetsPath: string,
): string {
  if (
    !isAbsolute(originalConfigPath) ||
    !isAbsolute(entryPath) ||
    !isAbsolute(assetsPath)
  ) {
    throw new Error("platform_worker_release_dry_run_config_invalid");
  }
  try {
    return injectPlatformSourcePaths(source, entryPath, assetsPath);
  } catch {
    throw new Error("platform_worker_release_dry_run_config_invalid");
  }
}

async function preparePlatformClosureDependencies(
  sourcePath: string,
  closurePath: string,
): Promise<PlatformClosureDependencies> {
  const nodeModulesPath = join(sourcePath, "node_modules");
  const installHome = join(closurePath, ".dependency-install-home");
  const cachePath = join(installHome, "cache");
  if (existsSync(nodeModulesPath) || existsSync(installHome)) {
    throw new Error("platform_worker_release_dependencies_invalid");
  }
  const archivedSource = dashboardAssetTreeSeal(sourcePath);
  const packageBytes = readStablePhysicalBytes(
    join(sourcePath, "package.json"),
    "platform_worker_release_dependencies_invalid",
  );
  const lockfileBytes = readStablePhysicalBytes(
    join(sourcePath, "bun.lock"),
    "platform_worker_release_dependencies_invalid",
  );
  mkdirSync(installHome, { mode: 0o700 });
  try {
    mkdirSync(cachePath, { mode: 0o700 });
    if (readdirSync(cachePath).length !== 0) {
      throw new Error("platform_worker_release_dependencies_invalid");
    }
    await requiredCommand(
      [
        process.execPath,
        "install",
        "--frozen-lockfile",
        "--production",
        "--ignore-scripts",
        "--no-save",
        "--backend=copyfile",
        "--linker=hoisted",
        "--no-progress",
        "--no-summary",
        "--registry=https://registry.npmjs.org/",
        `--cache-dir=${cachePath}`,
      ],
      undefined,
      sourcePath,
      {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: installHome,
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        CI: "true",
        NO_COLOR: "1",
      },
    );
    removePlatformDependencyLinks(nodeModulesPath, sourcePath);
    if (
      readdirSync(installHome).sort(codePointCompare).join(",") !== "cache"
    ) {
      throw new Error("platform_worker_release_dependencies_invalid");
    }
    const dependencySeal = dashboardAssetTreeSeal(nodeModulesPath);
    const buildInputSeal = dashboardAssetTreeSeal(sourcePath);
    freezePhysicalTree(sourcePath);
    const buildInputIdentity = physicalTreeIdentitySeal(sourcePath);
    rmSync(installHome, { recursive: true, force: true });
    let disposed = false;
    return {
      evidence: new TextEncoder().encode(
        `${JSON.stringify(
          {
            kind: "takosumi.platform-worker-dependencies@v1",
            installer: {
              name: "bun",
              version: Bun.version,
              platform: process.platform,
              architecture: process.arch,
              frozenLockfile: true,
              production: true,
              lifecycleScripts: false,
              backend: "copyfile",
              linker: "hoisted",
            },
            cache: {
              scope: "closure-private",
              initiallyEmpty: true,
              externalFallback: false,
              retained: false,
            },
            packageSha256: digest(packageBytes),
            lockfileSha256: digest(lockfileBytes),
            treeSha256: dependencySeal.digest,
            files: dependencySeal.entries.length,
            bytes: dependencySeal.entries.reduce(
              (total, entry) => total + entry.size,
              0,
            ),
          },
          null,
          2,
        )}\n`,
      ),
      assertUnchanged: () => {
        if (disposed) {
          throw new Error("platform_worker_release_dependencies_drift");
        }
        assertPhysicalTreeUnchanged(
          sourcePath,
          buildInputSeal,
          buildInputIdentity,
          "platform_worker_release_dependencies_drift",
        );
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        makePhysicalTreeDirectoriesWritable(sourcePath);
        rmSync(nodeModulesPath, { recursive: true, force: true });
        rmSync(installHome, { recursive: true, force: true });
        if (
          JSON.stringify(dashboardAssetTreeSeal(sourcePath)) !==
          JSON.stringify(archivedSource)
        ) {
          throw new Error("platform_worker_release_dependencies_drift");
        }
      },
    };
  } catch (error) {
    if (existsSync(sourcePath)) {
      makePhysicalTreeDirectoriesWritable(sourcePath);
    }
    rmSync(nodeModulesPath, { recursive: true, force: true });
    rmSync(installHome, { recursive: true, force: true });
    if (
      JSON.stringify(dashboardAssetTreeSeal(sourcePath)) !==
      JSON.stringify(archivedSource)
    ) {
      throw new Error("platform_worker_release_dependencies_drift", {
        cause: error,
      });
    }
    throw error;
  }
}

function removePlatformDependencyLinks(
  nodeModulesPath: string,
  sourcePath: string,
): void {
  rmSync(join(nodeModulesPath, ".bin"), { recursive: true, force: true });
  const visit = (directory: string): void => {
    for (const name of readdirSync(directory).sort(codePointCompare)) {
      const path = join(directory, name);
      const status = lstatSync(path);
      if (status.isSymbolicLink()) {
        const target = realpathSync(path);
        if (
          !insideDirectory(target, sourcePath) ||
          insideDirectory(target, nodeModulesPath)
        ) {
          throw new Error("platform_worker_release_dependencies_invalid");
        }
        unlinkSync(path);
      } else if (status.isDirectory()) {
        visit(path);
      }
    }
  };
  visit(nodeModulesPath);
}

function freezePhysicalTree(root: string): void {
  const visit = (directory: string): void => {
    for (const name of readdirSync(directory).sort(codePointCompare)) {
      const path = join(directory, name);
      const status = lstatSync(path);
      if (status.isSymbolicLink()) {
        throw new Error("platform_worker_release_dependencies_invalid");
      }
      if (status.isDirectory()) visit(path);
      else if (status.isFile()) chmodSync(path, 0o400);
      else throw new Error("platform_worker_release_dependencies_invalid");
    }
    chmodSync(directory, 0o500);
  };
  visit(root);
}

function physicalTreeIdentitySeal(root: string): PhysicalTreeIdentitySeal {
  const absoluteRoot = resolve(root);
  const entries: Array<PhysicalTreeIdentitySeal[number]> = [];
  const visit = (path: string): void => {
    const before = lstatSync(path, { bigint: true });
    const kind = before.isDirectory()
      ? "directory"
      : before.isFile()
        ? "file"
        : null;
    if (
      kind === null ||
      before.isSymbolicLink() ||
      (kind === "file" && before.nlink !== 1n) ||
      realpathSync(path) !== path
    ) {
      throw new Error("platform_worker_release_asset_tree_invalid");
    }
    entries.push({
      path:
        path === absoluteRoot
          ? "."
          : relative(absoluteRoot, path).replaceAll("\\", "/"),
      kind,
      device: before.dev.toString(),
      inode: before.ino.toString(),
      mode: before.mode.toString(),
      links: before.nlink.toString(),
      size: before.size.toString(),
      modifiedNanoseconds: before.mtimeNs.toString(),
      changedNanoseconds: before.ctimeNs.toString(),
    });
    if (kind === "directory") {
      for (const name of readdirSync(path).sort(codePointCompare)) {
        visit(join(path, name));
      }
    }
    const after = lstatSync(path, { bigint: true });
    if (
      !samePhysicalIdentity(before, after) ||
      before.nlink !== after.nlink
    ) {
      throw new Error("platform_worker_release_asset_tree_invalid");
    }
  };
  visit(absoluteRoot);
  return entries;
}

function physicalDirectoryIdentitySeal(
  path: string,
): PhysicalDirectoryIdentitySeal {
  const absolutePath = resolve(path);
  const before = lstatSync(absolutePath, { bigint: true });
  if (
    before.isSymbolicLink() ||
    !before.isDirectory() ||
    realpathSync(absolutePath) !== absolutePath
  ) {
    throw new Error("platform_worker_release_asset_tree_invalid");
  }
  const identity = {
    path: ".",
    kind: "directory" as const,
    device: before.dev.toString(),
    inode: before.ino.toString(),
    mode: before.mode.toString(),
    links: before.nlink.toString(),
    size: before.size.toString(),
    modifiedNanoseconds: before.mtimeNs.toString(),
    changedNanoseconds: before.ctimeNs.toString(),
  };
  const after = lstatSync(absolutePath, { bigint: true });
  if (!samePhysicalIdentity(before, after) || before.nlink !== after.nlink) {
    throw new Error("platform_worker_release_asset_tree_invalid");
  }
  return identity;
}

function assertPhysicalDirectoryUnchanged(
  path: string,
  identity: PhysicalDirectoryIdentitySeal,
  errorCode: string,
): void {
  try {
    const before = physicalDirectoryIdentitySeal(path);
    const after = physicalDirectoryIdentitySeal(path);
    if (
      JSON.stringify(before) !== JSON.stringify(identity) ||
      JSON.stringify(after) !== JSON.stringify(identity)
    ) {
      throw new Error(errorCode);
    }
  } catch (error) {
    if (error instanceof Error && error.message === errorCode) throw error;
    throw new Error(errorCode, { cause: error });
  }
}

function declaredPathCustodyDirectories(
  custodyRoot: string,
  target: string,
): readonly string[] {
  if (
    !isAbsolute(custodyRoot) ||
    resolve(custodyRoot) !== custodyRoot ||
    !isAbsolute(target) ||
    resolve(target) !== target ||
    target === custodyRoot ||
    !insideDirectory(target, custodyRoot)
  ) {
    throw new Error("platform_worker_release_path_custody_invalid");
  }
  const directories = [target];
  let cursor = dirname(target);
  while (cursor !== custodyRoot) {
    if (cursor === dirname(cursor) || !insideDirectory(cursor, custodyRoot)) {
      throw new Error("platform_worker_release_path_custody_invalid");
    }
    directories.push(cursor);
    cursor = dirname(cursor);
  }
  directories.push(custodyRoot);
  directories.reverse();
  return directories;
}

function physicalDirectoryPathCustodySeal(
  custodyRoot: string,
  target: string,
): PhysicalDirectoryPathCustodySeal {
  return declaredPathCustodyDirectories(custodyRoot, target).map((path) => ({
    path,
    identity: privatePhysicalDirectoryIdentitySeal(path),
  }));
}

function privatePhysicalDirectoryIdentitySeal(
  path: string,
): PhysicalDirectoryIdentitySeal {
  try {
    const status = lstatSync(path);
    if (
      status.uid !== process.getuid?.() ||
      (status.mode & 0o077) !== 0
    ) {
      throw new Error("platform_worker_release_path_custody_invalid");
    }
    return physicalDirectoryIdentitySeal(path);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "platform_worker_release_path_custody_invalid"
    ) {
      throw error;
    }
    throw new Error("platform_worker_release_path_custody_invalid", {
      cause: error,
    });
  }
}

function assertDeclaredPathCustodyRoot(
  custodyRoot: string,
  target: string,
): void {
  assertOutsideGitWorktree(target);
  const existingDirectories = declaredPathCustodyDirectories(
    custodyRoot,
    target,
  ).slice(0, -1);
  for (const path of existingDirectories) {
    privatePhysicalDirectoryIdentitySeal(path);
  }
}

function assertPhysicalDirectoryPathUnchanged(
  custody: PhysicalDirectoryPathCustodySeal,
  errorCode: string,
): void {
  try {
    for (const entry of custody) {
      assertPhysicalDirectoryUnchanged(entry.path, entry.identity, errorCode);
    }
    for (const entry of [...custody].reverse()) {
      assertPhysicalDirectoryUnchanged(entry.path, entry.identity, errorCode);
    }
  } catch (error) {
    if (error instanceof Error && error.message === errorCode) throw error;
    throw new Error(errorCode, { cause: error });
  }
}

function assertPhysicalTreeUnchanged(
  root: string,
  content: DashboardAssetSeal,
  identity: PhysicalTreeIdentitySeal,
  errorCode: string,
): void {
  try {
    const identityBefore = physicalTreeIdentitySeal(root);
    const currentContent = dashboardAssetTreeSeal(root);
    const identityAfter = physicalTreeIdentitySeal(root);
    if (
      JSON.stringify(identityBefore) !== JSON.stringify(identity) ||
      JSON.stringify(currentContent) !== JSON.stringify(content) ||
      JSON.stringify(identityAfter) !== JSON.stringify(identity)
    ) {
      throw new Error(errorCode);
    }
  } catch (error) {
    if (error instanceof Error && error.message === errorCode) throw error;
    throw new Error(errorCode, { cause: error });
  }
}

function assertPhysicalFileUnchanged(
  path: string,
  content: PhysicalFileContentSeal,
  identity: PhysicalTreeIdentitySeal,
  errorCode: string,
): void {
  try {
    const identityBefore = physicalTreeIdentitySeal(path);
    const bytes = readStablePhysicalBytes(path, errorCode);
    const identityAfter = physicalTreeIdentitySeal(path);
    if (
      JSON.stringify(identityBefore) !== JSON.stringify(identity) ||
      bytes.byteLength !== content.size ||
      digest(bytes) !== content.sha256 ||
      JSON.stringify(identityAfter) !== JSON.stringify(identity)
    ) {
      throw new Error(errorCode);
    }
  } catch (error) {
    if (error instanceof Error && error.message === errorCode) throw error;
    throw new Error(errorCode, { cause: error });
  }
}

function makePhysicalTreeDirectoriesWritable(root: string): void {
  const visit = (directory: string): void => {
    chmodSync(directory, 0o700);
    for (const name of readdirSync(directory).sort(codePointCompare)) {
      const path = join(directory, name);
      const status = lstatSync(path);
      if (status.isDirectory() && !status.isSymbolicLink()) visit(path);
    }
  };
  visit(root);
}

export async function createPlatformDeployClosure(
  closurePath: string,
  configSource: string,
  originalConfigPath: string,
  dashboardAssets: DashboardAssetSeal,
  sourceCommit: string,
  runtime: Readonly<{
    pathCustodyRoot: string;
    repositoryRoot?: string;
    /** Test-only source for an independently sealed dashboard fixture. */
    fixtureDashboardAssetsRoot?: string;
    command?: PlatformReleaseCommand;
  }>,
): Promise<Readonly<{
  configPath: string;
  configSha256: string;
  uploadEntrypointPath: string;
  dryRun: DashboardAssetSeal;
  closure: DashboardAssetSeal;
}>> {
  const repositoryRoot = runtime.repositoryRoot ?? ROOT;
  const dashboardAssetsRoot =
    runtime.fixtureDashboardAssetsRoot ??
    resolve(repositoryRoot, "dashboard/dist");
  if (
    runtime.fixtureDashboardAssetsRoot !== undefined &&
    (runtime.repositoryRoot === undefined ||
      runtime.command === undefined ||
      !isAbsolute(dashboardAssetsRoot) ||
      resolve(dashboardAssetsRoot) !== dashboardAssetsRoot)
  ) {
    throw new Error("platform_worker_release_dashboard_source_invalid");
  }
  // The caller explicitly declares the physical trust anchor. Every existing
  // directory from that anchor through the closure parent is validated now;
  // the complete chain, including the closure, is sealed before Wrangler.
  assertDeclaredPathCustodyRoot(runtime.pathCustodyRoot, closurePath);
  mkdirSync(closurePath, { mode: 0o700 });
  const sourcePath = join(closurePath, "source");
  const dashboardPath = join(closurePath, "dashboard");
  const dryRunPath = join(closurePath, "dry-run");
  const configPath = join(closurePath, "wrangler.toml");
  mkdirSync(sourcePath, { mode: 0o700 });
  const archive = join(closurePath, "source.tar");
  await requiredCommand(
    [
      "git",
      "--no-replace-objects",
      "archive",
      "--format=tar",
      `--output=${archive}`,
      sourceCommit,
    ],
    undefined,
    repositoryRoot,
  );
  await requiredCommand(
    [
      "tar",
      "--extract",
      "--file",
      archive,
      "--directory",
      sourcePath,
      "--no-same-owner",
      "--no-same-permissions",
    ],
    undefined,
    repositoryRoot,
  );
  rmSync(archive);
  dashboardAssetTreeSeal(sourcePath);
  copyExactAssetTree(
    dashboardAssetsRoot,
    dashboardPath,
    dashboardAssets,
  );
  let sealedSource = platformSealedConfigProjection(
    configSource,
    originalConfigPath,
    configPath,
    join(sourcePath, "deploy/platform/entry-worker.ts"),
    dashboardPath,
  );
  writePrivate(configPath, new TextEncoder().encode(sealedSource));
  mkdirSync(dryRunPath, { mode: 0o700 });
  // A realized config deliberately has no source paths. Each closure owns this
  // projection so forward and restore cannot diverge based on caller plumbing,
  // and points it only at the archived source/copied dashboard already inside
  // the closure. The private transient bytes never become part of the retained
  // closure.
  const dependencies = await preparePlatformClosureDependencies(
    sourcePath,
    closurePath,
  );
  let dryRunConfig: PlatformDryRunConfig | undefined;
  let dashboardFrozen = false;
  let dashboardIdentity: PhysicalTreeIdentitySeal | undefined;
  // Seal every existing directory from the declared custody root through the
  // closure parent before Wrangler gets to observe the closure.  The closure
  // directory itself is intentionally excluded: pinning a runner image may
  // replace its already-created dry-run child, which legitimately updates the
  // closure directory mtime.  Descendant content is independently sealed
  // below, while this ancestor seal still detects a closure/parent swap.
  let closureAncestorIdentity: PhysicalDirectoryPathCustodySeal | undefined;
  const assertClosureCustody = (): void => {
    if (closureAncestorIdentity === undefined) return;
    assertPhysicalDirectoryPathUnchanged(
      closureAncestorIdentity,
      "platform_worker_release_closure_custody_drift",
    );
  };
  let dryRun: DashboardAssetSeal;
  let retainDryRun = false;
  try {
    try {
      dashboardFrozen = true;
      freezePhysicalTree(dashboardPath);
      dashboardIdentity = physicalTreeIdentitySeal(dashboardPath);
      const command = runtime.command ?? requiredCommand;
      const runDryRun = async (
        source: string,
      ): Promise<DashboardAssetSeal> => {
        dryRunConfig = createPlatformDryRunConfigForPaths(
          source,
          originalConfigPath,
          join(sourcePath, "deploy/platform/entry-worker.ts"),
          dashboardPath,
        );
        const guardedCommand: PlatformReleaseCommand = async (
          argv,
          stdin,
          cwd,
          environment,
        ) => {
          assertClosureCustody();
          dryRunConfig!.assertUnchanged();
          try {
            return await command(argv, stdin, cwd, environment);
          } finally {
            try {
              dryRunConfig!.assertUnchanged();
            } finally {
              assertClosureCustody();
            }
          }
        };
        try {
          return await buildDryRunSeal(
            dryRunConfig.path,
            dryRunPath,
            true,
            guardedCommand,
            repositoryRoot,
          );
        } finally {
          dryRunConfig.dispose();
          dryRunConfig = undefined;
        }
      };

      // Seal the path-resolving ancestors before the first Wrangler call. The
      // closure itself is not included because the authority pinning pass may
      // replace its existing dry-run child between the two calls.
      closureAncestorIdentity = declaredPathCustodyDirectories(
        runtime.pathCustodyRoot,
        closurePath,
      )
        .slice(0, -1)
        .map((path) => ({
          path,
          identity: privatePhysicalDirectoryIdentitySeal(path),
        }));
      assertClosureCustody();

      // First seal the exact entry bytes without any runtime authority vars.
      // The release pins are derived from these bytes, then the projected
      // config is rebuilt with the pins before the retained closure is sealed.
      dryRun = await runDryRun(configSource);
      const entryCandidates = dryRun.entries.filter(
        (entry) => !entry.path.includes("/") && entry.path.endsWith(".js"),
      );
      if (entryCandidates.length !== 1) {
        throw new Error("platform_worker_release_dry_run_entrypoint_invalid");
      }
      const initialEntrypointPath = join(
        dryRunPath,
        entryCandidates[0]!.path,
      );
      const runnerImage = runnerImageForExecutionEvidence(configSource);
      if (runnerImage !== undefined) {
        const pins = platformExecutionEvidenceReleasePins(
          readStablePhysicalBytes(
            initialEntrypointPath,
            "platform_worker_release_execution_evidence_authority_invalid",
          ),
          runnerImage,
        );
        const configWithPins = injectPlatformExecutionEvidencePins(
          configSource,
          pins,
        );
        sealedSource = platformSealedConfigProjection(
          configWithPins,
          originalConfigPath,
          configPath,
          join(sourcePath, "deploy/platform/entry-worker.ts"),
          dashboardPath,
        );
        rewritePrivate(configPath, new TextEncoder().encode(sealedSource));
        rmSync(dryRunPath, { recursive: true, force: true });
        mkdirSync(dryRunPath, { mode: 0o700 });
        dryRun = await runDryRun(configWithPins);
        const finalEntryCandidates = dryRun.entries.filter(
          (entry) => !entry.path.includes("/") && entry.path.endsWith(".js"),
        );
        if (finalEntryCandidates.length !== 1) {
          throw new Error(
            "platform_worker_release_dry_run_entrypoint_invalid",
          );
        }
        const finalEntrypointBytes = readStablePhysicalBytes(
          join(dryRunPath, finalEntryCandidates[0]!.path),
          "platform_worker_release_execution_evidence_authority_invalid",
        );
        if (digest(finalEntrypointBytes) !== pins.controllerArtifactDigest) {
          throw new Error(
            "platform_worker_release_execution_evidence_authority_drift",
          );
        }
      }

      // The source and dashboard seals cover every descendant Wrangler reads;
      // the ancestor seal catches path substitution while allowing the
      // pinning pass to rebuild the existing dry-run child.
      assertClosureCustody();
      dependencies.assertUnchanged();
      assertPhysicalTreeUnchanged(
        dashboardPath,
        dashboardAssets,
        dashboardIdentity,
        "platform_worker_release_dashboard_drift",
      );
      assertClosureCustody();
    } finally {
      try {
        dryRunConfig?.dispose();
      } finally {
        try {
          assertClosureCustody();
        } finally {
          try {
            dependencies.dispose();
          } finally {
            try {
              assertClosureCustody();
            } finally {
              try {
                if (dashboardFrozen) {
                  makePhysicalTreeDirectoriesWritable(dashboardPath);
                }
              } finally {
                assertClosureCustody();
              }
            }
          }
        }
      }
    }
    retainDryRun = true;
  } finally {
    if (!retainDryRun) {
      rmSync(dryRunPath, { recursive: true, force: true });
    }
  }
  const entryCandidates = dryRun.entries.filter(
    (entry) => !entry.path.includes("/") && entry.path.endsWith(".js"),
  );
  if (entryCandidates.length !== 1) {
    throw new Error("platform_worker_release_dry_run_entrypoint_invalid");
  }
  const uploadEntrypointPath = join(
    dryRunPath,
    entryCandidates[0]!.path,
  );
  writePrivate(
    join(closurePath, "dependencies.json"),
    dependencies.evidence,
  );
  return {
    configPath,
    configSha256: digest(new TextEncoder().encode(sealedSource)),
    uploadEntrypointPath,
    dryRun,
    closure: dashboardAssetTreeSeal(closurePath),
  };
}

function copyExactAssetTree(
  sourceRoot: string,
  destinationRoot: string,
  expected: DashboardAssetSeal,
): void {
  mkdirSync(destinationRoot, { mode: 0o700 });
  for (const entry of expected.entries) {
    const source = resolve(sourceRoot, entry.path);
    const destination = resolve(destinationRoot, entry.path);
    if (
      !insideDirectory(source, sourceRoot) ||
      !insideDirectory(destination, destinationRoot)
    ) {
      throw new Error("platform_worker_release_asset_tree_invalid");
    }
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    const bytes = readStablePhysicalAsset(source, {});
    if (bytes.byteLength !== entry.size || digest(bytes) !== entry.sha256) {
      throw new Error("platform_worker_release_dashboard_drift");
    }
    writeFileSync(destination, bytes, { flag: "wx", mode: 0o400 });
    chmodSync(destination, 0o400);
  }
  if (
    JSON.stringify(dashboardAssetTreeSeal(destinationRoot)) !==
    JSON.stringify(expected)
  ) {
    throw new Error("platform_worker_release_dashboard_drift");
  }
}

export function createPlatformUploadCustody(
  closurePath: string,
  expected: DashboardAssetSeal,
  uploadEntrypointPath: string,
  parentPath: string,
): Readonly<{
  closurePath: string;
  configPath: string;
  uploadEntrypointPath: string;
  assertUnchanged: () => void;
  dispose: () => void;
}> {
  const sourceRoot = resolve(closurePath);
  const sourceEntrypoint = resolve(uploadEntrypointPath);
  const entryRelative = relative(sourceRoot, sourceEntrypoint).replaceAll(
    "\\",
    "/",
  );
  if (
    entryRelative === "" ||
    entryRelative.startsWith("../") ||
    isAbsolute(entryRelative) ||
    !expected.entries.some((entry) => entry.path === entryRelative) ||
    !expected.entries.some((entry) => entry.path === "wrangler.toml")
  ) {
    throw new Error("platform_worker_release_upload_custody_invalid");
  }
  const parent = resolve(parentPath);
  assertOutsideGitWorktree(join(parent, "upload-custody"));
  const parentInfo = lstatSync(parent);
  if (
    !parentInfo.isDirectory() ||
    parentInfo.isSymbolicLink() ||
    parentInfo.uid !== process.getuid?.() ||
    (parentInfo.mode & 0o077) !== 0 ||
    realpathSync(parent) !== parent
  ) {
    throw new Error("platform_worker_release_upload_custody_invalid");
  }
  const workspace = mkdtempSync(join(parent, ".takosumi-platform-upload-"));
  chmodSync(workspace, 0o700);
  const destinationRoot = join(workspace, "closure");
  try {
    copyExactAssetTree(sourceRoot, destinationRoot, expected);
    if (
      JSON.stringify(dashboardAssetTreeSeal(destinationRoot)) !==
      JSON.stringify(expected)
    ) {
      throw new Error("platform_worker_release_upload_custody_invalid");
    }
    const identity = physicalTreeIdentitySeal(destinationRoot);
    const pathCustody = physicalDirectoryPathCustodySeal(
      parent,
      destinationRoot,
    );
    let disposed = false;
    return {
      closurePath: destinationRoot,
      configPath: join(destinationRoot, "wrangler.toml"),
      uploadEntrypointPath: join(destinationRoot, entryRelative),
      assertUnchanged: () => {
        if (disposed) {
          throw new Error("platform_worker_release_upload_custody_drift");
        }
        assertPlatformUploadCustody({
          closurePath: destinationRoot,
          expected,
          identity,
          pathCustody,
        });
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        rmSync(workspace, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(workspace, { recursive: true, force: true });
    throw error;
  }
}

function assertPlatformUploadCustody(
  custody: Readonly<{
    closurePath: string;
    expected: DashboardAssetSeal;
    identity: PhysicalTreeIdentitySeal;
    pathCustody: PhysicalDirectoryPathCustodySeal;
  }>,
): void {
  const errorCode = "platform_worker_release_upload_custody_drift";
  try {
    assertPhysicalDirectoryPathUnchanged(custody.pathCustody, errorCode);
    assertPhysicalTreeUnchanged(
      custody.closurePath,
      custody.expected,
      custody.identity,
      errorCode,
    );
    assertPhysicalDirectoryPathUnchanged(custody.pathCustody, errorCode);
  } catch (error) {
    if (error instanceof Error && error.message === errorCode) throw error;
    throw new Error(errorCode, { cause: error });
  }
}

async function requiredPlatformUploadMutation(
  custody: Readonly<{ assertUnchanged: () => void }>,
  argv: readonly string[],
  command: PlatformReleaseCommand = requiredCommand,
): Promise<CommandResult> {
  return withPlatformUploadCustody(custody, () => command(argv));
}

async function requiredPlatformForwardUploadMutation(
  custody: Readonly<{
    configPath: string;
    assertUnchanged: () => void;
  }>,
  argv: readonly string[],
  plan: Pick<PlatformReleasePlan, "environment" | "predecessorContainer" | "predecessorVersionId">,
  command: PlatformReleaseCommand = requiredCommand,
): Promise<CommandResult> {
  // Finish the recursive local closure check before the final authoritative
  // Container read. Reusing the generic upload wrapper here would put that
  // filesystem work between the provider readback and the deploy command.
  custody.assertUnchanged();
  try {
    return await withPlatformForwardContainerPreflight(
      plan.predecessorContainer,
      () => readPlatformContainer(custody.configPath, plan.environment, command),
      () => command(argv),
      async () => {
        await Bun.sleep(5_000);
        const serving = await readServingVersion(custody.configPath, command);
        if (serving !== plan.predecessorVersionId) {
          throw new Error("platform_worker_release_predecessor_drift");
        }
        custody.assertUnchanged();
      },
    );
  } finally {
    // Preserve the post-attempt custody proof for both acknowledged and
    // ambiguous command outcomes.
    custody.assertUnchanged();
  }
}

export async function withPlatformUploadCustody<T>(
  custody: Readonly<{ assertUnchanged: () => void }>,
  mutation: () => Promise<T>,
): Promise<T> {
  custody.assertUnchanged();
  try {
    return await mutation();
  } finally {
    custody.assertUnchanged();
  }
}

export async function buildDryRunSeal(
  configPath: string,
  retainedOutput?: string,
  outputAlreadyExists = false,
  command: PlatformReleaseCommand = requiredCommand,
  buildRoot = ROOT,
): Promise<DashboardAssetSeal> {
  const output =
    retainedOutput ??
    createGlobalTransientDirectory("takosumi-platform-dry-run-");
  if (retainedOutput) assertOutsideGitWorktree(output);
  if (retainedOutput && !outputAlreadyExists) {
    mkdirSync(output, { mode: 0o700 });
  }
  try {
    const result = await command(
      [
        WRANGLER,
        "deploy",
        "--dry-run",
        "--outdir",
        output,
        "--containers-rollout",
        "immediate",
        "--strict",
        "--config",
        configPath,
      ],
      undefined,
      buildRoot,
    );
    if (result.exitCode !== 0) {
      throw new Error("platform_worker_release_dry_run_failed");
    }
    return dashboardAssetTreeSeal(output);
  } finally {
    if (!retainedOutput) rmSync(output, { recursive: true, force: true });
  }
}

function createGlobalTransientDirectory(prefix: string): string {
  const directory = mkdtempSync(join(resolve(tmpdir()), prefix));
  try {
    chmodSync(directory, 0o700);
    if (
      insideRoot(directory) ||
      realpathSync(directory) !== directory
    ) {
      throw new Error("platform_worker_release_output_must_be_globally_external");
    }
    assertOutsideGitWorktree(directory);
    return directory;
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

async function assertPlanClosure(plan: PlatformReleasePlan): Promise<void> {
  assertReadableConfig(plan.configPath);
  assertPrivateFile(plan.sealedConfigPath);
  const config = readStablePhysicalBytes(
    plan.configPath,
    "platform_worker_release_config_invalid",
  );
  const configSource = new TextDecoder("utf-8", { fatal: true }).decode(config);
  assertConfigTargetsSource(configSource, plan.environment);
  assertPlatformRunnerImageProof(configSource, plan.runnerImageProof);
  if (digest(config) !== plan.configSha256) {
    throw new Error("platform_worker_release_config_drift");
  }
  const sealedConfig = readStablePhysicalBytes(
    plan.sealedConfigPath,
    "platform_worker_release_sealed_config_invalid",
  );
  const sealedConfigSource = new TextDecoder("utf-8", { fatal: true }).decode(
    sealedConfig,
  );
  const expectedSealedSource = expectedPlatformSealedConfigSource({
    source: configSource,
    originalConfigPath: plan.configPath,
    sealedConfigPath: plan.sealedConfigPath,
    sealedEntrypointPath: join(
      plan.closurePath,
      "source/deploy/platform/entry-worker.ts",
    ),
    sealedAssetsPath: join(plan.closurePath, "dashboard"),
    uploadEntrypointPath: plan.uploadEntrypointPath,
    hasExecutionEvidencePins: executionEvidencePinsPresent(sealedConfigSource),
  });
  if (
    digest(sealedConfig) !== plan.sealedConfigSha256 ||
    sealedConfigSource !== expectedSealedSource ||
    JSON.stringify(dashboardAssetTreeSeal(plan.closurePath)) !==
      JSON.stringify(plan.closure)
  ) {
    throw new Error("platform_worker_release_sealed_closure_drift");
  }
  const restoreConfig = readStablePhysicalBytes(
    plan.restoreSealedConfigPath,
    "platform_worker_release_restore_closure_invalid",
  );
  const restoreConfigSource = new TextDecoder("utf-8", {
    fatal: true,
  }).decode(restoreConfig);
  const expectedRestoreSource = expectedPlatformSealedConfigSource({
    source: platformRestoreConfigProjection(
      configSource,
      plan.predecessorContainer.image,
    ),
    originalConfigPath: plan.configPath,
    sealedConfigPath: plan.restoreSealedConfigPath,
    sealedEntrypointPath: join(
      plan.restoreClosurePath,
      "source/deploy/platform/entry-worker.ts",
    ),
    sealedAssetsPath: join(plan.restoreClosurePath, "dashboard"),
    uploadEntrypointPath: plan.restoreUploadEntrypointPath,
    hasExecutionEvidencePins: executionEvidencePinsPresent(restoreConfigSource),
  });
  if (
    digest(restoreConfig) !== plan.restoreSealedConfigSha256 ||
    restoreConfigSource !== expectedRestoreSource ||
    JSON.stringify(dashboardAssetTreeSeal(plan.restoreClosurePath)) !==
      JSON.stringify(plan.restoreClosure)
  ) {
    throw new Error("platform_worker_release_restore_closure_drift");
  }
  await assertSecretNamesUnchanged(
    plan.sealedConfigPath,
    plan.secretNamesSha256,
  );
  if (
    JSON.stringify(dashboardAssetTreeSeal(resolve(ROOT, "dashboard/dist"))) !==
    JSON.stringify(plan.dashboardAssets)
  ) {
    throw new Error("platform_worker_release_dashboard_drift");
  }
}

export type PlatformActionSource = Readonly<{
  repository: string;
  commit: string;
  authoritySha256: string;
}>;

export type PlatformActionSourceRuntime = Readonly<{
  checkoutIdentity: () => Readonly<{ repository: string; commit: string }>;
  isAncestor: (ancestor: string, descendant: string) => boolean;
}>;

const platformActionSourceRuntime: PlatformActionSourceRuntime = {
  checkoutIdentity: () => ({
    repository: git(["remote", "get-url", "origin"]).trim(),
    commit: git(["--no-replace-objects", "rev-parse", "HEAD"]).trim(),
  }),
  isAncestor,
};

export function assertPlatformActionSource(
  plan: PlatformReleasePlan,
  action: "execute" | "recover" | "restore",
  runtime: PlatformActionSourceRuntime = platformActionSourceRuntime,
  expectedSource?: PlatformActionSource,
): PlatformActionSource {
  const pin = readPlatformReleaseSourcePin(plan.configPath);
  const checkout = runtime.checkoutIdentity();
  if (
    pin.repository !== plan.sourceRepository ||
    pin.commit !== plan.sourceCommit ||
    platformReleaseSourceAuthorityDigest(pin) !== plan.sourceAuthoritySha256 ||
    !sameGitRemote(checkout.repository, plan.sourceRepository) ||
    !/^[0-9a-f]{40}$/u.test(checkout.commit) ||
    (action === "execute"
      ? checkout.commit !== plan.sourceCommit
      : !runtime.isAncestor(plan.sourceCommit, checkout.commit))
  ) {
    throw new Error("platform_worker_release_source_drift");
  }
  const source = {
    ...checkout,
    authoritySha256: platformReleaseSourceAuthorityDigest({
      kind: "takosumi.platform-release-source@v1",
      ...checkout,
    }),
  };
  if (expectedSource && source.authoritySha256 !== expectedSource.authoritySha256) {
    throw new Error("platform_worker_release_source_drift");
  }
  return source;
}

export async function completeRelease(
  options: Extract<Options, { action: "execute" | "recover" }>,
  plan: PlatformReleasePlan,
  allowMutation: boolean,
  recoverySourceCommit?: string,
  command: PlatformReleaseCommand = requiredCommand,
  uploadCustodyFactory: typeof createPlatformUploadCustody =
    createPlatformUploadCustody,
  publicReadback: typeof verifyPublicReadback = verifyPublicReadback,
  sourceRuntime: PlatformActionSourceRuntime = platformActionSourceRuntime,
): Promise<void> {
  // Exported composition callers receive the same activation boundary as CLI execute.
  // Local-only v2 metering qualification can never become a generic v1 plan proof.
  const proof: unknown = plan.runnerImageProof;
  if (!record(proof) || typeof proof.image !== "string" || !isRunnerImageRuntimeInputPlanProof(proof, proof.image)) {
    throw new Error("platform_worker_release_runner_image_proof_invalid");
  }
  let fence = readPlatformMutationFence(options.plan, plan.confirmation);
  let mutationOutcome: "not-started" | "unknown" | "accepted" =
    fence?.outcome ?? "not-started";
  let lostAcknowledgement = false;
  let custody: ReturnType<typeof createPlatformUploadCustody> | null = null;
  const takeUploadCustody = () =>
    uploadCustodyFactory(
      plan.closurePath,
      plan.closure,
      plan.uploadEntrypointPath,
      dirname(plan.checkpointPath),
    );
  try {
    const source = assertPlatformActionSource(plan, options.action, sourceRuntime);
    if (recoverySourceCommit && recoverySourceCommit !== source.commit) {
      throw new Error("platform_worker_release_source_drift");
    }
    const assertSource = () =>
      assertPlatformActionSource(plan, options.action, sourceRuntime, source);
    custody = takeUploadCustody();
    if (fence === null) {
      if (!allowMutation) {
        throw new Error("platform_worker_release_recovery_not_started");
      }
      if (
        (await readServingVersion(custody.configPath, command)) !==
        plan.predecessorVersionId
      ) {
        throw new Error("platform_worker_release_predecessor_drift");
      }
      custody.assertUnchanged();
      // The first durable fence creates a sibling in the declared custody root
      // and therefore legitimately changes that root's ctime. Dispose the
      // preflight copy and take a new complete path/tree seal after the fence,
      // before the provider can observe any upload path.
      custody.dispose();
      custody = null;
      appendPlatformMutationFence(
        options.plan,
        plan.confirmation,
        { outcome: "unknown", versionId: null },
      );
      mutationOutcome = "unknown";
      custody = takeUploadCustody();
      const deployed = await requiredPlatformForwardUploadMutation(
        custody,
        platformWorkerDeployArguments(
          custody.configPath,
          plan.releaseTag,
          platformReleaseMessage(plan),
          custody.uploadEntrypointPath,
        ),
        plan,
        async (argv) => {
          assertSource();
          return command(argv);
        },
      );
      const deployedVersionId = parseDeployedVersion(
        `${deployed.stdout}\n${deployed.stderr}`,
      );
      appendPlatformMutationFence(
        options.plan,
        plan.confirmation,
        { outcome: "accepted", versionId: deployedVersionId },
      );
      fence = { outcome: "accepted", versionId: deployedVersionId };
      mutationOutcome = "accepted";
    }

    let deployedVersionId: string;
    if (fence.outcome === "unknown") {
      const versions = await command([
        WRANGLER,
        "versions",
        "list",
        "--config",
        custody.configPath,
        "--json",
      ]);
      deployedVersionId = selectRecoveredVersion(
        versions.stdout,
        plan.createdAt,
        plan.releaseTag,
      );
      appendPlatformMutationFence(
        options.plan,
        plan.confirmation,
        { outcome: "accepted", versionId: deployedVersionId },
      );
      mutationOutcome = "accepted";
      lostAcknowledgement = true;
    } else {
      deployedVersionId = fence.versionId!;
    }

    await waitForExactServingVersion(
      custody.configPath,
      deployedVersionId,
      plan.predecessorVersionId,
      command,
    );
    await verifyPublishedVersion(
      custody.configPath,
      deployedVersionId,
      plan.releaseTag,
      platformReleaseMessage(plan),
      command,
    );
    const runnerImage = configuredRunnerImage(custody.configPath);
    const runnerImageChanged = runnerImage !== plan.predecessorContainer.image;
    const expectHostedDiscovery = configExpectsHostedExtensions(
      readFileSync(custody.configPath, "utf8"),
    );
    const runPublicReadback = () =>
      publicReadback === verifyPublicReadback
        ? verifyPublicReadback(
            plan.environment,
            deployedVersionId,
            fetch,
            process.env,
            { expectHostedDiscovery },
          )
        : publicReadback(plan.environment, deployedVersionId);
    if (!runnerImageChanged) {
      await runPublicReadback();
    }
    const deployedContainer = await waitForPlatformContainer(
      custody.configPath,
      plan.environment,
      runnerImage,
      command,
      plan.predecessorContainer,
    );
    if (runnerImageChanged) {
      // The Runner image may take longer to converge than Worker traffic.
      // Confirm the selected Version is still serving before recording ready.
      if (await readServingVersion(custody.configPath, command) !== deployedVersionId) {
        throw new Error("platform_worker_release_concurrent_version");
      }
      await runPublicReadback();
    }
    custody.assertUnchanged();
    assertSource();
    const evidence = createPlatformReadyEvidence({
      plan,
      completedAt: new Date().toISOString(),
      deployedVersionId,
      deployedContainer,
      reviewer: options.reviewer,
      lostAcknowledgement,
      ...(options.action === "recover" ? { recoverySource: source } : {}),
    });
    writePrivate(
      options.evidence,
      new TextEncoder().encode(`${JSON.stringify(evidence, null, 2)}\n`),
    );
    process.stdout.write(
      `${JSON.stringify({ kind: evidence.kind, status: evidence.status, deployedVersionId, lostAcknowledgement, evidence: options.evidence })}\n`,
    );
  } catch (error) {
    try {
      const observedFence = readPlatformMutationFence(
        options.plan,
        plan.confirmation,
      );
      mutationOutcome = observedFence?.outcome ?? mutationOutcome;
    } catch {
      // A torn checkpoint can only prove ambiguity after the durable
      // pre-command boundary, never that the target was untouched.
      mutationOutcome = "unknown";
    }
    const evidence = {
      kind: "takosumi.platform-worker-release-evidence@v3",
      status: "incomplete",
      completedAt: new Date().toISOString(),
      environment: plan.environment,
      sourceRepository: plan.sourceRepository,
      sourceCommit: plan.sourceCommit,
      sourceAuthoritySha256: plan.sourceAuthoritySha256,
      configPath: plan.configPath,
      configSha256: plan.configSha256,
      sealedConfigSha256: plan.sealedConfigSha256,
      closureSha256: plan.closure.digest,
      dashboardAssetsSha256: plan.dashboardAssets.digest,
      dryRunSha256: plan.dryRun.digest,
      secretNamesSha256: plan.secretNamesSha256,
      predecessorVersionId: plan.predecessorVersionId,
      releaseTag: plan.releaseTag,
      planConfirmation: plan.confirmation,
      reviewer: options.reviewer,
      mutationOutcome,
      failureBoundary:
        mutationOutcome === "not-started"
          ? "pre-mutation"
          : mutationOutcome === "unknown"
            ? "post-mutation-unknown"
            : "post-mutation-readback",
      diagnostic: platformFailureDiagnostic(error),
      failureCode: "platform_worker_release_incomplete",
    } as const;
    writePrivate(
      options.evidence,
      new TextEncoder().encode(`${JSON.stringify(evidence, null, 2)}\n`),
    );
    throw new Error("platform_worker_release_incomplete", { cause: error });
  } finally {
    custody?.dispose();
  }
}

function assertPlatformRestorePathGraph(
  options: Extract<Options, { action: "restore" }>,
  plan: PlatformReleasePlan,
): void {
  const lock = platformRestoreLockIdentity(options.plan, plan.confirmation);
  const requested = [
    { label: "plan", path: options.plan },
    { label: "evidence", path: options.evidence },
    { label: "config", path: plan.configPath },
    { label: "closure", path: plan.closurePath },
    { label: "sealed-config", path: plan.sealedConfigPath },
    { label: "upload-entrypoint", path: plan.uploadEntrypointPath },
    { label: "checkpoint", path: plan.checkpointPath },
    {
      label: "restore-checkpoint",
      path: `${plan.checkpointPath}.restore`,
    },
    { label: "restore-closure", path: plan.restoreClosurePath },
    { label: "restore-sealed-config", path: plan.restoreSealedConfigPath },
    {
      label: "restore-upload-entrypoint",
      path: plan.restoreUploadEntrypointPath,
    },
    { label: "restore-lock", path: lock.lockPath },
  ].map((entry) => {
    if (!isAbsolute(entry.path)) {
      throw new Error("platform_worker_release_path_invalid");
    }
    const absolute = resolve(entry.path);
    return {
      ...entry,
      absolute,
      canonical: canonicalFuturePath(absolute),
      status: optionalBigIntLstat(absolute),
    };
  });
  for (let leftIndex = 0; leftIndex < requested.length; leftIndex += 1) {
    const left = requested[leftIndex]!;
    for (
      let rightIndex = leftIndex + 1;
      rightIndex < requested.length;
      rightIndex += 1
    ) {
      const right = requested[rightIndex]!;
      if (
        left.canonical === right.canonical ||
        (left.status !== null &&
          right.status !== null &&
          left.status.dev === right.status.dev &&
          left.status.ino === right.status.ino)
      ) {
        throw new Error("platform_worker_restore_path_alias");
      }
    }
  }
  const canonicalLockDirectory = canonicalFuturePath(lock.directory);
  const pendingPrefix = `${basename(lock.lockPath)}.pending-`;
  if (
    requested.some(
      (entry) =>
        entry.label !== "restore-lock" &&
        dirname(entry.canonical) === canonicalLockDirectory &&
        basename(entry.canonical).startsWith(pendingPrefix),
    )
  ) {
    throw new Error("platform_worker_restore_path_alias");
  }
}

function canonicalFuturePath(path: string): string {
  let cursor = resolve(path);
  const missing: string[] = [];
  for (;;) {
    try {
      return resolve(realpathSync(cursor), ...missing);
    } catch (error) {
      if (!fileSystemError(error, "ENOENT")) throw error;
      const parent = dirname(cursor);
      if (parent === cursor) throw error;
      missing.unshift(basename(cursor));
      cursor = parent;
    }
  }
}

async function completeRestore(
  options: Extract<Options, { action: "restore" }>,
  plan: PlatformReleasePlan,
  restoreSourceCommit: string,
): Promise<void> {
  const source = assertPlatformActionSource(plan, "restore");
  if (restoreSourceCommit !== source.commit) {
    throw new Error("platform_worker_release_source_drift");
  }
  const sourceBoundCommand: PlatformReleaseCommand = async (argv) => {
    assertPlatformActionSource(plan, "restore", platformActionSourceRuntime, source);
    return requiredCommand(argv);
  };
  const forward = readPlatformMutationFence(options.plan, plan.confirmation);
  if (forward?.outcome !== "accepted" || !forward.versionId) {
    throw new Error("platform_worker_restore_forward_release_incomplete");
  }
  let custody: ReturnType<typeof createPlatformUploadCustody> | null = null;
  const takeUploadCustody = () =>
    createPlatformUploadCustody(
      plan.restoreClosurePath,
      plan.restoreClosure,
      plan.restoreUploadEntrypointPath,
      dirname(plan.checkpointPath),
    );
  try {
    custody = takeUploadCustody();
    const restoreTag = platformRestoreTag(plan);
    const restoreMessage = platformRestoreMessage(plan);
    let fence = readPlatformRestoreFence(options.plan, plan.confirmation);
    let restoreVersionId: string;
    if (fence.container === undefined) {
      const serving = await readServingVersion(custody.configPath);
      if (serving !== forward.versionId) {
        throw new Error("platform_worker_restore_concurrent_version");
      }
      const currentContainer = await readPlatformContainer(
        custody.configPath,
        plan.environment,
      );
      assertPlatformRestoreCandidate(
        currentContainer,
        plan.predecessorContainer,
        configuredRunnerImage(plan.sealedConfigPath),
      );
      custody.assertUnchanged();
      // Creating the staged restore fence changes the custody root's directory
      // identity. Re-copy and re-seal after that durable write so the provider
      // mutation is guarded by one stable root-to-file path graph.
      custody.dispose();
      custody = null;
      appendPlatformRestoreFence(
        options.plan,
        plan.confirmation,
        "container",
        { outcome: "unknown", versionId: null },
      );
      custody = takeUploadCustody();
      const restored = await requiredPlatformUploadMutation(
        custody,
        platformWorkerDeployArguments(
          custody.configPath,
          restoreTag,
          restoreMessage,
          custody.uploadEntrypointPath,
        ),
        sourceBoundCommand,
      );
      restoreVersionId = parseDeployedVersion(
        `${restored.stdout}\n${restored.stderr}`,
      );
      appendPlatformRestoreFence(
        options.plan,
        plan.confirmation,
        "container",
        { outcome: "accepted", versionId: restoreVersionId },
      );
      fence = readPlatformRestoreFence(options.plan, plan.confirmation);
    } else if (fence.container.outcome === "unknown") {
      const versions = await requiredCommand([
        WRANGLER,
        "versions",
        "list",
        "--config",
        custody.configPath,
        "--json",
      ]);
      restoreVersionId = selectRecoveredVersion(
        versions.stdout,
        plan.createdAt,
        restoreTag,
      );
      appendPlatformRestoreFence(
        options.plan,
        plan.confirmation,
        "container",
        { outcome: "accepted", versionId: restoreVersionId },
      );
      fence = readPlatformRestoreFence(options.plan, plan.confirmation);
    } else {
      restoreVersionId = fence.container.versionId!;
    }

    await waitForServingTransition(
      custody.configPath,
      restoreVersionId,
      [forward.versionId, plan.predecessorVersionId],
    );
    await verifyPublishedVersion(
      custody.configPath,
      restoreVersionId,
      restoreTag,
      restoreMessage,
    );
    const restoredContainer = await waitForPlatformContainer(
      custody.configPath,
      plan.environment,
      plan.predecessorContainer.image,
    );
    assertPlatformRestoreCandidate(
      restoredContainer,
      plan.predecessorContainer,
      configuredRunnerImage(plan.sealedConfigPath),
    );
    assertPlatformContainerComplete(
      restoredContainer,
      plan.predecessorContainer.image,
    );

    if (fence.worker === undefined) {
      appendPlatformRestoreFence(
        options.plan,
        plan.confirmation,
        "worker",
        { outcome: "unknown", versionId: null },
      );
      await requiredPlatformUploadMutation(
        custody,
        platformWorkerRestoreVersionArguments(
          custody.configPath,
          plan.predecessorVersionId,
          restoreMessage,
        ),
        sourceBoundCommand,
      );
      appendPlatformRestoreFence(
        options.plan,
        plan.confirmation,
        "worker",
        { outcome: "accepted", versionId: plan.predecessorVersionId },
      );
    } else if (fence.worker.outcome === "unknown") {
      const serving = await readServingVersion(custody.configPath);
      if (serving !== plan.predecessorVersionId) {
        if (serving !== restoreVersionId) {
          throw new Error("platform_worker_restore_concurrent_version");
        }
        // This is an explicit reviewed recovery after authoritative readback
        // proved the exact predecessor is not serving. Re-issuing the exact
        // one-Version routing intent is idempotent; no upload is repeated.
        await requiredPlatformUploadMutation(
          custody,
          platformWorkerRestoreVersionArguments(
            custody.configPath,
            plan.predecessorVersionId,
            restoreMessage,
          ),
          sourceBoundCommand,
        );
      }
      appendPlatformRestoreFence(
        options.plan,
        plan.confirmation,
        "worker",
        { outcome: "accepted", versionId: plan.predecessorVersionId },
      );
    } else if (fence.worker.versionId !== plan.predecessorVersionId) {
      throw new Error("platform_worker_restore_checkpoint_invalid");
    }

    await waitForServingTransition(
      custody.configPath,
      plan.predecessorVersionId,
      [restoreVersionId],
    );
    await verifyPublicReadback(
      plan.environment,
      plan.predecessorVersionId,
      fetch,
      process.env,
      { expectHostedDiscovery: "either" },
    );
    const finalContainer = await waitForPlatformContainer(
      custody.configPath,
      plan.environment,
      plan.predecessorContainer.image,
    );
    assertPlatformRestoreCandidate(
      finalContainer,
      plan.predecessorContainer,
      configuredRunnerImage(plan.sealedConfigPath),
    );
    assertPlatformContainerComplete(
      finalContainer,
      plan.predecessorContainer.image,
    );
    custody.assertUnchanged();
    assertPlatformActionSource(plan, "restore", platformActionSourceRuntime, source);
    const evidence = {
      kind: "takosumi.platform-worker-restore-evidence@v1",
      status: "restored",
      completedAt: new Date().toISOString(),
      environment: plan.environment,
      sourceRepository: plan.sourceRepository,
      sourceCommit: plan.sourceCommit,
      sourceAuthoritySha256: plan.sourceAuthoritySha256,
      restoreSourceRepository: source.repository,
      restoreSourceCommit: source.commit,
      restoreSourceAuthoritySha256: source.authoritySha256,
      planConfirmation: plan.confirmation,
      reviewer: options.reviewer,
      deployedVersionId: forward.versionId,
      restoreVersionId,
      predecessorVersionId: plan.predecessorVersionId,
      predecessorContainer: plan.predecessorContainer,
      restoredContainer,
      finalContainer,
    } as const;
    writePrivate(
      options.evidence,
      new TextEncoder().encode(`${JSON.stringify(evidence, null, 2)}\n`),
    );
    process.stdout.write(
      `${JSON.stringify({ kind: evidence.kind, status: evidence.status, predecessorVersionId: evidence.predecessorVersionId, evidence: options.evidence })}\n`,
    );
  } finally {
    custody?.dispose();
  }
}

async function waitForServingTransition(
  configPath: string,
  expectedVersionId: string,
  allowedPriorVersionIds: readonly string[],
): Promise<void> {
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    const serving = await readServingVersion(configPath);
    if (serving === expectedVersionId) return;
    if (!allowedPriorVersionIds.includes(serving)) {
      throw new Error("platform_worker_restore_concurrent_version");
    }
    if (attempt < 8) await Bun.sleep(attempt * 1_000);
  }
  throw new Error("platform_worker_restore_readback_incomplete");
}

function platformReleaseMessage(plan: PlatformReleasePlan): string {
  return `takosumi-platform-release ${plan.confirmation}`;
}

function platformRestoreMessage(plan: PlatformReleasePlan): string {
  return `takosumi-platform-restore ${plan.confirmation}`;
}

function platformRestoreTag(plan: PlatformReleasePlan): string {
  return `tks-rst-${plan.confirmation.slice("sha256:".length, "sha256:".length + 48)}`;
}

function platformReleaseTag(identity: Readonly<Record<string, unknown>>): string {
  const environment = identity.environment;
  if (environment !== "staging" && environment !== "production") {
    throw new Error("platform_worker_release_plan_invalid");
  }
  const identityDigest = digest(
    new TextEncoder().encode(JSON.stringify(identity)),
  ).slice("sha256:".length);
  return `tks-${environment === "staging" ? "stg" : "prod"}-${identityDigest.slice(0, 48)}`;
}

function parsePlan(
  bytes: Uint8Array,
  confirmation: string,
  environment: PlatformEnvironment,
): PlatformReleasePlan {
  const value = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  ) as unknown;
  if (!record(value)) throw new Error("platform_worker_release_plan_invalid");
  const { confirmation: recorded, releaseTag, ...identity } = value;
  const subject = { ...identity, releaseTag };
  if (
    JSON.stringify(Object.keys(value).sort()) !==
      JSON.stringify(
        [
          "kind",
          "createdAt",
          "environment",
          "sourceRepository",
          "sourceCommit",
          "sourceAuthoritySha256",
          "runnerImageProof",
          "releaseNonce",
          "configPath",
          "configSha256",
          "closurePath",
          "closure",
          "sealedConfigPath",
          "sealedConfigSha256",
          "uploadEntrypointPath",
          "checkpointPath",
          "restoreClosurePath",
          "restoreClosure",
          "restoreSealedConfigPath",
          "restoreSealedConfigSha256",
          "restoreUploadEntrypointPath",
          "restoreDryRun",
          "dashboardAssets",
          "dryRun",
          "secretNamesSha256",
          "predecessorVersionId",
          "predecessorContainer",
          "releaseTag",
          "confirmation",
        ].sort(),
      ) ||
    value.kind !== "takosumi.platform-worker-release-plan@v6" ||
    typeof value.createdAt !== "string" ||
    !Number.isFinite(Date.parse(value.createdAt)) ||
    value.environment !== environment ||
    typeof value.sourceRepository !== "string" ||
    value.sourceRepository.trim().length === 0 ||
    value.sourceRepository.length > 4_096 ||
    typeof value.sourceCommit !== "string" ||
    !COMMIT.test(value.sourceCommit) ||
    typeof value.sourceAuthoritySha256 !== "string" ||
    !SHA256.test(value.sourceAuthoritySha256) ||
    value.sourceAuthoritySha256 !==
      platformReleaseSourceAuthorityDigest({
        kind: "takosumi.platform-release-source@v1",
        repository: value.sourceRepository,
        commit: value.sourceCommit,
      }) ||
    !record(value.runnerImageProof) ||
    typeof value.runnerImageProof.image !== "string" ||
    !isRunnerImageRuntimeInputPlanProof(
      value.runnerImageProof,
      value.runnerImageProof.image,
    ) ||
    typeof value.releaseNonce !== "string" ||
    !/^[0-9a-f]{32}$/u.test(value.releaseNonce) ||
    typeof value.configPath !== "string" ||
    !isAbsolute(value.configPath) ||
    typeof value.configSha256 !== "string" ||
    !SHA256.test(value.configSha256) ||
    typeof value.closurePath !== "string" ||
    !isAbsolute(value.closurePath) ||
    typeof value.sealedConfigPath !== "string" ||
    value.sealedConfigPath !== join(value.closurePath, "wrangler.toml") ||
    typeof value.sealedConfigSha256 !== "string" ||
    !SHA256.test(value.sealedConfigSha256) ||
    typeof value.uploadEntrypointPath !== "string" ||
    !isAbsolute(value.uploadEntrypointPath) ||
    !insideDirectory(value.uploadEntrypointPath, join(value.closurePath, "dry-run")) ||
    typeof value.checkpointPath !== "string" ||
    !isAbsolute(value.checkpointPath) ||
    typeof value.restoreClosurePath !== "string" ||
    !isAbsolute(value.restoreClosurePath) ||
    typeof value.restoreSealedConfigPath !== "string" ||
    value.restoreSealedConfigPath !==
      join(value.restoreClosurePath, "wrangler.toml") ||
    typeof value.restoreSealedConfigSha256 !== "string" ||
    !SHA256.test(value.restoreSealedConfigSha256) ||
    typeof value.restoreUploadEntrypointPath !== "string" ||
    !isAbsolute(value.restoreUploadEntrypointPath) ||
    !insideDirectory(
      value.restoreUploadEntrypointPath,
      join(value.restoreClosurePath, "dry-run"),
    ) ||
    !validAssetSeal(value.closure) ||
    !validAssetSeal(value.restoreClosure) ||
    !validAssetSeal(value.dashboardAssets) ||
    !validAssetSeal(value.dryRun) ||
    !validAssetSeal(value.restoreDryRun) ||
    !value.dryRun.entries.some(
      (entry) =>
        entry.path ===
        relative(
          join(value.closurePath as string, "dry-run"),
          value.uploadEntrypointPath as string,
        ).replaceAll("\\", "/"),
    ) ||
    !value.restoreDryRun.entries.some(
      (entry) =>
        entry.path ===
        relative(
          join(value.restoreClosurePath as string, "dry-run"),
          value.restoreUploadEntrypointPath as string,
        ).replaceAll("\\", "/"),
    ) ||
    typeof value.secretNamesSha256 !== "string" ||
    !SHA256.test(value.secretNamesSha256) ||
    typeof value.predecessorVersionId !== "string" ||
    !VERSION.test(value.predecessorVersionId) ||
    !validPlatformContainerState(value.predecessorContainer) ||
    typeof releaseTag !== "string" ||
    releaseTag !== platformReleaseTag(identity) ||
    typeof recorded !== "string" ||
    !SHA256.test(recorded) ||
    confirmation !== recorded ||
    digest(new TextEncoder().encode(JSON.stringify(subject))) !== recorded
  ) {
    throw new Error("platform_worker_release_plan_invalid");
  }
  return value as unknown as PlatformReleasePlan;
}

function validAssetSeal(value: unknown): value is DashboardAssetSeal {
  if (
    !record(value) ||
    JSON.stringify(Object.keys(value).sort()) !==
      JSON.stringify(["digest", "entries"]) ||
    typeof value.digest !== "string" ||
    !SHA256.test(value.digest) ||
    !Array.isArray(value.entries) ||
    value.entries.length === 0
  ) {
    return false;
  }
  const paths: string[] = [];
  for (const entry of value.entries) {
    if (
      !record(entry) ||
      JSON.stringify(Object.keys(entry).sort()) !==
        JSON.stringify(["path", "sha256", "size"]) ||
      typeof entry.path !== "string" ||
      entry.path.length === 0 ||
      entry.path.includes("\\") ||
      isAbsolute(entry.path) ||
      entry.path.split("/").some((part) => part === "" || part === "." || part === "..") ||
      typeof entry.size !== "number" ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0 ||
      typeof entry.sha256 !== "string" ||
      !SHA256.test(entry.sha256)
    ) {
      return false;
    }
    paths.push(entry.path);
  }
  if (
    new Set(paths).size !== paths.length ||
    JSON.stringify(paths) !==
      JSON.stringify([...paths].sort(codePointCompare))
  ) {
    return false;
  }
  return (
    value.digest ===
    digest(
      new TextEncoder().encode(
        JSON.stringify({
          kind: "takosumi.dashboard-asset-tree@v1",
          entries: value.entries,
        }),
      ),
    )
  );
}

export function parseServingVersion(stdout: string): string {
  let value: unknown;
  try {
    value = JSON.parse(stdout) as unknown;
  } catch {
    throw new Error("platform_worker_release_serving_version_invalid");
  }
  if (
    !record(value) ||
    !Array.isArray(value.versions) ||
    value.versions.length !== 1 ||
    !record(value.versions[0]) ||
    value.versions[0].percentage !== 100
  ) {
    throw new Error("platform_worker_release_serving_version_invalid");
  }
  const id = value.versions[0].version_id;
  if (typeof id !== "string" || !VERSION.test(id)) {
    throw new Error("platform_worker_release_serving_version_invalid");
  }
  return id;
}

export function assertServingVersion(
  stdout: string,
  expectedVersionId: string,
  predecessorVersionId: string,
): void {
  const current = parseServingVersion(stdout);
  if (current === predecessorVersionId) {
    throw new Error("platform_worker_release_predecessor_unchanged");
  }
  if (current !== expectedVersionId) {
    throw new Error("platform_worker_release_concurrent_version");
  }
}

export function selectRecoveredVersion(
  stdout: string,
  planCreatedAt: string,
  expectedTag: string,
): string {
  const value = JSON.parse(stdout) as unknown;
  if (!Array.isArray(value) || !Number.isFinite(Date.parse(planCreatedAt))) {
    throw new Error("platform_worker_release_versions_invalid");
  }
  const ids = value.flatMap((entry) => {
    if (!record(entry))
      throw new Error("platform_worker_release_versions_invalid");
    const metadata = entry.metadata;
    const annotations = entry.annotations;
    if (!record(metadata)) {
      throw new Error("platform_worker_release_versions_invalid");
    }
    const id = entry.id;
    const createdOn = metadata.created_on;
    if (
      typeof id !== "string" ||
      !VERSION.test(id) ||
      typeof createdOn !== "string" ||
      !Number.isFinite(Date.parse(createdOn))
    ) {
      throw new Error("platform_worker_release_versions_invalid");
    }
    return Date.parse(createdOn) >= Date.parse(planCreatedAt) &&
        record(annotations) &&
        annotations["workers/tag"] === expectedTag
      ? [id]
      : [];
  });
  if (ids.length !== 1) {
    throw new Error("platform_worker_release_recovery_version_ambiguous");
  }
  return ids[0]!;
}

export function bindingNames(stdout: string): readonly string[] {
  const value = JSON.parse(stdout) as unknown;
  if (
    !record(value) ||
    !record(value.resources) ||
    !Array.isArray(value.resources.bindings)
  ) {
    throw new Error("platform_worker_release_version_invalid");
  }
  const names = new Set<string>();
  for (const binding of value.resources.bindings) {
    if (!record(binding))
      throw new Error("platform_worker_release_version_invalid");
    for (const key of ["name", "binding"] as const) {
      const candidate = binding[key];
      if (typeof candidate === "string") names.add(candidate);
    }
  }
  return [...names].sort(codePointCompare);
}

export function secretNames(stdout: string): readonly string[] {
  const value = JSON.parse(stdout) as unknown;
  if (!Array.isArray(value) || value.length > 256) {
    throw new Error("platform_worker_release_secret_list_invalid");
  }
  const names = value.map((entry) => {
    if (!record(entry) || typeof entry.name !== "string") {
      throw new Error("platform_worker_release_secret_list_invalid");
    }
    if (!/^[A-Z][A-Z0-9_]{0,127}$/u.test(entry.name)) {
      throw new Error("platform_worker_release_secret_list_invalid");
    }
    return entry.name;
  });
  if (new Set(names).size !== names.length) {
    throw new Error("platform_worker_release_secret_list_invalid");
  }
  return names.sort(codePointCompare);
}

export function assertPublishedVersion(
  stdout: string,
  expectedHostedService: string,
  expectedVersionId?: string,
  expectedTag?: string,
  expectedMessage?: string,
): void {
  const value = JSON.parse(stdout) as unknown;
  if (
    !record(value) ||
    !record(value.resources) ||
    !record(value.resources.script) ||
    !Array.isArray(value.resources.script.handlers) ||
    !Array.isArray(value.resources.bindings) ||
    value.resources.script.handlers.some(
      (handler) => typeof handler !== "string",
    )
  ) {
    throw new Error("platform_worker_release_version_invalid");
  }
  if (
    expectedVersionId !== undefined &&
    (value.id !== expectedVersionId ||
      !record(value.annotations) ||
      value.annotations["workers/tag"] !== expectedTag ||
      value.annotations["workers/message"] !== expectedMessage)
  ) {
    throw new Error("platform_worker_release_version_identity_invalid");
  }
  const bindings = value.resources.bindings;
  const hasExternalOidc = bindings.some(
    (binding) =>
      record(binding) &&
      (binding.name === "TAKOSUMI_SHARED_AUTH_ISSUER" || binding.binding === "TAKOSUMI_SHARED_AUTH_ISSUER") &&
      binding.type === "plain_text",
  );
  for (const required of REQUIRED_BINDINGS) {
    // Direct external-OIDC RP mode (ADR 0045) drops the legacy HOSTED Service Binding.
    if (required === "HOSTED" && hasExternalOidc) continue;
    const matches = bindings.filter(
      (binding) =>
        record(binding) &&
        (binding.name === required || binding.binding === required),
    );
    const expectedType = PLATFORM_BINDINGS[required]?.kind;
    if (
      matches.length !== 1 ||
      !record(matches[0]) ||
      matches[0].type !== expectedType ||
      (required === "HOSTED" && matches[0].service !== expectedHostedService)
    ) {
      throw new Error("platform_worker_release_binding_invalid");
    }
  }
  const rawNamedHandlers = value.resources.script.named_handlers;
  if (rawNamedHandlers !== undefined && !Array.isArray(rawNamedHandlers)) {
    throw new Error("platform_worker_release_version_invalid");
  }
  const namedHandlers = (rawNamedHandlers ?? []).map((handler) => {
    if (!record(handler) || typeof handler.name !== "string") {
      throw new Error("platform_worker_release_version_invalid");
    }
    return handler.name;
  });
  const handlers = new Set([
    ...(value.resources.script.handlers as readonly string[]),
    ...namedHandlers,
  ]);
  if (!handlers.has("fetch")) {
    throw new Error("platform_worker_release_fetch_handler_missing");
  }
}

/**
 * Validate the immutable Version used by the read-only status lane.
 *
 * Unlike publication readback, status has no release tag or message to prove:
 * it identifies the exact 100%-serving Version first, then validates only the
 * binding/handler closure that the realized target is expected to serve.
 */
export function assertPlatformWorkerStatusVersion(
  stdout: string,
  expectedHostedService: string,
  expectedVersionId: string,
  configSource?: string,
): readonly Readonly<{ name: string; type: string }>[] {
  assertPublishedVersion(stdout, expectedHostedService);
  let value: unknown;
  try {
    value = JSON.parse(stdout) as unknown;
  } catch {
    throw new Error("platform_worker_release_status_version_invalid");
  }
  if (
    !VERSION.test(expectedVersionId) ||
    !record(value) ||
    typeof value.id !== "string" ||
    !VERSION.test(value.id) ||
    value.id !== expectedVersionId
  ) {
    throw new Error("platform_worker_release_status_version_identity_invalid");
  }
  const resources = record(value) ? value.resources : undefined;
  if (!record(resources) || !Array.isArray(resources.bindings)) {
    throw new Error("platform_worker_release_status_version_invalid");
  }
  const bindings: unknown[] = resources.bindings;
  const directOidc = bindings.some((entry) => record(entry) && entry.name === "TAKOSUMI_SHARED_AUTH_ISSUER" && entry.type === "plain_text");
  const names = REQUIRED_BINDINGS.filter((name) => !(name === "HOSTED" && directOidc)) as string[];
  if (configSource !== undefined) {
    const config = Bun.TOML.parse(configSource) as Record<string, unknown>;
    const environment = expectedHostedService === runnerBillingService.service ? "staging" : "production";
    const owner = capsuleOwnerConfigured(config, environment);
    const actualOwner = bindings.filter(isCapsuleOwnerBinding);
    if (owner) {
      const expected = platformWorkerCodeExpectedBindings(config).get(capsuleOwnerService.binding);
      if (!platformWorkerCodeEqual(actualOwner, [expected])) {
        throw new Error("platform_worker_release_status_capsule_owner_subject_mismatch");
      }
      names.push(capsuleOwnerService.binding);
    } else if (actualOwner.length) throw new Error("platform_worker_release_status_capsule_owner_subject_mismatch");
    const assertion = federatedAssertionConfigured(config, environment);
    const actualAssertion = bindings.filter(isFederatedAssertionBinding);
    if (assertion) {
      const expected = platformWorkerCodeExpectedBindings(config).get(federatedAssertionService.binding);
      if (!platformWorkerCodeEqual(actualAssertion, [expected])) {
        throw new Error("platform_worker_release_status_federated_assertion_mismatch");
      }
      names.push(federatedAssertionService.binding);
    } else if (actualAssertion.length) throw new Error("platform_worker_release_status_federated_assertion_mismatch");
    const executionHost = executionHostConfigured(config, environment);
    const actualExecutionHost = bindings.filter(isExecutionHostBinding);
    if (executionHost) {
      const expected = platformWorkerCodeExpectedBindings(config).get(executionHostService.binding);
      if (!platformWorkerCodeEqual(actualExecutionHost, [expected])) {
        throw new Error("platform_worker_release_status_execution_host_mismatch");
      }
      names.push(executionHostService.binding);
    } else if (actualExecutionHost.length) throw new Error("platform_worker_release_status_execution_host_mismatch");
    const webBilling = webBillingConfigured(config, environment);
    const actualWebBilling = bindings.filter(isWebBillingBinding);
    const actualWebBillingOrigin = bindings.filter(entry => record(entry) &&
      (entry.name === webBillingCheckoutOriginVar || entry.binding === webBillingCheckoutOriginVar));
    if (webBilling) {
      const expected = platformWorkerCodeExpectedBindings(config);
      if (!platformWorkerCodeEqual(actualWebBilling, [expected.get(webBillingService.binding)]) ||
        !platformWorkerCodeEqual(actualWebBillingOrigin, [expected.get(webBillingCheckoutOriginVar)])) {
        throw new Error("platform_worker_release_status_web_billing_mismatch");
      }
      names.push(webBillingService.binding, webBillingCheckoutOriginVar);
    } else if (actualWebBilling.length || actualWebBillingOrigin.length)
      throw new Error("platform_worker_release_status_web_billing_mismatch");
    const scope = runnerBillingScope(config, environment);
    const actual = bindings.filter(binding => record(binding) &&
      (runnerBillingNames.has(String(binding.name ?? binding.binding)) ||
        binding.entrypoint === runnerBillingService.entrypoint));
    if (scope !== undefined) {
      const expected = platformWorkerCodeExpectedBindings(config);
      if (actual.length !== runnerBillingNames.size ||
          !record(resources.script) || !Array.isArray(resources.script.named_handlers) ||
          !hasRunnerBillingHandlers(resources.script.named_handlers) ||
          [...runnerBillingNames].some(name => !actual.some(binding => platformWorkerCodeEqual(binding, expected.get(name))))) {
        throw new Error("platform_worker_release_status_runner_billing_mismatch");
      }
      names.push(...runnerBillingNames);
    } else if (actual.length) throw new Error("platform_worker_release_status_runner_billing_mismatch");
  }
  return names.map((name) => {
    const binding = bindings.find(
      (entry) =>
        record(entry) && (entry.name === name || entry.binding === name),
    );
    if (!record(binding) || typeof binding.type !== "string") {
      throw new Error("platform_worker_release_status_binding_invalid");
    }
    return { name, type: binding.type };
  });
}

type PlatformWorkerCodeVersionMatchOptions = Readonly<{
  allowPriorPins?: boolean;
  expectedPriorPins?: readonly string[];
}>;

export type PlatformWorkerCodeVersionAuthority = Readonly<{
  handlers: readonly string[];
  lastDeployedFrom: string;
  namedHandlers: readonly unknown[];
  durableObjectNamespaces: readonly Readonly<{
    name: string;
    className: string;
    namespaceId: string;
  }>[];
}>;

export function assertPlatformWorkerCodeVersionMatchesConfig(
  stdout: string,
  configSource: string,
  hostedService: string,
  secretNamesExpected: readonly string[],
  options: PlatformWorkerCodeVersionMatchOptions = {},
): PlatformWorkerCodeVersionAuthority {
  let version: unknown;
  let config: Record<string, unknown>;
  try {
    version = JSON.parse(stdout) as unknown;
    config = Bun.TOML.parse(configSource) as Record<string, unknown>;
  } catch {
    throw new Error("platform_worker_code_version_shape_unsupported");
  }
  if (!record(version) || !record(version.resources)) {
    throw new Error("platform_worker_code_version_shape_unsupported");
  }
  platformWorkerCodeExactKeys(version.resources, [
    "bindings",
    "script",
    "script_runtime",
  ]);
  assertPlatformWorkerStatusVersion(stdout, hostedService, String(version.id), configSource);
  const script = version.resources.script;
  const runtime = version.resources.script_runtime;
  if (!record(script) || !Array.isArray(script.named_handlers) || !record(runtime)) {
    throw new Error("platform_worker_code_version_shape_unsupported");
  }
  platformWorkerCodeExactKeys(script, [
    "etag",
    "handlers",
    "last_deployed_from",
    "named_handlers",
  ]);
  if (
    !boundedString(script.etag, 256) ||
    !Array.isArray(script.handlers) ||
    script.handlers.some((handler) => !boundedString(handler, 128)) ||
    script.last_deployed_from !== "wrangler"
  ) {
    throw new Error("platform_worker_code_version_shape_unsupported");
  }
  const namedHandlers = script.named_handlers.map((entry) => {
    if (!record(entry)) {
      throw new Error("platform_worker_code_version_shape_unsupported");
    }
    platformWorkerCodeExactKeys(entry, ["handlers", "name"]);
    if (!boundedString(entry.name, 256) || !Array.isArray(entry.handlers)) {
      throw new Error("platform_worker_code_version_shape_unsupported");
    }
    return { name: entry.name, handlers: entry.handlers };
  }).sort((left, right) => codePointCompare(left.name, right.name));
  platformWorkerCodeExactKeys(runtime, [
    "assets",
    "compatibility_date",
    "compatibility_flags",
    ...(Object.hasOwn(runtime, "containers") ? ["containers"] : []),
    "migration_tag",
    "usage_model",
  ]);
  const assets = config.assets;
  const migrations = platformWorkerCodeRecords(config.migrations);
  const containers = config.containers === undefined ? [] : platformWorkerCodeRecords(config.containers);
  const ephemeralRunnerRequired =
    record(config.vars) && config.vars.TAKOSUMI_TAKOFORM_RUNNER_MODE === "required";
  const runtimeContainers = runtime.containers === undefined ? [] : runtime.containers;
  const containerShapeValid = ephemeralRunnerRequired && containers.length === 0
    ? Array.isArray(runtimeContainers) && runtimeContainers.length === 0
    : containers.length === 1 &&
      Array.isArray(runtime.containers) &&
      runtime.containers.length === 1 &&
      record(runtime.containers[0]) &&
      runtime.containers[0].class_name === containers[0]?.class_name;
  if (
    !record(runtime.assets) ||
    !record(assets) ||
    migrations.length === 0 ||
    !containerShapeValid ||
    runtime.migration_tag !== migrations.at(-1)?.tag ||
    runtime.compatibility_date !== config.compatibility_date ||
    !platformWorkerCodeEqual(
      runtime.compatibility_flags,
      config.compatibility_flags,
    ) ||
    runtime.usage_model !== "standard" ||
    runtime.assets.not_found_handling !== assets.not_found_handling ||
    runtime.assets.serve_directly !== false ||
    runtime.assets.raw_run_worker_first !== assets.run_worker_first
  ) {
    throw new Error("platform_worker_code_settings_mismatch");
  }
  // New Versions expose the provider's canonical root even though Wrangler
  // does not configure an asset base path. Keep accepting legacy omissions.
  const hasAssetBasePath = Object.hasOwn(runtime.assets, "base_path");
  if (hasAssetBasePath && runtime.assets.base_path !== "/") {
    throw new Error("platform_worker_code_settings_mismatch");
  }
  platformWorkerCodeExactKeys(runtime.assets, [
    ...(hasAssetBasePath ? ["base_path"] : []),
    "not_found_handling",
    "raw_run_worker_first",
    "serve_directly",
  ]);
  if (Array.isArray(runtime.containers) && runtime.containers.length === 1) {
    platformWorkerCodeExactKeys(runtime.containers[0], ["class_name"]);
  }

  const expected = platformWorkerCodeExpectedBindings(config);
  const expectedSecrets = [...secretNamesExpected].sort(codePointCompare);
  const actualSecrets: string[] = [];
  const namespaces: Array<{
    name: string;
    className: string;
    namespaceId: string;
  }> = [];
  const seen = new Set<string>();
  if (!Array.isArray(version.resources.bindings)) {
    throw new Error("platform_worker_code_version_shape_unsupported");
  }
  for (const binding of version.resources.bindings) {
    if (!record(binding) || !boundedString(binding.name, 128) || seen.has(binding.name)) {
      throw new Error("platform_worker_code_version_shape_unsupported");
    }
    seen.add(binding.name);
    if (binding.type === "secret_text") {
      if (
        expected.has(binding.name) ||
        (options.allowPriorPins === true &&
          (EXECUTION_EVIDENCE_DIGEST_ENV_NAMES as readonly string[]).includes(binding.name))
      ) {
        throw new Error("platform_worker_code_binding_mismatch");
      }
      platformWorkerCodeExactKeys(binding, ["name", "type"]);
      actualSecrets.push(binding.name);
      continue;
    }
    if (
      options.allowPriorPins === true &&
      (EXECUTION_EVIDENCE_DIGEST_ENV_NAMES as readonly string[]).includes(binding.name)
    ) {
      platformWorkerCodeExactKeys(binding, ["name", "text", "type"]);
      const expectedPin = options.expectedPriorPins?.[
        (EXECUTION_EVIDENCE_DIGEST_ENV_NAMES as readonly string[]).indexOf(binding.name)
      ];
      if (binding.type !== "plain_text" || !SHA256.test(String(binding.text)) ||
        (expectedPin !== undefined && binding.text !== expectedPin)) {
        throw new Error("platform_worker_code_binding_mismatch");
      }
      continue;
    }
    const wanted = expected.get(binding.name);
    if (!wanted) throw new Error("platform_worker_code_binding_mismatch");
    if (wanted.type === "durable_object_namespace") {
      platformWorkerCodeExactKeys(binding, [
        "class_name",
        "name",
        "namespace_id",
        "type",
      ]);
      if (
        binding.type !== wanted.type ||
        typeof binding.class_name !== "string" ||
        binding.class_name !== wanted.class_name ||
        typeof binding.namespace_id !== "string" ||
        !/^[0-9a-f]{32}$/u.test(binding.namespace_id)
      ) {
        throw new Error("platform_worker_code_binding_mismatch");
      }
      namespaces.push({
        name: binding.name,
        className: binding.class_name,
        namespaceId: binding.namespace_id,
      });
      continue;
    }
    if (wanted.type === "ratelimit") {
      platformWorkerCodeExactKeys(binding, ["name", "type", "namespace_id", "simple"]);
      if (binding.type !== "ratelimit" || binding.namespace_id !== wanted.namespace_id ||
        !platformWorkerCodeEqual(binding.simple, wanted.simple)) {
        throw new Error("platform_worker_code_binding_mismatch");
      }
      continue;
    }
    platformWorkerCodeExactKeys(binding, Object.keys(wanted));
    if (Object.entries(wanted).some(([key, value]) => binding[key] !== value)) {
      throw new Error("platform_worker_code_binding_mismatch");
    }
  }
  actualSecrets.sort(codePointCompare);
  const priorPins = options.allowPriorPins === true
    ? EXECUTION_EVIDENCE_DIGEST_ENV_NAMES
    : [];
  if (
    !platformWorkerCodeEqual(actualSecrets, expectedSecrets) ||
    [...expected.keys()].some((name) => !seen.has(name)) ||
    priorPins.some((name) => !seen.has(name))
  ) {
    throw new Error("platform_worker_code_binding_mismatch");
  }
  return {
    handlers: script.handlers as readonly string[],
    lastDeployedFrom: script.last_deployed_from,
    namedHandlers,
    durableObjectNamespaces: namespaces.sort((left, right) =>
      codePointCompare(left.name, right.name)),
  };
}

function platformWorkerCodeExpectedBindings(
  config: Record<string, unknown>,
): Map<string, Record<string, unknown>> {
  const output = new Map<string, Record<string, unknown>>();
  const add = (value: Record<string, unknown>): void => {
    const name = value.name;
    if (typeof name !== "string" || output.has(name)) {
      throw new Error("platform_worker_code_config_shape_unsupported");
    }
    output.set(name, value);
  };
  if (!record(config.assets) || !record(config.version_metadata)) {
    throw new Error("platform_worker_code_config_shape_unsupported");
  }
  add({ name: config.assets.binding, type: "assets" });
  add({ name: config.version_metadata.binding, type: "version_metadata" });
  for (const binding of platformRateLimitBindings(config)) add({ ...binding });
  for (const value of platformWorkerCodeRecords(config.d1_databases)) {
    add({
      name: value.binding,
      database_id: value.database_id,
      id: value.database_id,
      type: "d1",
    });
  }
  for (const value of platformWorkerCodeRecords(config.r2_buckets)) {
    add({ name: value.binding, bucket_name: value.bucket_name, type: "r2_bucket" });
  }
  for (const value of platformWorkerCodeRecords(config.services)) {
    add({
      name: value.binding,
      environment: "production",
      service: value.service,
      ...(value.entrypoint === undefined ? {} : { entrypoint: value.entrypoint }),
      type: "service",
    });
  }
  if (!record(config.durable_objects)) {
    throw new Error("platform_worker_code_config_shape_unsupported");
  }
  for (const value of platformWorkerCodeRecords(config.durable_objects.bindings)) {
    add({
      name: value.name,
      class_name: value.class_name,
      type: "durable_object_namespace",
    });
  }
  if (!record(config.vars)) {
    throw new Error("platform_worker_code_config_shape_unsupported");
  }
  for (const [name, text] of Object.entries(config.vars)) {
    if (typeof text !== "string") {
      throw new Error("platform_worker_code_config_shape_unsupported");
    }
    add({ name, text, type: "plain_text" });
  }
  return output;
}

function platformWorkerCodeRecords(value: unknown): readonly Record<string, unknown>[] {
  if (!Array.isArray(value) || value.some((entry) => !record(entry))) {
    throw new Error("platform_worker_code_config_shape_unsupported");
  }
  return value as readonly Record<string, unknown>[];
}

function platformWorkerCodeExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): void {
  if (
    JSON.stringify(Object.keys(value).sort(codePointCompare)) !==
    JSON.stringify([...keys].sort(codePointCompare))
  ) {
    throw new Error("platform_worker_code_native_field_unsupported");
  }
}

function platformWorkerCodeEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length &&
      left.every((value, index) => platformWorkerCodeEqual(value, right[index]));
  }
  if (!record(left) || !record(right)) return false;
  const keys = Object.keys(left).sort(codePointCompare);
  return platformWorkerCodeEqual(keys, Object.keys(right).sort(codePointCompare)) &&
    keys.every((key) => platformWorkerCodeEqual(left[key], right[key]));
}

export type PlatformWorkerCodeTopology = Readonly<{
  routes: readonly unknown[];
  settings: unknown;
  subdomain: unknown;
  crons: readonly string[];
  domains: readonly unknown[];
  /** Durable Object classes the live script lists a Container attached to. */
  containers: readonly string[];
}>;

export async function readPlatformWorkerCodeTopology(
  configSource: string,
  workerName: string,
  read: PlatformWorkerCodeNativeRead,
): Promise<PlatformWorkerCodeTopology> {
  const config = Bun.TOML.parse(configSource) as Record<string, unknown>;
  const encoded = encodeURIComponent(workerName);
  const [scripts, settings, subdomain, schedules, domains] = await Promise.all([
    read("/workers/scripts"),
    read(`/workers/scripts/${encoded}/script-settings`),
    read(`/workers/scripts/${encoded}/subdomain`),
    read(`/workers/scripts/${encoded}/schedules`),
    read(`/workers/domains?service=${encoded}&environment=production`),
  ]);
  if (!Array.isArray(scripts.result)) {
    throw new Error("platform_worker_code_topology_shape_unsupported");
  }
  const matches = scripts.result.filter(
    (value) => record(value) && value.id === workerName,
  );
  const script = matches[0];
  if (matches.length !== 1 || !record(script) || !Array.isArray(script.routes)) {
    throw new Error("platform_worker_code_topology_shape_unsupported");
  }
  // Cloudflare lists `containers` only for a Container-bearing Worker. It is a
  // passive readback of the class attachment, checked against config below;
  // every other unknown key still refuses.
  platformWorkerCodeExactKeys(script, [
    ...(Object.hasOwn(script, "containers") ? ["containers"] : []),
    "compatibility_date",
    "compatibility_flags",
    "created_on",
    "deployment_id",
    "etag",
    "handlers",
    "has_assets",
    "has_modules",
    "id",
    "last_deployed_from",
    "logpush",
    "migration_tag",
    "modified_on",
    "named_handlers",
    "observability",
    "routes",
    "tag",
    "tags",
    "tail_consumers",
    "usage_model",
  ]);
  const routes = script.routes.map((route) => {
    if (!record(route)) throw new Error("platform_worker_code_topology_shape_unsupported");
    platformWorkerCodeExactKeys(route, [
      "id",
      "pattern",
      "request_limit_fail_open",
      "script",
    ]);
    if (
      typeof route.id !== "string" ||
      !/^[0-9a-f]{32}$/u.test(route.id) ||
      !boundedString(route.pattern, 2_048) ||
      /\p{Cc}/u.test(route.pattern) ||
      typeof route.request_limit_fail_open !== "boolean"
    ) {
      throw new Error("platform_worker_code_topology_shape_unsupported");
    }
    if (route.script !== workerName) {
      throw new Error("platform_worker_code_topology_mismatch");
    }
    return {
      id: route.id,
      pattern: route.pattern,
      request_limit_fail_open: route.request_limit_fail_open,
      script: route.script,
    };
  }).sort((left, right) =>
    codePointCompare(String(left.pattern), String(right.pattern)) ||
    codePointCompare(String(left.id), String(right.id))
  );
  const containers = platformWorkerCodeScriptContainers(script.containers);
  const expectedContainers = config.containers === undefined
    ? []
    : platformWorkerCodeRecords(config.containers).map((value) => {
      if (!boundedString(value.class_name, 256)) {
        throw new Error("platform_worker_code_config_shape_unsupported");
      }
      return value.class_name;
    }).sort(codePointCompare);
  if (!platformWorkerCodeEqual(containers, expectedContainers)) {
    throw new Error("platform_worker_code_topology_mismatch");
  }
  if (!record(settings.result) || !record(subdomain.result)) {
    throw new Error("platform_worker_code_topology_shape_unsupported");
  }
  platformWorkerCodeExactKeys(settings.result, [
    "logpush",
    "observability",
    "tags",
    "tail_consumers",
  ]);
  platformWorkerCodeExactKeys(subdomain.result, ["enabled", "previews_enabled"]);
  if (!record(config.observability) || !record(config.triggers)) {
    throw new Error("platform_worker_code_config_shape_unsupported");
  }
  const expectedSettings = {
    logpush: false,
    tags: null,
    tail_consumers: null,
    observability: {
      enabled: config.observability.enabled,
      head_sampling_rate: config.observability.head_sampling_rate,
      redact_query_string: false,
      logs: config.observability.logs,
      traces: config.observability.traces,
    },
  };
  if (
    !platformWorkerCodeEqual(settings.result, expectedSettings) ||
    script.compatibility_date !== config.compatibility_date ||
    !platformWorkerCodeEqual(
      script.compatibility_flags,
      config.compatibility_flags,
    ) ||
    script.migration_tag !== platformWorkerCodeRecords(config.migrations).at(-1)?.tag ||
    script.usage_model !== "standard" ||
    !platformWorkerCodeEqual(
      script.observability,
      expectedSettings.observability,
    ) ||
    script.logpush !== false ||
    !platformWorkerCodeEqual(script.tags, []) ||
    script.tail_consumers !== null ||
    subdomain.result.enabled !== config.workers_dev ||
    subdomain.result.previews_enabled !== config.preview_urls
  ) {
    throw new Error("platform_worker_code_topology_mismatch");
  }
  if (!record(schedules.result) || !Array.isArray(schedules.result.schedules)) {
    throw new Error("platform_worker_code_topology_shape_unsupported");
  }
  platformWorkerCodeExactKeys(schedules.result, ["schedules"]);
  const crons = schedules.result.schedules.map((value) => {
    if (!record(value)) throw new Error("platform_worker_code_topology_shape_unsupported");
    platformWorkerCodeExactKeys(value, ["created_on", "cron", "modified_on"]);
    if (typeof value.cron !== "string") throw new Error("platform_worker_code_topology_shape_unsupported");
    return value.cron;
  }).sort(codePointCompare);
  const expectedCrons = Array.isArray(config.triggers.crons)
    ? [...config.triggers.crons].sort(codePointCompare)
    : [];
  if (!Array.isArray(domains.result) || !record(domains.resultInfo)) {
    throw new Error("platform_worker_code_topology_shape_unsupported");
  }
  platformWorkerCodeExactKeys(domains.resultInfo, [
    "count",
    "page",
    "per_page",
    "total_count",
  ]);
  const normalizedDomains = domains.result.map((value) => {
    if (!record(value)) throw new Error("platform_worker_code_topology_shape_unsupported");
    platformWorkerCodeExactKeys(value, [
      "cert_id",
      "enabled",
      "environment",
      "hostname",
      "id",
      "previews_enabled",
      "service",
      "zone_id",
      "zone_name",
    ]);
    return {
      hostname: value.hostname,
      service: value.service,
      environment: value.environment,
      previews_enabled: value.previews_enabled,
      enabled: value.enabled,
    };
  }).sort((left, right) => codePointCompare(String(left.hostname), String(right.hostname)));
  const expectedDomains = platformWorkerCodeRecords(config.routes).map((value) => ({
    hostname: value.pattern,
    service: workerName,
    environment: "production",
    previews_enabled: false,
    enabled: true,
  })).sort((left, right) => codePointCompare(String(left.hostname), String(right.hostname)));
  if (
    !platformWorkerCodeEqual(crons, expectedCrons) ||
    domains.resultInfo.count !== normalizedDomains.length ||
    domains.resultInfo.total_count !== normalizedDomains.length ||
    !platformWorkerCodeEqual(normalizedDomains, expectedDomains)
  ) {
    throw new Error("platform_worker_code_topology_mismatch");
  }
  return {
    routes,
    settings: settings.result,
    subdomain: subdomain.result,
    crons,
    domains: normalizedDomains,
    containers,
  };
}

/**
 * The script list's Container attachment: one `{ class_name }` per Durable
 * Object class with a Container. Absent or `null` means no attachment, which is
 * still compared with the configured `[[containers]]`. The routine lane
 * neither writes nor adopts it; the config must already declare the same set,
 * and the Container application itself is read separately.
 */
function platformWorkerCodeScriptContainers(value: unknown): readonly string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error("platform_worker_code_topology_shape_unsupported");
  }
  return value.map((entry) => {
    if (!record(entry)) {
      throw new Error("platform_worker_code_topology_shape_unsupported");
    }
    platformWorkerCodeExactKeys(entry, ["class_name"]);
    if (!boundedString(entry.class_name, 256)) {
      throw new Error("platform_worker_code_topology_shape_unsupported");
    }
    return entry.class_name;
  }).sort(codePointCompare);
}

async function readSecretNames(
  config: string,
  command: PlatformReleaseCommand = requiredCommand,
): Promise<readonly string[]> {
  const result = await command([
    WRANGLER,
    "secret",
    "list",
    "--format",
    "json",
    "--config",
    config,
  ]);
  return secretNames(result.stdout);
}

/**
 * Read the live secret-name set again and refuse if it moved since plan.
 *
 * Keep this shape. It is the ecosystem's counter-example to the class of defect
 * where a deploy asserts a fact it captured at plan time and never re-reads:
 * the plan snapshots the provider's own metadata-only `wrangler secret list`,
 * this re-reads it immediately BEFORE the irreversible upload, and a difference
 * is a refusal rather than a warning. Nothing here is a stored claim about the
 * world; both sides are live reads of the same authority.
 */
async function assertSecretNamesUnchanged(
  config: string,
  expectedDigest: string,
): Promise<void> {
  const names = await readSecretNames(config);
  if (
    digest(new TextEncoder().encode(JSON.stringify(names))) !== expectedDigest
  ) {
    throw new Error("platform_worker_release_secret_list_drift");
  }
}

async function verifyPublishedVersion(
  config: string,
  versionId: string,
  releaseTag: string,
  releaseMessage: string,
  command: PlatformReleaseCommand = requiredCommand,
): Promise<void> {
  const version = await command([
    WRANGLER,
    "versions",
    "view",
    versionId,
    "--config",
    config,
    "--json",
  ]);
  const source = new TextDecoder("utf-8", { fatal: true }).decode(
    readStablePhysicalBytes(
      config,
      "platform_worker_release_upload_custody_drift",
    ),
  );
  const configuredEnvironment =
    /^TAKOSUMI_ENVIRONMENT\s*=\s*"(staging|production)"\s*$/mu.exec(
      source,
    )?.[1];
  if (
    configuredEnvironment !== "staging" &&
    configuredEnvironment !== "production"
  ) {
    throw new Error("platform_worker_release_config_source_invalid");
  }
  assertPublishedVersion(
    version.stdout,
    platformTargetForEnvironment(configuredEnvironment).hostedService,
    versionId,
    releaseTag,
    releaseMessage,
  );
}

async function readServingVersion(
  config: string,
  command: PlatformReleaseCommand = requiredCommand,
): Promise<string> {
  const result = await command([
    WRANGLER,
    "deployments",
    "status",
    "--config",
    config,
    "--json",
  ]);
  return parseServingVersion(result.stdout);
}

function configuredRunnerImage(configPath: string): string {
  const source = new TextDecoder("utf-8", { fatal: true }).decode(
    readStablePhysicalBytes(
      configPath,
      "platform_worker_release_config_source_invalid",
    ),
  );
  try {
    return platformRunnerImageRange(source).image;
  } catch {
    throw new Error("platform_worker_release_config_source_invalid");
  }
}

export async function readPlatformContainer(
  configPath: string,
  environment: PlatformEnvironment,
  command: PlatformReleaseCommand = requiredCommand,
  _nativeRead?: (path: string) => Promise<unknown>,
): Promise<PlatformContainerState> {
  const expectedName = `${platformTargetForEnvironment(environment).workerName}-opentofurunnerobject`;
  const summary = await readPlatformContainerSummary(
    configPath,
    expectedName,
    command,
  );
  const detail = await readPlatformContainerInfo(
    configPath,
    summary.id as string,
    command,
  );
  try {
    return parsePlatformContainerDetail(summary, detail);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      error.message !== "platform_worker_release_container_list_detail_mismatch"
    ) {
      throw error;
    }
  }
  return readPlatformContainerRollout(
    configPath,
    environment,
    summary,
    detail,
    command,
    _nativeRead,
  );
}

/** Prove a qualified list/detail mismatch with the provider's completed rollout. */
export async function readPlatformContainerRollout(
  configPath: string,
  environment: PlatformEnvironment,
  summary: Readonly<Record<string, unknown>>,
  detail: unknown,
  command: PlatformReleaseCommand = requiredCommand,
  nativeReadOverride?: (path: string) => Promise<unknown>,
): Promise<PlatformContainerState> {
  const expectedName = `${platformTargetForEnvironment(environment).workerName}-opentofurunnerobject`;
  if (
    summary.name !== expectedName ||
    !boundedString(summary.id, 256) ||
    !RUNNER_IMAGE.test(String(summary.image)) ||
    !platformContainerVersion(summary.version)
  ) {
    throw new Error("platform_worker_release_container_list_invalid");
  }
  const accountId = platformContainerAccountIdFromConfig(configPath);
  const target = platformContainerFallbackDetail(summary, detail, true);
  const nativeRead =
    nativeReadOverride ??
    (await platformContainerNativeReader(configPath, accountId, command));
  const applicationPath = `/containers/applications?name=${encodeURIComponent(expectedName)}`;
  const firstApplication = platformContainerNativeApplication(
    await nativeRead(applicationPath),
    expectedName,
    accountId,
  );
  if (
    firstApplication.id !== summary.id ||
    firstApplication.image !== summary.image ||
    firstApplication.version !== summary.version ||
    firstApplication.rolloutId === null ||
    (firstApplication.state !== null &&
      firstApplication.state !== summary.state)
  ) {
    throw new Error("platform_worker_release_container_list_detail_mismatch");
  }

  const rolloutPath = `/containers/applications/${encodeURIComponent(firstApplication.id)}/rollouts/${encodeURIComponent(firstApplication.rolloutId)}`;
  const firstRollout = platformContainerNativeRollout(
    await nativeRead(rolloutPath),
    firstApplication.id,
    firstApplication.rolloutId,
  );
  assertPlatformContainerRolloutBridge(
    summary,
    target,
    firstApplication,
    firstRollout,
  );

  // The provider projections are not transactional. Repeat every authority
  // used by the bridge, and accept only the same completed bridge or a fully
  // converged target projection. In particular, never combine fields from
  // different second-read generations.
  const secondSummary = await readPlatformContainerSummary(
    configPath,
    expectedName,
    command,
  );
  const secondApplicationValue = await nativeRead(applicationPath);
  const secondRolloutValue = await nativeRead(rolloutPath);
  const secondDetail = await readPlatformContainerInfo(
    configPath,
    secondSummary.id as string,
    command,
  );
  const secondApplication = platformContainerNativeApplication(
    secondApplicationValue,
    expectedName,
    accountId,
  );
  const secondRollout = platformContainerNativeRollout(
    secondRolloutValue,
    firstApplication.id,
    firstApplication.rolloutId,
  );
  const secondTarget = platformContainerFallbackDetail(
    secondSummary,
    secondDetail,
    false,
  );
  assertPlatformContainerRepeatedBridge(
    summary,
    target,
    firstApplication,
    firstRollout,
    secondSummary,
    secondTarget,
    secondApplication,
    secondRollout,
  );
  return {
    id: secondTarget.id,
    name: secondTarget.name,
    state: secondTarget.state,
    image: secondTarget.image,
    version: secondTarget.version,
    hasActiveRollout: false,
    health: {
      failed: secondTarget.health.failed,
      starting: secondTarget.health.starting,
      scheduling: secondTarget.health.scheduling,
      errorCount: secondTarget.health.errorCount,
    },
  };
}

async function readPlatformContainerSummary(
  configPath: string,
  expectedName: string,
  command: PlatformReleaseCommand,
): Promise<Readonly<Record<string, unknown>>> {
  const list = await command([
    WRANGLER,
    "containers",
    "list",
    "--json",
    "--config",
    configPath,
  ]);
  let summaries: unknown;
  try {
    summaries = JSON.parse(list.stdout) as unknown;
  } catch {
    throw new Error("platform_worker_release_container_list_invalid");
  }
  if (!Array.isArray(summaries)) {
    throw new Error("platform_worker_release_container_list_invalid");
  }
  const matching = summaries.filter(
    (entry) => record(entry) && entry.name === expectedName,
  );
  if (
    matching.length !== 1 ||
    !record(matching[0]) ||
    !boundedString(matching[0].id, 256) ||
    !boundedString(matching[0].state, 64) ||
    !RUNNER_IMAGE.test(String(matching[0].image)) ||
    !platformContainerVersion(matching[0].version)
  ) {
    throw new Error("platform_worker_release_container_list_invalid");
  }
  return matching[0];
}

async function readPlatformContainerInfo(
  configPath: string,
  applicationId: string,
  command: PlatformReleaseCommand,
): Promise<unknown> {
  const info = await command([
    WRANGLER,
    "containers",
    "info",
    applicationId,
    "--config",
    configPath,
  ]);
  try {
    return JSON.parse(info.stdout) as unknown;
  } catch {
    throw new Error("platform_worker_release_container_detail_invalid");
  }
}

type PlatformContainerVerifiedHealth = PlatformContainerState["health"] &
  Readonly<{ healthy: number | null }>;

type PlatformContainerFallbackProjection = Readonly<{
  id: string;
  name: string;
  state: string;
  image: string;
  version: string | number;
  health: PlatformContainerVerifiedHealth;
}>;

type PlatformContainerNativeApplication = Readonly<{
  id: string;
  name: string;
  state: string | null;
  image: string;
  version: string | number;
  rolloutId: string | null;
  health: PlatformContainerVerifiedHealth;
}>;

type PlatformContainerRolloutProof = Readonly<{
  id: string;
  currentImage: string;
  currentVersion: string | number;
  targetImage: string;
  targetVersion: string | number;
  totalInstances: number;
  completedStepId: number;
  completedAt: string;
  health: PlatformContainerVerifiedHealth;
}>;

function platformContainerAccountIdFromConfig(configPath: string): string {
  let source: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(
      readStablePhysicalBytes(
        configPath,
        "platform_worker_release_config_source_invalid",
      ),
    );
  } catch {
    throw new Error("platform_worker_release_config_source_invalid");
  }
  const image = runnerImageForExecutionEvidence(source);
  const registryPrefix = "registry.cloudflare.com/";
  const imageAccountId = image?.slice(registryPrefix.length).split("/", 1)[0];
  const parsed = Bun.TOML.parse(source) as Record<string, unknown>;
  const accountId = imageAccountId ?? parsed.account_id ?? process.env.CLOUDFLARE_ACCOUNT_ID;
  if (typeof accountId !== "string" || !/^[0-9a-f]{32}$/u.test(accountId)) {
    throw new Error("platform_worker_release_container_account_invalid");
  }
  for (const line of source.split(/\r?\n/u)) {
    if (!/^\s*(?:account_id|"account_id"|'account_id')\s*=/u.test(line)) {
      continue;
    }
    const assignment =
      /^\s*(?:account_id|"account_id"|'account_id')\s*=\s*(?:"([0-9a-f]{32})"|'([0-9a-f]{32})')\s*(?:#.*)?$/u.exec(
        line,
      );
    const explicit = assignment?.[1] ?? assignment?.[2];
    if (explicit !== accountId) {
      throw new Error("platform_worker_release_container_account_invalid");
    }
  }
  return accountId;
}

async function platformContainerNativeReader(
  configPath: string,
  accountId: string,
  command: PlatformReleaseCommand,
): Promise<(path: string) => Promise<unknown>> {
  const read = await platformNativeReader(
    configPath,
    accountId,
    command,
    validPlatformContainerNativePath,
    "platform_worker_release_container",
  );
  return async (path) => (await read(path)).result;
}

async function platformWorkerCodeNativeReader(
  configPath: string,
  accountId: string,
  workerName: string,
  command: PlatformReleaseCommand,
  activation?: PinnedPlatformActivation["kind"] | InstallLimitsActivation["kind"] | HandlerTransition["kind"] | "state-export-review",
  issuerVersionPath?: string,
  computeVersion?: string,
  customerAuthorityVersion?: string,
): Promise<PlatformWorkerCodeNativeRead> {
  const paths = platformWorkerCodeReadPaths(
    workerName, activation, issuerVersionPath, computeVersion, customerAuthorityVersion,
  );
  return platformNativeReader(
    configPath,
    accountId,
    command,
    (path) => paths.has(path),
    "platform_worker_code",
  );
}

/** Keep the operator and offline transports on the same exact provider paths. */
export function platformWorkerCodeReadPaths(
  workerName: string,
  activation?: PinnedPlatformActivation["kind"] | InstallLimitsActivation["kind"] | HandlerTransition["kind"] | "state-export-review",
  issuerVersionPath?: string,
  computeVersion?: string,
  customerAuthorityVersion?: string,
): ReadonlySet<string> {
  const encoded = encodeURIComponent(workerName);
  const paths = new Set([
    "/workers/scripts",
    `/workers/scripts/${encoded}/script-settings`,
    `/workers/scripts/${encoded}/subdomain`,
    `/workers/scripts/${encoded}/schedules`,
    `/workers/domains?service=${encoded}&environment=production`,
  ]);
  if (activation === "state-export-review") {
    const prefix = "/workers/scripts/" + AUTH_STAGING_WORKER + "/versions/";
    if (workerName !== platformTargetForEnvironment("staging").workerName ||
      !issuerVersionPath?.startsWith(prefix) ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(issuerVersionPath.slice(prefix.length))) {
      throw new Error("platform_state_export_review_issuer_path_invalid");
    }
    paths.add(issuerVersionPath);
    paths.add(apiKeyIssuerDeployments);
    paths.add(pinnedPlatformActivationVersions);
    return paths;
  }
  if (activation === "web-billing") {
    const prefix = `/workers/scripts/${webBillingService.service}/versions/`;
    if (workerName !== platformTargetForEnvironment("staging").workerName ||
      !issuerVersionPath?.startsWith(prefix) ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(issuerVersionPath.slice(prefix.length))) {
      throw new Error("platform_worker_web_billing_control_path_invalid");
    }
    paths.add(issuerVersionPath);
    paths.add(executionHostDeployments);
    paths.add(pinnedPlatformActivationVersions);
    return paths;
  }
  if (activation) {
    if ((activation === "capsule-owner-subject" || activation === "federated-assertion-issuer" || activation === "execution-host" || activation === "customer-runner") && issuerVersionPath) paths.add(issuerVersionPath);
    if (activation !== "install-limits" && !Object.hasOwn(stagingHandlerSets, activation)) {
      paths.add(activation === "execution-host" ? executionHostDeployments :
        activation === "customer-runner" ? customerRunnerHostDeployments :
        activation === "api-key" || activation === "capsule-owner-subject" || activation === "federated-assertion-issuer"
          ? apiKeyIssuerDeployments : hostedAuthMaintenanceDeployments);
    }
    if (activation === "execution-host") {
      paths.add(executionHostComputeDeployments);
      if (computeVersion) paths.add(`/workers/scripts/takoserver-compute-staging/versions/${computeVersion}`);
    }
    if (activation === "customer-runner") {
      paths.add(customerRunnerHostDeployments);
      paths.add(customerRunnerAuthorityDeployments);
      if (customerAuthorityVersion) {
        paths.add(`/workers/scripts/${CUSTOMER_RUNNER_AUTHORITY_SERVICE}/versions/${customerAuthorityVersion}`);
      }
    }
    paths.add(pinnedPlatformActivationVersions);
  }
  return paths;
}

async function platformNativeReader(
  configPath: string,
  accountId: string,
  command: PlatformReleaseCommand,
  validPath: (path: string) => boolean,
  errorPrefix: string,
): Promise<PlatformWorkerCodeNativeRead> {
  const environmentAccountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (
    environmentAccountId !== undefined &&
    (!/^[0-9a-f]{32}$/u.test(environmentAccountId) ||
      environmentAccountId !== accountId)
  ) {
    throw new Error(`${errorPrefix}_account_invalid`);
  }
  const authEnvironment = {
    ...childEnvironment(),
    NO_COLOR: "1",
    WRANGLER_SEND_METRICS: "false",
    WRANGLER_WRITE_LOGS: "false",
  };
  let token: string;
  try {
    const result = await command(
      [WRANGLER, "auth", "token", "--json", "--config", configPath],
      undefined,
      ROOT,
      authEnvironment,
    );
    const authValue =
      result.stdout.length <= 16 * 1024
        ? (JSON.parse(result.stdout) as unknown)
        : undefined;
    if (
      result.exitCode !== 0 ||
      !record(authValue)
    ) {
      throw new Error("invalid auth response");
    }
    if (
      (authValue.type !== "api_token" && authValue.type !== "oauth") ||
      typeof authValue.token !== "string" ||
      authValue.token.length === 0 ||
      authValue.token.length > 4096 ||
      !/^[\x21-\x7e]+$/u.test(authValue.token)
    ) {
      throw new Error("invalid auth response");
    }
    token = authValue.token;
  } catch {
    // PlatformCommandError deliberately retains bounded stdout/stderr for
    // ordinary diagnostics. Never let the auth-token command's result or
    // failure object escape this in-memory-only boundary.
    throw new Error(`${errorPrefix}_auth_invalid`);
  }

  return async (path) => {
    if (!validPath(path)) {
      throw new Error(`${errorPrefix}_native_path_invalid`);
    }
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      NATIVE_CONTAINER_TIMEOUT_MS,
    );
    try {
      const response = await fetch(
        `${CLOUDFLARE_API_ORIGIN}/client/v4/accounts/${accountId}${path}`,
        {
          method: "GET",
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${token}`,
          },
          redirect: "error",
          signal: controller.signal,
        },
      );
      if (!response.ok) {
        throw new Error("native response rejected");
      }
      return platformNativeEnvelope(
        await readPlatformContainerNativeJson(response),
      );
    } catch {
      controller.abort();
      // Fetch errors, response bodies, and auth data are intentionally not a
      // cause: a caller-visible provider error must never retain the token.
      throw new Error(`${errorPrefix}_native_read_failed`);
    } finally {
      clearTimeout(timer);
    }
  };
}

function validPlatformContainerNativePath(path: string): boolean {
  if (path.length === 0 || path.length > 2_048) return false;
  const applicationList =
    /^\/containers\/applications\?name=([^/?#&]+)$/u.exec(path);
  if (applicationList) {
    return canonicalEncodedPlatformContainerSegment(applicationList[1]!);
  }
  const rollout =
    /^\/containers\/applications\/([^/?#]+)\/rollouts\/([^/?#]+)$/u.exec(
      path,
    );
  return (
    rollout !== null &&
    canonicalEncodedPlatformContainerSegment(rollout[1]!) &&
    canonicalEncodedPlatformContainerSegment(rollout[2]!)
  );
}

function canonicalEncodedPlatformContainerSegment(value: string): boolean {
  try {
    return (
      value.length > 0 &&
      value.length <= 768 &&
      encodeURIComponent(decodeURIComponent(value)) === value
    );
  } catch {
    return false;
  }
}

async function readPlatformContainerNativeJson(
  response: Response,
): Promise<unknown> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    if (!/^[0-9]+$/u.test(contentLength)) {
      throw new Error("native response length invalid");
    }
    const length = Number(contentLength);
    if (
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > NATIVE_CONTAINER_MAX_OUTPUT
    ) {
      throw new Error("native response length invalid");
    }
  }
  if (response.body === null) {
    throw new Error("native response body missing");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.byteLength;
    if (total > NATIVE_CONTAINER_MAX_OUTPUT) {
      await reader.cancel().catch(() => undefined);
      throw new Error("native response too large");
    }
    chunks.push(next.value);
  }
  if (total === 0) throw new Error("native response body missing");
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  ) as unknown;
}

export function platformNativeEnvelope(
  value: unknown,
): Readonly<{ result: unknown; resultInfo: unknown }> {
  if (
    !record(value) ||
    value.success !== true ||
    !Object.hasOwn(value, "result") ||
    !Object.hasOwn(value, "errors") ||
    (value.errors !== null &&
      (!Array.isArray(value.errors) || value.errors.length !== 0)) ||
    !Object.hasOwn(value, "messages") ||
    (value.messages !== null && !Array.isArray(value.messages))
  ) {
    throw new Error("native response envelope invalid");
  }
  return {
    result: value.result,
    resultInfo: Object.hasOwn(value, "result_info") ? value.result_info : null,
  };
}

function platformContainerFallbackDetail(
  summary: Readonly<Record<string, unknown>>,
  detail: unknown,
  requireMismatch: boolean,
): PlatformContainerFallbackProjection {
  if (!record(detail) || !record(detail.configuration)) {
    throw new Error("platform_worker_release_container_detail_invalid");
  }
  const image = detail.configuration.image;
  const hasState = Object.hasOwn(detail, "state");
  const hasActiveRollout =
    Object.hasOwn(detail, "active_rollout_id") &&
    detail.active_rollout_id !== undefined &&
    detail.active_rollout_id !== null;
  if (
    detail.id !== summary.id ||
    detail.name !== summary.name ||
    !platformContainerVersion(detail.version) ||
    !RUNNER_IMAGE.test(String(image)) ||
    (hasState &&
      (!boundedString(detail.state, 64) || detail.state !== summary.state)) ||
    hasActiveRollout ||
    (requireMismatch &&
      detail.version === summary.version &&
      image === summary.image) ||
    (summary.state !== "active" && summary.state !== "ready")
  ) {
    throw new Error("platform_worker_release_container_list_detail_mismatch");
  }
  return {
    id: detail.id as string,
    name: detail.name as string,
    state: summary.state as string,
    image: image as string,
    version: detail.version,
    health: platformContainerVerifiedHealth(detail),
  };
}

function platformContainerNativeApplication(
  value: unknown,
  expectedName: string,
  accountId: string,
): PlatformContainerNativeApplication {
  if (!Array.isArray(value)) {
    throw new Error("platform_worker_release_container_native_application_invalid");
  }
  const matching = value.filter(
    (entry) => record(entry) && entry.name === expectedName,
  );
  const application = matching[0];
  if (
    matching.length !== 1 ||
    !record(application) ||
    !record(application.configuration) ||
    !boundedString(application.id, 256) ||
    application.account_id !== accountId ||
    !platformContainerVersion(application.version) ||
    !RUNNER_IMAGE.test(String(application.configuration.image))
  ) {
    throw new Error("platform_worker_release_container_native_application_invalid");
  }
  let state: string | null = null;
  if (Object.hasOwn(application, "state")) {
    if (application.state !== null && !boundedString(application.state, 64)) {
      throw new Error(
        "platform_worker_release_container_native_application_invalid",
      );
    }
    state = application.state as string | null;
  }
  let rolloutId: string | null = null;
  if (
    Object.hasOwn(application, "active_rollout_id") &&
    application.active_rollout_id !== undefined &&
    application.active_rollout_id !== null
  ) {
    if (!boundedString(application.active_rollout_id, 256)) {
      throw new Error(
        "platform_worker_release_container_native_application_invalid",
      );
    }
    rolloutId = application.active_rollout_id;
  }
  return {
    id: application.id,
    name: application.name as string,
    state,
    image: application.configuration.image as string,
    version: application.version,
    rolloutId,
    health: platformContainerVerifiedHealth(application),
  };
}

function platformContainerNativeRollout(
  value: unknown,
  applicationId: string,
  rolloutId: string,
): PlatformContainerRolloutProof {
  const currentConfiguration = record(value)
    ? value.current_configuration
    : undefined;
  const targetConfiguration = record(value)
    ? value.target_configuration
    : undefined;
  const progress = record(value) ? value.progress : undefined;
  const distribution = record(progress)
    ? progress.version_distribution
    : undefined;
  const steps = record(value) ? value.steps : undefined;
  const step = Array.isArray(steps) ? steps[0] : undefined;
  const stepSize = record(step) ? step.step_size : undefined;
  if (
    !record(value) ||
    value.id !== rolloutId ||
    (Object.hasOwn(value, "application_id") &&
      value.application_id !== applicationId) ||
    value.status !== "completed" ||
    !record(currentConfiguration) ||
    !record(targetConfiguration) ||
    !RUNNER_IMAGE.test(String(currentConfiguration.image)) ||
    !RUNNER_IMAGE.test(String(targetConfiguration.image)) ||
    !platformContainerVersion(value.current_version) ||
    !platformContainerVersion(value.target_version) ||
    !record(progress) ||
    progress.total_steps !== 1 ||
    progress.current_step !== 1 ||
    !positiveSafeInteger(progress.updated_instances) ||
    !positiveSafeInteger(progress.total_instances) ||
    progress.updated_instances !== progress.total_instances ||
    !record(distribution) ||
    distribution.target_version_instances !== progress.total_instances ||
    distribution.current_version_instances !== 0 ||
    distribution.target_version_percentage !== 100 ||
    !Array.isArray(steps) ||
    steps.length !== 1 ||
    !record(step) ||
    !positiveSafeInteger(step.id) ||
    step.status !== "completed" ||
    !record(stepSize) ||
    stepSize.percentage !== 100 ||
    !validPlatformContainerTimestamp(step.completed_at)
  ) {
    throw new Error("platform_worker_release_container_rollout_invalid");
  }
  const health = platformContainerVerifiedHealth(value);
  return {
    id: rolloutId,
    currentImage: currentConfiguration.image as string,
    currentVersion: value.current_version,
    targetImage: targetConfiguration.image as string,
    targetVersion: value.target_version,
    totalInstances: progress.total_instances,
    completedStepId: step.id,
    completedAt: step.completed_at,
    health,
  };
}

function platformContainerVerifiedHealth(
  value: Record<string, unknown>,
): PlatformContainerVerifiedHealth {
  const health = platformContainerHealth(value);
  const topLevelErrors = value.errors;
  const rawHealth = value.health;
  const instances = record(rawHealth) ? rawHealth.instances : undefined;
  const rawHealthy = record(instances) ? instances.healthy : undefined;
  const healthy = rawHealthy === undefined ? null : rawHealthy;
  if (
    (healthy !== null && !nonNegativeInteger(healthy)) ||
    (topLevelErrors !== undefined &&
      topLevelErrors !== null &&
      (!Array.isArray(topLevelErrors) || topLevelErrors.length !== 0)) ||
    health.failed !== 0 ||
    health.starting !== 0 ||
    health.scheduling !== 0 ||
    health.errorCount !== 0
  ) {
    throw new Error("platform_worker_release_container_health_invalid");
  }
  return { ...health, healthy };
}

function assertPlatformContainerRolloutBridge(
  summary: Readonly<Record<string, unknown>>,
  target: PlatformContainerFallbackProjection,
  application: PlatformContainerNativeApplication,
  rollout: PlatformContainerRolloutProof,
): void {
  if (
    rollout.id !== application.rolloutId ||
    rollout.currentImage !== summary.image ||
    rollout.currentVersion !== summary.version ||
    rollout.targetImage !== target.image ||
    rollout.targetVersion !== target.version ||
    !samePlatformContainerVerifiedHealth(application.health, target.health) ||
    !samePlatformContainerVerifiedHealth(rollout.health, target.health)
  ) {
    throw new Error("platform_worker_release_container_rollout_mismatch");
  }
}

function assertPlatformContainerRepeatedBridge(
  firstSummary: Readonly<Record<string, unknown>>,
  firstTarget: PlatformContainerFallbackProjection,
  firstApplication: PlatformContainerNativeApplication,
  firstRollout: PlatformContainerRolloutProof,
  secondSummary: Readonly<Record<string, unknown>>,
  secondTarget: PlatformContainerFallbackProjection,
  secondApplication: PlatformContainerNativeApplication,
  secondRollout: PlatformContainerRolloutProof,
): void {
  const commonUnchanged =
    samePlatformContainerFallbackProjection(firstTarget, secondTarget) &&
    samePlatformContainerRolloutProof(firstRollout, secondRollout) &&
    secondApplication.id === firstApplication.id &&
    secondApplication.name === firstApplication.name &&
    (secondApplication.state === null ||
      secondApplication.state === secondSummary.state) &&
    samePlatformContainerVerifiedHealth(
      secondApplication.health,
      secondTarget.health,
    ) &&
    samePlatformContainerVerifiedHealth(
      secondRollout.health,
      secondTarget.health,
    );
  const unchangedBridge =
    samePlatformContainerSummary(firstSummary, secondSummary) &&
    samePlatformContainerNativeApplication(
      firstApplication,
      secondApplication,
    );
  const convergedTarget =
    secondSummary.id === firstTarget.id &&
    secondSummary.name === firstTarget.name &&
    secondSummary.state === firstTarget.state &&
    secondSummary.image === firstTarget.image &&
    secondSummary.version === firstTarget.version &&
    secondApplication.image === firstTarget.image &&
    secondApplication.version === firstTarget.version &&
    secondApplication.rolloutId === null;
  if (!commonUnchanged || (!unchangedBridge && !convergedTarget)) {
    throw new Error("platform_worker_release_container_repeated_read_mismatch");
  }
}

function samePlatformContainerSummary(
  left: Readonly<Record<string, unknown>>,
  right: Readonly<Record<string, unknown>>,
): boolean {
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.state === right.state &&
    left.image === right.image &&
    left.version === right.version
  );
}

function samePlatformContainerFallbackProjection(
  left: PlatformContainerFallbackProjection,
  right: PlatformContainerFallbackProjection,
): boolean {
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.state === right.state &&
    left.image === right.image &&
    left.version === right.version &&
    samePlatformContainerVerifiedHealth(left.health, right.health)
  );
}

function samePlatformContainerNativeApplication(
  left: PlatformContainerNativeApplication,
  right: PlatformContainerNativeApplication,
): boolean {
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.state === right.state &&
    left.image === right.image &&
    left.version === right.version &&
    left.rolloutId === right.rolloutId &&
    samePlatformContainerVerifiedHealth(left.health, right.health)
  );
}

function samePlatformContainerRolloutProof(
  left: PlatformContainerRolloutProof,
  right: PlatformContainerRolloutProof,
): boolean {
  return (
    left.id === right.id &&
    left.currentImage === right.currentImage &&
    left.currentVersion === right.currentVersion &&
    left.targetImage === right.targetImage &&
    left.targetVersion === right.targetVersion &&
    left.totalInstances === right.totalInstances &&
    left.completedStepId === right.completedStepId &&
    left.completedAt === right.completedAt &&
    samePlatformContainerVerifiedHealth(left.health, right.health)
  );
}

function samePlatformContainerVerifiedHealth(
  left: PlatformContainerVerifiedHealth,
  right: PlatformContainerVerifiedHealth,
): boolean {
  return (
    left.failed === right.failed &&
    left.starting === right.starting &&
    left.scheduling === right.scheduling &&
    left.errorCount === right.errorCount
  );
}

function positiveSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function validPlatformContainerTimestamp(value: unknown): value is string {
  return (
    boundedString(value, 128) && Number.isFinite(Date.parse(value as string))
  );
}

export function parsePlatformContainerDetail(
  summary: Readonly<Record<string, unknown>>,
  detail: unknown,
): PlatformContainerState {
  if (!record(detail) || !record(detail.configuration)) {
    throw new Error("platform_worker_release_container_detail_invalid");
  }
  const image = detail.configuration.image;
  const hasState = Object.hasOwn(detail, "state");
  if (
    detail.id !== summary.id ||
    detail.name !== summary.name ||
    detail.version !== summary.version ||
    image !== summary.image ||
    (hasState &&
      (!boundedString(detail.state, 64) || detail.state !== summary.state)) ||
    !RUNNER_IMAGE.test(String(image))
  ) {
    throw new Error("platform_worker_release_container_list_detail_mismatch");
  }
  const health = platformContainerHealth(detail);
  return {
    id: detail.id as string,
    name: detail.name as string,
    state: summary.state as string,
    image: image as string,
    version: detail.version as string | number,
    hasActiveRollout:
      detail.active_rollout_id !== undefined &&
      detail.active_rollout_id !== null,
    health,
  };
}

function platformContainerHealth(
  detail: Record<string, unknown>,
): PlatformContainerState["health"] {
  const health = detail.health;
  const instances = record(health) ? health.instances : undefined;
  const errors = record(health) ? health.errors : undefined;
  const failed = record(instances) ? instances.failed : undefined;
  const starting = record(instances) ? instances.starting : undefined;
  const scheduling = record(instances) ? instances.scheduling : undefined;
  if (
    !nonNegativeInteger(failed) ||
    !nonNegativeInteger(starting) ||
    !nonNegativeInteger(scheduling) ||
    !Array.isArray(errors)
  ) {
    throw new Error("platform_worker_release_container_health_invalid");
  }
  return { failed, starting, scheduling, errorCount: errors.length };
}

function validPlatformContainerState(value: unknown): value is PlatformContainerState {
  return (
    record(value) &&
    boundedString(value.id, 256) &&
    boundedString(value.name, 256) &&
    boundedString(value.state, 64) &&
    RUNNER_IMAGE.test(String(value.image)) &&
    platformContainerVersion(value.version) &&
    typeof value.hasActiveRollout === "boolean" &&
    record(value.health) &&
    nonNegativeInteger(value.health.failed) &&
    nonNegativeInteger(value.health.starting) &&
    nonNegativeInteger(value.health.scheduling) &&
    nonNegativeInteger(value.health.errorCount)
  );
}

function platformContainerVersion(value: unknown): value is string | number {
  return (
    (typeof value === "number" && Number.isFinite(value)) ||
    boundedString(value, 128)
  );
}

function nonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function assertPlatformContainerComplete(
  state: PlatformContainerState,
  expectedImage = state.image,
): void {
  if (
    state.image !== expectedImage ||
    (state.state !== "active" && state.state !== "ready") ||
    state.hasActiveRollout ||
    state.health.failed !== 0 ||
    state.health.starting !== 0 ||
    state.health.scheduling !== 0 ||
    state.health.errorCount !== 0
  ) {
    throw new Error("platform_worker_release_container_not_ready");
  }
}

/**
 * Bind the sole forward upload to the exact Container closure captured in the
 * reviewed plan. The matching read belongs immediately before upload.
 * Only startup counters can justify waiting and refreshing the authority.
 */
export async function withPlatformForwardContainerPreflight<T>(
  predecessor: PlatformContainerState,
  readCurrent: () => Promise<PlatformContainerState>,
  upload: () => Promise<T>,
  refreshBeforeRetry?: () => Promise<void>,
): Promise<T> {
  assertPlatformContainerComplete(predecessor);
  for (let attempt = 0; attempt <= 3; attempt++) {
    const current = await readCurrent();
    const { starting, scheduling, failed, errorCount } = current.health;
    if (
      current.id !== predecessor.id ||
      current.name !== predecessor.name ||
      current.state !== predecessor.state ||
      current.image !== predecessor.image ||
      current.version !== predecessor.version ||
      current.hasActiveRollout !== predecessor.hasActiveRollout ||
      failed !== 0 ||
      errorCount !== 0 ||
      !nonNegativeInteger(starting) ||
      !nonNegativeInteger(scheduling)
    ) break;
    if (starting === 0 && scheduling === 0) return upload();
    if (!refreshBeforeRetry || attempt === 3) break;
    await refreshBeforeRetry();
  }
  throw new Error("platform_worker_release_predecessor_container_drift");
}

export function assertPlatformRestoreCandidate(
  state: PlatformContainerState,
  predecessor: PlatformContainerState,
  forwardImage: string,
): void {
  if (
    state.id !== predecessor.id ||
    state.name !== predecessor.name
  ) {
    throw new Error("platform_worker_restore_container_identity_changed");
  }
  if (
    !RUNNER_IMAGE.test(forwardImage) ||
    (state.image !== forwardImage && state.image !== predecessor.image)
  ) {
    throw new Error("platform_worker_restore_container_image_changed");
  }
}

async function waitForPlatformContainer(
  configPath: string,
  environment: PlatformEnvironment,
  expectedImage: string,
  command: PlatformReleaseCommand = requiredCommand,
  predecessor?: PlatformContainerState,
): Promise<PlatformContainerState> {
  return waitForPlatformContainerReadback(
    expectedImage,
    () => readPlatformContainer(configPath, environment, command),
    Bun.sleep,
    predecessor,
  );
}

export async function waitForPlatformContainerReadback(
  expectedImage: string,
  read: () => Promise<PlatformContainerState>,
  wait: (milliseconds: number) => Promise<void> = Bun.sleep,
  predecessor?: Pick<PlatformContainerState, "id" | "name" | "image">,
): Promise<PlatformContainerState> {
  const imageChange = predecessor && predecessor.image !== expectedImage
    ? predecessor
    : undefined;
  const normalRetryDelays = Array<number>(35).fill(5_000);
  // Allow up to the documented 15-minute instance drain plus a minute for
  // startup and readback when the reviewed plan changes the immutable image.
  const retryDelays = imageChange
    ? [...normalRetryDelays, ...Array<number>(52).fill(15_000), 5_000]
    : normalRetryDelays;
  const deadline = imageChange ? performance.now() + 16 * 60_000 : Infinity;
  for (const nextDelay of [...retryDelays, undefined]) {
    try {
      const state = await read();
      if (imageChange) {
        if (
          state.id !== imageChange.id ||
          state.name !== imageChange.name ||
          (state.image !== imageChange.image && state.image !== expectedImage)
        ) {
          throw new Error("platform_worker_release_container_rollout_mismatch");
        }
        if (state.health.failed !== 0 || state.health.errorCount !== 0) {
          throw new Error("platform_worker_release_container_rollout_failed");
        }
      }
      assertPlatformContainerComplete(state, expectedImage);
      return state;
    } catch (error) {
      const retryable =
        error instanceof Error &&
        (error.message === "platform_worker_release_container_list_detail_mismatch" ||
          error.message === "platform_worker_release_container_not_ready");
      const remaining = Math.floor(deadline - performance.now());
      if (!retryable || nextDelay === undefined || remaining <= 0) throw error;
      await wait(Math.min(nextDelay, remaining));
      if (performance.now() >= deadline) throw error;
    }
  }
  throw new Error("platform_worker_release_container_not_ready");
}

async function waitForExactServingVersion(
  config: string,
  expectedVersionId: string,
  predecessorVersionId: string,
  command: PlatformReleaseCommand = requiredCommand,
  retry: {
    delays: readonly number[];
    wait?: (milliseconds: number) => Promise<void>;
  } = { delays: [1_000, 2_000, 3_000, 4_000, 5_000, 6_000, 7_000] },
): Promise<string> {
  const wait = retry.wait ?? Bun.sleep;
  for (const delay of [...retry.delays, undefined]) {
    const current = await readServingVersion(config, command);
    if (current === expectedVersionId) return current;
    if (current !== predecessorVersionId) {
      throw new Error("platform_worker_release_concurrent_version");
    }
    if (delay === undefined) break;
    await wait(delay);
  }
  throw new Error("platform_worker_release_predecessor_unchanged");
}

function platformReadbackHeaders(
  environment: PlatformEnvironment,
  variables: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const headers: Record<string, string> = { "cache-control": "no-cache" };
  if (environment !== "staging") return headers;
  const id = variables.TAKOSUMI_STAGING_ACCESS_CLIENT_ID;
  const secret = variables.TAKOSUMI_STAGING_ACCESS_CLIENT_SECRET;
  if (id === undefined && secret === undefined) return headers;
  const headerValue = /^[\x21-\x7e]+$/u;
  if (!id || !secret || !headerValue.test(id) || !headerValue.test(secret)) {
    throw new Error("platform_worker_release_staging_access_credentials_invalid");
  }
  headers["CF-Access-Client-Id"] = id;
  headers["CF-Access-Client-Secret"] = secret;
  return headers;
}

export type PlatformPublicReadbackOptions = Readonly<{
  readonly expectHostedDiscovery?: boolean | "either";
}>;

export async function verifyPublicReadback(
  environment: PlatformEnvironment,
  expectedVersionId: string,
  fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch,
  variables: Readonly<Record<string, string | undefined>> = process.env,
  options?: PlatformPublicReadbackOptions,
): Promise<void> {
  const target = platformTargetForEnvironment(environment);
  const headers = platformReadbackHeaders(environment, variables);
  const expectHosted = options?.expectHostedDiscovery ?? true;
  for (const path of ["/", "/.well-known/takosumi"] as const) {
    let matched = false;
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      try {
        const response = await fetcher(`${target.origin}${path}`, {
          headers,
          redirect: "manual",
        });
        if (
          response.status === 200 &&
          response.headers.get("x-takosumi-version-id") === expectedVersionId
        ) {
          if (path === "/") matched = true;
          else {
            const discovery = (await response.json()) as unknown;
            matched = expectHosted === true
              ? hasHostedDiscovery(discovery, target.origin)
              : expectHosted === false
              ? hasCorePlatformDiscovery(discovery, target.origin)
              : hasHostedDiscovery(discovery, target.origin) ||
                hasCorePlatformDiscovery(discovery, target.origin);
          }
        }
        if (matched) break;
      } catch {
        // Readback retries only; the publication is never retried.
      }
      if (attempt < 8) await Bun.sleep(attempt * 1_000);
    }
    if (!matched)
      throw new Error("platform_worker_release_public_readback_invalid");
  }
}

export function hasHostedDiscovery(value: unknown, origin: string): boolean {
  if (
    !record(value) ||
    !record(value.endpoints) ||
    !record(value.endpoints.extensions)
  ) {
    return false;
  }
  const extensions = value.endpoints.extensions;
  return (
    extensions["openai.models.v1"] === `${origin}/api/v1/ai` &&
    extensions["openai.chat-completions.v1"] === `${origin}/api/v1/ai`
  );
}

export function hasCorePlatformDiscovery(
  value: unknown,
  origin: string,
): boolean {
  if (
    !record(value) ||
    value.product !== "takosumi" ||
    !record(value.endpoints) ||
    value.endpoints.api !== `${origin}/api/v1` ||
    value.endpoints.capabilities !== `${origin}/api/v1/capabilities`
  ) {
    return false;
  }
  if (value.endpoints.extensions !== undefined) {
    if (!record(value.endpoints.extensions)) return false;
    const extensions = value.endpoints.extensions;
    if (
      extensions["openai.models.v1"] !== undefined ||
      extensions["openai.chat-completions.v1"] !== undefined ||
      extensions["takosumi.account.subscription.v1"] !== undefined ||
      extensions["hosted-resource.inventory.v1"] !== undefined
    ) {
      return false;
    }
  }
  return true;
}

function nextAccountOnly(descriptors: unknown): boolean {
  if (!Array.isArray(descriptors) || descriptors.length !== 1) return false;
  const route = descriptors[0];
  return matchesHostedWorkspaceBillingRoute(route) &&
    route.contributions[0].href === "/api/v1/billing/account";
}

function configExpectsHostedExtensions(source: string): boolean {
  try {
    const parsed = Bun.TOML.parse(source) as Record<string, unknown>;
    const vars = parsed.vars as Record<string, unknown> | undefined;
    const descriptors = JSON.parse(
      String(vars?.TAKOSUMI_PLATFORM_EXTENSIONS),
    ) as unknown;
    return Array.isArray(descriptors) && descriptors.length > 0 && !nextAccountOnly(descriptors);
  } catch {
    return true;
  }
}

export function assertConfigTargetsSource(
  source: string,
  environment: PlatformEnvironment,
): void {
  const target = platformTargetForEnvironment(environment);
  // A realized config carries identity, not paths. `main` and the asset
  // directory are injected by this tool from the commit the config's source pin
  // names; a config that states them instead names a directory on one machine
  // and cannot say which commit it meant.
  assertPlatformReleaseConfigPathless(source);
  const name = /^name\s*=\s*"([^"]+)"\s*$/mu.exec(source)?.[1];
  const configuredEnvironment =
    /^TAKOSUMI_ENVIRONMENT\s*=\s*"([^"]+)"\s*$/mu.exec(source)?.[1];
  const services = [
    ...source.matchAll(
      /\[\[services\]\]\s+binding\s*=\s*"([^"]+)"\s+service\s*=\s*"([^"]+)"/gmu,
    ),
  ];
  const hostedServices = services.filter((entry) => entry[1] === "HOSTED");
  let hostedRouteValid = false;
  let versionMetadataValid = false;
  let requestSignalEnabled = false;
  let publicOriginAnswerValid = false;
  let handlerKeysBound = false;
  let externalOidcMode = false;
  try {
    const parsed = Bun.TOML.parse(source) as Record<string, unknown>;
    capsuleOwnerConfigured(parsed, environment);
    federatedAssertionConfigured(parsed, environment);
    executionHostConfigured(parsed, environment);
    webBillingConfigured(parsed, environment);
    customerRunnerPinFromConfig(parsed, environment);
    runnerBillingScope(parsed, environment);
    const compatibilityFlags = parsed.compatibility_flags;
    requestSignalEnabled =
      Array.isArray(compatibilityFlags) &&
      compatibilityFlags.some((flag) => flag === "enable_request_signal");
    const versionMetadata = parsed.version_metadata;
    versionMetadataValid =
      record(versionMetadata) &&
      versionMetadata.binding === "TAKOSUMI_VERSION_METADATA";
    const vars = parsed.vars as Record<string, unknown> | undefined;
    externalOidcMode =
      typeof vars?.TAKOSUMI_SHARED_AUTH_ISSUER === "string" &&
      vars.TAKOSUMI_SHARED_AUTH_ISSUER.trim().length > 0;
    if (externalOidcMode) {
      const declaredServices = Array.isArray(parsed.services) ? parsed.services : [];
      if (declaredServices.some((entry) =>
        !isCapsuleOwnerBinding(entry) && !isFederatedAssertionBinding(entry) && !isExecutionHostBinding(entry) &&
        !isWebBillingBinding(entry) &&
        !(environment === "staging" && record(entry) && entry.binding === CUSTOMER_RUNNER_PLATFORM_BINDING &&
          entry.service === CUSTOMER_RUNNER_HOST_SERVICE && entry.entrypoint === undefined))) {
        throw new Error("platform_worker_release_config_source_invalid");
      }
    }
    if (vars?.TAKOSUMI_NEXT_MANAGEMENT_AUTHORIZATION !== undefined) {
      throw new Error("platform_worker_release_config_source_invalid");
    }
    if (vars?.TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN !== undefined) {
      if (
        typeof vars.TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN !== "string" ||
        !parseStandaloneAccountOrigin(
          vars.TAKOSUMI_STANDALONE_ACCOUNT_ORIGIN,
          target.origin,
          { allowWorkersDev: environment === "staging" },
        )
      ) {
        throw new Error("platform_worker_release_config_source_invalid");
      }
    }
    if (vars?.TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS !== undefined) {
      if (typeof vars.TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS !== "string") {
        throw new Error("platform_worker_release_config_source_invalid");
      }
      parseTakoformV1PresetHosts(vars.TAKOSUMI_TAKOFORM_V1_PRESET_HOSTS, {
        allowWorkersDev: environment === "staging",
      });
    }
    const descriptors = JSON.parse(
      String(vars?.TAKOSUMI_PLATFORM_EXTENSIONS),
    ) as unknown;
    if (Array.isArray(descriptors)) {
      if (descriptors.length === 0) {
        // Free-tier / extensionless platform configs explicitly declare
        // `TAKOSUMI_PLATFORM_EXTENSIONS = "[]"` (zero legacy hosted extensions)
        // while keeping the required Worker bindings and metadata checks above.
        hostedRouteValid = true;
        publicOriginAnswerValid = true;
        handlerKeysBound = true;
      } else {
        const hosted = descriptors.filter(
          (entry) =>
            entry &&
            typeof entry === "object" &&
            !Array.isArray(entry) &&
            (entry as Record<string, unknown>).handlerKey === "HOSTED",
        );
        const sharedAuthStagingBillingEnabled =
          environment === "staging" &&
          vars?.TAKOSUMI_SHARED_AUTH_PROFILE === "shared-account" &&
          vars?.TAKOSUMI_SHARED_AUTH_ORIGIN ===
            "https://app-staging.takosumi.com";
        const accountOnly = sharedAuthStagingBillingEnabled && nextAccountOnly(descriptors);
        const billingRouteValid =
          hosted.length === 3 &&
          sharedAuthStagingBillingEnabled &&
          hosted.some(matchesHostedWorkspaceBillingRoute);
        if (billingRouteValid || accountOnly) {
          // The runtime owns complete route parsing and merge policy. Apply it
          // only when admitting this new third route so legacy two-route configs
          // retain their established release validation behavior.
          platformExtensionRoutes({
            TAKOSUMI_PLATFORM_EXTENSIONS: descriptors,
            TAKOSUMI_SHARED_AUTH_PROFILE:
              vars?.TAKOSUMI_SHARED_AUTH_PROFILE as string,
            TAKOSUMI_SHARED_AUTH_ORIGIN:
              vars?.TAKOSUMI_SHARED_AUTH_ORIGIN as string,
          });
        }
        hostedRouteValid = accountOnly || (
          (hosted.length === 2 || billingRouteValid) &&
          hosted.some(matchesHostedSponsorshipRoute) &&
          hosted.some(matchesHostedAiRoute));
        // `capsulePublicOriginFromPlatformExtensions` throws when more than one
        // route answers the public-origin question, because a Capsule has one
        // public origin and array order is not an authority for splitting it. A
        // released Worker that throws there cannot plan any Capsule needing its
        // own origin, so the release refuses the composition instead.
        const publicOriginAnswers = descriptors.filter((entry) =>
          declaresPublicInputExchange(entry)
        ).length;
        const exactLegacyBroker = hosted.some((entry) =>
          matchesHostedSponsorshipRoute(entry) && record(entry) &&
          isHostedLegacyProviderCredentialBrokerShape(entry.providerCredentialBroker)
        );
        publicOriginAnswerValid = accountOnly || exactLegacyBroker
          ? publicOriginAnswers === 0
          : publicOriginAnswers === 1;
        // Every descriptor dispatches through a bound service. A handlerKey with
        // no `[[services]]` binding of that exact name is an unroutable route
        // that only fails on the first real request after the upload.
        const declaredBindings = new Set(services.map((entry) => entry[1]));
        handlerKeysBound = descriptors.every(
          (entry) =>
            record(entry) &&
            typeof entry.handlerKey === "string" &&
            declaredBindings.has(entry.handlerKey),
        );
      }
    }
  } catch {
    hostedRouteValid = false;
    publicOriginAnswerValid = false;
    handlerKeysBound = false;
  }
  const hostedBindingValid = externalOidcMode
    ? hostedServices.length === 0
    : hostedServices.length === 1 && hostedServices[0]?.[2] === target.hostedService;
  if (
    name !== target.workerName ||
    configuredEnvironment !== environment ||
    !hostedBindingValid ||
    !hostedRouteValid ||
    !publicOriginAnswerValid ||
    !handlerKeysBound ||
    !versionMetadataValid ||
    !requestSignalEnabled
  ) {
    throw new Error("platform_worker_release_config_source_invalid");
  }
}

/**
 * Whether a realized descriptor claims it can answer the Capsule public-origin
 * question. Mirrors `brokerAnswersPublicOrigin` in
 * `deploy/platform/platform_extension_provider_credentials.ts`: the declaration
 * is the presence of `publicInputExchangePath`, not the capability list.
 */
function declaresPublicInputExchange(value: unknown): boolean {
  if (!record(value)) return false;
  const broker = value.providerCredentialBroker;
  return record(broker) && typeof broker.publicInputExchangePath === "string";
}

function matchesHostedSponsorshipRoute(value: unknown): boolean {
  if (!record(value)) return false;
  const legacyKeys = [
    "authDelivery", "basePath", "handlerKey", "id", "ownsPathSubtree",
    "providerCredentialBroker", "runCredential", "workspaceContext",
  ];
  const keys = Object.keys(value).sort();
  const legacy = JSON.stringify(keys) === JSON.stringify([...legacyKeys].sort());
  const inventory = JSON.stringify(keys) === JSON.stringify([
    ...legacyKeys, "capabilities", "contributions", "requestScopeRules", "selfServicePatScopes",
  ].sort()) && matchesHostedNativeResourceInventory(value);
  return (
    (legacy || inventory) &&
    value.id === "takosumi-hosted-sponsorship" &&
    value.basePath === "/api/v1/account/subscription" &&
    value.handlerKey === "HOSTED" &&
    value.authDelivery === "context" &&
    value.ownsPathSubtree === true &&
    value.workspaceContext === "query-required" &&
    matchesHostedRunCredential(value.runCredential) &&
    matchesHostedProviderCredentialBroker(value.providerCredentialBroker)
  );
}

function matchesHostedNativeResourceInventory(value: Record<string, unknown>): boolean {
  if (
    JSON.stringify(value.capabilities) !== JSON.stringify([
      "takosumi.account.subscription.v1", "hosted-resource.inventory.v1",
    ]) ||
    JSON.stringify(value.selfServicePatScopes) !== JSON.stringify(["resources:read"]) ||
    JSON.stringify(value.requestScopeRules) !== JSON.stringify([
      { path: "/resources", methods: ["GET"], requiredScopes: ["resources:read"] },
    ]) ||
    !Array.isArray(value.contributions) || value.contributions.length !== 1
  ) return false;
  const contribution = value.contributions[0];
  if (!record(contribution) ||
    contribution.id !== "takoserver-hosted-resources" ||
    contribution.slot !== "workspace.hosted-resources" ||
    contribution.href !== "/api/v1/account/subscription/resources" ||
    contribution.presentation !== "native") return false;
  try {
    // Use the runtime's existing parser for display metadata and route grammar.
    // Scope, verb, contribution identity and destination stay closed above.
    platformExtensionRoutes({ TAKOSUMI_PLATFORM_EXTENSIONS: [value] });
    return true;
  } catch {
    return false;
  }
}

function matchesHostedAiRoute(value: unknown): boolean {
  if (!record(value)) return false;
  return (
    JSON.stringify(Object.keys(value).sort()) ===
      JSON.stringify(
        [
          "authDelivery",
          "basePath",
          "capabilities",
          "handlerKey",
          "id",
          "ownsPathSubtree",
          "requestScopeRules",
          "selfServicePatScopes",
          "workspaceContext",
        ].sort(),
      ) &&
    value.id === "takosumi-ai" &&
    value.basePath === "/api/v1/ai" &&
    value.handlerKey === "HOSTED" &&
    value.authDelivery === "context" &&
    value.ownsPathSubtree === true &&
    value.workspaceContext === "query-optional" &&
    JSON.stringify(value.selfServicePatScopes) ===
      JSON.stringify(["ai.models.read", "ai.chat"]) &&
    JSON.stringify(value.requestScopeRules) ===
      JSON.stringify([
        {
          path: "/models",
          methods: ["GET"],
          requiredScopes: ["ai.models.read"],
        },
        {
          path: "/chat/completions",
          methods: ["POST"],
          requiredScopes: ["ai.chat"],
        },
      ]) &&
    JSON.stringify(value.capabilities) ===
      JSON.stringify(["openai.models.v1", "openai.chat-completions.v1"])
  );
}

function matchesHostedWorkspaceBillingRoute(value: unknown): boolean {
  if (!record(value)) return false;
  const exactKeys = (candidate: Record<string, unknown>, keys: readonly string[]) =>
    JSON.stringify(Object.keys(candidate).sort()) ===
    JSON.stringify([...keys].sort());
  if (
    !exactKeys(value, [
      "authDelivery",
      "authMode",
      "basePath",
      "contributions",
      "handlerKey",
      "id",
      "ownsPathSubtree",
      "workspaceContext",
    ]) ||
    value.id !== "hosted-workspace-billing" ||
    value.basePath !== "/api/v1/billing" ||
    value.handlerKey !== "HOSTED" ||
    value.authMode !== "platform" ||
    value.authDelivery !== "context" ||
    value.workspaceContext !== "query-required" ||
    value.ownsPathSubtree !== true ||
    !Array.isArray(value.contributions) ||
    value.contributions.length !== 1
  ) {
    return false;
  }
  const contribution = value.contributions[0];
  return (
    record(contribution) &&
    exactKeys(contribution, ["href", "id", "label", "labels", "presentation", "slot"]) &&
    contribution.id === "hosted-workspace-billing" &&
    contribution.slot === "workspace.billing" &&
    (contribution.href === "/api/v1/billing" ||
      contribution.href === "/api/v1/billing/account") &&
    contribution.presentation === "link" &&
    contribution.label === "使用量と課金" &&
    record(contribution.labels) &&
    exactKeys(contribution.labels, ["en", "ja"]) &&
    contribution.labels.en === "Usage and billing" &&
    contribution.labels.ja === "使用量と課金"
  );
}

function matchesHostedRunCredential(value: unknown): boolean {
  if (!record(value)) return false;
  return (
    JSON.stringify(Object.keys(value).sort()) ===
      JSON.stringify(["audience", "requiredScopes"]) &&
    value.audience === "takosumi-hosted.takoform.v1" &&
    Array.isArray(value.requiredScopes) &&
    value.requiredScopes.length === 1 &&
    value.requiredScopes[0] === "takoform.run"
  );
}

/**
 * The realized sponsorship broker, pinned byte-for-byte. Renewable delivery
 * must use a second fixed Connection: flipping the existing id's installed
 * broker mode would invalidate every previously pinned static Connection.
 *
 * Public-input/runtime-input fields are an exact optional protocol bundle.
 * The existing seven-key broker keeps run-issued credentials without claiming
 * either newer capability. Ordinary BYOC does not depend on that bundle;
 * Capsules requiring those capabilities still fail closed in the runtime.
 * Never advertise the bundle before the exact Hosted backend supports it.
 */
function isHostedLegacyProviderCredentialBrokerShape(value: unknown): boolean {
  return record(value) && JSON.stringify(Object.keys(value).sort()) ===
    JSON.stringify([
      "connectionId", "displayName", "envNames", "exchangePath",
      "providerSource", "recipeId", "runCredentialSettings",
    ].sort());
}

function matchesHostedProviderCredentialBroker(value: unknown): boolean {
  if (!record(value)) return false;
  const legacyKeys = [
    "connectionId",
    "displayName",
    "envNames",
    "exchangePath",
    "providerSource",
    "publicInputCapabilities",
    "publicInputExchangePath",
    "recipeId",
    "runCredentialSettings",
    "runtimeInputs",
  ];
  const keys = Object.keys(value).sort();
  const exactLegacyShape = isHostedLegacyProviderCredentialBrokerShape(value);
  const exactProtocolShape =
    JSON.stringify(keys) === JSON.stringify([...legacyKeys].sort());
  const exactRenewableShape =
    JSON.stringify(keys) ===
    JSON.stringify([...legacyKeys, "renewableConnectionId", "renewableEnv"].sort());
  return (
    (exactLegacyShape || exactProtocolShape || exactRenewableShape) &&
    (!exactRenewableShape ||
      (value.renewableConnectionId === "conn_takoserverTakoformRenew01" &&
        matchesHostedRenewableEnvDescriptor(
          value.renewableEnv,
          value.envNames,
          value.providerSource,
        ))) &&
    (exactLegacyShape || (
      value.publicInputExchangePath === "/public-inputs/http-endpoint" &&
      Array.isArray(value.publicInputCapabilities) &&
      JSON.stringify(value.publicInputCapabilities) ===
        JSON.stringify(["http_endpoint_url"]) &&
      matchesHostedRuntimeInputs(value.runtimeInputs)
    )) &&
    value.connectionId === "conn_takoserverTakoform01" &&
    value.recipeId === "takoserver-takoform-run-v1" &&
    value.providerSource === "registry.terraform.io/tako0614/takoform" &&
    value.displayName === "Takoserver" &&
    value.exchangePath === "/provider-credentials/takoform" &&
    record(value.runCredentialSettings) &&
    JSON.stringify(value.runCredentialSettings) ===
      JSON.stringify({ requiredAvailableMinor: 2300 }) &&
    Array.isArray(value.envNames) &&
    value.envNames.length === 3 &&
    value.envNames.every(
      (name) =>
        typeof name === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(name),
    ) &&
    new Set(value.envNames).size === value.envNames.length
  );
}

type ReferenceProviderRenewableEnvCapability =
  (typeof REFERENCE_PROVIDER_RENEWABLE_ENV_CAPABILITIES)[number];

export function matchesHostedRenewableEnvDescriptor(
  value: unknown,
  envNames: unknown,
  providerSource: unknown,
  capabilities: readonly ReferenceProviderRenewableEnvCapability[] =
    REFERENCE_PROVIDER_RENEWABLE_ENV_CAPABILITIES,
): boolean {
  if (!record(value) || !Array.isArray(envNames) || typeof providerSource !== "string") {
    return false;
  }
  const matches = capabilities.filter(
    (capability) => capability.terraformSource.includes(providerSource),
  );
  if (matches.length !== 1) return false;
  const expected = matches[0]?.renewableEnv;
  return (
    isCredentialRecipeRenewableEnv(expected) &&
    JSON.stringify(Object.keys(value).sort()) ===
      JSON.stringify(
        ["fileEnvName", "minimumProviderVersion", "sourceEnvName"].sort(),
      ) &&
    value.sourceEnvName === expected.sourceEnvName &&
    value.fileEnvName === expected.fileEnvName &&
    value.minimumProviderVersion === expected.minimumProviderVersion &&
    envNames.includes(expected.sourceEnvName) &&
    !envNames.includes(expected.fileEnvName)
  );
}

/**
 * The run-scoped sensitive-input protocol descriptor, pinned exactly.
 *
 * It is value-free by contract: it names only the two provider-block arguments
 * and the exact provider version floor at which they exist. Pinning it here
 * keeps the released platform's broker Connection and this repository's own
 * reference recipe catalog on one protocol; a drifted argument name would make
 * every runtime-input plan fail with `Unsupported argument` in production.
 */
function matchesHostedRuntimeInputs(value: unknown): boolean {
  if (!record(value)) return false;
  return (
    JSON.stringify(Object.keys(value).sort()) ===
      JSON.stringify(
        [
          "contract",
          "mapArgument",
          "minimumProviderVersion",
          "nonceArgument",
        ].sort(),
      ) &&
    value.contract === "takosumi.provider-runtime-inputs/v1" &&
    value.nonceArgument === "runtime_input_nonce" &&
    value.mapArgument === "runtime_inputs" &&
    value.minimumProviderVersion === "4.0.0"
  );
}

export function remoteBranchContainsCommit(
  output: string,
  branch: string,
  commit: string,
): boolean {
  if (branch === "HEAD") return false;
  const expectedRef = `refs/heads/${branch}`;
  return output.split("\n").some((line) => {
    const fields = line.trim().split(/\s+/u);
    return fields.length === 2 && fields[0] === commit && fields[1] === expectedRef;
  });
}

/**
 * Official platform releases require clean, attached source at the exact tip
 * of its pushed branch. Staging may use a feature branch; production first
 * applies the shared production-routine class and additionally requires the
 * freshly advertised remote default branch at its exact tip.
 */
export async function assertCleanAndPushed(
  root: string = ROOT,
  environment: PlatformEnvironment = "production",
): Promise<void> {
  if (environment === "production") {
    const answer = await lineageVerdict("production-routine", { cwd: root });
    if (answer.verdict !== "accept") {
      throw new Error(
        answer.reason === "dirty-worktree"
          ? "platform_worker_release_source_dirty"
          : "platform_worker_release_source_not_pushed",
      );
    }
  } else {
    let status: string;
    try {
      status = gitAt(root, ["status", "--porcelain=v1", "--untracked-files=all"]);
    } catch {
      throw new Error("platform_worker_release_source_not_pushed");
    }
    if (status.trim()) throw new Error("platform_worker_release_source_dirty");
  }
  try {
    const commit = gitAt(root, ["--no-replace-objects", "rev-parse", "HEAD"]).trim();
    const branch = gitAt(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).trim();
    const tracked = gitAt(root, [
      "--no-replace-objects",
      "rev-parse",
      "--verify",
      `refs/remotes/origin/${branch}`,
    ]).trim();
    const remote = gitAt(root, environment === "production"
      ? ["ls-remote", "--symref", "origin", "HEAD", `refs/heads/${branch}`]
      : ["ls-remote", "--exit-code", "origin", `refs/heads/${branch}`]);
    if (!COMMIT.test(commit) || !branch || tracked !== commit ||
        !remoteBranchContainsCommit(remote, branch, commit)) {
      throw new Error("platform_worker_release_source_not_pushed");
    }
    if (environment === "production") {
      const remoteHead = parseRemoteDefaultBranch(remote);
      if (remoteHead.branch !== branch || remoteHead.commit !== commit) {
        throw new Error("platform_worker_release_source_not_pushed");
      }
    }
  } catch {
    throw new Error("platform_worker_release_source_not_pushed");
  }
}

function assertReadableConfig(path: string): void {
  const status = lstatSync(path);
  if (
    !status.isFile() ||
    status.isSymbolicLink() ||
    realpathSync(path) !== path
  ) {
    throw new Error("platform_worker_release_config_invalid");
  }
}

function readStablePhysicalBytes(path: string, errorCode: string): Uint8Array {
  try {
    return readStablePhysicalAsset(path, {});
  } catch {
    throw new Error(errorCode);
  }
}

function assertPrivateFile(path: string): void {
  assertOutsideGitWorktree(path);
  const status = lstatSync(path);
  if (
    !status.isFile() ||
    status.isSymbolicLink() ||
    status.nlink !== 1 ||
    status.uid !== process.getuid?.() ||
    (status.mode & 0o777) !== 0o600 ||
    realpathSync(path) !== path
  ) {
    throw new Error("platform_worker_release_private_file_invalid");
  }
}

function assertExternalAbsent(path: string): void {
  if (insideRoot(path))
    throw new Error("platform_worker_release_output_must_be_external");
  assertOutsideGitWorktree(path);
  const parent = dirname(path);
  const status = lstatSync(parent);
  if (
    !status.isDirectory() ||
    status.isSymbolicLink() ||
    status.uid !== process.getuid?.() ||
    (status.mode & 0o077) !== 0 ||
    realpathSync(parent) !== parent
  ) {
    throw new Error("platform_worker_release_output_parent_invalid");
  }
  try {
    lstatSync(path);
    throw new Error("platform_worker_release_output_exists");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function assertOutsideGitWorktree(path: string): void {
  let cursor = dirname(resolve(path));
  for (;;) {
    try {
      lstatSync(join(cursor, ".git"));
      throw new Error("platform_worker_release_output_must_be_globally_external");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = dirname(cursor);
    if (parent === cursor) return;
    cursor = parent;
  }
}

function writePrivate(path: string, bytes: Uint8Array): void {
  const descriptor = openSync(
    path,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    fchmodSync(descriptor, 0o600);
    const before = fstatSync(descriptor, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) {
      throw new Error("platform_worker_release_private_file_invalid");
    }
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
    const after = fstatSync(descriptor, { bigint: true });
    const pathAfter = lstatSync(path, { bigint: true });
    if (
      !sameInodeIdentity(before, after) ||
      !samePhysicalIdentity(after, pathAfter)
    ) {
      throw new Error("platform_worker_release_private_file_invalid");
    }
  } finally {
    closeSync(descriptor);
  }
  const parent = openSync(
    dirname(path),
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
}

/** Rewrite a previously-created private file without replacing its inode. */
function rewritePrivate(path: string, bytes: Uint8Array): void {
  assertPrivateFile(path);
  const pathBefore = lstatSync(path, { bigint: true });
  const descriptor = openSync(
    path,
    constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW,
  );
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (!sameInodeIdentity(pathBefore, opened)) {
      throw new Error("platform_worker_release_private_file_invalid");
    }
    fchmodSync(descriptor, 0o600);
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
    const after = fstatSync(descriptor, { bigint: true });
    const pathAfter = lstatSync(path, { bigint: true });
    if (
      !sameInodeIdentity(pathBefore, after) ||
      !sameInodeIdentity(pathBefore, pathAfter) ||
      (pathAfter.mode & 0o777n) !== 0o600n ||
      realpathSync(path) !== path
    ) {
      throw new Error("platform_worker_release_private_file_invalid");
    }
  } finally {
    closeSync(descriptor);
  }
  syncDirectory(dirname(path));
}

/** The startup poll has no stdin and shares one countdown across provider reads. */
export function runPlatformStartupRead(
  argv: readonly string[],
  timeoutMs: number,
  cwd?: string,
  environment?: Record<string, string>,
): Promise<CommandResult> {
  return requiredCommand(argv, undefined, cwd, environment, timeoutMs);
}

async function requiredCommand(
  argv: readonly string[],
  stdin?: Uint8Array,
  cwd = ROOT,
  environment = childEnvironment(),
  timeoutMs?: number,
): Promise<CommandResult> {
  const pipeDeadline = timeoutMs === undefined ? undefined : new AbortController();
  const separateGroup = pipeDeadline !== undefined && process.platform !== "win32";
  const child = Bun.spawn([...argv], {
    cwd,
    stdin: stdin === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: environment,
    detached: separateGroup,
  });
  if (stdin !== undefined) {
    if (!child.stdin)
      throw new Error("platform_worker_release_stdin_unavailable");
    child.stdin.write(stdin);
    child.stdin.end();
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    pipeDeadline?.abort();
    // The Wrangler launcher forwards SIGTERM but not SIGKILL. Stop its
    // process group, and release our pipe readers even if a child kept a pipe.
    if (separateGroup) {
      try {
        process.kill(-child.pid, "SIGKILL");
        return;
      } catch {
        // The group may already have exited.
      }
    }
    child.kill("SIGKILL");
  }, timeoutMs ?? COMMAND_TIMEOUT_MS);
  const readOutput = (stream: ReadableStream<Uint8Array>) => {
    const body = pipeDeadline
      ? stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal: pipeDeadline.signal })
      : stream;
    return new Response(body).arrayBuffer().catch((error: unknown) => {
      if (pipeDeadline?.signal.aborted) return new ArrayBuffer(0);
      throw error;
    });
  };
  const [exitCode, stdoutBuffer, stderrBuffer] = await Promise.all([
    child.exited,
    readOutput(child.stdout),
    readOutput(child.stderr),
  ]).finally(() => clearTimeout(timer));
  const stdoutBytes = new Uint8Array(stdoutBuffer);
  const stderrBytes = new Uint8Array(stderrBuffer);
  if (
    stdoutBytes.byteLength > MAX_OUTPUT ||
    stderrBytes.byteLength > MAX_OUTPUT ||
    timedOut ||
    exitCode !== 0
  ) {
    throw platformCommandErrorFromBytes(
      argv,
      exitCode,
      timedOut,
      stdoutBytes,
      stderrBytes,
    );
  }
  return {
    exitCode,
    stdout: new TextDecoder("utf-8", { fatal: true }).decode(stdoutBytes),
    stderr: new TextDecoder("utf-8", { fatal: true }).decode(stderrBytes),
  };
}

export class PlatformCommandError extends Error {
  constructor(
    readonly command: string,
    readonly exitCode: number,
    readonly timedOut: boolean,
    readonly stdout: string,
    readonly stderr: string,
  ) {
    super(
      timedOut
        ? `${command} timed out`
        : `${command} failed with exit ${exitCode}`,
    );
    this.name = "PlatformCommandError";
  }
}

/**
 * Build the bounded diagnostic used for a failed platform command.
 *
 * The release runner receives byte buffers from Bun, whose Response helpers
 * have returned both ArrayBuffer and Uint8Array across supported versions.
 * Keeping this seam byte-oriented makes that runtime variation observable in
 * tests without exposing the command runner itself.
 */
export function platformCommandFailureDiagnostic(
  argv: readonly string[],
  exitCode: number,
  timedOut: boolean,
  stdout: ArrayBuffer | Uint8Array,
  stderr: ArrayBuffer | Uint8Array,
): Readonly<{
  code: string;
  message: string;
  command: string | null;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}> {
  return platformFailureDiagnostic(
    platformCommandErrorFromBytes(
      argv,
      exitCode,
      timedOut,
      normalizePlatformCommandBytes(stdout),
      normalizePlatformCommandBytes(stderr),
    ),
  );
}

function platformCommandErrorFromBytes(
  argv: readonly string[],
  exitCode: number,
  timedOut: boolean,
  stdoutBytes: Uint8Array,
  stderrBytes: Uint8Array,
): PlatformCommandError {
  return new PlatformCommandError(
    argv.slice(0, 4).join(" ").slice(0, 256),
    exitCode,
    timedOut,
    new TextDecoder("utf-8").decode(stdoutBytes.subarray(0, 2_048)),
    new TextDecoder("utf-8").decode(stderrBytes.subarray(0, 2_048)),
  );
}

function normalizePlatformCommandBytes(
  value: ArrayBuffer | Uint8Array,
): Uint8Array {
  return value instanceof Uint8Array ? value : new Uint8Array(value);
}

function platformFailureDiagnostic(error: unknown): Readonly<{
  code: string;
  message: string;
  command: string | null;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}> {
  const command = error instanceof PlatformCommandError ? error : null;
  return {
    code: error instanceof Error ? error.name : "UnknownError",
    message: boundedPlatformDiagnostic(
      error instanceof Error ? error.message : String(error),
    ),
    command: command?.command ?? null,
    exitCode: command?.exitCode ?? null,
    timedOut: command?.timedOut ?? false,
    stdout: boundedPlatformDiagnostic(command?.stdout ?? ""),
    stderr: boundedPlatformDiagnostic(command?.stderr ?? ""),
  };
}

function boundedPlatformDiagnostic(value: string): string {
  return value
    .replace(/\b(?:bearer|token|secret|password)\s*[=:]\s*\S+/giu, "[REDACTED]")
    .replace(/\b(?:gh[pousr]_|sk_live_|AKIA)[0-9A-Za-z]{12,}/gu, "[REDACTED]")
    .slice(0, 2_048);
}

function git(args: readonly string[]): string {
  return gitAt(ROOT, args);
}

function gitAt(cwd: string, args: readonly string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: childEnvironment(),
  });
  if (result.exitCode !== 0)
    throw new Error("platform_worker_release_git_failed");
  return new TextDecoder("utf-8", { fatal: true }).decode(result.stdout);
}

function isAncestor(ancestor: string, descendant: string): boolean {
  const result = Bun.spawnSync(
    ["git", "--no-replace-objects", "merge-base", "--is-ancestor", ancestor, descendant],
    {
      cwd: ROOT,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: childEnvironment(),
    },
  );
  if (result.exitCode === 0) return true;
  if (result.exitCode === 1) return false;
  throw new Error("platform_worker_release_git_failed");
}

function childEnvironment(): Record<string, string> {
  const environment: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME ?? "/root",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    CI: "true",
  };
  for (const key of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]) {
    const value = process.env[key];
    if (value !== undefined) environment[key] = value;
  }
  return environment;
}

function absolute(value: string): string {
  if (!isAbsolute(value) || resolve(value) !== value) {
    throw new Error("platform_worker_release_path_invalid");
  }
  return value;
}

function insideRoot(path: string): boolean {
  const child = relative(ROOT, path);
  return child === "" || (!child.startsWith("..") && !isAbsolute(child));
}

function insideDirectory(path: string, root: string): boolean {
  const child = relative(root, path);
  return child === "" || (!child.startsWith("..") && !isAbsolute(child));
}

function digest(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fileSystemError(
  value: unknown,
  code: string,
): value is NodeJS.ErrnoException {
  return (
    value instanceof Error &&
    "code" in value &&
    (value as NodeJS.ErrnoException).code === code
  );
}

function visit(
  value: unknown,
  callback: (entry: Record<string, unknown>) => void,
): void {
  if (Array.isArray(value)) {
    for (const item of value) visit(item, callback);
    return;
  }
  if (!record(value)) return;
  callback(value);
  for (const child of Object.values(value)) visit(child, callback);
}
