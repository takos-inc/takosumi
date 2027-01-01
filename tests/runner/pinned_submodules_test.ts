import { expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expandPinnedSubmodules, resolvePinnedSubmoduleUrl } from "../../runner/lib/pinned_submodules.ts";
import { materializeSourceSnapshotTree } from "../../runner/lib/snapshot_materialize.ts";
import { createDeterministicArchive, sameSourceCredentialOrigin } from "../../runner/lib/source_sync.ts";

function git(cwd: string, args: string[], home: string): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd, env: { PATH: "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" },
    stdout: "pipe", stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr));
  return new TextDecoder().decode(result.stdout).trim();
}

test("a real nested Gitlink and repository symlinks replay as regular files", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "takosumi-gitlink-"));
  const home = join(scratch, "home");
  const leaf = join(scratch, "leaf.git"), child = join(scratch, "child.git"), parent = join(scratch, "root.git");
  const checkout = join(scratch, "checkout"), snapshot = join(scratch, "snapshot"), replay = join(scratch, "replay");
  const env = { PATH: "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };
  try {
    await mkdir(home);
    for (const repo of [leaf, child, parent]) {
      await mkdir(repo);
      git(repo, ["init", "--template=", "-q"], home);
    }
    await writeFile(join(leaf, "providers.tf"), 'terraform {\n  required_providers {\n    null = { source = "hashicorp/null" }\n  }\n}\n');
    git(leaf, ["add", "."], home);
    git(leaf, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "leaf"], home);
    const leafCommit = git(leaf, ["rev-parse", "HEAD"], home);
    await mkdir(join(child, "nested", "leaf"), { recursive: true });
    await writeFile(join(child, ".gitmodules"), '[submodule "leaf"]\n path = nested/leaf\n url = ../leaf.git\n');
    await writeFile(join(child, "main.tf"), 'module "leaf" { source = "./nested/leaf" }\n');
    git(child, ["add", ".gitmodules", "main.tf"], home);
    git(child, ["update-index", "--add", "--cacheinfo", "160000", leafCommit, "nested/leaf"], home);
    git(child, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "child"], home);
    const childCommit = git(child, ["rev-parse", "HEAD"], home);
    await mkdir(join(parent, "modules", "child"), { recursive: true });
    await writeFile(join(parent, ".gitmodules"), '[submodule "child"]\n path = modules/child\n url = ../child.git\n');
    await writeFile(join(parent, "main.tf"), 'module "child" { source = "./modules/child" }\n');
    await symlink("main.tf", join(parent, "alias.tf"));
    await symlink("modules/child", join(parent, "alias-child"));
    git(parent, ["add", ".gitmodules", "main.tf", "alias.tf", "alias-child"], home);
    git(parent, ["update-index", "--add", "--cacheinfo", "160000", childCommit, "modules/child"], home);
    git(parent, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "parent"], home);
    const parentCommit = git(parent, ["rev-parse", "HEAD"], home);
    await writeFile(join(leaf, "providers.tf"), 'terraform {\n  required_providers {\n    tls = { source = "hashicorp/tls" }\n  }\n}\n');
    git(leaf, ["add", "."], home);
    git(leaf, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "later"], home);
    await mkdir(checkout);
    git(checkout, ["init", "--template=", "-q"], home);
    git(checkout, ["fetch", parent, parentCommit], home);
    git(checkout, ["checkout", "-q", "--detach", parentCommit], home);
    const context = { context: { env } };
    const visited: string[] = [];
    expect(await expandPinnedSubmodules({
      repositoryRoot: checkout, scopePath: ".", sourceUrl: "https://code.example.test/org/root.git",
      sourceCommit: parentCommit, git: context,
      clone: async (url, commit, destination) => {
        visited.push(`${url}@${commit}`);
        const repo = { "child.git": child, "leaf.git": leaf }[basename(new URL(url).pathname) as "child.git" | "leaf.git"];
        if (!repo) throw new Error("unexpected fixture origin");
        git(destination, ["init", "--template=", "-q"], home);
        git(destination, ["fetch", repo, commit], home);
        git(destination, ["checkout", "-q", "--detach", commit], home);
        return context;
      },
    })).toBe(true);
    expect(visited).toEqual([
      `https://code.example.test/org/child.git@${childCommit}`,
      `https://code.example.test/org/leaf.git@${leafCommit}`,
    ]);
    await materializeSourceSnapshotTree({ repositoryRoot: checkout, scopePath: ".", destination: snapshot,
      maxBytes: 1024 * 1024, maxEntries: 100 });
    for (const path of ["alias.tf", "alias-child/nested/leaf/providers.tf", "modules/child/nested/leaf/providers.tf"]) {
      expect((await lstat(join(snapshot, path))).isFile()).toBe(true);
    }
    const archive = join(scratch, "source.tar.zst");
    await createDeterministicArchive(snapshot, archive, context, 1024 * 1024, 1024 * 1024);
    await mkdir(replay);
    const unpack = Bun.spawnSync(["tar", "-x", "--zstd", "-f", archive, "-C", replay], {
      cwd: scratch, env, stdout: "pipe", stderr: "pipe",
    });
    expect(unpack.exitCode, new TextDecoder().decode(unpack.stderr)).toBe(0);
    expect(await readFile(join(replay, "modules/child/nested/leaf/providers.tf"), "utf8"))
      .toBe('terraform {\n  required_providers {\n    null = { source = "hashicorp/null" }\n  }\n}\n');
    expect((await lstat(join(replay, "alias-child"))).isDirectory()).toBe(true);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("submodule origin comparison is exact", () => {
  expect(resolvePinnedSubmoduleUrl("https://code.example.test/org/root.git", "../child.git"))
    .toBe("https://code.example.test/org/child.git");
  expect(resolvePinnedSubmoduleUrl("git@code.example.test:org/root.git", "../child.git"))
    .toBe("git@code.example.test:org/child.git");
  expect(sameSourceCredentialOrigin("https://code.example.test/org/root.git", "https://code.example.test/org/child.git")).toBe(true);
  expect(sameSourceCredentialOrigin("https://code.example.test/org/root.git", "https://other.example.test/org/child.git")).toBe(false);
  expect(sameSourceCredentialOrigin("https://code.example.test/org/root.git", "ssh://git@code.example.test/org/child.git")).toBe(false);
});

test("snapshot materialization rejects escaping and cyclic symlinks and special files", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "takosumi-link-safety-"));
  try {
    const root = join(scratch, "root");
    await mkdir(root);
    await writeFile(join(scratch, "outside"), "private");
    await symlink("../../outside", join(root, "escape"));
    await expect(materializeSourceSnapshotTree({ repositoryRoot: root, scopePath: ".",
      destination: join(scratch, "escape-out"), maxBytes: 1024, maxEntries: 10 }))
      .rejects.toThrow("escapes repository");
    await rm(join(root, "escape"));
    await symlink(".", join(root, "cycle"));
    await expect(materializeSourceSnapshotTree({ repositoryRoot: root, scopePath: ".",
      destination: join(scratch, "cycle-out"), maxBytes: 1024, maxEntries: 10 }))
      .rejects.toThrow("cycle");
    await rm(join(root, "cycle"));
    const fifo = Bun.spawnSync(["mkfifo", join(root, "pipe")], { stdout: "pipe", stderr: "pipe" });
    expect(fifo.exitCode).toBe(0);
    await expect(materializeSourceSnapshotTree({ repositoryRoot: root, scopePath: ".",
      destination: join(scratch, "fifo-out"), maxBytes: 1024, maxEntries: 10 }))
      .rejects.toThrow("special file");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
