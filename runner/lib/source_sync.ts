// runner/lib/source_sync.ts
//
// Source sync (LANE M1): git clone/archive/subtree, deterministic zstd, source materialization.
//
// Pure code-motion out of runner/entrypoint.ts (P3 god-file split). No
// behavior change; see runner/entrypoint.ts for the re-exported public surface.
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  opendir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isIP } from "node:net";
import type {
  JsonRecord,
  OpenTofuModuleSource,
  RunWorkspace,
  CommandContext,
  SourceSyncSource,
  SourceCredentials,
  SourceGitContext,
} from "./types.ts";
import {
  RUN_ROOT,
  CAPSULE_COMPATIBILITY_MAX_FILE_BYTES,
  DEFAULT_SOURCE_ARCHIVE_MAX_BYTES,
  DEFAULT_SOURCE_ARCHIVE_MAX_DECOMPRESSED_BYTES,
  DEFAULT_SOURCE_ARCHIVE_MAX_ENTRIES,
  SOURCE_ARCHIVE_METADATA_MAX_BYTES,
  SOURCE_CREDENTIAL_ENV_NAMES,
} from "./constants.ts";
import {
  isRecord,
  recordField,
  stringField,
  requiredStringField,
  digestBytes,
  assertDirectory,
  assertRealPathInsideSourceRoot,
  shredCredentialDir,
} from "./util.ts";
import { redactCredentialOutput } from "./redaction.ts";
import { runRequiredCommand, runCommand } from "./exec.ts";
import { readResponseBytesWithCap } from "./transport.ts";
import { enterCommandPhaseHome } from "./phase_home.ts";
import { readGitCurlRuntime } from "./git_curl_runtime.ts";
import {
  assertSourceUrlPolicy,
  normalizeSourceSubtreePath,
  assertSafeArchiveObjectKey,
  assertSafeZstdTarArchive,
  sourceArchiveEntryLimit,
  assertResolvedHostNotBlocked,
  assertSafeGitSelector,
} from "./policy.ts";
import {
  parseSourceCredentials,
  sourceCredentialRedactionValues,
  baseCommandEnv,
} from "./credentials.ts";
export { parseSourceCredentials } from "./credentials.ts";
import { workspaceForRun, writeModuleInfo } from "./artifacts.ts";
import { RunnerPhaseTimer, withPhaseTimings } from "./timing.ts";
import {
  parseRunnerProfile,
  positiveIntegerLimitFromProfile,
} from "./parsing.ts";
import {
  parseRepositoryModulesSnapshot,
  TAKOSUMI_SOURCE_SNAPSHOT_MAX_MODULES,
  type RepositoryInstallMetadataSnapshot,
  type RepositoryManifestSnapshot,
  type RepositoryModulesInvalidReason,
  type RepositoryModulesSnapshot,
} from "../../contract/sources.ts";
import {
  parseRepositoryManifestText,
  TAKOSUMI_REPOSITORY_MANIFEST_MAX_BYTES,
  TAKOSUMI_REPOSITORY_MANIFEST_PATH,
} from "../../contract/repository-manifest.ts";
import {
  DEFAULT_OPENTOFU_CONFIGURATION_LIMITS,
  discoverOpenTofuCandidateDirectories,
  discoverOpenTofuModules,
  discoverOpenTofuModulesFromMaterializedSnapshot,
  openTofuConfigurationFileKind,
  readOpenTofuModuleCalls,
  type OpenTofuSourceFile,
} from "../../lib/opentofu-configuration/src/mod.ts";
import { resolveHighestStableSemverTag } from "../../core/shared/git_semver_tags.ts";
import { expandPinnedSubmodules } from "./pinned_submodules.ts";
import { materializeSourceSnapshotTree } from "./snapshot_materialize.ts";
import {
  materializeRemoteModules,
  removeSourceDataDirectories,
  verifyMaterializedRemoteModules,
} from "./remote_modules.ts";
export { resolveHighestStableSemverTag } from "../../core/shared/git_semver_tags.ts";

const REPOSITORY_INSTALL_METADATA_PATH = ".well-known/tcs.json";
const STABLE_TAG_DISCOVERY_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const SOURCE_REF_LS_REMOTE_MAX_OUTPUT_BYTES = 1 * 1024 * 1024;
const SOURCE_GIT_COMMAND_MAX_OUTPUT_BYTES = 1 * 1024 * 1024;
const STABLE_TAG_DISCOVERY_MAX_CANDIDATES = 10_000;
const REPOSITORY_MODULE_SCAN_MAX_DEPTH = 64;
const SOURCE_SNAPSHOT_UNSUPPORTED_TRACKED_SYMLINK =
  "source snapshot contains unsupported tracked symlink";
const SOURCE_SNAPSHOT_UNSUPPORTED_TRACKED_GITLINK =
  "source snapshot contains unsupported tracked gitlink";
const SOURCE_SNAPSHOT_TREE_METADATA_SCAN_FAILED =
  "source snapshot tree metadata scan failed";
const SOURCE_SNAPSHOT_EXPANDED_BUDGET_EXCEEDED =
  "source snapshot exceeds decompressed byte limit";
const SOURCE_SNAPSHOT_ARCHIVE_VALIDATION_FAILED =
  "source snapshot archive failed restore safety validation";

/** Stable machine reason for a Git selector that resolved to no commit. */
export const SOURCE_REF_NOT_FOUND_CODE = "source_ref_not_found" as const;

/**
 * Typed source-sync failure emitted when Git returned no commit for the
 * requested selector. The message remains useful to the runner log boundary,
 * while adapters use {@link code} instead of parsing it.
 */
export class SourceRefNotFoundError extends Error {
  readonly code = SOURCE_REF_NOT_FOUND_CODE;

  constructor(readonly ref: string) {
    super(`source ref did not resolve to a commit: ${ref}`);
    this.name = "SourceRefNotFoundError";
  }
}

export async function ensureSourceAvailable(
  source: OpenTofuModuleSource,
  sourceRoot: string,
): Promise<void> {
  try {
    await assertDirectory(sourceRoot, "source root");
    if ((await readdir(sourceRoot)).length > 0) return;
  } catch {
    // Report the immutable transport requirement below.
  }
  throw new Error(
    "Git SourceSnapshot archive must be restored before OpenTofu execution",
  );
}

// ===========================================================================
// SOURCE SYNC (LANE M1)
//
// A source_sync job resolves a Git ref to a commit, makes a deterministic
// archive of `source.path`, uploads it to the DO (which persists to R2_SOURCE),
// and returns { resolvedCommit, archiveDigest, archiveSizeBytes }. Git
// credentials, when present, are minted by the Vault for the `source` phase and
// arrive as { env, files }. The runner writes credential files to a per-run temp
// dir with the given mode, uses them via GIT_ASKPASS / GIT_SSH_COMMAND, and
// shreds them afterward. Credentials are NEVER embedded in the URL and NEVER
// logged.
// ===========================================================================

export function isSourceSyncRequest(request: unknown): boolean {
  return stringField(request, "action") === "source_sync";
}

export function isStableSemverTagRequest(request: unknown): boolean {
  return stringField(request, "action") === "stable_semver_tag";
}

/**
 * Resolve the highest public stable SemVer Git tag without consulting a forge
 * API or a mutable default branch. Both `vX.Y.Z` and `X.Y.Z` are accepted, but
 * two tags that normalize to the same version are deliberately ambiguous.
 */
export async function runStableSemverTagResolution(
  runId: string,
  request: unknown,
  signal?: AbortSignal,
): Promise<JsonRecord> {
  const phase = await enterCommandPhaseHome(signal);
  try {
    return await runStableSemverTagResolutionInPhase(runId, request, signal, phase.home.env);
  } finally {
    await phase.cleanup();
  }
}

async function runStableSemverTagResolutionInPhase(
  runId: string,
  request: unknown,
  signal: AbortSignal | undefined,
  phaseEnv: { readonly HOME: string; readonly XDG_CONFIG_HOME: string },
): Promise<JsonRecord> {
  const url = requiredStringField(request, "url");
  assertSourceUrlPolicy(url);
  if (sourceUrlScheme(url) !== "https") {
    throw new Error("stable tag resolution requires a public HTTPS Git URL");
  }
  const addresses = await assertResolvedHostNotBlocked(sourceUrlHost(url), "source URL host");
  // Discovery can be the first operation on a fresh runner filesystem.
  await mkdir(RUN_ROOT, { recursive: true, mode: 0o700 });
  const transportEnv = await httpsSourceTransportEnv(url, addresses, signal, phaseEnv);
  const context: CommandContext = {
    env: { ...baseCommandEnv(), ...phaseEnv, ...transportEnv, GIT_TERMINAL_PROMPT: "0" },
    ...(signal ? { signal } : {}),
  };
  const result = await runGitCommandWithTransientRetry(
    ["git", "ls-remote", "--tags", "--", url],
    {
      cwd: RUN_ROOT,
      context,
      outputLimitBytes: STABLE_TAG_DISCOVERY_MAX_OUTPUT_BYTES,
    },
  );
  if (result.exitCode !== 0) {
    if (result.stderr.startsWith("command output exceeds ")) {
      throw new Error("public Git tag discovery output exceeds the safe limit");
    }
    throw new Error("public Git tag discovery failed");
  }
  if (
    new TextEncoder().encode(result.stdout).byteLength >
    STABLE_TAG_DISCOVERY_MAX_OUTPUT_BYTES
  ) {
    throw new Error("public Git tag discovery output exceeds the safe limit");
  }
  const currentCommit = stringField(request, "currentCommit");
  const resolved = resolveHighestStableSemverTag(result.stdout, currentCommit);
  return {
    runId,
    action: "stable_semver_tag",
    status: "succeeded",
    exitCode: 0,
    ...resolved,
  };
}

