/**
 * Resolve exact external OpenTofu modules before sealing a SourceSnapshot.
 * Installed package bytes and modules.json are content locked; Plan/Apply must
 * verify the lock and run `tofu init -get=false` so no module source is fetched
 * after review. Git transport is supplied by source_sync's credential owner.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { tmpdir } from "node:os";
import {
  chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  openTofuConfigurationFileKind,
  readOpenTofuModuleCalls,
  type OpenTofuModuleCall,
  type OpenTofuSourceFile,
} from "../../lib/opentofu-configuration/src/mod.ts";
import {
  DEFAULT_SOURCE_ARCHIVE_MAX_DECOMPRESSED_BYTES,
  DEFAULT_SOURCE_ARCHIVE_MAX_ENTRIES,
} from "./constants.ts";
import { baseCommandEnv } from "./credentials.ts";
import { runCommand } from "./exec.ts";
import { assertResolvedHostNotBlocked, assertSourceUrlPolicy } from "./policy.ts";

const LOCK_NAME = "takosumi-module-lock.json";
const LOCK_FORMAT = "takosumi.remote-modules.v1";
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const REGISTRY_PART = /^[A-Za-z0-9_-]+$/;
const MODULE_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const MAX_REGISTRY_RESPONSE_BYTES = 128 * 1024;
const MAX_MODULE_CONFIG_FILE_BYTES = 1024 * 1024;
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024;
const MAX_ARCHIVE_FILE_BYTES = 64 * 1024 * 1024;
const utf8 = new TextEncoder();

export interface RegistryResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface RemoteGitCloneRequest {
  readonly url: string;
  readonly ref: string;
  readonly destination: string;
  readonly signal?: AbortSignal;
}

export interface RemoteModuleMaterializeOptions {
  /** Fully normalized selected subtree; never the parent repository root. */
  readonly snapshotRoot: string;
  /** One independently installable root in the snapshot, default `.`. */
  readonly selectedModuleDirectory?: string;
  readonly signal?: AbortSignal;
  /** Test/connector seam. A checked-out full commit must be returned. */
  readonly cloneGit: (request: RemoteGitCloneRequest) => Promise<{ resolvedCommit: string }>;
  readonly registryRequest?: (url: string, signal?: AbortSignal) => Promise<RegistryResponse>;
  /** Isolated test seam; default uses DNS-pinned credential-free cURL. */
  readonly archiveRequest?: (url: string, signal?: AbortSignal) => Promise<Uint8Array>;
}

export interface RemoteModuleLock {
  readonly format: typeof LOCK_FORMAT;
  readonly modules: readonly {
    readonly key: string;
    readonly source: string;
    readonly dir: string;
    readonly version?: string;
    readonly resolvedCommit?: string;
    readonly archiveSha256?: string;
  }[];
  readonly files: readonly {
    readonly path: string;
    readonly sha256: string;
    readonly size: number;
    readonly mode: number;
  }[];
  readonly remoteModuleDirectories: Readonly<Record<string, string>>;
}

function inside(parent: string, target: string): boolean {
  const rel = relative(parent, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function safeRelative(path: string): string {
  const value = path.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!value || value.startsWith("/") || /[?#]/.test(value) || value.split("/").some((part) =>
    part === "" || part === "." || part === ".." ||
    [...part].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))) {
    throw new Error("OpenTofu module path is not a safe relative path");
  }
  return value;
}

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function digestFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** Credential-free, DNS-pinned registry GET. No redirect or secret-bearing URL. */
export async function publicRegistryRequest(url: string, signal?: AbortSignal): Promise<RegistryResponse> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash) {
    throw new Error("Module registry URL is not an HTTPS origin");
  }
  const addresses = await assertResolvedHostNotBlocked(parsed.hostname, "module registry host");
  const port = parsed.port || "443";
  const address = addresses[0];
  if (!address) throw new Error("Module registry host has no public address");
  const pinned = address.includes(":") ? `[${address}]` : address;
  const result = await runCommand([
    "curl", "-q", "--silent", "--show-error", "--noproxy", "*", "--proto", "=https",
    "--max-redirs", "0", "--connect-timeout", "10", "--max-time", "20",
    "--resolve", `${parsed.hostname}:${port}:${pinned}`, "--include", url,
  ], { cwd: process.cwd(), context: { env: {
      ...baseCommandEnv(), HOME: "/dev/null", XDG_CONFIG_HOME: "/dev/null", CURL_HOME: "/dev/null",
    }, ...(signal ? { signal } : {}) },
    outputLimitBytes: MAX_REGISTRY_RESPONSE_BYTES });
  if (result.exitCode !== 0) throw new Error("Module registry request failed");
  const divider = result.stdout.indexOf("\r\n\r\n");
  if (divider < 0) throw new Error("Module registry response headers are invalid");
  const headerLines = result.stdout.slice(0, divider).split("\r\n");
  const status = /^HTTP\/(?:1\.[01]|2|3)\s+([0-9]{3})/.exec(headerLines[0] ?? "")?.[1];
  if (!status) throw new Error("Module registry HTTP status is invalid");
  const headers: Record<string, string> = {};
  for (const line of headerLines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon < 1) throw new Error("Module registry header is invalid");
    const name = line.slice(0, colon).toLowerCase();
    if (Object.hasOwn(headers, name)) throw new Error("Module registry header is duplicated");
    headers[name] = line.slice(colon + 1).trim();
  }
  return { status: Number(status), headers, body: result.stdout.slice(divider + 4) };
}

