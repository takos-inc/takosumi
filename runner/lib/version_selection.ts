/** Select a Runner-owned OpenTofu executable before provider initialization. */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readlink, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { CommandContext } from "./types.ts";
import {
  satisfiesOpenTofuVersionConstraint,
} from "../../lib/opentofu-configuration/src/mod.ts";

const execFileAsync = promisify(execFile);
const RELEASE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const DIGEST = /^sha256:[0-9a-f]{64}$/u;
const APPROVED_ROOT = "/opt/opentofu/toolchains";
const INSTALLED_PATHS = ["/usr/local/bin/tofu", "/usr/bin/tofu"] as const;
const MAX_APPROVED = 8;
const MAX_MANIFEST_BYTES = 8192;
const MAX_BINARY_BYTES = 256 * 1024 * 1024;
const CHOSEN = Symbol("takosumi.open-tofu-chosen-binary");

export interface OpenTofuRequirement {
  readonly path: string;
  readonly constraint: string;
}

export interface ApprovedOpenTofuToolchain {
  readonly version: string;
  readonly path: string;
  readonly sha256: `sha256:${string}`;
}

export interface SelectedOpenTofuToolchain {
  readonly version: string;
  readonly path: string;
  readonly sha256: `sha256:${string}`;
}

export type OpenTofuCommandContext = CommandContext & {
  readonly [CHOSEN]?: SelectedOpenTofuToolchain;
};

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}${sep}`);
}

/** This value never crosses the Run request or provider environment. */
export function withSelectedOpenTofu(
  context: CommandContext,
  selected: SelectedOpenTofuToolchain,
): OpenTofuCommandContext {
  return { ...context, [CHOSEN]: Object.freeze({ ...selected }) };
}

export function selectedOpenTofu(context: CommandContext | undefined): SelectedOpenTofuToolchain | undefined {
  return (context as OpenTofuCommandContext | undefined)?.[CHOSEN];
}

/** Operator-controlled metadata only. No source URL, executable or checksum is read from a Run. */
export function approvedOpenTofuToolchains(
  raw = Bun.env.TAKOSUMI_APPROVED_OPENTOFU_TOOLCHAINS_JSON,
): readonly ApprovedOpenTofuToolchain[] {
  if (raw === undefined) return [];
  if (new TextEncoder().encode(raw).byteLength > MAX_MANIFEST_BYTES) {
    throw new Error("Approved OpenTofu toolchain catalog is too large");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw new Error("Approved OpenTofu toolchain catalog is invalid"); }
  if (!Array.isArray(parsed) || parsed.length > MAX_APPROVED) {
    throw new Error("Approved OpenTofu toolchain catalog is invalid");
  }
  const versions = new Set<string>();
  return parsed.map((item: unknown) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Approved OpenTofu toolchain catalog is invalid");
    }
    const entry = item as Record<string, unknown>;
    const version = entry.version;
    const path = entry.path;
    const sha256 = entry.sha256;
    if (Object.keys(entry).sort().join() !== "path,sha256,version" ||
        typeof version !== "string" || !RELEASE.test(version) || versions.has(version) ||
        typeof path !== "string" || !isAbsolute(path) ||
        resolve(path) !== path || basename(path) !== "tofu" ||
        !within(path, APPROVED_ROOT) ||
        typeof sha256 !== "string" || !DIGEST.test(sha256)) {
      throw new Error("Approved OpenTofu toolchain catalog is invalid");
    }
    versions.add(version);
    return { version, path, sha256: sha256 as `sha256:${string}` };
  });
}

async function safeBinary(path: string, allowedRoots: readonly string[]): Promise<string | null> {
  if (!isAbsolute(path) || resolve(path) !== path) return null;
  let canonical: string;
  try { canonical = await realpath(path); }
  catch { return null; }
  const installed = INSTALLED_PATHS.some((candidate) => candidate === path);
  // System package managers may install a fixed launcher as a direct symlink
  // into /opt. Trust only the two image-controlled entrypoints. A catalog
  // entry must still resolve beneath the approved toolchain root.
  if (!allowedRoots.some((root) => within(canonical, root)) &&
    !(installed && within(canonical, "/opt") && basename(canonical) === "tofu")) return null;
  if (path !== canonical) {
    const link = await lstat(path);
    if (!link.isSymbolicLink() || link.uid !== 0 || await readlink(path) !== canonical) return null;
  }
  const info = await lstat(canonical);
  if (!info.isFile() || info.uid !== 0 || info.size < 1 || info.size > MAX_BINARY_BYTES ||
      (info.mode & 0o111) === 0 || (info.mode & 0o022) !== 0) return null;
  // A writable ancestor would let an untrusted process replace the binary
  // between digest verification and spawn. The image's installed/cache roots
  // are operator-owned and not writable by the Runner identity.
  for (const candidatePath of new Set([path, canonical])) {
    for (let parent = dirname(candidatePath);; parent = dirname(parent)) {
      const parentInfo = await lstat(parent);
      if (!parentInfo.isDirectory() || parentInfo.uid !== 0 ||
          (parentInfo.mode & 0o022) !== 0) return null;
      if (parent === "/") break;
    }
  }
  return canonical;
}

async function hashBinary(path: string): Promise<`sha256:${string}`> {
  const before = await lstat(path);
  if (!before.isFile() || before.size > MAX_BINARY_BYTES) {
    throw new Error("OpenTofu executable changed during verification");
  }
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  const after = await lstat(path);
  if (before.dev !== after.dev || before.ino !== after.ino ||
      before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs) {
    throw new Error("OpenTofu executable changed during verification");
  }
  return `sha256:${hash.digest("hex")}`;
}

async function binaryVersion(path: string): Promise<string> {
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(path, ["version", "-json"], {
      cwd: "/",
      env: {
        PATH: "/usr/bin:/bin",
        HOME: "/nonexistent",
        TF_CLI_CONFIG_FILE: "/dev/null",
        TF_IN_AUTOMATION: "1",
        CHECKPOINT_DISABLE: "1",
      },
      encoding: "utf8",
      timeout: 10_000,
      maxBuffer: 64 * 1024,
    }));
  } catch {
    throw new Error("Approved OpenTofu executable could not report its version");
  }
  let json: unknown;
  try { json = JSON.parse(stdout); }
  catch { throw new Error("Approved OpenTofu executable returned invalid version JSON"); }
  const record = json as Record<string, unknown>;
  const version = record?.terraform_version;
  if (typeof version !== "string" || !RELEASE.test(version) ||
      record.platform !== "linux_amd64") {
    throw new Error("Approved OpenTofu executable has an unsupported version or platform");
  }
  return version;
}

export async function assertSelectedOpenTofuUnchanged(
  selected: SelectedOpenTofuToolchain,
): Promise<void> {
  if (await hashBinary(selected.path) !== selected.sha256) {
    throw new Error("Selected OpenTofu executable changed after review");
  }
}

/** Select once before init, and require the reviewed saved Plan identity on Apply. */
export async function selectOpenTofuToolchain(input: {
  readonly requirements: readonly OpenTofuRequirement[];
  readonly profileVersion?: string;
  readonly reviewed?: { readonly version: string; readonly sha256: string };
}): Promise<SelectedOpenTofuToolchain> {
  const profileVersion = input.profileVersion === "operator-managed"
    ? undefined : input.profileVersion;
  if (profileVersion !== undefined && !RELEASE.test(profileVersion)) {
    throw new Error("Runner profile OpenTofu version is invalid");
  }
  const reviewed = input.reviewed;
  if (reviewed && (!RELEASE.test(reviewed.version) || !DIGEST.test(reviewed.sha256))) {
    throw new Error("Reviewed Plan OpenTofu identity is invalid");
  }
  const requirements = input.requirements;
  for (const entry of requirements) {
    if (!entry.path || !entry.constraint) {
      throw new Error("Reachable OpenTofu required_version is incomplete");
    }
  }
  const approved = approvedOpenTofuToolchains();
  const candidates: Array<{ path: string; expectedVersion?: string; expectedSha?: string }> = [
    ...INSTALLED_PATHS.map((path) => ({ path })),
    ...approved.map((entry) => ({
      path: entry.path, expectedVersion: entry.version, expectedSha: entry.sha256,
    })),
  ];
  const installedRoots = ["/usr/bin", "/usr/local/bin", APPROVED_ROOT];
  for (const candidate of candidates) {
    const path = await safeBinary(candidate.path, candidate.expectedSha ? [APPROVED_ROOT] : installedRoots);
    if (!path) continue;
    const sha256 = await hashBinary(path);
    if (candidate.expectedSha && sha256 !== candidate.expectedSha) {
      throw new Error("Approved OpenTofu executable digest mismatch");
    }
    if (reviewed && sha256 !== reviewed.sha256) continue;
    const version = await binaryVersion(path);
    if (candidate.expectedVersion && version !== candidate.expectedVersion) {
      throw new Error("Approved OpenTofu executable version mismatch");
    }
    if (reviewed && version !== reviewed.version) continue;
    if (profileVersion && version !== profileVersion) continue;
    if (requirements.every(({ constraint }) =>
      satisfiesOpenTofuVersionConstraint(version, constraint))) {
      return Object.freeze({ path, version, sha256 });
    }
  }
  const detail = requirements.map((entry) => `${entry.path}: ${entry.constraint}`).join("; ");
  throw new Error(
    `No approved OpenTofu executable satisfies the selected module required_version${detail ? ` (${detail})` : ""}`,
  );
}