export function parseSourceSyncSource(request: unknown): SourceSyncSource {
  const source = recordField(request, "source");
  if (!isRecord(source)) throw new Error("source_sync.source is required");
  const url = requiredStringField(source, "url");
  const ref = requiredStringField(source, "ref");
  // Defense in depth: re-check the URL policy locally (the service already
  // validated it). The rules are small and duplicated intentionally so a runner
  // never clones a forbidden scheme even if a malformed job reaches it.
  assertSourceUrlPolicy(url);
  assertSafeGitSelector(ref, "source_sync.source.ref");
  const rawPath = stringField(source, "path") ?? ".";
  const path = normalizeSourceSubtreePath(rawPath);
  return { url, ref, path };
}

interface ReusableSourceSnapshot {
  readonly id: string;
  readonly resolvedCommit: string;
  readonly archiveRef: string;
  readonly archiveDigest: string;
  readonly archiveSizeBytes: number;
  readonly repositoryModules?: RepositoryModulesSnapshot;
}

function parseReusableSourceSnapshot(
  request: unknown,
): ReusableSourceSnapshot | undefined {
  const snapshot = recordField(request, "reuseSnapshot");
  if (!isRecord(snapshot)) return undefined;
  const id = requiredStringField(snapshot, "id");
  const resolvedCommit = requiredStringField(snapshot, "resolvedCommit");
  const archiveRef = requiredStringField(snapshot, "archiveRef");
  const archiveDigest = requiredStringField(snapshot, "archiveDigest");
  const archiveSizeBytes = snapshot.archiveSizeBytes;
  const repositoryModules = snapshot.repositoryModules === undefined
    ? undefined
    : parseRepositoryModulesSnapshot(snapshot.repositoryModules);
  if (snapshot.repositoryModules !== undefined && !repositoryModules) {
    throw new Error("reuseSnapshot.repositoryModules is invalid");
  }
  assertSafeArchiveObjectKey(archiveRef);
  if (!/^[0-9a-f]{7,64}$/iu.test(resolvedCommit)) {
    throw new Error(
      "reuseSnapshot.resolvedCommit must be a hex git object prefix",
    );
  }
  if (!/^sha256:[0-9a-f]{64}$/iu.test(archiveDigest)) {
    throw new Error("reuseSnapshot.archiveDigest must be a sha256 digest");
  }
  if (
    typeof archiveSizeBytes !== "number" ||
    !Number.isSafeInteger(archiveSizeBytes) ||
    archiveSizeBytes <= 0
  ) {
    throw new Error(
      "reuseSnapshot.archiveSizeBytes must be a positive integer",
    );
  }
  return {
    id,
    resolvedCommit: resolvedCommit.toLowerCase(),
    archiveRef,
    archiveDigest: archiveDigest.toLowerCase(),
    archiveSizeBytes,
    ...(repositoryModules ? { repositoryModules } : {}),
  };
}

export async function runSourceSync(
  runId: string,
  request: unknown,
  signal?: AbortSignal,
): Promise<JsonRecord> {
  const phase = await enterCommandPhaseHome(signal);
  try {
    return await runSourceSyncInPhase(runId, request, signal, phase);
  } finally {
    await phase.cleanup();
  }
}

async function runSourceSyncInPhase(
  runId: string,
  request: unknown,
  signal: AbortSignal | undefined,
  phase: Awaited<ReturnType<typeof enterCommandPhaseHome>>,
): Promise<JsonRecord> {
  const source = parseSourceSyncSource(request);
  const credentials = parseSourceCredentials(request);
  const reuseSnapshot = parseReusableSourceSnapshot(request);
  const runnerProfile = parseRunnerProfile(request);
  const archiveRef = stringField(request, "archiveRef");
  if (!archiveRef) throw new Error("archiveRef is required");
  assertSafeArchiveObjectKey(archiveRef);
  const maxArchiveBytes = Math.min(
    positiveIntegerLimitFromProfile(runnerProfile, "maxSourceArchiveBytes") ??
      DEFAULT_SOURCE_ARCHIVE_MAX_BYTES,
    DEFAULT_SOURCE_ARCHIVE_MAX_BYTES,
  );
  const maxDecompressedBytes = Math.min(
    positiveIntegerLimitFromProfile(runnerProfile, "maxSourceDecompressedBytes") ??
      DEFAULT_SOURCE_ARCHIVE_MAX_DECOMPRESSED_BYTES,
    DEFAULT_SOURCE_ARCHIVE_MAX_DECOMPRESSED_BYTES,
  );

  const workspace = workspaceForRun(runId);
  await rm(workspace.root, { recursive: true, force: true });
  await mkdir(workspace.root, { recursive: true });
  const credentialDir = join(workspace.root, "source-credentials");
  const timer = new RunnerPhaseTimer();

  try {
    // SECURITY (SSRF): assertSourceUrlPolicy (run in parseSourceSyncSource) only
    // rejects IP *literals*. Before the credentialed git phase touches the
    // network, resolve the source host and reject if ANY resolved address is
    // private/loopback/link-local. This fails closed when the host cannot be
    // resolved.
    const addresses = await timer.measure("source_host_policy", () =>
      assertResolvedHostNotBlocked(
        sourceUrlHost(source.url),
        "source URL host",
      ),
    );
    const gitContext = await timer.measure("source_git_credentials", () =>
      prepareSourceGitContext(source, credentials, credentialDir, signal, phase.home.env, addresses),
    );
    const nestedGitContext = async (url: string, allowParentCredentials = true): Promise<SourceGitContext> => {
      assertSourceUrlPolicy(url);
      if (allowParentCredentials && sameSourceCredentialOrigin(source.url, url)) return gitContext;
      return prepareSourceGitContext(
        { url, ref: "HEAD", path: "." }, { env: {}, files: [] },
        join(workspace.root, "anonymous-nested-git"), signal, phase.home.env,
        await assertResolvedHostNotBlocked(sourceUrlHost(url), "nested Git URL host"),
      );
    };
    const cloneNestedGitAtRef = async (input: {
      readonly url: string;
      readonly ref: string;
      readonly destination: string;
    }): Promise<{ readonly resolvedCommit: string }> => {
      assertSourceUrlPolicy(input.url);
      assertSafeGitSelector(input.ref, "nested Git ref");
      const destination = resolve(input.destination);
      const relativeDestination = relative(workspace.root, destination);
      if (!isAbsolute(input.destination) || !relativeDestination ||
        relativeDestination === ".." || relativeDestination.startsWith("../") ||
        isAbsolute(relativeDestination) ||
        !((await realpath(dirname(destination))).startsWith(`${workspace.root}/`))) {
        throw new Error("nested Git destination leaves the run workspace");
      }
      const childSource: SourceSyncSource = { url: input.url, ref: input.ref, path: "." };
      // An OpenTofu module is a separate package, even on the same host. The
      // Source credential never follows a module declaration implicitly.
      const childGit = await nestedGitContext(input.url, false);
      const resolved = await resolveSourceRef(childSource, childGit);
      await shallowCloneAtCommit(childSource, resolved.commit, destination, childGit);
      return { resolvedCommit: resolved.commit };
    };
    const { commit: resolvedCommit, resolvedRef } = await timer.measure("source_ref_resolve", () =>
      resolveSourceRef(source, gitContext),
    );
    await timer.measure("source_clone", () =>
      shallowCloneAtCommit(
        source,
        resolvedCommit,
        workspace.sourceRoot,
        gitContext,
      ),
    );
    const repositoryInstallMetadata = await timer.measure(
      "source_repository_metadata",
      () => readRepositoryInstallMetadata(workspace.sourceRoot),
    );
    const repositoryManifest = await timer.measure(
      "source_repository_manifest",
      () => readRepositoryManifest(workspace.sourceRoot),
    );
    const selected = await timer.measure("source_subtree", async () => {
      const expanded = await expandPinnedSubmodules({
        repositoryRoot: workspace.sourceRoot,
        scopePath: ".",
        sourceUrl: source.url,
        sourceCommit: resolvedCommit,
        git: gitContext,
        clone: async (url, commit, destination) => {
          const childSource: SourceSyncSource = { url, ref: commit, path: "." };
          const childGit = await nestedGitContext(url);
          await shallowCloneAtCommit(childSource, commit, destination, childGit);
          return childGit;
        },
      });
      const resolvedSubtree = await resolveSourceSubtree(
        workspace.sourceRoot,
        source.path,
      );
      // The restore policy accepts only regular files and directories. A
      // tracked link requires a bounded, in-repository physical snapshot;
      // all other trees keep the historical direct archive path.
      let needsMaterialization = expanded;
      try {
        await assertTrackedSourceSnapshotArchiveable({
          repositoryRoot: workspace.sourceRoot,
          scopePath: source.path,
          git: gitContext,
        });
      } catch (error) {
        if (!(error instanceof Error) ||
          ![SOURCE_SNAPSHOT_UNSUPPORTED_TRACKED_SYMLINK,
            SOURCE_SNAPSHOT_UNSUPPORTED_TRACKED_GITLINK].includes(error.message)) throw error;
        needsMaterialization = true;
      }
      if (!needsMaterialization) return { subtree: resolvedSubtree, materialized: false };
      const destination = join(workspace.root, "materialized-source");
      await materializeSourceSnapshotTree({
        repositoryRoot: workspace.sourceRoot,
        scopePath: source.path,
        destination,
        maxBytes: maxDecompressedBytes,
        maxEntries: sourceArchiveEntryLimit(gitContext.context),
        ...(signal ? { signal } : {}),
      });
      return { subtree: destination, materialized: true };
    });
    // Ordinary module discovery is recomputed from the pinned tree. A remote
    // module archive instead retains its prior validated observation when the
    // exact commit and sealed archive are reused: resolving its Registry
    // location or tag again could select different package bytes.
    const { repositoryModules, reuseArchive } = await timer.measure(
      "source_repository_modules",
      async () => {
        // Only the Runner writes OpenTofu module state into a snapshot.
        await removeSourceDataDirectories(selected.subtree, signal);
        return await observeSourceModules({
          repositoryRoot: workspace.sourceRoot,
          subtree: selected.subtree,
          scopePath: source.path,
          git: gitContext,
          materialized: selected.materialized,
          reuseSnapshot,
          resolvedCommit,
          cloneGit: cloneNestedGitAtRef,
          ...(signal ? { signal } : {}),
        });
      },
    );
    if (reuseArchive && reuseSnapshot) {
      await timer.measure("source_snapshot_reuse", () =>
        assertArchiveTreeFitsBudget(selected.subtree, maxDecompressedBytes, gitContext.context.signal),
      );
      return withPhaseTimings(
        {
          runId,
          action: "source_sync",
          status: "succeeded",
          exitCode: 0,
          resolvedCommit,
          ...(resolvedRef ? { resolvedRef } : {}),
          archiveDigest: reuseSnapshot.archiveDigest,
          archiveSizeBytes: reuseSnapshot.archiveSizeBytes,
          repositoryInstallMetadata,
          repositoryManifest,
          repositoryModules,
          sourceArchive: {
            kind: "object-storage",
            ref: reuseSnapshot.archiveRef,
            digest: reuseSnapshot.archiveDigest,
            contentType: "application/zstd",
            sizeBytes: reuseSnapshot.archiveSizeBytes,
            reusedFromSnapshotId: reuseSnapshot.id,
          },
        },
        timer,
      );
    }
    const archivePath = sourceArchivePath(workspace);
    await timer.measure("source_archive", () =>
      createDeterministicArchive(selected.subtree, archivePath, gitContext, maxDecompressedBytes, maxArchiveBytes),
    );
    const archiveBytes = await timer.measure("source_archive_read", () =>
      readSourceArchiveBytes(archivePath, maxArchiveBytes),
    );
    if (archiveBytes.byteLength > maxArchiveBytes) {
      throw new Error(
        `source archive ${archiveBytes.byteLength} bytes exceeds limit ${maxArchiveBytes}`,
      );
    }
    const archiveDigest = await timer.measure("source_archive_digest", () =>
      digestBytes(archiveBytes),
    );
    // The archive is left at sourceArchivePath; the DO pulls it via
    // GET /runs/{runId}/artifacts/source-archive and persists to R2_SOURCE under
    // the host-allocated archiveRef (mirrors the tfplan pull-then-persist
    // protocol). The ref is echoed so the storage adapter knows where to write.
    return withPhaseTimings(
      {
        runId,
        action: "source_sync",
        status: "succeeded",
        exitCode: 0,
        resolvedCommit,
        ...(resolvedRef ? { resolvedRef } : {}),
        archiveDigest,
        archiveSizeBytes: archiveBytes.byteLength,
        repositoryInstallMetadata,
        repositoryManifest,
        repositoryModules,
        sourceArchive: {
          kind: "runner-local",
          ref: archiveRef,
          digest: archiveDigest,
          contentType: "application/zstd",
          sizeBytes: archiveBytes.byteLength,
        },
      },
      timer,
    );
  } finally {
    await shredCredentialDir(credentialDir).catch((error) => {
      phase.lease.poison();
      throw error;
    });
  }
}