interface ParsedGitSource {
  readonly url: string;
  readonly ref: string;
  readonly subdir: string | null;
}

function splitPackageSubdir(value: string): { packagePath: string; subdir: string | null } {
  const separator = value.indexOf("//");
  if (separator < 0) return { packagePath: value, subdir: null };
  return { packagePath: value.slice(0, separator),
    subdir: safeRelative(value.slice(separator + 2)) };
}

function parseGitSource(value: string, direct: boolean): ParsedGitSource {
  const expanded = value.startsWith("github.com/") ? `git::https://${value}` : value;
  if (!expanded.startsWith("git::https://")) {
    throw new Error("Only HTTPS Git module packages are supported");
  }
  const raw = expanded.slice("git::".length);
  const parsed = new URL(raw);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash ||
    parsed.searchParams.size !== 1 || parsed.searchParams.getAll("ref").length !== 1) {
    throw new Error("Git module must declare one safe ref without URL credentials");
  }
  const ref = parsed.searchParams.get("ref") ?? "";
  if (direct && !COMMIT.test(ref)) {
    throw new Error("Direct Git module ref must be a full commit SHA");
  }
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(ref) || ref.startsWith("-") ||
    ref.includes("..") || ref.includes("//")) {
    throw new Error("Git module ref is unsafe");
  }
  const { packagePath, subdir } = splitPackageSubdir(parsed.pathname);
  parsed.pathname = packagePath;
  parsed.search = "";
  assertSourceUrlPolicy(parsed.toString());
  return { url: parsed.toString(), ref, subdir };
}

interface ParsedRegistrySource {
  readonly host: string;
  readonly namespace: string;
  readonly name: string;
  readonly system: string;
  readonly subdir: string | null;
}

function parseRegistrySource(source: string, version: string | undefined): ParsedRegistrySource {
  if (!version || !VERSION.test(version)) {
    throw new Error("Registry module requires one exact semantic version");
  }
  const { packagePath, subdir } = splitPackageSubdir(source);
  const parts = packagePath.split("/");
  if (parts.length !== 3 && parts.length !== 4) {
    throw new Error("Module Registry source is not an exact module address");
  }
  const host = parts.length === 4 ? parts[0]! : "registry.opentofu.org";
  const [namespace, name, system] = parts.slice(-3);
  if (!host || !host.includes(".") || /[\s@?#]/.test(host) ||
    !namespace || !REGISTRY_PART.test(namespace) ||
    !name || !REGISTRY_PART.test(name) ||
    !system || !REGISTRY_PART.test(system)) {
    throw new Error("Module Registry source is unsafe");
  }
  return { host, namespace, name, system, subdir };
}

type PackageLocation =
  | { readonly kind: "git"; readonly git: ParsedGitSource }
  | { readonly kind: "archive"; readonly url: string; readonly subdir: string | null };

async function registryPackageLocation(
  source: ParsedRegistrySource,
  version: string,
  request: (url: string, signal?: AbortSignal) => Promise<RegistryResponse>,
  signal?: AbortSignal,
): Promise<PackageLocation> {
  const discoveryUrl = `https://${source.host}/.well-known/terraform.json`;
  const discovery = await request(discoveryUrl, signal);
  if (discovery.status !== 200 || discovery.body.length > MAX_REGISTRY_RESPONSE_BYTES) {
    throw new Error("Module Registry service discovery failed");
  }
  let service: unknown;
  try { service = (JSON.parse(discovery.body) as Record<string, unknown>)["modules.v1"]; }
  catch { throw new Error("Module Registry discovery is invalid"); }
  if (typeof service !== "string") throw new Error("Module Registry service is unavailable");
  const serviceUrl = new URL(service, discoveryUrl);
  if (serviceUrl.protocol !== "https:" || serviceUrl.username || serviceUrl.password ||
    serviceUrl.hash || serviceUrl.search) throw new Error("Module Registry service is unsafe");
  const base = serviceUrl.toString().replace(/\/?$/, "/");
  const downloadUrl = new URL(
    `${encodeURIComponent(source.namespace)}/${encodeURIComponent(source.name)}/${encodeURIComponent(source.system)}/${encodeURIComponent(version)}/download`,
    base,
  ).toString();
  const download = await request(downloadUrl, signal);
  let location: unknown;
  if (download.status === 204) {
    location = download.headers["x-terraform-get"];
  } else if (download.status === 200 && download.body.length <= MAX_REGISTRY_RESPONSE_BYTES) {
    try { location = (JSON.parse(download.body) as Record<string, unknown>).location; }
    catch { throw new Error("Module Registry download response is invalid"); }
  }
  if (typeof location !== "string") throw new Error("Module Registry download location is unavailable");
  if (location.startsWith("git::") || location.startsWith("github.com/")) {
    const git = parseGitSource(location, false);
    if (source.subdir && git.subdir) throw new Error("Module Registry subdirectory is ambiguous");
    return { kind: "git", git: { ...git, subdir: source.subdir ?? git.subdir } };
  }
  const url = new URL(location, downloadUrl);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Module Registry archive location is not a credential-free HTTPS URL");
  }
  return { kind: "archive", url: url.toString(), subdir: source.subdir };
}

