/** Canonical, symlink-free SourceSnapshot tree built only from a fresh Git checkout. */
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const MAX_DEPTH = 64;
const CHUNK = 64 * 1024;

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function safePath(root: string, path: string): void {
  if (!within(root, path) || relative(root, path).split(sep).includes(".git")) {
    throw new Error("source snapshot symlink escapes repository");
  }
}

/** Resolves in-repository links into real files/dirs; no symlink reaches tar or replay. */
export async function materializeSourceSnapshotTree(input: {
  readonly repositoryRoot: string;
  readonly scopePath: string;
  readonly destination: string;
  readonly maxBytes: number;
  readonly maxEntries: number;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const root = await realpath(input.repositoryRoot);
  if (root !== resolve(input.repositoryRoot) || !within(root, resolve(root, input.scopePath)) ||
    within(root, resolve(input.destination)) || !Number.isSafeInteger(input.maxBytes) || input.maxBytes < 1 ||
    !Number.isSafeInteger(input.maxEntries) || input.maxEntries < 1) {
    throw new Error("source snapshot materialization input invalid");
  }
  let entries = 0;
  let bytes = 0;
  const count = () => {
    if (++entries > input.maxEntries) throw new Error("source archive entry limit exceeded");
  };
  const visit = async (source: string, target: string, ancestry: ReadonlySet<string>, depth: number): Promise<void> => {
    input.signal?.throwIfAborted();
    if (depth > MAX_DEPTH) throw new Error("source snapshot link depth exceeded");
    safePath(root, source);
    const info = await lstat(source);
    if (info.isSymbolicLink()) {
      const link = await readlink(source);
      if (isAbsolute(link) || link.includes("\0") || link.includes("\\")) {
        throw new Error("source snapshot symlink escapes repository");
      }
      const next = resolve(dirname(source), link);
      safePath(root, next);
      const canonical = await realpath(next).catch(() => {
        throw new Error("source snapshot symlink target missing or cyclic");
      });
      safePath(root, canonical);
      return visit(canonical, target, ancestry, depth + 1);
    }
    if (info.isDirectory()) {
      const canonical = await realpath(source);
      safePath(root, canonical);
      if (ancestry.has(canonical)) throw new Error("source snapshot symlink cycle");
      count();
      await mkdir(target, { mode: 0o755 });
      const children = (await readdir(source)).filter(name => name !== ".git").sort();
      const next = new Set(ancestry);
      next.add(canonical);
      for (const name of children) {
        if (name === "." || name === ".." || name.includes("/") || name.includes("\0")) {
          throw new Error("source snapshot entry path invalid");
        }
        await visit(join(source, name), join(target, name), next, depth + 1);
      }
      const after = await lstat(source);
      if (!after.isDirectory() || after.dev !== info.dev || after.ino !== info.ino) {
        throw new Error("source snapshot source tree changed");
      }
      return;
    }
    if (!info.isFile() || info.nlink !== 1) throw new Error("source snapshot special file invalid");
    count();
    if (info.size > input.maxBytes - bytes) throw new Error("source snapshot exceeds decompressed byte limit");
    bytes += info.size;
    const sourceFile = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
    const mode = info.mode & 0o111 ? 0o755 : 0o644;
    try {
      const opened = await sourceFile.stat();
      if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size) {
        throw new Error("source snapshot source tree changed");
      }
      const destFile = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
      try {
        const buffer = new Uint8Array(CHUNK);
        let offset = 0;
        while (offset < info.size) {
          input.signal?.throwIfAborted();
          const read = await sourceFile.read(buffer, 0, Math.min(CHUNK, info.size - offset), offset);
          if (!read.bytesRead) throw new Error("source snapshot source tree changed");
          let written = 0;
          while (written < read.bytesRead) {
            const write = await destFile.write(buffer, written, read.bytesRead - written);
            if (!write.bytesWritten) throw new Error("source snapshot write failed");
            written += write.bytesWritten;
          }
          offset += read.bytesRead;
        }
      } finally {
        await destFile.close();
      }
      await chmod(target, mode);
      const after = await sourceFile.stat();
      if (after.size !== info.size || after.mtimeMs !== info.mtimeMs || after.ctimeMs !== info.ctimeMs) {
        throw new Error("source snapshot source tree changed");
      }
    } finally {
      await sourceFile.close();
    }
  };
  await visit(resolve(root, input.scopePath), resolve(input.destination), new Set(), 0);
}