type RepositoryDocument =
  | { readonly status: "absent" }
  | {
      readonly status: "invalid";
      readonly reason: "not_regular_file" | "too_large";
    }
  | { readonly status: "present"; readonly bytes: Buffer };

/**
 * Read one file of the checked-out repository by its fixed path. Git keeps the
 * links of a commit, so each directory on the way is checked as well: a linked
 * one would lead out of the repository.
 */
async function readRepositoryDocument(
  repositoryRoot: string,
  path: string,
  maxBytes: number,
): Promise<RepositoryDocument> {
  const names = path.split("/");
  let current = repositoryRoot;
  for (const [index, name] of names.entries()) {
    current = join(current, name);
    const info = await lstat(current).catch((error: unknown) => {
      if (isRecord(error) && error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!info) return { status: "absent" };
    const last = index === names.length - 1;
    if (last ? !info.isFile() : !info.isDirectory()) {
      return { status: "invalid", reason: "not_regular_file" };
    }
    if (last && info.size > maxBytes) {
      return { status: "invalid", reason: "too_large" };
    }
  }
  return { status: "present", bytes: await readFile(current) };
}

/**
 * Observes repository-root presentation metadata without making it part of
 * the executable OpenTofu module archive. Symlinks and oversized documents are
 * recorded as invalid so an ordinary Git Source can still sync while a
 * Store-backed install fails closed with an actionable metadata error.
 */
export async function readRepositoryInstallMetadata(
  repositoryRoot: string,
): Promise<RepositoryInstallMetadataSnapshot> {
  const document = await readRepositoryDocument(
    repositoryRoot,
    REPOSITORY_INSTALL_METADATA_PATH,
    CAPSULE_COMPATIBILITY_MAX_FILE_BYTES,
  );
  return document.status === "present"
    ? { status: "present", text: document.bytes.toString("utf8") }
    : document;
}

/**
 * Captures and validates the optional repository-owned general manifest.
 *
 * The document is observed before selecting the module subtree, from the exact
 * checked-out commit used for the archive. A bad optional document never turns
 * a Git Source into an alternate source or blocks source capture: its bounded
 * invalid status is persisted for the compatibility/compiler layer to report.
 * The current API version exposes only the install section to that compiler.
 */
export async function readRepositoryManifest(
  repositoryRoot: string,
): Promise<RepositoryManifestSnapshot> {
  const document = await readRepositoryDocument(
    repositoryRoot,
    TAKOSUMI_REPOSITORY_MANIFEST_PATH,
    TAKOSUMI_REPOSITORY_MANIFEST_MAX_BYTES,
  );
  if (document.status !== "present") return document;
  const { bytes } = document;
  const digest = await digestBytes(bytes);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { status: "invalid", reason: "invalid_utf8", digest };
  }
  const parsed = parseRepositoryManifestText(text);
  if (!parsed.ok) {
    return {
      status: "invalid",
      reason: "invalid_document",
      digest,
      diagnostic: parsed.error,
    };
  }
  return { status: "present", digest, document: parsed.document };
}

class RepositoryModuleScanError extends Error {
  constructor(readonly reason: RepositoryModulesInvalidReason) {
    super(reason);
  }
}

/**
 * Build a bounded module index from tracked regular OpenTofu files in the
 * exact subtree that will be archived. This observation is advisory for the
 * chooser; compatibility still re-reads and compiles the selected module.
 */
export async function readRepositoryModules(input: {
  readonly repositoryRoot: string;
  readonly subtree: string;
  readonly scopePath: string;
  readonly git: SourceGitContext;
}): Promise<RepositoryModulesSnapshot> {
  try {
    const candidates = await trackedOpenTofuSourceFiles(input);
    const discovery = discoverOpenTofuModules({
      files: candidates,
      maxModules: TAKOSUMI_SOURCE_SNAPSHOT_MAX_MODULES,
    });
    if (!discovery.complete) {
      return {
        status: "invalid",
        scopePath: input.scopePath,
        reason: repositoryModuleDiscoveryReason(discovery.diagnostics),
      };
    }
    const parsed = parseRepositoryModulesSnapshot({
      status: "ready",
      scopePath: input.scopePath,
      modules: discovery.modules,
    });
    return parsed ?? {
      status: "invalid",
      scopePath: input.scopePath,
      reason: "configuration_invalid",
    };
  } catch (error) {
    return {
      status: "invalid",
      scopePath: input.scopePath,
      reason:
        error instanceof RepositoryModuleScanError
          ? error.reason
          : "scan_failed",
    };
  }
}

/** The normalized tree contains only cloned tracked files and resolved links. */
async function materializedOpenTofuSourceFiles(
  subtree: string,
  signal?: AbortSignal,
): Promise<readonly OpenTofuSourceFile[]> {
    const limits = DEFAULT_OPENTOFU_CONFIGURATION_LIMITS;
    const files: OpenTofuSourceFile[] = [];
    let totalBytes = 0;
    const visit = async (directory: string, prefix: string, depth: number): Promise<void> => {
      signal?.throwIfAborted();
      if (depth > REPOSITORY_MODULE_SCAN_MAX_DEPTH) {
        throw new RepositoryModuleScanError("file_limit_exceeded");
      }
      for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
        if (entry.name === ".git" || entry.name === ".terraform") continue;
        const path = join(directory, entry.name);
        const name = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isSymbolicLink()) throw new RepositoryModuleScanError("scan_failed");
        if (entry.isDirectory()) {
          await visit(path, name, depth + 1);
          continue;
        }
        if (!entry.isFile()) throw new RepositoryModuleScanError("scan_failed");
        if (openTofuConfigurationFileKind(name) === undefined) continue;
        const info = await lstat(path);
        if (!info.isFile() || files.length >= limits.maxFiles) {
          throw new RepositoryModuleScanError("file_limit_exceeded");
        }
        if (info.size > limits.maxFileBytes) throw new RepositoryModuleScanError("file_too_large");
        totalBytes += info.size;
        if (totalBytes > limits.maxTotalBytes) throw new RepositoryModuleScanError("total_bytes_exceeded");
        const bytes = await readFile(path);
        if (bytes.byteLength !== info.size) throw new RepositoryModuleScanError("scan_failed");
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          throw new RepositoryModuleScanError("configuration_invalid");
        }
        files.push({ path: name, text });
      }
    };
    await visit(subtree, "", 0);
    return files;
}