/** Download a Registry archive with the same credential-free, pinned transport as discovery. */
export async function publicArchiveRequest(url: string, signal?: AbortSignal): Promise<Uint8Array> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Module archive URL is not credential-free HTTPS");
  }
  const addresses = await assertResolvedHostNotBlocked(parsed.hostname, "module archive host");
  const address = addresses[0];
  if (!address) throw new Error("Module archive host has no public address");
  const pinned = address.includes(":") ? `[${address}]` : address;
  const scratch = await mkdtemp(join(tmpdir(), "takosumi-module-archive-"));
  try {
    const target = join(scratch, "archive.zip");
    const result = await runCommand([
      "curl", "-q", "--silent", "--show-error", "--noproxy", "*", "--proto", "=https",
      "--max-redirs", "0", "--connect-timeout", "10", "--max-time", "120",
      "--max-filesize", String(MAX_ARCHIVE_BYTES), "--resolve",
      `${parsed.hostname}:${parsed.port || "443"}:${pinned}`, "--output", target,
      "--write-out", "%{http_code}", url,
    ], { cwd: scratch, context: { env: {
      ...baseCommandEnv(), HOME: "/dev/null", XDG_CONFIG_HOME: "/dev/null", CURL_HOME: "/dev/null",
    }, ...(signal ? { signal } : {}) }, outputLimitBytes: 128 });
    if (result.exitCode !== 0 || result.stdout.trim() !== "200") {
      throw new Error("Module archive request failed");
    }
    const info = await stat(target);
    if (!info.isFile() || info.size === 0 || info.size > MAX_ARCHIVE_BYTES) {
      throw new Error("Module archive exceeds compressed byte limit");
    }
    return await readFile(target);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

const zip16 = (view: DataView, offset: number) => view.getUint16(offset, true);
const zip32 = (view: DataView, offset: number) => view.getUint32(offset, true);
const zipError = () => new Error("Module ZIP archive is invalid or unsupported");

function crc32(bytes: Uint8Array): number {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  }
  return (value ^ 0xffffffff) >>> 0;
}

/** Parse the ZIP index before writing any member; never ask an extractor to interpret paths. */
async function extractModuleZip(bytes: Uint8Array, destination: string): Promise<string> {
  if (bytes.length === 0 || bytes.length > MAX_ARCHIVE_BYTES) throw zipError();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let at = bytes.length - 22; at >= Math.max(0, bytes.length - 22 - 65535); at -= 1) {
    if (zip32(view, at) === 0x06054b50 && at + 22 + zip16(view, at + 20) === bytes.length) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0 || zip16(view, eocd + 4) !== 0 || zip16(view, eocd + 6) !== 0 ||
    zip16(view, eocd + 8) !== zip16(view, eocd + 10)) throw zipError();
  const count = zip16(view, eocd + 10);
  const indexBytes = zip32(view, eocd + 12);
  const indexOffset = zip32(view, eocd + 16);
  if (count === 0 || count > DEFAULT_SOURCE_ARCHIVE_MAX_ENTRIES ||
    count === 0xffff || indexBytes === 0xffffffff || indexOffset === 0xffffffff ||
    indexOffset + indexBytes !== eocd) throw zipError();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const names = new Set<string>();
  let at = indexOffset;
  let expanded = 0;
  const members: Array<{ name: string; start: number; end: number; method: number;
    size: number; crc: number; mode: number }> = [];
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > eocd || zip32(view, at) !== 0x02014b50) throw zipError();
    const flags = zip16(view, at + 8);
    const method = zip16(view, at + 10);
    const crc = zip32(view, at + 16);
    const compressed = zip32(view, at + 20);
    const size = zip32(view, at + 24);
    const nameLength = zip16(view, at + 28);
    const extraLength = zip16(view, at + 30);
    const commentLength = zip16(view, at + 32);
    const localOffset = zip32(view, at + 42);
    const madeByUnix = (zip16(view, at + 4) >>> 8) === 3;
    const unixMode = zip32(view, at + 38) >>> 16;
    if (nameLength === 0 || at + 46 + nameLength + extraLength + commentLength > eocd ||
      (flags & ~0x800) !== 0 || (method !== 0 && method !== 8) ||
      compressed === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff ||
      size > MAX_ARCHIVE_FILE_BYTES || (expanded += size) > DEFAULT_SOURCE_ARCHIVE_MAX_DECOMPRESSED_BYTES) {
      throw zipError();
    }
    const rawName = decoder.decode(bytes.subarray(at + 46, at + 46 + nameLength));
    const directory = rawName.endsWith("/");
    if (directory && (compressed !== 0 || size !== 0)) throw zipError();
    const name = safeRelative(directory ? rawName.slice(0, -1) : rawName);
    if (name !== (directory ? rawName.slice(0, -1) : rawName) || names.has(name) ||
      name.split("/").some((part) => part === ".git" || part === ".terraform")) throw zipError();
    names.add(name);
    const kind = unixMode & 0o170000;
    if (madeByUnix && kind !== 0 && kind !== (directory ? 0o040000 : 0o100000)) throw zipError();
    if (localOffset + 30 > indexOffset || zip32(view, localOffset) !== 0x04034b50 ||
      zip16(view, localOffset + 6) !== flags || zip16(view, localOffset + 8) !== method ||
      zip32(view, localOffset + 14) !== crc || zip32(view, localOffset + 18) !== compressed ||
      zip32(view, localOffset + 22) !== size) throw zipError();
    const localNameLength = zip16(view, localOffset + 26);
    const localExtraLength = zip16(view, localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    if (start + compressed > indexOffset ||
      decoder.decode(bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength)) !== rawName ||
      (method === 0 && compressed !== size)) throw zipError();
    if (!directory) members.push({ name, start, end: start + compressed, method, size, crc,
      mode: madeByUnix ? unixMode & 0o777 : 0o644 });
    at += 46 + nameLength + extraLength + commentLength;
  }
  if (at !== eocd || members.length === 0) throw zipError();
  for (const member of members) {
    const compressed = bytes.subarray(member.start, member.end);
    let content: Uint8Array;
    if (member.method === 0) content = compressed;
    else {
      const stream = new Blob([Uint8Array.from(compressed)]).stream()
        .pipeThrough(new DecompressionStream("deflate-raw"));
      const reader = stream.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          size += next.value.length;
          if (size > member.size || size > MAX_ARCHIVE_FILE_BYTES) throw zipError();
          chunks.push(next.value);
        }
      } finally { reader.releaseLock(); }
      content = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { content.set(chunk, offset); offset += chunk.length; }
    }
    if (content.length !== member.size || crc32(content) !== member.crc) throw zipError();
    const target = join(destination, member.name);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content, { mode: member.mode & 0o777 });
  }
  const top = new Set(members.map((member) => member.name.split("/")[0]));
  const oneRoot = top.size === 1 ? [...top][0]! : null;
  const rootHasConfig = (await moduleConfigFiles(destination, destination)).length > 0;
  if (!rootHasConfig && oneRoot && members.every((member) => member.name.includes("/"))) {
    return oneRoot;
  }
  return ".";
}

