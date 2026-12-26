/** Resolve Gitlink objects from their parent commit, never from a moving branch. */
import { lstat, readdir, realpath } from "node:fs/promises";
import { posix, relative, resolve, sep } from "node:path";
import type { SourceGitContext } from "./types.ts";
import { runCommand } from "./exec.ts";
import { SOURCE_ARCHIVE_METADATA_MAX_BYTES } from "./constants.ts";

const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const MAX_GITLINKS = 64;
const MAX_DEPTH = 8;

type Gitlink = Readonly<{ path: string; commit: string }>;

function safeGitPath(path: string): boolean {
  return path.length > 0 && path.length <= 4096 && !path.startsWith("/") &&
    !path.includes("\\") && !/[\0\r\n]/u.test(path) &&
    path.split("/").every(segment => segment && segment !== "." && segment !== ".." && segment !== ".git");
}

export function resolvePinnedSubmoduleUrl(parent: string, child: string): string {
  if (!child.startsWith("./") && !child.startsWith("../")) return child;
  const scp = /^([^@/\s]+@[^:/\s]+):(.+)$/u.exec(parent);
  if (scp && !parent.includes("://")) {
    const path = posix.normalize(posix.join(scp[2]!, child));
    if (path === ".." || path.startsWith("../") || path.startsWith("/")) {
      throw new Error("source snapshot submodule URL invalid");
    }
    return `${scp[1]}:${path}`;
  }
  const url = new URL(parent);
  if (url.protocol !== "https:" && url.protocol !== "ssh:") {
    throw new Error("source snapshot submodule URL invalid");
  }
  return new URL(child, parent.endsWith("/") ? parent : `${parent}/`).href;
}

async function gitlinksInCommit(root: string, git: SourceGitContext): Promise<Gitlink[]> {
  const result = await runCommand(["git", "ls-tree", "-r", "-z", "--full-tree", "HEAD"], {
    cwd: root, context: git.context, outputLimitBytes: SOURCE_ARCHIVE_METADATA_MAX_BYTES,
  });
  if (result.exitCode !== 0) throw new Error("source snapshot tree metadata scan failed");
  const links: Gitlink[] = [];
  for (const row of result.stdout.split("\0")) {
    if (!row) continue;
    const match = /^(\d{6}) (blob|commit) ([0-9a-f]{40}|[0-9a-f]{64})\t([\s\S]+)$/u.exec(row);
    if (!match || !safeGitPath(match[4]!)) throw new Error("source snapshot tree metadata scan failed");
    const [, mode, kind, commit, path] = match;
    if (mode === "160000" && kind === "commit") {
      if (!COMMIT.test(commit!) || links.length >= MAX_GITLINKS) throw new Error("source snapshot gitlink limit exceeded");
      links.push({ path: path!, commit: commit! });
    } else if (!(["100644", "100755", "120000"].includes(mode!) && kind === "blob")) {
      throw new Error("source snapshot Git tree mode invalid");
    }
  }
  return links;
}

async function gitmoduleUrls(root: string, git: SourceGitContext): Promise<Map<string, string>> {
  const result = await runCommand([
    "git", "config", "--no-includes", "-z", "--blob", "HEAD:.gitmodules", "--get-regexp",
    "^submodule\\..*\\.(path|url)$",
  ], { cwd: root, context: git.context, outputLimitBytes: SOURCE_ARCHIVE_METADATA_MAX_BYTES });
  if (result.exitCode !== 0) throw new Error("source snapshot gitmodule manifest invalid");
  const grouped = new Map<string, { path?: string; url?: string }>();
  for (const row of result.stdout.split("\0")) {
    if (!row) continue;
    const index = row.indexOf("\n");
    const match = /^submodule\.(.+)\.(path|url)$/u.exec(row.slice(0, index));
    if (index < 1 || !match || !match[1] || !row.slice(index + 1)) {
      throw new Error("source snapshot gitmodule manifest invalid");
    }
    const entry = grouped.get(match[1]) ?? {};
    if (entry[match[2] as "path" | "url"] !== undefined) {
      throw new Error("source snapshot gitmodule manifest invalid");
    }
    entry[match[2] as "path" | "url"] = row.slice(index + 1);
    grouped.set(match[1], entry);
  }
  const urls = new Map<string, string>();
  for (const entry of grouped.values()) {
    if (!entry.path || !safeGitPath(entry.path) || !entry.url || urls.has(entry.path)) {
      throw new Error("source snapshot gitmodule manifest invalid");
    }
    urls.set(entry.path, entry.url);
  }
  return urls;
}

/** The clone callback must validate URL policy, credential scope and exact child HEAD. */
export async function expandPinnedSubmodules(input: {
  readonly repositoryRoot: string;
  readonly scopePath: string;
  readonly sourceUrl: string;
  readonly sourceCommit: string;
  readonly git: SourceGitContext;
  readonly clone: (url: string, commit: string, destination: string) => Promise<SourceGitContext>;
}): Promise<boolean> {
  let total = 0;
  let expanded = false;
  const expand = async (root: string, scope: string, url: string, commit: string,
    git: SourceGitContext, ancestors: ReadonlySet<string>, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH) throw new Error("source snapshot submodule depth exceeded");
    if (!COMMIT.test(commit)) throw new Error("source snapshot gitlink commit invalid");
    const head = await runCommand(["git", "rev-parse", "HEAD"], {
      cwd: root, context: git.context, outputLimitBytes: 256,
    });
    if (head.exitCode !== 0 || head.stdout.trim() !== commit) {
      throw new Error("source snapshot gitlink commit mismatch");
    }
    const identity = `${url}\0${commit}`;
    if (ancestors.has(identity)) throw new Error("source snapshot submodule cycle");
    const nextAncestors = new Set(ancestors);
    nextAncestors.add(identity);
    const links = (await gitlinksInCommit(root, git)).filter(link =>
      scope === "." || link.path === scope || link.path.startsWith(`${scope}/`) || scope.startsWith(`${link.path}/`));
    if (links.length === 0) return;
    const urls = await gitmoduleUrls(root, git);
    for (const link of links) {
      if (++total > MAX_GITLINKS) throw new Error("source snapshot gitlink limit exceeded");
      const declared = urls.get(link.path);
      if (!declared) throw new Error("source snapshot gitlink has no exact URL");
      const childUrl = resolvePinnedSubmoduleUrl(url, declared);
      const destination = resolve(root, link.path);
      const rel = relative(root, destination);
      const destinationInfo = await lstat(destination);
      const parentReal = await realpath(resolve(destination, ".."));
      if (rel === ".." || rel.startsWith(`..${sep}`) || !rel ||
        !destinationInfo.isDirectory() || destinationInfo.isSymbolicLink() ||
        (await readdir(destination)).length !== 0 ||
        !(parentReal === root || parentReal.startsWith(`${root}${sep}`))) {
        throw new Error("source snapshot gitlink path invalid");
      }
      const childGit = await input.clone(childUrl, link.commit, destination);
      expanded = true;
      await expand(destination, ".", childUrl, link.commit, childGit, nextAncestors, depth + 1);
    }
  };
  await expand(input.repositoryRoot, input.scopePath, input.sourceUrl, input.sourceCommit,
    input.git, new Set(), 0);
  return expanded;
}