async function readMaterializedRepositoryModules(
  subtree: string, scopePath: string, signal?: AbortSignal,
): Promise<RepositoryModulesSnapshot> {
  try {
    const files = await materializedOpenTofuSourceFiles(subtree, signal);
    const discovery = discoverOpenTofuModules({ files, maxModules: TAKOSUMI_SOURCE_SNAPSHOT_MAX_MODULES });
    if (!discovery.complete) return {
      status: "invalid", scopePath, reason: repositoryModuleDiscoveryReason(discovery.diagnostics),
    };
    return parseRepositoryModulesSnapshot({ status: "ready", scopePath, modules: discovery.modules }) ?? {
      status: "invalid", scopePath, reason: "configuration_invalid",
    };
  } catch (error) {
    return { status: "invalid", scopePath,
      reason: error instanceof RepositoryModuleScanError ? error.reason : "scan_failed" };
  }
}

/** Lock remote modules inside each installable root before archiving any bytes. */
async function observeSourceModules(input: {
  readonly repositoryRoot: string;
  readonly subtree: string;
  readonly scopePath: string;
  readonly git: SourceGitContext;
  readonly materialized: boolean;
  readonly resolvedCommit: string;
  readonly reuseSnapshot?: ReusableSourceSnapshot;
  readonly cloneGit: (request: { readonly url: string; readonly ref: string;
    readonly destination: string; readonly signal?: AbortSignal }) => Promise<{ readonly resolvedCommit: string }>;
  readonly signal?: AbortSignal;
}): Promise<{ readonly repositoryModules: RepositoryModulesSnapshot; readonly reuseArchive: boolean }> {
  const reuseExact = input.reuseSnapshot?.resolvedCommit === input.resolvedCommit;
  let trackedFiles: readonly OpenTofuSourceFile[];
  try {
    trackedFiles = input.materialized
      ? await materializedOpenTofuSourceFiles(input.subtree, input.signal)
      : await trackedOpenTofuSourceFiles(input);
  } catch (error) {
    return { repositoryModules: { status: "invalid", scopePath: input.scopePath,
      reason: error instanceof RepositoryModuleScanError ? error.reason : "scan_failed" },
      reuseArchive: reuseExact };
  }
  const groups = new Map<string, OpenTofuSourceFile[]>();
  for (const file of trackedFiles) {
    const directory = dirname(file.path);
    const group = groups.get(directory) ?? [];
    group.push(file);
    groups.set(directory, group);
  }
  const hasRemote = [...groups.values()].some(group => readOpenTofuModuleCalls(group).calls.some(call =>
    !call.source.startsWith("./") && !call.source.startsWith("../")));
  if (!hasRemote) {
    return { repositoryModules: input.materialized
      ? await readMaterializedRepositoryModules(input.subtree, input.scopePath, input.signal)
      : await readRepositoryModules(input), reuseArchive: reuseExact };
  }
  const candidates = discoverOpenTofuCandidateDirectories(trackedFiles,
    TAKOSUMI_SOURCE_SNAPSHOT_MAX_MODULES);
  if (!candidates.complete) {
    return { repositoryModules: { status: "invalid", scopePath: input.scopePath,
      reason: repositoryModuleDiscoveryReason(candidates.diagnostics) }, reuseArchive: reuseExact };
  }
  // A prior ready observation was stored with this exact immutable archive.
  // Reusing it avoids resolving a mutable Registry location or Git tag again.
  const prior = input.reuseSnapshot?.repositoryModules;
  if (reuseExact && prior?.status === "ready" && prior.scopePath === input.scopePath) {
    return { repositoryModules: prior, reuseArchive: true };
  }
  const installedFiles: OpenTofuSourceFile[] = [];
  const remoteModuleDirectoriesByRoot: Record<string, Readonly<Record<string, string>>> = {};
  for (const root of candidates.roots) {
    input.signal?.throwIfAborted();
    await materializeRemoteModules({ snapshotRoot: input.subtree,
      selectedModuleDirectory: root, cloneGit: input.cloneGit,
      ...(input.signal ? { signal: input.signal } : {}) });
    const verified = await verifyMaterializedRemoteModules(input.subtree, root);
    if (verified) {
      remoteModuleDirectoriesByRoot[root] = verified.remoteModuleDirectories;
      const prefix = root === "." ? ".terraform/modules" : `${root}/.terraform/modules`;
      const physical = resolve(input.subtree, prefix);
      for (const file of await materializedOpenTofuSourceFiles(physical, input.signal)) {
        installedFiles.push({ path: `${prefix}/${file.path}`, text: file.text });
      }
    }
  }
  const discovery = discoverOpenTofuModulesFromMaterializedSnapshot({
    trackedFiles, installedFiles, remoteModuleDirectoriesByRoot,
    maxModules: TAKOSUMI_SOURCE_SNAPSHOT_MAX_MODULES,
  });
  const repositoryModules = discovery.complete
    ? parseRepositoryModulesSnapshot({ status: "ready", scopePath: input.scopePath,
      modules: discovery.modules })
    : undefined;
  return { repositoryModules: repositoryModules ?? { status: "invalid", scopePath: input.scopePath,
    reason: repositoryModuleDiscoveryReason(discovery.diagnostics) }, reuseArchive: false };
}

async function trackedOpenTofuSourceFiles(input: {
  readonly repositoryRoot: string;
  readonly subtree: string;
  readonly git: SourceGitContext;
}): Promise<readonly OpenTofuSourceFile[]> {
  const limits = DEFAULT_OPENTOFU_CONFIGURATION_LIMITS;
  const paths: Array<{
    readonly absolute: string;
    readonly repositoryRelative: string;
    readonly subtreeRelative: string;
    readonly size: number;
  }> = [];
  let totalBytes = 0;
  const subtreePath = relative(input.repositoryRoot, input.subtree).replace(
    /\\/gu,
    "/",
  );
  const pathspecs =
    subtreePath === ""
      ? ["*.tf", "*.tofu", "*.tf.json", "*.tofu.json"]
      : ["tf", "tofu", "tf.json", "tofu.json"].map(
          (suffix) =>
            `:(top,glob)${escapeGitGlobPathspec(subtreePath)}/**/*.${suffix}`,
        );
  const tracked = await runCommand(
    ["git", "ls-files", "-z", "--", ...pathspecs],
    {
      cwd: input.repositoryRoot,
      context: input.git.context,
      outputLimitBytes: SOURCE_ARCHIVE_METADATA_MAX_BYTES,
    },
  );
  if (tracked.exitCode !== 0) {
    throw new RepositoryModuleScanError("scan_failed");
  }
  for (const repositoryRelative of tracked.stdout.split("\0")) {
    if (repositoryRelative.length === 0) continue;
    const absolute = resolve(input.repositoryRoot, repositoryRelative);
    const subtreeRelative = relative(input.subtree, absolute).replace(/\\/gu, "/");
    if (
      subtreeRelative === "" ||
      subtreeRelative === ".." ||
      subtreeRelative.startsWith("../")
    ) {
      continue;
    }
    // OpenTofu data directories never become part of the snapshot.
    if (subtreeRelative.split("/").includes(".terraform")) continue;
    if (subtreeRelative.split("/").length > REPOSITORY_MODULE_SCAN_MAX_DEPTH) {
      throw new RepositoryModuleScanError("file_limit_exceeded");
    }
    if (openTofuConfigurationFileKind(subtreeRelative) === undefined) continue;
    const info = await lstat(absolute);
    // Git may track a symlink or submodule path with a configuration suffix;
    // neither is an executable regular file in this immutable observation.
    if (!info.isFile()) continue;
    await assertRealPathInsideSourceRoot(
      absolute,
      input.subtree,
      "OpenTofu source file",
    );
    if (paths.length >= limits.maxFiles) {
      throw new RepositoryModuleScanError("file_limit_exceeded");
    }
    if (info.size > limits.maxFileBytes) {
      throw new RepositoryModuleScanError("file_too_large");
    }
    totalBytes += info.size;
    if (totalBytes > limits.maxTotalBytes) {
      throw new RepositoryModuleScanError("total_bytes_exceeded");
    }
    paths.push({
      absolute,
      repositoryRelative,
      subtreeRelative,
      size: info.size,
    });
  }
  paths.sort((left, right) =>
    left.subtreeRelative < right.subtreeRelative
      ? -1
      : left.subtreeRelative > right.subtreeRelative
        ? 1
        : 0,
  );
  const files: OpenTofuSourceFile[] = [];
  for (const path of paths) {
    const bytes = await readFile(path.absolute);
    if (bytes.byteLength !== path.size) {
      throw new RepositoryModuleScanError("scan_failed");
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new RepositoryModuleScanError("configuration_invalid");
    }
    files.push({ path: path.subtreeRelative, text });
  }
  return files;
}