async function moduleConfigFiles(directory: string, snapshotRoot: string): Promise<OpenTofuSourceFile[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: OpenTofuSourceFile[] = [];
  for (const entry of entries) {
    if (openTofuConfigurationFileKind(entry.name) === undefined) continue;
    const path = join(directory, entry.name);
    const info = await lstat(path);
    if (!info.isFile() || info.size > MAX_MODULE_CONFIG_FILE_BYTES) {
      throw new Error("OpenTofu module configuration is not a bounded regular file");
    }
    const bytes = await readFile(path);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    files.push({ path: relative(snapshotRoot, path).replaceAll(sep, "/"), text });
  }
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

async function walkLockedFiles(root: string): Promise<RemoteModuleLock["files"]> {
  const files: Array<{ path: string; sha256: string; size: number; mode: number }> = [];
  let bytes = 0;
  let entries = 0;
  const visit = async (directory: string) => {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      if (++entries > DEFAULT_SOURCE_ARCHIVE_MAX_ENTRIES) {
        throw new Error("OpenTofu module tree exceeds source archive entry limit");
      }
      if (item.name === ".git" || item.name === ".terraform") {
        throw new Error("OpenTofu module package contains forbidden control directory");
      }
      const path = join(directory, item.name);
      const info = await lstat(path);
      if (info.isDirectory()) {
        await visit(path);
      } else if (info.isFile()) {
        bytes += info.size;
        if (bytes > DEFAULT_SOURCE_ARCHIVE_MAX_DECOMPRESSED_BYTES) {
          throw new Error("OpenTofu modules exceed source archive expanded byte limit");
        }
        const name = relative(root, path).replaceAll(sep, "/");
        if (name !== LOCK_NAME) {
          files.push({ path: name, sha256: await digestFile(path), size: info.size,
            mode: info.mode & 0o777 });
        }
      } else {
        throw new Error("OpenTofu module package contains a symlink or special file");
      }
    }
  };
  await visit(root);
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

async function verifyGitCheckout(packageRoot: string, expectedCommit: string): Promise<void> {
  let metadata;
  try { metadata = await lstat(join(packageRoot, ".git")); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
    throw error;
  }
  if (!metadata.isDirectory()) throw new Error("Git module metadata is not a directory");
  const context = { env: baseCommandEnv() };
  const head = await runCommand(["git", "rev-parse", "HEAD"],
    { cwd: packageRoot, context, outputLimitBytes: 256 });
  if (head.exitCode !== 0 || head.stdout.trim() !== expectedCommit) {
    throw new Error("Git module checkout does not match its resolved commit");
  }
  const tracked = await runCommand(["git", "ls-files", "--stage", "-z"],
    { cwd: packageRoot, context, outputLimitBytes: 16 * 1024 * 1024 });
  if (tracked.exitCode !== 0) throw new Error("Git module tree metadata is unavailable");
  for (const entry of tracked.stdout.split("\0")) {
    if (!entry) continue;
    const mode = entry.slice(0, 6);
    if (mode === "120000" || mode === "160000") {
      throw new Error("External Git module contains unsupported symlink or Gitlink");
    }
  }
}

function moduleDirectory(root: string, selected: string): string {
  if (selected === ".") return root;
  const path = resolve(root, safeRelative(selected));
  if (!inside(root, path)) throw new Error("Selected OpenTofu root leaves snapshot");
  return path;
}

function relativeModuleDirectory(root: string, directory: string): string {
  if (!inside(root, directory)) throw new Error("OpenTofu module source escapes its package");
  const rel = relative(root, directory).replaceAll(sep, "/");
  return rel || ".";
}

function sourceIsLocal(source: string): boolean {
  return source.startsWith("./") || source.startsWith("../");
}

interface PendingModule {
  readonly key: string;
  readonly physicalDir: string;
  readonly packageRoot: string;
  readonly finalDir: string;
  readonly ancestors: readonly string[];
}

function installedDir(stageRoot: string, selectedRoot: string, physicalDir: string): string {
  if (inside(stageRoot, physicalDir)) {
    return `.terraform/modules/${relative(stageRoot, physicalDir).replaceAll(sep, "/")}`
      .replace(/\/$/, "");
  }
  return relativeModuleDirectory(selectedRoot, physicalDir);
}

/** Materialize one root's full module graph using only individually checked sources. */
export async function materializeRemoteModules(options: RemoteModuleMaterializeOptions): Promise<{
  lockPath: string;
  remoteModuleDirectories: Readonly<Record<string, string>>;
} | null> {
  const snapshotRoot = resolve(options.snapshotRoot);
  const selectedRoot = moduleDirectory(snapshotRoot, options.selectedModuleDirectory ?? ".");
  const selectedInfo = await lstat(selectedRoot);
  if (!selectedInfo.isDirectory()) throw new Error("Selected OpenTofu root is not a directory");
  const initial = readOpenTofuModuleCalls(await moduleConfigFiles(selectedRoot, snapshotRoot));
  if (!initial.complete) throw new Error("Selected OpenTofu module graph is not static");
  if (initial.calls.length === 0) return null;
  const terraformDir = join(selectedRoot, ".terraform");
  const modulesRoot = join(terraformDir, "modules");
  try {
    await lstat(modulesRoot);
    throw new Error("Source contains an untrusted preinstalled OpenTofu module cache");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  await mkdir(terraformDir, { recursive: true });
  const stageRoot = join(terraformDir, `modules.stage-${crypto.randomUUID()}`);
  await mkdir(stageRoot, { recursive: true });
  const registryRequest = options.registryRequest ?? publicRegistryRequest;
  const modules: Array<{ key: string; source: string; dir: string;
    version?: string; resolvedCommit?: string; archiveSha256?: string }> = [{ key: "", source: "", dir: "." }];
  const remoteModuleDirectories: Record<string, string> = {};
  const queue: PendingModule[] = [{ key: "", physicalDir: selectedRoot,
    packageRoot: selectedRoot, finalDir: ".", ancestors: [selectedRoot] }];
  try {
    for (let index = 0; index < queue.length; index += 1) {
      options.signal?.throwIfAborted();
      if (queue.length > 256 || index > 256) throw new Error("OpenTofu module graph exceeds 256 calls");
      const parent = queue[index]!;
      const parsed = readOpenTofuModuleCalls(
        await moduleConfigFiles(parent.physicalDir, snapshotRoot),
      );
      if (!parsed.complete) throw new Error("OpenTofu child module graph is not static");
      for (const call of parsed.calls) {
        if (!MODULE_NAME.test(call.name)) throw new Error("OpenTofu module name is invalid");
        const key = parent.key ? `${parent.key}.${call.name}` : call.name;
        if (key.split(".").length > 32) throw new Error("OpenTofu module nesting exceeds limit");
        let physicalDir: string;
        let packageRoot: string;
        let resolvedCommit: string | undefined;
        let archiveSha256: string | undefined;
        if (sourceIsLocal(call.source)) {
          if (call.version !== undefined) throw new Error("Local module cannot set version");
          physicalDir = resolve(parent.physicalDir, call.source);
          packageRoot = parent.packageRoot;
          if (!inside(packageRoot, physicalDir)) {
            throw new Error("Local module leaves its sealed source package");
          }
        } else {
          const directGit = call.source.startsWith("git::") || call.source.startsWith("github.com/");
          const location: PackageLocation = directGit
            ? { kind: "git", git: parseGitSource(call.source, true) }
            : await registryPackageLocation(parseRegistrySource(call.source, call.version),
                call.version!, registryRequest, options.signal);
          if (directGit && call.version !== undefined) throw new Error("Git module cannot set Registry version");
          packageRoot = join(stageRoot, key);
          await mkdir(dirname(packageRoot), { recursive: true });
          if (location.kind === "git") {
            const git = location.git;
            const cloned = await options.cloneGit({ url: git.url, ref: git.ref,
              destination: packageRoot, ...(options.signal ? { signal: options.signal } : {}) });
            if (!COMMIT.test(cloned.resolvedCommit) ||
              (COMMIT.test(git.ref) && git.ref !== cloned.resolvedCommit)) {
              throw new Error("Git module checkout did not match its resolved commit");
            }
            resolvedCommit = cloned.resolvedCommit;
            await verifyGitCheckout(packageRoot, resolvedCommit);
            const gitMetadata = join(packageRoot, ".git");
            try { await lstat(gitMetadata); await rm(gitMetadata, { recursive: true, force: false }); }
            catch (error) {
              if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
            }
            await walkLockedFiles(packageRoot);
            physicalDir = git.subdir ? resolve(packageRoot, git.subdir) : packageRoot;
          } else {
            const archive = await (options.archiveRequest ?? publicArchiveRequest)(location.url, options.signal);
            archiveSha256 = digest(archive);
            await mkdir(packageRoot);
            const archiveRoot = await extractModuleZip(archive, packageRoot);
            physicalDir = resolve(packageRoot, archiveRoot,
              ...(location.subdir ? [location.subdir] : []));
          }
          await walkLockedFiles(packageRoot);
          if (!inside(packageRoot, physicalDir)) throw new Error("Module subdirectory escapes package");
        }
        const actual = await lstat(physicalDir);
        if (!actual.isDirectory() || !inside(packageRoot, await realpath(physicalDir))) {
          throw new Error("OpenTofu module directory is not a safe directory");
        }
        if (parent.ancestors.includes(physicalDir)) throw new Error("OpenTofu module graph contains a cycle");
        const dir = installedDir(stageRoot, selectedRoot, physicalDir);
        modules.push({ key, source: call.source, dir,
          ...(call.version ? { version: call.version } : {}),
          ...(resolvedCommit ? { resolvedCommit } : {}),
          ...(archiveSha256 ? { archiveSha256 } : {}) });
        if (!sourceIsLocal(call.source)) {
          remoteModuleDirectories[`${parent.finalDir}\0${call.name}`] = dir;
        }
        queue.push({ key, physicalDir, packageRoot, finalDir: dir,
          ancestors: [...parent.ancestors, physicalDir] });
      }
    }
    modules.sort((a, b) => a.key === "" ? -1 : b.key === "" ? 1 :
      a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    const nativeIndex = { Modules: modules.map(({ resolvedCommit: _commit, archiveSha256: _archive, ...entry }) => ({
      Key: entry.key, Source: entry.source, Dir: entry.dir,
      ...(entry.version ? { Version: entry.version } : {}),
    })) };
    await writeFile(join(stageRoot, "modules.json"), JSON.stringify(nativeIndex), { mode: 0o600 });
    const lock: RemoteModuleLock = {
      format: LOCK_FORMAT,
      modules,
      files: await walkLockedFiles(stageRoot),
      remoteModuleDirectories,
    };
    await writeFile(join(stageRoot, LOCK_NAME), JSON.stringify(lock), { mode: 0o600 });
    await rename(stageRoot, modulesRoot);
    return { lockPath: join(modulesRoot, LOCK_NAME), remoteModuleDirectories };
  } catch (error) {
    await rm(stageRoot, { recursive: true, force: true });
    throw error;
  }
}

/** Remove every OpenTofu data directory from a fresh checkout, before the Runner writes its own. */
export async function removeSourceDataDirectories(root: string, signal?: AbortSignal): Promise<void> {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    signal?.throwIfAborted();
    const path = join(root, entry.name);
    if (entry.name === ".terraform") await rm(path, { recursive: true, force: true });
    else if (entry.isDirectory() && entry.name !== ".git") await removeSourceDataDirectories(path, signal);
  }
}

/**
 * Leave only module state that the Runner sealed for exactly this source.
 * OpenTofu trusts whatever its data directory says about modules, providers and
 * the backend, so a stored source or a source build must not provide any of it.
 * Without the directory, OpenTofu loads the modules that the source itself
 * names, and a remote module without a seal stays unresolved and is refused.
 *
 * The same holds for a State file. A Run restores its own State after this, and
 * a first Plan would delete what the file of a source calls its resources.
 */
export async function retainSealedModules(selectedRoot: string): Promise<void> {
  await rm(join(selectedRoot, "terraform.tfstate"), { recursive: true, force: true });
  const dataDirectory = join(selectedRoot, ".terraform");
  const sealed = await verifyMaterializedRemoteModules(selectedRoot).catch(() => null);
  if (!sealed) return await rm(dataDirectory, { recursive: true, force: true });
  for (const name of await readdir(dataDirectory)) {
    if (name !== "modules") await rm(join(dataDirectory, name), { recursive: true, force: true });
  }
}

/**
 * The index decides which directory OpenTofu loads for a call, so it may only
 * repeat the configuration: a local call loads the directory it names, a remote
 * call loads its own installed package, and there is no other entry. `reviewed`
 * is the directory that the configuration graph reads for the same call. It can
 * be another installed copy of the package, which then needs the same bytes.
 */
async function assertIndexMatchesConfiguration(root: string, lock: RemoteModuleLock): Promise<void> {
  const mismatch = () => new Error("OpenTofu module index does not match the source configuration");
  const packages = ".terraform/modules/";
  const content = (key: string) => JSON.stringify(lock.files.flatMap((file) =>
    file.path.startsWith(`${key}/`) ? [[file.path.slice(key.length), file.sha256, file.mode]] : []));
  const sameModule = (dir: string, reviewed: string) => {
    if (dir === reviewed) return true;
    if (!dir.startsWith(packages) || !reviewed.startsWith(packages)) return false;
    const [key, ...path] = dir.slice(packages.length).split("/");
    const [otherKey, ...otherPath] = reviewed.slice(packages.length).split("/");
    return path.join("/") === otherPath.join("/") && content(key!) === content(otherKey!);
  };
  const entries = new Map(lock.modules.map((entry) => [entry.key, entry]));
  const queue = [{ key: "", dir: ".", reviewed: "." }];
  for (const parent of queue) {
    const { complete, calls } = readOpenTofuModuleCalls(await moduleConfigFiles(resolve(root, parent.dir), root));
    if (!complete) throw mismatch();
    for (const call of calls) {
      const key = parent.key ? `${parent.key}.${call.name}` : call.name;
      const entry = entries.get(key);
      if (!entry || entry.source !== call.source || entry.version !== call.version) throw mismatch();
      const local = (directory: string) => relativeModuleDirectory(root, resolve(root, directory, call.source));
      const reviewed = sourceIsLocal(call.source) ? local(parent.reviewed)
        : lock.remoteModuleDirectories[`${parent.reviewed}\0${call.name}`];
      const expected = sourceIsLocal(call.source) ? entry.dir === local(parent.dir)
        : `${entry.dir}/`.startsWith(`${packages}${key}/`);
      if (!expected || reviewed === undefined || !sameModule(entry.dir, reviewed)) throw mismatch();
      queue.push({ key, dir: entry.dir, reviewed });
    }
  }
  if (queue.length !== lock.modules.length) throw mismatch();
}

/** Verify every installed byte and the native module index before any OpenTofu command. */
export async function verifyMaterializedRemoteModules(
  snapshotRoot: string,
  selectedModuleDirectory = ".",
): Promise<{
  readonly remoteModuleDirectories: Readonly<Record<string, string>>;
  readonly lockDigest: string;
} | null> {
  const selectedRoot = await realpath(moduleDirectory(resolve(snapshotRoot), selectedModuleDirectory));
  const modulesRoot = join(selectedRoot, ".terraform", "modules");
  let info;
  try { info = await lstat(modulesRoot); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  if (!info.isDirectory() || await realpath(modulesRoot) !== modulesRoot) {
    throw new Error("OpenTofu module cache is not a directory");
  }
  const lockPath = join(modulesRoot, LOCK_NAME);
  let lockInfo;
  try { lockInfo = await lstat(lockPath); }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
  if (!lockInfo.isFile() || lockInfo.size > 4 * 1024 * 1024) {
    throw new Error("OpenTofu module lock is not a bounded regular file");
  }
  const lockBytes = await readFile(lockPath);
  let lock: RemoteModuleLock;
  try { lock = JSON.parse(lockBytes.toString("utf8")) as RemoteModuleLock; }
  catch { throw new Error("OpenTofu module lock is invalid"); }
  if (lock.format !== LOCK_FORMAT || !Array.isArray(lock.modules) ||
    !Array.isArray(lock.files) || !lock.remoteModuleDirectories ||
    typeof lock.remoteModuleDirectories !== "object") {
    throw new Error("OpenTofu module lock shape is invalid");
  }
  const paths = new Set<string>();
  for (const file of lock.files) {
    if (!file || typeof file.path !== "string" || safeRelative(file.path) !== file.path ||
      paths.has(file.path) || !/^[0-9a-f]{64}$/.test(file.sha256) ||
      !Number.isSafeInteger(file.size) || file.size < 0 ||
      !Number.isSafeInteger(file.mode) || file.mode < 0 || file.mode > 0o777) {
      throw new Error("OpenTofu module lock file entry is invalid");
    }
    paths.add(file.path);
  }
  const actualFiles = await walkLockedFiles(modulesRoot);
  if (JSON.stringify(actualFiles) !== JSON.stringify(lock.files)) {
    throw new Error("OpenTofu installed module bytes differ from sealed lock");
  }
  const moduleKeys = new Set<string>();
  for (const entry of lock.modules) {
    if (!entry || typeof entry.key !== "string" || typeof entry.source !== "string" ||
      typeof entry.dir !== "string" || moduleKeys.has(entry.key) ||
      (entry.resolvedCommit !== undefined &&
        (typeof entry.resolvedCommit !== "string" || !COMMIT.test(entry.resolvedCommit))) ||
      (entry.archiveSha256 !== undefined &&
        (typeof entry.archiveSha256 !== "string" || !/^[0-9a-f]{64}$/.test(entry.archiveSha256))) ||
      (entry.resolvedCommit !== undefined && entry.archiveSha256 !== undefined) ||
      (entry.key !== "" && !entry.key.split(".").every((part: string) => MODULE_NAME.test(part))) ||
      !(await isPhysicalModuleDirectory(selectedRoot, entry.dir))) {
      throw new Error("OpenTofu module lock graph entry is invalid");
    }
    moduleKeys.add(entry.key);
  }
  if (!moduleKeys.has("")) throw new Error("OpenTofu module lock lacks root");
  // OpenTofu reads JSON keys less strictly, so the index must be exactly the
  // text that the Runner writes for these entries.
  const native = await readFile(join(modulesRoot, "modules.json"), "utf8");
  const expectedNative = lock.modules.map(({ resolvedCommit: _commit, archiveSha256: _archive, ...entry }) => ({
    Key: entry.key, Source: entry.source, Dir: entry.dir,
    ...(entry.version ? { Version: entry.version } : {}),
  }));
  if (native !== JSON.stringify({ Modules: expectedNative })) {
    throw new Error("OpenTofu native module index differs from sealed lock");
  }
  for (const [call, dir] of Object.entries(lock.remoteModuleDirectories)) {
    if (!call.includes("\0") || typeof dir !== "string" ||
      !dir.startsWith(".terraform/modules/") ||
      !lock.modules.some((entry) => entry.dir === dir)) {
      throw new Error("OpenTofu remote module mapping is invalid");
    }
  }
  await assertIndexMatchesConfiguration(selectedRoot, lock);
  return { remoteModuleDirectories: Object.freeze({ ...lock.remoteModuleDirectories }),
    lockDigest: digest(lockBytes) };
}

/** One canonical directory inside the root, with no `..` and no symbolic link on the way. */
async function isPhysicalModuleDirectory(root: string, dir: string): Promise<boolean> {
  const path = resolve(root, dir);
  if (!inside(root, path) || relativeModuleDirectory(root, path) !== dir) return false;
  try { return await realpath(path) === path && (await lstat(path)).isDirectory(); }
  catch { return false; }
}

/**
 * Project a sealed selected module's cache into a generated-root wrapper, whose
 * files already exist and call the copied module at `./module`.
 */
export async function projectMaterializedRemoteModules(
  sourceModuleRoot: string,
  generatedRootDir: string,
): Promise<boolean> {
  const verified = await verifyMaterializedRemoteModules(sourceModuleRoot);
  if (!verified) return false;
  const childDir = "module";
  const wrapper = readOpenTofuModuleCalls(await moduleConfigFiles(generatedRootDir, generatedRootDir));
  const childKey = wrapper.calls[0]?.name;
  if (!wrapper.complete || wrapper.calls.length !== 1 || !childKey ||
    wrapper.calls[0]!.source !== `./${childDir}`) {
    throw new Error("Generated root does not call exactly the selected module");
  }
  const sourceModulesRoot = join(sourceModuleRoot, ".terraform", "modules");
  const sourceLock = JSON.parse(await readFile(join(sourceModulesRoot, LOCK_NAME), "utf8")) as RemoteModuleLock;
  const destination = join(generatedRootDir, ".terraform", "modules");
  try {
    await lstat(destination);
    throw new Error("Generated root already has a module cache");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  await mkdir(dirname(destination), { recursive: true });
  const stage = `${destination}.stage-${crypto.randomUUID()}`;
  await mkdir(stage, { recursive: true });
  const projectDir = (dir: string): string => {
    if (dir === ".") return childDir;
    if (dir.startsWith(".terraform/modules/")) {
      return `.terraform/modules/${childKey}.${dir.slice(".terraform/modules/".length)}`;
    }
    return `${childDir}/${safeRelative(dir)}`;
  };
  try {
    for (const file of sourceLock.files) {
      if (file.path === "modules.json") continue;
      const slash = file.path.indexOf("/");
      if (slash < 1) throw new Error("Sealed module package file has no package key");
      const projected = `${childKey}.${file.path.slice(0, slash)}${file.path.slice(slash)}`;
      const target = join(stage, safeRelative(projected));
      await mkdir(dirname(target), { recursive: true });
      await copyFile(join(sourceModulesRoot, file.path), target);
      await chmod(target, file.mode);
    }
    const modules: RemoteModuleLock["modules"] = [
      { key: "", source: "", dir: "." },
      { key: childKey, source: `./${childDir}`, dir: childDir },
      ...sourceLock.modules.filter((entry) => entry.key !== "").map((entry) => ({
        ...entry, key: `${childKey}.${entry.key}`, dir: projectDir(entry.dir),
      })),
    ];
    const sortedModules = [...modules].sort((a, b) => a.key === "" ? -1 : b.key === "" ? 1 :
      a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    const remoteModuleDirectories: Record<string, string> = {};
    for (const [call, dir] of Object.entries(sourceLock.remoteModuleDirectories)) {
      const separator = call.indexOf("\0");
      if (separator < 0) throw new Error("Sealed module map is invalid");
      remoteModuleDirectories[`${projectDir(call.slice(0, separator))}\0${call.slice(separator + 1)}`] =
        projectDir(dir);
    }
    const nativeIndex = { Modules: sortedModules.map(({ resolvedCommit: _commit, archiveSha256: _archive, ...entry }) => ({
      Key: entry.key, Source: entry.source, Dir: entry.dir,
      ...(entry.version ? { Version: entry.version } : {}),
    })) };
    await writeFile(join(stage, "modules.json"), JSON.stringify(nativeIndex), { mode: 0o600 });
    const lock: RemoteModuleLock = {
      format: LOCK_FORMAT,
      modules: sortedModules,
      files: await walkLockedFiles(stage),
      remoteModuleDirectories,
    };
    await writeFile(join(stage, LOCK_NAME), JSON.stringify(lock), { mode: 0o600 });
    await rename(stage, destination);
    await verifyMaterializedRemoteModules(generatedRootDir);
    return true;
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}