function escapeGitGlobPathspec(path: string): string {
  return [...path]
    .map((character) =>
      "\\*?[]".includes(character) ? `\\${character}` : character,
    )
    .join("");
}

function repositoryModuleDiscoveryReason(
  diagnostics: readonly { readonly code: string }[],
): RepositoryModulesInvalidReason {
  const codes = new Set(diagnostics.map((diagnostic) => diagnostic.code));
  if (codes.has("file_limit_exceeded")) return "file_limit_exceeded";
  if (codes.has("file_too_large")) return "file_too_large";
  if (codes.has("total_bytes_exceeded")) return "total_bytes_exceeded";
  if (codes.has("module_candidate_limit_exceeded")) {
    return "module_limit_exceeded";
  }
  return "configuration_invalid";
}

function literalSshCredentialPath(path: string): string {
  // OpenSSH expands percent tokens and ${ENV} after shell parsing. Percent
  // has a literal escape; reject syntax that cannot preserve the minted path.
  if (/[\0\r\n]|\$\{/u.test(path)) {
    throw new Error("ssh credential path contains unsupported expansion syntax");
  }
  return path.replaceAll("%", "%%");
}

function sshCredentialFileOption(
  name: "UserKnownHostsFile" | "IdentityFile",
  path: string,
): string {
  const value = literalSshCredentialPath(path).replace(/[\\"]/g, "\\$&");
  return shellQuote(`${name}="${value}"`);
}

async function sshPinnedTargetOptions(
  sourceUrl: string,
  resolvedAddresses?: readonly string[],
): Promise<readonly string[]> {
  const sourceHost = sourceUrlHost(sourceUrl);
  const hostLiteral =
    sourceHost.startsWith("[") && sourceHost.endsWith("]")
      ? sourceHost.slice(1, -1)
      : sourceHost;
  let pinnedIp: string;
  if (isIP(hostLiteral)) {
    await assertResolvedHostNotBlocked(sourceHost, "source URL host");
    if (resolvedAddresses !== undefined) {
      await assertResolvedHostNotBlocked(
        sourceHost,
        "source URL host",
        async () => resolvedAddresses,
      );
    }
    pinnedIp = hostLiteral;
  } else {
    if (!resolvedAddresses || resolvedAddresses.length === 0) {
      throw new Error(
        "ssh source requires validated resolved addresses for address pinning",
      );
    }
    const validated = await assertResolvedHostNotBlocked(
      sourceHost,
      "source URL host",
      async () => resolvedAddresses,
    );
    pinnedIp =
      validated.find((address) => isIP(address) === 4) ?? validated[0]!;
  }
  if (!isIP(pinnedIp) || !/^[0-9a-fA-F:.]+$/u.test(pinnedIp)) {
    throw new Error("ssh source resolved address is not a literal IP");
  }
  const options = [
    "-o",
    "CanonicalizeHostname=no",
    "-o",
    shellQuote(`HostName=${pinnedIp}`),
  ];
  if (!isIP(hostLiteral)) {
    if (hostLiteral.length === 0 || /[\0\r\n\s%\\"]|\$\{/u.test(hostLiteral)) {
      throw new Error("ssh source host contains unsupported syntax");
    }
    options.push("-o", shellQuote(`HostKeyAlias=${hostLiteral}`));
  }
  return options;
}

// Writes minted source files without putting secret values in URLs or args.
// SSH uses only the minted key and known_hosts, with strict host verification.
export async function prepareSourceGitContext(
  source: SourceSyncSource,
  credentials: SourceCredentials,
  credentialDir: string,
  signal?: AbortSignal,
  phaseEnv?: { readonly HOME: string; readonly XDG_CONFIG_HOME: string },
  resolvedAddresses?: readonly string[],
): Promise<SourceGitContext> {
  const scheme = sourceUrlScheme(source.url);
  const transportEnv = scheme === "https" && resolvedAddresses
    ? await httpsSourceTransportEnv(source.url, resolvedAddresses, signal, phaseEnv)
    : {};
  let sshTargetOptions: readonly string[] = [];
  if (scheme === "ssh") {
    assertSourceUrlPolicy(source.url);
    literalSshCredentialPath(credentialDir);
    for (const file of credentials.files) {
      literalSshCredentialPath(join(credentialDir, file.path));
    }
    // Pin OpenSSH to the already-validated public IP before writing any
    // credential material so ssh never performs a second unvalidated DNS lookup.
    sshTargetOptions = await sshPinnedTargetOptions(source.url, resolvedAddresses);
  }
  const env: Record<string, string> = {
    // Keep the wire credential allowlist at this internal boundary too, so
    // helper/loader selection cannot differ from the credential-free probe.
    ...Object.fromEntries(Object.entries(credentials.env).filter(([name]) => SOURCE_CREDENTIAL_ENV_NAMES.has(name))),
    ...baseCommandEnv(),
    ...phaseEnv,
    ...transportEnv,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };

  let wroteKeyFile = false;
  let keyFilePath = "";
  let knownHostsPath = "";
  let askpassPath = "";

  if (credentials.files.length > 0) {
    await mkdir(credentialDir, { recursive: true, mode: 0o700 });
    for (const file of credentials.files) {
      const target = join(credentialDir, file.path);
      await writeFile(target, file.content, { mode: file.mode });
      // writeFile honors umask on some platforms; force the requested mode.
      await chmod(target, file.mode);
      if (/known_hosts/i.test(file.path)) knownHostsPath = target;
      else if (/askpass/i.test(file.path)) askpassPath = target;
      else {
        keyFilePath = target;
        wroteKeyFile = true;
      }
    }
  }

  if (scheme === "ssh") {
    // SECURITY INVARIANT: an ssh source ALWAYS requires a minted known_hosts
    // entry so host verification runs with StrictHostKeyChecking=yes. Without
    // it the job cannot verify the host and we fail closed rather than fall back
    // to a permissive default (StrictHostKeyChecking=no is forbidden). A key is
    // also required in practice; reject when neither is minted.
    if (!knownHostsPath) {
      throw new Error(
        wroteKeyFile
          ? "ssh source requires a known_hosts entry; StrictHostKeyChecking=no is forbidden"
          : "ssh source requires a minted ssh key and known_hosts (StrictHostKeyChecking=yes)",
      );
    }
    if (!wroteKeyFile) {
      throw new Error("ssh source requires a minted ssh key; ambient identities are not allowed");
    }
    // SSH parses -o values after the shell has parsed GIT_SSH_COMMAND. Quote
    // the path for SSH first, then the whole option for the shell.
    const sshParts = [
      "ssh",
      "-F",
      "/dev/null",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      sshCredentialFileOption("UserKnownHostsFile", knownHostsPath),
      "-o",
      "GlobalKnownHostsFile=/dev/null",
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "BatchMode=yes",
      ...sshTargetOptions,
      "-o",
      "CheckHostIP=no",
    ];
    // Unlike -i, the config option avoids an eager stat before SSH expands
    // literal percent escapes in the minted filename.
    sshParts.push("-o", sshCredentialFileOption("IdentityFile", keyFilePath));
    env.GIT_SSH_COMMAND = sshParts.join(" ");
  } else if (askpassPath) {
    // https token flow: GIT_ASKPASS points at the minted script which echoes
    // the token (and optional username). GIT_TERMINAL_PROMPT=0 ensures git never
    // falls back to an interactive prompt.
    await chmod(askpassPath, 0o500);
    env.GIT_ASKPASS = askpassPath;
  }

  return {
    context: {
      env,
      redactionValues: sourceCredentialRedactionValues(credentials),
      // The run's signal carries cancellation and the host's forwarded run
      // budget, so every Git and archive command of this sync honours both.
      ...(signal ? { signal } : {}),
    },
  };
}

async function httpsSourceTransportEnv(
  url: string,
  resolvedAddresses: readonly string[],
  signal?: AbortSignal,
  phaseEnv?: { readonly HOME: string; readonly XDG_CONFIG_HOME: string },
): Promise<Record<string, string>> {
  assertSourceUrlPolicy(url);
  const parsed = new URL(url);
  const addresses = await assertResolvedHostNotBlocked(
    parsed.hostname, "source URL host", async () => resolvedAddresses,
  );
  const env = { ...baseCommandEnv(), ...phaseEnv };
  const version = await runCommand(["git", "--version"], {
    cwd: phaseEnv?.HOME ?? env.HOME ?? RUN_ROOT,
    context: { env, timeoutMs: 5_000, ...(signal ? { signal } : {}) },
    outputLimitBytes: 1024,
  });
  const match = /^git version (\d+)\.(\d+)(?:\.|\s|$)/u.exec(version.stdout.trim());
  if (
    version.exitCode !== 0 || !match ||
    Number(match[1]) < 2 || (Number(match[1]) === 2 && Number(match[2]) < 37)
  ) {
    throw new Error("HTTPS sources require Git 2.37 or newer for address pinning");
  }
  const entries: Array<readonly [string, string]> = [["http.followRedirects", "false"]];
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  // Literal URLs already name their immutable network address. Older curl
  // versions do not support IPv6 literals in the HOST part of a resolve rule.
  if (!isIP(host)) {
    const runtime = await readGitCurlRuntime(
      { env, ...(signal ? { signal } : {}) },
      phaseEnv?.HOME ?? env.HOME ?? RUN_ROOT,
    );
    if (
      !isRecord(runtime) || !Number.isInteger(runtime.versionNumber) ||
      (runtime.versionNumber as number) < 0x073b00 || (runtime.versionNumber as number) > 0xffffff ||
      typeof runtime.ipv6 !== "boolean" ||
      (addresses.some(address => isIP(address) === 6) && !runtime.ipv6)
    ) {
      throw new Error("HTTPS address pinning requires verified Git-linked libcurl 7.59 or newer with support for the resolved address families");
    }
    entries.push([
      "http.curloptResolve",
      `${parsed.hostname}:${parsed.port || "443"}:${addresses.map(address =>
        isIP(address) === 6 ? `[${address}]` : address
      ).join(",")}`,
    ]);
  }
  const transportEnv: Record<string, string> = {
    // These per-process controls outrank minted/ambient config inputs. Keep
    // pins non-expiring for every ls-remote and both shallow-fetch attempts.
    GIT_CONFIG_PARAMETERS: "",
    GIT_CONFIG_COUNT: String(entries.length),
  };
  entries.forEach(([key, value], index) => {
    transportEnv[`GIT_CONFIG_KEY_${index}`] = key;
    transportEnv[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return transportEnv;
}

export function sourceUrlScheme(url: string): "https" | "ssh" {
  const lower = url.toLowerCase();
  if (lower.startsWith("ssh://")) return "ssh";
  if (lower.startsWith("https://")) return "https";
  // scp-like git@host:path is ssh transport.
  if (/^[^@/\s]+@[^:/\s]+:.+$/.test(url) && !url.includes("://")) return "ssh";
  return "https";
}

/** A source credential may follow a Gitlink only at its original transport origin. */
export function sameSourceCredentialOrigin(parent: string, child: string): boolean {
  const origin = (value: string): string => {
    const scp = /^([^@/\s]+)@([^:/\s]+):.+$/u.exec(value);
    if (scp && !value.includes("://")) return `ssh|${scp[1]}|${scp[2]!.toLowerCase()}|22`;
    const parsed = new URL(value);
    return `${parsed.protocol.slice(0, -1)}|${parsed.username}|${parsed.hostname.toLowerCase()}|${parsed.port || (parsed.protocol === "ssh:" ? "22" : "443")}`;
  };
  return origin(parent) === origin(child);
}

// Extract the host from an already-policy-validated source URL (https://, ssh://,
// or scp-like git@host:path) so it can be DoH-resolved for SSRF validation. Uses
// the same parsing assertSourceUrlPolicy applies.
export function sourceUrlHost(url: string): string {
  const scpLike = /^([^@/\s]+)@([^:/\s]+):(.+)$/.exec(url);
  if (scpLike && !url.includes("://")) {
    return scpLike[2]!;
  }
  return new URL(url).hostname;
}

// Resolve the requested ref to a full commit sha. A full 40/64-hex ref is taken
// verbatim (it is a commit id already); otherwise ls-remote resolves the
// branch/tag. The ref is passed as a literal arg (never interpolated into a
// shell string) and is validated by assertSafeGitSelector. An omitted Source
// ref is persisted as Git's symbolic `HEAD`, so this function never guesses a
// provider- or convention-specific branch name.
export async function resolveSourceCommit(
  source: SourceSyncSource,
  git: SourceGitContext,
): Promise<string> {
  return (await resolveSourceRef(source, git)).commit;
}

/**
 * The commit plus the FULL name of the ref it came from (`refs/heads/…`,
 * `refs/tags/…`, or whatever a fallback matched, such as `refs/pull/1/head`).
 * `HEAD` is resolved through `--symref` to the branch it points at. A raw
 * commit, or a `HEAD` without a symref line, has no `resolvedRef`.
 */
export interface ResolvedSourceRef {
  readonly commit: string;
  readonly resolvedRef?: string;
}

export interface GitTransientRetryOptions {
  readonly runCommandImpl?: typeof runCommand;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly random?: () => number;
}

const GIT_TRANSIENT_MAX_RETRIES = 2;
const GIT_TRANSIENT_RETRY_BASE_MS = 400;

/**
 * Classifies transient Git HTTP/SSH transport errors (429, 5xx, DNS/TCP/TLS
 * blips, abrupt remote disconnect) while excluding permanent auth/404/missing
 * ref failures so bounded retries never mask real repository errors.
 */
export function isTransientGitTransportError(output: string): boolean {
  if (
    /\b(?:401|403|404)\b|authentication failed|repository not found|permission denied|host key verification failed|invalid username or password|couldn't find remote ref|could not read username|terminal prompts disabled|command output exceeds/iu.test(
      output,
    )
  ) {
    return false;
  }
  return /(?:\b(?:429|500|502|503|504)\b|returned error:\s*(?:429|5\d\d)|too many requests|rate limit|service unavailable|bad gateway|gateway timeout|could not resolve host|temporary failure in name resolution|failed to connect|connection timed out|operation timed out|connection reset by peer|unexpected disconnect|early eof|rpc failed|the remote end hung up unexpectedly|ssl_error|gnutls|tls|econnreset|etimedout|eai_again|unable to access .*?\b(?:5\d\d|429)\b)/iu.test(
    output,
  );
}

export async function runGitCommandWithTransientRetry(
  command: readonly string[],
  options: Parameters<typeof runCommand>[1],
  retryOptions: GitTransientRetryOptions = {},
): Promise<Awaited<ReturnType<typeof runCommand>>> {
  const exec = retryOptions.runCommandImpl ?? runCommand;
  const sleep = retryOptions.sleepImpl ?? abortableRunnerSleep;
  const random = retryOptions.random ?? Math.random;
  const signal = options.context?.signal;
  let result = await exec([...command], options);
  for (
    let attempt = 0;
    attempt < GIT_TRANSIENT_MAX_RETRIES && result.exitCode !== 0;
    attempt += 1
  ) {
    if (signal?.aborted) break;
    const combined = `${result.stderr}\n${result.stdout}`;
    if (!isTransientGitTransportError(combined)) break;
    const cap = GIT_TRANSIENT_RETRY_BASE_MS * 3 ** attempt;
    const raw = random();
    const sample = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.5;
    const delayMs = Math.max(1, Math.round(cap * (0.5 + 0.5 * sample)));
    await sleep(delayMs, signal);
    if (signal?.aborted) break;
    result = await exec([...command], options);
  }
  return result;
}

function abortableRunnerSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error
        ? signal.reason
        : new DOMException("Aborted", "AbortError"),
    );
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new DOMException("Aborted", "AbortError"),
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function resolveSourceRef(
  source: SourceSyncSource,
  git: SourceGitContext,
  retryOptions?: GitTransientRetryOptions,
): Promise<ResolvedSourceRef> {
  if (/^[0-9a-f]{40}$|^[0-9a-f]{64}$/i.test(source.ref)) {
    return { commit: source.ref.toLowerCase() };
  }
  // Do not depend on an earlier Run having created the subprocess cwd.
  await mkdir(RUN_ROOT, { recursive: true, mode: 0o700 });
  const result = await runGitCommandWithTransientRetry(
    [
      "git", "ls-remote",
      // Only HEAD needs its symbolic target; other refs resolve unchanged.
      ...(source.ref === "HEAD" ? ["--symref"] : []),
      "--", source.url, source.ref, `${source.ref}^{}`,
    ],
    {
      cwd: RUN_ROOT,
      context: git.context,
      outputLimitBytes: SOURCE_REF_LS_REMOTE_MAX_OUTPUT_BYTES,
    },
    retryOptions,
  );
  if (result.exitCode !== 0) {
    throw new Error(
      `git ls-remote failed: ${redactCredentialOutput(result.stderr || result.stdout, git.context)}`,
    );
  }
  const resolved = parseLsRemoteRef(result.stdout, source.ref);
  if (!resolved) throw new SourceRefNotFoundError(source.ref);
  return resolved;
}

// Parse `git ls-remote` output ("<sha>\t<refname>") and pick the commit for the
// requested ref. A fully qualified ref matches only itself (peeled first). A
// bare name prefers an exact refs/heads match, then a peeled tag (^{}) over its
// tag object, then the name itself. Then any peeled row, then a single-line
// fallback.
export function parseLsRemoteCommit(
  stdout: string,
  ref: string,
): string | undefined {
  return parseLsRemoteRef(stdout, ref)?.commit;
}

/** parseLsRemoteCommit plus the full name of the row that was chosen. */
export function parseLsRemoteRef(
  stdout: string,
  ref: string,
): ResolvedSourceRef | undefined {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  // `--symref` adds "ref: refs/heads/main\tHEAD" lines.
  const symrefs = new Map<string, string>();
  for (const line of lines) {
    const symref = /^ref:\s+(refs\/\S+)\s+(\S+)$/u.exec(line);
    if (symref) symrefs.set(symref[2]!, symref[1]!);
  }
  const rows = lines.flatMap((line) => {
    const [sha, name] = line.split(/\s+/, 2);
    if (!sha || !name || !/^[0-9a-f]{40}$|^[0-9a-f]{64}$/i.test(sha)) return [];
    return [{ sha: sha.toLowerCase(), name }];
  });
  if (rows.length === 0) return undefined;
  const chosen = (row: { readonly sha: string; readonly name: string }): ResolvedSourceRef => {
    const name = row.name.endsWith("^{}") ? row.name.slice(0, -3) : row.name;
    const full = name.startsWith("refs/") ? name : symrefs.get(name);
    return full ? { commit: row.sha, resolvedRef: full } : { commit: row.sha };
  };
  // The peeled row of an annotated tag names the commit; the unpeeled row
  // names the tag object, so the peel comes first.
  //
  // A fully qualified ref (`refs/tags/v1`) names exactly that ref, as in git
  // (rule `%s` wins). `git ls-remote` matches name suffixes, so it also lists
  // a branch literally named `refs/tags/v1` (`refs/heads/refs/tags/v1`); that
  // row must not shadow the tag.
  //
  // A bare name keeps its historical order, branch before tag. git's own
  // precedence (`git rev-parse`: refs/tags/<name> before refs/heads/<name>)
  // differs only when a branch and a tag share the name; switching would move
  // existing branch Sources onto the tag at their next sync.
  const candidates = ref.startsWith("refs/")
    ? [`${ref}^{}`, ref]
    : [
      `refs/heads/${ref}`,
      `refs/tags/${ref}^{}`,
      `refs/tags/${ref}`,
      `${ref}^{}`,
      ref,
    ];
  for (const candidate of candidates) {
    const match = rows.find((row) => row.name === candidate);
    if (match) return chosen(match);
  }
  // Annotated-tag peel: prefer the peeled object when both forms are present.
  const peeled = rows.find((row) => row.name.endsWith("^{}"));
  if (peeled) return chosen(peeled);
  return rows.length === 1 ? chosen(rows[0]!) : undefined;
}

export async function shallowCloneAtCommit(
  source: SourceSyncSource,
  commit: string,
  sourceRoot: string,
  git: SourceGitContext,
  retryOptions?: GitTransientRetryOptions,
): Promise<void> {
  await mkdir(sourceRoot, { recursive: true });
  await runRequiredCommand(["git", "init", "-q"], {
    cwd: sourceRoot,
    context: git.context,
    outputLimitBytes: SOURCE_GIT_COMMAND_MAX_OUTPUT_BYTES,
  });
  await runRequiredCommand(
    ["git", "remote", "add", "origin", "--", source.url],
    {
      cwd: sourceRoot,
      context: git.context,
      outputLimitBytes: SOURCE_GIT_COMMAND_MAX_OUTPUT_BYTES,
    },
  );
  // Fetch exactly the resolved commit at depth 1. Server must allow fetching by
  // sha (uploadpack.allowReachableSHA1InWant / allowAnySHA1InWant); most hosts
  // (GitHub/GitLab) do. Fall back to a shallow fetch of the ref then checkout.
  const fetchSha = await runGitCommandWithTransientRetry(
    ["git", "fetch", "--depth", "1", "--no-tags", "origin", commit],
    {
      cwd: sourceRoot,
      context: git.context,
      outputLimitBytes: SOURCE_GIT_COMMAND_MAX_OUTPUT_BYTES,
    },
    retryOptions,
  );
  if (fetchSha.exitCode === 0) {
    await runRequiredCommand(["git", "checkout", "-q", "--detach", commit], {
      cwd: sourceRoot,
      context: git.context,
      outputLimitBytes: SOURCE_GIT_COMMAND_MAX_OUTPUT_BYTES,
    });
    return;
  }
  const fetchRef = await runGitCommandWithTransientRetry(
    ["git", "fetch", "--depth", "1", "--no-tags", "origin", "--", source.ref],
    {
      cwd: sourceRoot,
      context: git.context,
      outputLimitBytes: SOURCE_GIT_COMMAND_MAX_OUTPUT_BYTES,
    },
    retryOptions,
  );
  if (fetchRef.exitCode !== 0) {
    throw new Error(
      `git fetch failed with ${fetchRef.exitCode}: ${redactCredentialOutput(
        fetchRef.stderr || fetchRef.stdout,
        git.context,
      )}`,
    );
  }
  await runRequiredCommand(["git", "checkout", "-q", "--detach", commit], {
    cwd: sourceRoot,
    context: git.context,
    outputLimitBytes: SOURCE_GIT_COMMAND_MAX_OUTPUT_BYTES,
  });
}

export async function resolveSourceSubtree(
  sourceRoot: string,
  path: string,
): Promise<string> {
  const subtree = path === "." ? sourceRoot : resolve(sourceRoot, path);
  await assertDirectory(subtree, "source subtree");
  await assertRealPathInsideSourceRoot(subtree, sourceRoot, "source subtree");
  return subtree;
}

/**
 * Reject tracked symlink entries from the exact Git tree that backs a source
 * snapshot. Git records symlinks as mode 120000; checking tree metadata avoids
 * following a link or relying on the host filesystem's checkout behavior.
 * Diagnostics are intentionally fixed and path-free because tree paths can
 * contain repository-controlled or secret-looking values.
 */
export async function assertTrackedSourceSnapshotArchiveable(input: {
  readonly repositoryRoot: string;
  readonly scopePath: string;
  readonly git: SourceGitContext;
}): Promise<void> {
  // `:(literal)` prevents a repository path containing glob characters from
  // changing the Git pathspec. The normalized `.` scope still selects the
  // complete tree.
  const pathspec = `:(literal)${input.scopePath}`;
  const tree = await runCommand(
    [
      "git",
      "ls-tree",
      "-r",
      "-z",
      "--full-tree",
      "HEAD",
      "--",
      pathspec,
    ],
    { cwd: input.repositoryRoot, context: input.git.context, outputLimitBytes: SOURCE_ARCHIVE_METADATA_MAX_BYTES },
  );
  if (tree.exitCode !== 0) {
    throw new Error(SOURCE_SNAPSHOT_TREE_METADATA_SCAN_FAILED);
  }
  const entryLimit = sourceArchiveEntryLimit(input.git.context);
  // The archive also contains its root; directory entries are counted by the
  // filesystem walk before archive creation or reuse.
  let entries = 1;
  for (const record of tree.stdout.split("\0")) {
    if (record.length === 0) continue;
    if (++entries > entryLimit) throw new Error("source archive entry limit exceeded");
    const separator = record.indexOf("\t");
    if (separator <= 0) {
      throw new Error(SOURCE_SNAPSHOT_TREE_METADATA_SCAN_FAILED);
    }
    const metadata = record.slice(0, separator).split(/\s+/u);
    const mode = metadata[0];
    if (!mode || !/^\d{6}$/u.test(mode)) {
      throw new Error(SOURCE_SNAPSHOT_TREE_METADATA_SCAN_FAILED);
    }
    if (mode === "120000") {
      throw new Error(SOURCE_SNAPSHOT_UNSUPPORTED_TRACKED_SYMLINK);
    }
    if (mode === "160000") {
      throw new Error(SOURCE_SNAPSHOT_UNSUPPORTED_TRACKED_GITLINK);
    }
  }
}

/**
 * Keep the archive format aligned with the restore validator even when this
 * helper is called outside `runSourceSync`: a source archive may contain only
 * regular files and directories, never a symlink entry. Count their apparent
 * bytes against the same expanded-size ceiling used before archive restore.
 */
async function assertArchiveTreeFitsBudget(
  directory: string,
  maxBytes: number,
  signal?: AbortSignal,
  entryLimit = DEFAULT_SOURCE_ARCHIVE_MAX_ENTRIES,
): Promise<number> {
  let bytes = 0;
  let entries = 0;
  const countEntry = () => {
    if (++entries > entryLimit) throw new Error("source archive entry limit exceeded");
  };
  const visit = async (path: string): Promise<void> => {
    signal?.throwIfAborted();
    if ((await lstat(path)).isSymbolicLink()) {
      throw new Error(SOURCE_SNAPSHOT_UNSUPPORTED_TRACKED_SYMLINK);
    }
    countEntry();
    for await (const entry of await opendir(path)) {
      signal?.throwIfAborted();
      // Match tar's exclusion, including nested .git metadata.
      if (entry.name === ".git") continue;
      if (entry.isSymbolicLink()) throw new Error(SOURCE_SNAPSHOT_UNSUPPORTED_TRACKED_SYMLINK);
      if (entry.isDirectory()) {
        await visit(join(path, entry.name));
      } else if (entry.isFile()) {
        countEntry();
        const file = await lstat(join(path, entry.name));
        if (!file.isFile()) throw new Error(SOURCE_SNAPSHOT_ARCHIVE_VALIDATION_FAILED);
        if (file.size > maxBytes - bytes) throw new Error(SOURCE_SNAPSHOT_EXPANDED_BUDGET_EXCEEDED);
        bytes += file.size;
      } else {
        throw new Error(SOURCE_SNAPSHOT_ARCHIVE_VALIDATION_FAILED);
      }
    }
  };
  await visit(directory);
  signal?.throwIfAborted();
  return bytes;
}

async function assertSourceArchiveSize(archivePath: string, maxBytes: number): Promise<void> {
  const file = await lstat(archivePath);
  if (!file.isFile()) throw new Error(SOURCE_SNAPSHOT_ARCHIVE_VALIDATION_FAILED);
  if (file.size > maxBytes) {
    throw new Error(`source archive ${file.size} bytes exceeds limit ${maxBytes}`);
  }
}

async function readSourceArchiveBytes(archivePath: string, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  await assertSourceArchiveSize(archivePath, maxBytes);
  // Keep enforcing the cap if the file grows after stat, before materializing it.
  return readResponseBytesWithCap(new Response(Bun.file(archivePath)), maxBytes, "source archive");
}

// Build a deterministic tar of the subtree (sorted entries, numeric owners,
// excluding .git) and compress with zstd. Determinism makes the digest stable
// across two runs of the same commit.
export async function createDeterministicArchive(
  subtree: string,
  archivePath: string,
  git: SourceGitContext,
  maxDecompressedBytes = DEFAULT_SOURCE_ARCHIVE_MAX_DECOMPRESSED_BYTES,
  maxArchiveBytes = DEFAULT_SOURCE_ARCHIVE_MAX_BYTES,
): Promise<void> {
  const expandedLimit = Math.min(maxDecompressedBytes, DEFAULT_SOURCE_ARCHIVE_MAX_DECOMPRESSED_BYTES);
  if (!Number.isSafeInteger(expandedLimit) || expandedLimit < 1) {
    throw new Error(SOURCE_SNAPSHOT_EXPANDED_BUDGET_EXCEEDED);
  }
  const compressedLimit = Math.min(maxArchiveBytes, DEFAULT_SOURCE_ARCHIVE_MAX_BYTES);
  if (!Number.isSafeInteger(compressedLimit) || compressedLimit < 1) {
    throw new Error("source archive compressed limit is invalid");
  }
  const entryLimit = sourceArchiveEntryLimit(git.context);
  await assertArchiveTreeFitsBudget(subtree, expandedLimit, git.context.signal, entryLimit);
  try {
    await runRequiredCommand(
      [
        "tar",
        "--sort=name",
        "--numeric-owner",
        "--owner=0",
        "--group=0",
        "--mtime=@0",
        "--exclude=.git",
        "--format=gnu",
        "-C",
        subtree,
        "-cf",
        `${archivePath}.tar`,
        ".",
      ],
      {
        cwd: RUN_ROOT,
        context: git.context,
        outputLimitBytes: SOURCE_ARCHIVE_METADATA_MAX_BYTES,
      },
    );
    await runRequiredCommand(
      [
        "zstd",
        "-q",
        `-${sourceArchiveZstdLevel()}`,
        "-f",
        "-o",
        archivePath,
        `${archivePath}.tar`,
      ],
      {
        cwd: RUN_ROOT,
        context: git.context,
        outputLimitBytes: SOURCE_ARCHIVE_METADATA_MAX_BYTES,
      },
    );
    await assertSourceArchiveSize(archivePath, compressedLimit);
    try {
      await assertSafeZstdTarArchive(archivePath, {
        env: {
          ...baseCommandEnv(),
          ...(git.context.env.HOME ? { HOME: git.context.env.HOME } : {}),
          ...(git.context.env.XDG_CONFIG_HOME
            ? { XDG_CONFIG_HOME: git.context.env.XDG_CONFIG_HOME }
            : {}),
        },
        ...(git.context.signal ? { signal: git.context.signal } : {}),
        sourceArchiveMaxDecompressedBytes: expandedLimit,
        sourceArchiveMaxEntries: entryLimit,
      });
    } catch {
      git.context.signal?.throwIfAborted();
      throw new Error(SOURCE_SNAPSHOT_ARCHIVE_VALIDATION_FAILED);
    }
  } catch (error) {
    await rm(archivePath, { force: true });
    throw error;
  } finally {
    await rm(`${archivePath}.tar`, { force: true });
  }
}

export function sourceArchiveZstdLevel(): number {
  const raw = Bun.env.TAKOSUMI_SOURCE_ARCHIVE_ZSTD_LEVEL;
  if (raw === undefined || raw.trim() === "") return 3;
  const value = Number(raw);
  if (Number.isInteger(value) && value >= 1 && value <= 19) return value;
  return 3;
}

export function sourceArchivePath(workspace: RunWorkspace): string {
  return join(workspace.root, "source.tar.zst");
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

// Stores the uploaded source archive bytes under the run root so the DO can GET
// them; in practice the DO PUTs and immediately persists to R2, so this route is
// the relay seam. The bytes are kept until the next run wipes the workspace.
export async function handleSourceArchiveArtifactRequest(
  runId: string,
  request: Request,
): Promise<Response> {
  const workspace = workspaceForRun(runId);
  const archivePath = sourceArchivePath(workspace);
  if (request.method === "GET") {
    try {
      const bytes = await readSourceArchiveBytes(archivePath, DEFAULT_SOURCE_ARCHIVE_MAX_BYTES);
      return new Response(bytes, {
        headers: {
          "content-type": "application/zstd",
          "content-length": String(bytes.byteLength),
        },
      });
    } catch {
      return Response.json(
        { error: "source archive artifact not found" },
        { status: 404 },
      );
    }
  }
  if (request.method === "PUT") {
    const bytes = await readResponseBytesWithCap(request, DEFAULT_SOURCE_ARCHIVE_MAX_BYTES, "source archive");
    await mkdir(workspace.root, { recursive: true });
    await writeFile(archivePath, bytes);
    return Response.json({
      runId,
      artifact: "source-archive",
      digest: await digestBytes(bytes),
      sizeBytes: bytes.byteLength,
    });
  }
  return Response.json(
    { error: "method not allowed" },
    { status: 405, headers: { allow: "GET, PUT" } },
  );
}

// M2 SOURCE-ARCHIVE RESTORE: the DO streams the snapshotted source archive
// (deterministic tar.zst produced by a prior source_sync) to this route. We
// write the bytes, list+validate the archive metadata with the SAME tar-slip
// hardening used for all SourceSnapshot archives, then extract into /work/source as the
// source tree for the generated-root and OpenTofu phases. The archive already
// contains the snapshot subtree (source_sync archived `source.path`), so it is
// extracted at the source root with no path remap.
export async function handleSourceArchiveRestoreRequest(
  runId: string,
  request: Request,
): Promise<Response> {
  if (request.method !== "PUT") {
    return Response.json(
      { error: "method not allowed" },
      { status: 405, headers: { allow: "PUT" } },
    );
  }
  const workspace = workspaceForRun(runId);
  try {
    const bytes = await readResponseBytesWithCap(request, DEFAULT_SOURCE_ARCHIVE_MAX_BYTES, "source archive");
    const phase = await enterCommandPhaseHome(request.signal);
    let archiveDirectory: string | undefined;
    try {
      await mkdir(RUN_ROOT, { recursive: true });
      archiveDirectory = await mkdtemp(join(RUN_ROOT, ".source-restore-"));
      const archivePath = join(archiveDirectory, "source.tar.zst");
      await writeFile(archivePath, bytes, { mode: 0o600 });
      const context: CommandContext = { env: { ...baseCommandEnv(), ...phase.home.env } };
      await assertSafeZstdTarArchive(archivePath, context);
      await rm(workspace.root, { recursive: true, force: true });
      await mkdir(workspace.sourceRoot, { recursive: true });
      await runRequiredCommand(
        [
          "tar",
          "-x",
          "--zstd",
          "-f",
          archivePath,
          "--no-same-owner",
          "--keep-old-files",
          "-C",
          workspace.sourceRoot,
        ],
        {
          cwd: RUN_ROOT,
          context,
          outputLimitBytes: SOURCE_ARCHIVE_METADATA_MAX_BYTES,
        },
      );
      // Record the source root as the state moduleDir default; a template/raw
      // dispatch overwrites module-info.json before plan, but this keeps the state
      // GET route resolvable if the dispatch omits it.
      await writeModuleInfo(workspace, workspace.sourceRoot);
      return Response.json({
        runId,
        artifact: "source-archive-restore",
        digest: await digestBytes(bytes),
        sizeBytes: bytes.byteLength,
      });
    } finally {
      try {
        if (archiveDirectory) await rm(archiveDirectory, { recursive: true, force: true });
      } finally {
        await phase.cleanup();
      }
    }
  } catch (error) {
    return Response.json(
      {
        error: "source archive restore failed",
        detail: error instanceof Error ? error.message : String(error),
      },
      { status: 500 },
    );
  }
}

export async function gitRevParseHead(
  cwd: string,
  context: CommandContext,
): Promise<string | undefined> {
  const phase = await enterCommandPhaseHome(context.signal);
  try {
    const result = await runCommand(["git", "rev-parse", "HEAD"], {
      cwd,
      context: { ...context, env: { ...context.env, ...phase.home.env } },
      outputLimitBytes: 4096,
    });
    return result.exitCode === 0 ? result.stdout.trim() || undefined : undefined;
  } finally {
    await phase.cleanup();
  }
}
