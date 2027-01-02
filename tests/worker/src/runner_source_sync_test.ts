import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test } from "bun:test";
import {
  assertSafeArchiveObjectKey,
  assertSourceUrlPolicy,
  isSourceSyncRequest,
  parseLsRemoteCommit,
  parseSourceCredentials,
  parseSourceSyncSource,
} from "../../../runner/entrypoint.ts";
import type { JsonRecord } from "../../../runner/lib/types.ts";
import {
  parseLsRemoteRef,
  resolveSourceCommit,
  resolveSourceRef,
  assertTrackedSourceSnapshotArchiveable,
  createDeterministicArchive,
  readRepositoryInstallMetadata,
  readRepositoryManifest,
  readRepositoryModules,
  shellQuote,
  shallowCloneAtCommit,
  SOURCE_REF_NOT_FOUND_CODE,
  SourceRefNotFoundError,
} from "../../../runner/lib/source_sync.ts";

const decoder = new TextDecoder();

function commandEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
}

function git(cwd: string, args: readonly string[]): string {
  // These repositories supply only the refs and files created below.
  // Avoid copying hooks or other templates from the machine running the tests.
  const command = args[0] === "init" ? ["init", "--template=", ...args.slice(1)] : args;
  const proc = Bun.spawnSync(["git", ...command], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: commandEnv(),
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${decoder.decode(proc.stderr)}`,
    );
  }
  return decoder.decode(proc.stdout).trim();
}

// ---------------------------------------------------------------------------
// URL policy (spec 7.1) — defense-in-depth re-check inside the runner.
// ---------------------------------------------------------------------------

test("assertSourceUrlPolicy allows https, ssh, and git@host:path", () => {
  expect(() =>
    assertSourceUrlPolicy("https://github.com/octocat/Hello-World.git"),
  ).not.toThrow();
  expect(() =>
    assertSourceUrlPolicy("https://example.com/team/repo"),
  ).not.toThrow();
  expect(() =>
    assertSourceUrlPolicy("ssh://git@github.com/octocat/Hello-World.git"),
  ).not.toThrow();
  expect(() =>
    assertSourceUrlPolicy("git@github.com:octocat/Hello-World.git"),
  ).not.toThrow();
});

test("assertSourceUrlPolicy forbids file://, git://, ext::, and paths", () => {
  expect(() => assertSourceUrlPolicy("file:///etc/passwd")).toThrow();
  expect(() => assertSourceUrlPolicy("git://github.com/x/y.git")).toThrow();
  expect(() => assertSourceUrlPolicy("ext::sh -c whoami")).toThrow();
  expect(() => assertSourceUrlPolicy("/absolute/path")).toThrow();
  expect(() => assertSourceUrlPolicy("./relative/path")).toThrow();
  expect(() => assertSourceUrlPolicy("../escape")).toThrow();
});

test("assertSourceUrlPolicy forbids embedded credentials", () => {
  expect(() =>
    assertSourceUrlPolicy("https://user:pass@github.com/x/y.git"),
  ).toThrow();
  expect(() =>
    assertSourceUrlPolicy("https://token@github.com/x/y.git"),
  ).toThrow();
  // scp-like with a password-style user (user:pass@host:path) is rejected.
  expect(() =>
    assertSourceUrlPolicy("git:secret@github.com:x/y.git"),
  ).toThrow();
});

test("assertSourceUrlPolicy rejects control characters", () => {
  expect(() => assertSourceUrlPolicy("https://github.com/x/y\n.git")).toThrow();
});

test("assertSourceUrlPolicy rejects private and metadata hosts", () => {
  for (const raw of [
    "https://127.0.0.1/acme/repo.git",
    "https://10.0.0.5/acme/repo.git",
    "https://192.168.1.10/acme/repo.git",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/acme/repo.git",
    "https://[fc00::1]/acme/repo.git",
    "https://[fe80::1]/acme/repo.git",
    "https://[::ffff:169.254.169.254]/acme/repo.git",
    "https://localhost/acme/repo.git",
    "https://git.localhost/acme/repo.git",
    "ssh://git@127.0.0.1/acme/repo.git",
    "git@127.0.0.1:acme/repo.git",
  ]) {
    expect(() => assertSourceUrlPolicy(raw)).toThrow(
      "source url host is blocked",
    );
  }
});

// ---------------------------------------------------------------------------
// parseSourceSyncSource — ref + path validation.
// ---------------------------------------------------------------------------

test("parseSourceSyncSource normalizes the subtree path and defaults to '.'", () => {
  expect(
    parseSourceSyncSource({
      action: "source_sync",
      source: { url: "https://github.com/x/y.git", ref: "main" },
    }),
  ).toEqual({ url: "https://github.com/x/y.git", ref: "main", path: "." });

  expect(
    parseSourceSyncSource({
      source: {
        url: "https://github.com/x/y.git",
        ref: "v1.2.3",
        path: "./infra/",
      },
    }),
  ).toEqual({
    url: "https://github.com/x/y.git",
    ref: "v1.2.3",
    path: "infra",
  });
});

test("parseSourceSyncSource rejects traversal paths and dangerous refs", () => {
  expect(() =>
    parseSourceSyncSource({
      source: {
        url: "https://github.com/x/y.git",
        ref: "main",
        path: "../escape",
      },
    }),
  ).toThrow();
  expect(() =>
    parseSourceSyncSource({
      source: { url: "https://github.com/x/y.git", ref: "main", path: "/abs" },
    }),
  ).toThrow();
  expect(() =>
    parseSourceSyncSource({
      source: { url: "https://github.com/x/y.git", ref: "-flag-injection" },
    }),
  ).toThrow();
  expect(() =>
    parseSourceSyncSource({
      source: { url: "git://github.com/x/y.git", ref: "main" },
    }),
  ).toThrow();
});

test("isSourceSyncRequest only matches the source_sync action", () => {
  expect(isSourceSyncRequest({ action: "source_sync" })).toBe(true);
  expect(isSourceSyncRequest({ action: "plan" })).toBe(false);
  expect(isSourceSyncRequest({})).toBe(false);
  expect(isSourceSyncRequest(null)).toBe(false);
});

// ---------------------------------------------------------------------------
// parseLsRemoteCommit — ref resolution across branch/tag/peeled/sha forms.
// ---------------------------------------------------------------------------

test("parseLsRemoteCommit resolves an exact branch ref", () => {
  const out = parseLsRemoteCommit(
    "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d\trefs/heads/master\n",
    "master",
  );
  expect(out).toBe("7fd1a60b01f91b314f59955a4e4d4e80d8edf11d");
});

test("parseLsRemoteRef records the full name of the ref that was chosen", () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  // git ls-remote matches name suffixes: these bare names reach PR refs.
  expect(parseLsRemoteRef(`${a}\trefs/pull/1/head\n`, "1/head")).toEqual({ commit: a, resolvedRef: "refs/pull/1/head" });
  expect(parseLsRemoteRef(`${a}\trefs/pull/2/merge\n`, "2/merge")).toEqual({ commit: a, resolvedRef: "refs/pull/2/merge" });
  expect(parseLsRemoteRef(`${a}\trefs/heads/feature/head\n`, "head")).toEqual({ commit: a, resolvedRef: "refs/heads/feature/head" });
  expect(parseLsRemoteRef(`${a}\trefs/heads/main\n${b}\trefs/heads/x/main\n`, "main")).toEqual({ commit: a, resolvedRef: "refs/heads/main" });
  // Peeled annotated tag: the commit, named by the tag without ^{}.
  expect(parseLsRemoteRef(`${a}\trefs/tags/v1\n${b}\trefs/tags/v1^{}\n`, "v1")).toEqual({ commit: b, resolvedRef: "refs/tags/v1" });
  // A fully qualified annotated tag peels too (the tag object row comes first).
  expect(parseLsRemoteRef(`${a}\trefs/tags/v1\n${b}\trefs/tags/v1^{}\n`, "refs/tags/v1")).toEqual({ commit: b, resolvedRef: "refs/tags/v1" });
  // A lightweight tag has no peeled row; the tag row is the commit.
  expect(parseLsRemoteRef(`${a}\trefs/tags/v2\n`, "refs/tags/v2")).toEqual({ commit: a, resolvedRef: "refs/tags/v2" });
  // HEAD with --symref resolves to its branch; without it, there is no name.
  expect(parseLsRemoteRef(`ref: refs/heads/main\tHEAD\n${a}\tHEAD\n`, "HEAD")).toEqual({ commit: a, resolvedRef: "refs/heads/main" });
  expect(parseLsRemoteRef(`${a}\tHEAD\n`, "HEAD")).toEqual({ commit: a });
  expect(parseLsRemoteRef(`${a}\trefs/heads/main\n`, "refs/heads/main")).toEqual({ commit: a, resolvedRef: "refs/heads/main" });
  expect(parseLsRemoteRef("", "main")).toBeUndefined();
});

test("parseLsRemoteRef never lets a suffix-matched branch shadow a fully qualified ref", () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  const c = "c".repeat(40);
  // `git ls-remote -- url refs/tags/v2 'refs/tags/v2^{}'` also lists a branch
  // literally named `refs/tags/v2`, and lists it first.
  const annotated = `${c}\trefs/heads/refs/tags/v2\n${a}\trefs/tags/v2\n${b}\trefs/tags/v2^{}\n`;
  expect(parseLsRemoteRef(annotated, "refs/tags/v2")).toEqual({ commit: b, resolvedRef: "refs/tags/v2" });
  const lightweight = `${c}\trefs/heads/refs/tags/v2\n${a}\trefs/tags/v2\n`;
  expect(parseLsRemoteRef(lightweight, "refs/tags/v2")).toEqual({ commit: a, resolvedRef: "refs/tags/v2" });
  // The branch is still reachable by its own full name.
  expect(parseLsRemoteRef(`${c}\trefs/heads/refs/tags/v2\n`, "refs/heads/refs/tags/v2")).toEqual({ commit: c, resolvedRef: "refs/heads/refs/tags/v2" });
  // A bare name keeps branch-before-tag (documented difference from git).
  expect(parseLsRemoteRef(`${c}\trefs/heads/v2\n${a}\trefs/tags/v2\n${b}\trefs/tags/v2^{}\n`, "v2")).toEqual({ commit: c, resolvedRef: "refs/heads/v2" });
});

test("parseLsRemoteCommit prefers the peeled annotated tag object", () => {
  const stdout = [
    "1111111111111111111111111111111111111111\trefs/tags/v1.0.0",
    "2222222222222222222222222222222222222222\trefs/tags/v1.0.0^{}",
  ].join("\n");
  expect(parseLsRemoteCommit(stdout, "v1.0.0")).toBe(
    "2222222222222222222222222222222222222222",
  );
});

test("parseLsRemoteCommit falls back to a single-line result", () => {
  expect(
    parseLsRemoteCommit(
      "abcdef0123456789abcdef0123456789abcdef01\tHEAD\n",
      "HEAD",
    ),
  ).toBe("abcdef0123456789abcdef0123456789abcdef01");
});

test("parseLsRemoteCommit returns undefined when no commit matches", () => {
  expect(parseLsRemoteCommit("", "main")).toBeUndefined();
  expect(
    parseLsRemoteCommit("not-a-sha\trefs/heads/main\n", "main"),
  ).toBeUndefined();
});

test("resolveSourceCommit initializes a cold runner root before remote lookup", async () => {
  const root = await mkdtemp(join(tmpdir(), "takosumi-source-sync-cold-"));
  try {
    git(root, ["init", "-b", "main", "repo"]);
    const repo = join(root, "repo");
    git(repo, [
      "-c", "user.email=test@example.com",
      "-c", "user.name=Takosumi Test",
      "commit", "--allow-empty", "-m", "initial",
    ]);
    const expectedCommit = git(repo, ["rev-parse", "HEAD"]);
    const runRoot = join(root, "previously-absent", "runs");
    const moduleUrl = new URL("../../../runner/lib/source_sync.ts", import.meta.url).href;
    const source = { url: repo, ref: "HEAD", path: "." };
    const script = `
      import { resolveSourceCommit } from ${JSON.stringify(moduleUrl)};
      const commit = await resolveSourceCommit(${JSON.stringify(source)}, {
        context: { env: process.env },
      });
      console.log(commit);
    `;
    const child = Bun.spawn([process.execPath, "--eval", script], {
      cwd: root,
      env: {
        ...commandEnv(),
        TAKOSUMI_OPENTOFU_RUN_ROOT: runRoot,
        TAKOSUMI_RUNNER_START_SERVER: "0",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe(expectedCommit);
    expect((await stat(runRoot)).mode & 0o777).toBe(0o700);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolveSourceCommit resolves an explicit remote HEAD without guessing main", async () => {
  const root = await mkdtemp(join(tmpdir(), "takosumi-source-sync-"));
  try {
    git(root, ["init", "-b", "master", "repo"]);
    const repo = join(root, "repo");
    await writeFile(join(repo, "main.tf"), "terraform {}\n");
    git(repo, ["add", "main.tf"]);
    git(repo, [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Takosumi Test",
      "commit",
      "-m",
      "initial",
    ]);
    const expectedCommit = git(repo, ["rev-parse", "HEAD"]);
    const context = { env: commandEnv() };
    const source = { url: repo, ref: "HEAD", path: "." };

    await expect(resolveSourceCommit(source, { context })).resolves.toBe(
      expectedCommit,
    );
    // HEAD is recorded as the branch it points at, never as bare "HEAD".
    await expect(resolveSourceRef(source, { context })).resolves.toEqual({
      commit: expectedCommit,
      resolvedRef: "refs/heads/master",
    });

    const clone = join(root, "clone");
    await shallowCloneAtCommit(source, expectedCommit, clone, { context });
    expect(git(clone, ["rev-parse", "HEAD"])).toBe(expectedCommit);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolveSourceCommit keeps an explicit branch exact", async () => {
  const root = await mkdtemp(join(tmpdir(), "takosumi-source-sync-exact-"));
  try {
    git(root, ["init", "-b", "master", "repo"]);
    const repo = join(root, "repo");
    await writeFile(join(repo, "main.tf"), "terraform {}\n");
    git(repo, ["add", "main.tf"]);
    git(repo, [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Takosumi Test",
      "commit",
      "-m",
      "initial",
    ]);

    await expect(
      resolveSourceCommit(
        { url: repo, ref: "main", path: "." },
        { context: { env: commandEnv() } },
      ),
    ).rejects.toThrow("source ref did not resolve to a commit: main");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolveSourceCommit bypasses remote lookup for an exact 40-character commit", async () => {
  const commit = "A".repeat(40);
  await expect(
    resolveSourceCommit(
      { url: "https://github.com/acme/repo.git", ref: commit, path: "." },
      { context: { env: commandEnv() } },
    ),
  ).resolves.toBe(commit.toLowerCase());
});

test("resolveSourceCommit reports an unresolved selector with a stable code", async () => {
  const root = await mkdtemp(join(tmpdir(), "takosumi-source-sync-missing-"));
  try {
    git(root, ["init", "-b", "main", "repo"]);
    const repo = join(root, "repo");
    await writeFile(join(repo, "main.tf"), "terraform {}\n");
    git(repo, ["add", "main.tf"]);
    git(repo, [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Takosumi Test",
      "commit",
      "-m",
      "initial",
    ]);
    const expectedCommit = git(repo, ["rev-parse", "HEAD"]);
    const legalHexBranch = "b".repeat(41);
    git(repo, ["branch", legalHexBranch]);
    await expect(
      resolveSourceCommit(
        { url: repo, ref: legalHexBranch, path: "." },
        { context: { env: commandEnv() } },
      ),
    ).resolves.toBe(expectedCommit);

    const missingRef = "a".repeat(41);
    await expect(
      resolveSourceCommit(
        { url: repo, ref: missingRef, path: "." },
        { context: { env: commandEnv() } },
      ),
    ).rejects.toBeInstanceOf(SourceRefNotFoundError);
    try {
      await resolveSourceCommit(
        { url: repo, ref: missingRef, path: "." },
        { context: { env: commandEnv() } },
      );
    } catch (error) {
      expect(error).toMatchObject({
        code: SOURCE_REF_NOT_FOUND_CODE,
        ref: missingRef,
      });
      expect(error).toHaveProperty(
        "message",
        `source ref did not resolve to a commit: ${missingRef}`,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolveSourceCommit peels an annotated tag to its commit", async () => {
  const root = await mkdtemp(join(tmpdir(), "takosumi-source-sync-tag-"));
  try {
    git(root, ["init", "-b", "main", "repo"]);
    const repo = join(root, "repo");
    await writeFile(join(repo, "main.tf"), "terraform {}\n");
    git(repo, ["add", "main.tf"]);
    git(repo, [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Takosumi Test",
      "commit",
      "-m",
      "initial",
    ]);
    git(repo, [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Takosumi Test",
      "tag",
      "-a",
      "v1.0.0",
      "-m",
      "release",
    ]);

    const expectedCommit = git(repo, ["rev-parse", "v1.0.0^{}"]);
    const tagObject = git(repo, ["rev-parse", "v1.0.0"]);
    expect(tagObject).not.toBe(expectedCommit);

    // Bare and fully qualified names both record the peeled commit, never
    // the tag object; the recorded ref stays the tag name.
    for (const ref of ["v1.0.0", "refs/tags/v1.0.0"]) {
      const source = { url: repo, ref, path: "." };
      await expect(
        resolveSourceCommit(source, { context: { env: commandEnv() } }),
      ).resolves.toBe(expectedCommit);
      await expect(
        resolveSourceRef(source, { context: { env: commandEnv() } }),
      ).resolves.toEqual({ commit: expectedCommit, resolvedRef: "refs/tags/v1.0.0" });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolveSourceRef resolves refs/tags/v2 to the tag, not a branch named refs/tags/v2", async () => {
  const root = await mkdtemp(join(tmpdir(), "takosumi-source-sync-tag-shadow-"));
  const author = ["-c", "user.email=test@example.com", "-c", "user.name=Takosumi Test"];
  try {
    git(root, ["init", "-b", "main", "repo"]);
    const repo = join(root, "repo");
    git(repo, [...author, "commit", "--allow-empty", "-m", "release"]);
    git(repo, [...author, "tag", "-a", "v2", "-m", "release"]);
    git(repo, [...author, "commit", "--allow-empty", "-m", "later"]);
    // refs/heads/refs/tags/v2 and refs/heads/v2, both at the later commit.
    git(repo, ["branch", "refs/tags/v2"]);
    git(repo, ["branch", "v2"]);

    const tagCommit = git(repo, ["rev-parse", "refs/tags/v2^{}"]);
    const branchCommit = git(repo, ["rev-parse", "refs/heads/refs/tags/v2"]);
    expect(branchCommit).not.toBe(tagCommit);
    const context = { env: commandEnv() };
    const resolve = (ref: string) => resolveSourceRef({ url: repo, ref, path: "." }, { context });

    // Fully qualified: exactly that ref, as `git rev-parse refs/tags/v2` does.
    await expect(resolve("refs/tags/v2")).resolves.toEqual({ commit: tagCommit, resolvedRef: "refs/tags/v2" });
    await expect(resolve("refs/heads/refs/tags/v2")).resolves.toEqual({
      commit: branchCommit,
      resolvedRef: "refs/heads/refs/tags/v2",
    });
    // Bare name: branch before tag, unchanged (git itself would pick the tag).
    await expect(resolve("v2")).resolves.toEqual({ commit: branchCommit, resolvedRef: "refs/heads/v2" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// archive ref safety for the R2_SOURCE adapter layout.
// ---------------------------------------------------------------------------

test("assertSafeArchiveObjectKey accepts the agreed layout and rejects traversal", () => {
  expect(() =>
    assertSafeArchiveObjectKey(
      "workspaces/spc_1/sources/src_1/snapshots/snap_1/source.tar.zst",
    ),
  ).not.toThrow();
  // An app-owned Source of a Capsule with an `apps/` root (TASK-0118 P9.1-f).
  expect(() =>
    assertSafeArchiveObjectKey(
      "apps/cap_1/sources/src_1/snapshots/snap_1/source.tar.zst",
    ),
  ).not.toThrow();
  expect(() => assertSafeArchiveObjectKey("apps/../etc/passwd")).toThrow();
  expect(() => assertSafeArchiveObjectKey("/abs/key")).toThrow();
  expect(() =>
    assertSafeArchiveObjectKey("workspaces/../etc/passwd"),
  ).toThrow();
  expect(() => assertSafeArchiveObjectKey("other/prefix/key")).toThrow();
  expect(() => assertSafeArchiveObjectKey("")).toThrow();
});

// ---------------------------------------------------------------------------
// credential parsing — source credential allowlist + file path safety.
// ---------------------------------------------------------------------------

test("parseSourceCredentials admits only source env names and safe file paths", () => {
  const parsed = parseSourceCredentials({
    credentials: {
      env: {
        GIT_HTTPS_TOKEN: "tok",
        AWS_SECRET_ACCESS_KEY: "ignored-provider-secret",
        "lower-case": "ignored",
      },
      files: [
        { path: "askpass.sh", mode: 0o500, content: "#!/bin/sh\necho tok" },
        {
          path: "known_hosts",
          mode: 0o600,
          content: "github.com ssh-ed25519 AAA",
        },
      ],
    },
  });
  expect(parsed.env).toEqual({ GIT_HTTPS_TOKEN: "tok" });
  expect(parsed.files.map((f) => f.path).sort()).toEqual([
    "askpass.sh",
    "known_hosts",
  ]);
});

test("parseSourceCredentials rejects files with path separators or traversal", () => {
  expect(() =>
    parseSourceCredentials({
      credentials: { files: [{ path: "../key", mode: 0o600, content: "x" }] },
    }),
  ).toThrow();
  expect(() =>
    parseSourceCredentials({
      credentials: { files: [{ path: "sub/key", mode: 0o600, content: "x" }] },
    }),
  ).toThrow();
  expect(() =>
    parseSourceCredentials({
      credentials: { files: [{ path: "key", content: "x" }] },
    }),
  ).toThrow();
});

test("parseSourceCredentials rejects unsafe credential file modes", () => {
  expect(() =>
    parseSourceCredentials({
      credentials: { files: [{ path: "key", mode: 0o644, content: "x" }] },
    }),
  ).toThrow(/group\/world-readable/);
  expect(() =>
    parseSourceCredentials({
      credentials: { files: [{ path: "key", mode: 0o777, content: "x" }] },
    }),
  ).toThrow(/unsafe/);
  expect(() =>
    parseSourceCredentials({
      credentials: {
        files: [{ path: "key", mode: 0o600 + 0.5, content: "x" }],
      },
    }),
  ).toThrow(/unsafe/);
});

test("parseSourceCredentials returns empty for an absent credentials field", () => {
  expect(parseSourceCredentials({ action: "source_sync" })).toEqual({
    env: {},
    files: [],
  });
});

// Run the policy mock in a child so it cannot affect other runner tests.
async function runLocalSourceSync(
  fixtureRoot: string,
  runId: string,
  request: unknown,
  restoreAfterSync = false,
): Promise<JsonRecord> {
  const policyUrl = new URL("../../../runner/lib/policy.ts", import.meta.url).href;
  const sourceUrl = new URL("../../../runner/lib/source_sync.ts", import.meta.url).href;
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", `
    import { mock } from "bun:test";
    const policy = await import(${JSON.stringify(policyUrl)});
    const validate = policy.assertResolvedHostNotBlocked;
    const resolveFixtureHost = async (host) =>
      host === "github.com" || host === "other.example" ? ["93.184.216.34"] : [];
    mock.module(${JSON.stringify(policyUrl)}, () => ({
      ...policy,
      assertResolvedHostNotBlocked: (host, label, resolver) =>
        validate(host, label, resolver ?? resolveFixtureHost),
    }));

    const { runId, request, restoreAfterSync } = await Bun.stdin.json();
    const { runSourceSync, handleSourceArchiveRestoreRequest, sourceArchivePath } = await import(${JSON.stringify(sourceUrl)});
    try {
      const result = await runSourceSync(runId, request);
      let restoreProof;
      if (restoreAfterSync && result.sourceArchive?.kind === "runner-local") {
        const { readFile, rm } = await import("node:fs/promises");
        const { workspaceForRun } = await import(${JSON.stringify(sourceUrl.replace("source_sync.ts", "artifacts.ts"))});
        const restoreRunId = runId + "_restore";
        const archive = await readFile(sourceArchivePath(workspaceForRun(runId)));
        const response = await handleSourceArchiveRestoreRequest(restoreRunId,
          new Request("http://runner/source-archive", { method: "PUT", body: archive }));
        const restored = workspaceForRun(restoreRunId).sourceRoot;
        const { verifyMaterializedRemoteModules } = await import(${JSON.stringify(sourceUrl.replace("source_sync.ts", "remote_modules.ts"))});
        const { requiredProviderSourcesFromTerraformTree } = await import(${JSON.stringify(sourceUrl.replace("source_sync.ts", "providers.ts"))});
        restoreProof = { status: response.status, payload: await response.json(),
          rootLock: Boolean(await verifyMaterializedRemoteModules(restored)),
          nestedLock: Boolean(await verifyMaterializedRemoteModules(restored, "deploy/other")),
          rootProviders: (await requiredProviderSourcesFromTerraformTree(restored)).providers,
          nestedProviders: (await requiredProviderSourcesFromTerraformTree(restored + "/deploy/other")).providers };
        await rm(workspaceForRun(restoreRunId).root, { recursive: true, force: true });
      }
      console.log(JSON.stringify({ result: { ...result, ...(restoreProof ? { restoreProof } : {}) } }));
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      console.log(JSON.stringify({ error: error.message }));
    }
  `], {
    env: {
      PATH: `${join(fixtureRoot, "bin")}:${Bun.env.PATH ?? "/usr/bin:/bin"}`,
      HOME: fixtureRoot,
      TMPDIR: fixtureRoot,
      TAKOSUMI_OPENTOFU_RUN_ROOT: join(fixtureRoot, "runs"),
    },
    stdin: new Blob([JSON.stringify({ runId, request, restoreAfterSync })]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(exitCode, stderr).toBe(0);
  const outcome = JSON.parse(stdout) as { result: JsonRecord } | { error: string };
  if ("error" in outcome) throw new Error(outcome.error);
  return outcome.result;
}

test("runSourceSync recomputes module discovery while reusing an unchanged archive", async () => {
  const runId = `source_reuse_${crypto.randomUUID().replace(/-/g, "")}`;
  const fixtureRoot = await mkdtemp(join(tmpdir(), "takosumi-source-reuse-"));
  const workspaceRoot = join(fixtureRoot, "runs", runId);
  try {
    const repositoryRoot = join(fixtureRoot, "repo");
    git(fixtureRoot, ["init", "-b", "main", "repo"]);
    await mkdir(join(repositoryRoot, ".well-known"), { recursive: true });
    const repositoryInstallMetadata = JSON.stringify({
      schemaVersion: "tcs.repo/v1",
      modulePath: "deploy/opentofu",
    });
    const repositoryManifest = JSON.stringify({
      apiVersion: "takosumi.com/v1",
      kind: "Repository",
      install: { modules: { ".": { inputs: [] } } },
    });
    await writeFile(
      join(repositoryRoot, ".well-known", "tcs.json"),
      repositoryInstallMetadata,
    );
    await writeFile(
      join(repositoryRoot, ".well-known", "takosumi.json"),
      repositoryManifest,
    );
    await writeFile(join(repositoryRoot, "main.tf"), "terraform {}\n");
    git(repositoryRoot, ["add", "."]);
    git(repositoryRoot, [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Takosumi Test",
      "commit",
      "-m",
      "initial",
    ]);
    const resolvedCommit = git(repositoryRoot, ["rev-parse", "HEAD"]);

    // Keep the source URL policy and runner clone path under test while
    // rewriting the public-looking URL to the local fixture for this test.
    const fakeBin = join(fixtureRoot, "bin");
    await mkdir(fakeBin, { recursive: true });
    const gitWrapper = join(fakeBin, "git");
    await writeFile(
      gitWrapper,
      [
        "#!/bin/sh",
        "set -eu",
        'if [ "$1" = "fetch" ]; then',
        `/usr/bin/git remote set-url origin ${shellQuote(repositoryRoot)}`,
        "fi",
        '/usr/bin/git "$@"',
        "",
      ].join("\n"),
    );
    await chmod(gitWrapper, 0o755);

    const result = await runLocalSourceSync(fixtureRoot, runId, {
      action: "source_sync",
      source: {
        url: "https://github.com/acme/repo.git",
        ref: resolvedCommit,
        path: ".",
      },
      archiveRef:
        "workspaces/space_1/sources/src_new/snapshots/snap_new/source.tar.zst",
      reuseSnapshot: {
        id: "snap_prev",
        resolvedCommit,
        archiveRef:
          "workspaces/space_1/sources/src_prev/snapshots/snap_prev/source.tar.zst",
        archiveDigest: `sha256:${"b".repeat(64)}`,
        archiveSizeBytes: 2048,
        // This stale pre-scanner observation is intentionally ignored. The
        // current cloned tree is scanned again before the archive is reused.
        repositoryModules: {
          status: "ready",
          scopePath: ".",
          modules: [],
        },
      },
    });
    const sourceRoot = join(workspaceRoot, "source");

    expect(result).toMatchObject({
      runId,
      action: "source_sync",
      status: "succeeded",
      exitCode: 0,
      resolvedCommit,
      archiveDigest: `sha256:${"b".repeat(64)}`,
      archiveSizeBytes: 2048,
      repositoryModules: {
        status: "ready",
        scopePath: ".",
        modules: [
          {
            path: ".",
            providerPackages: [],
            rootProviderRequirements: [],
          },
        ],
      },
      sourceArchive: {
        kind: "object-storage",
        ref: "workspaces/space_1/sources/src_prev/snapshots/snap_prev/source.tar.zst",
        reusedFromSnapshotId: "snap_prev",
      },
      repositoryInstallMetadata: {
        status: "present",
        text: repositoryInstallMetadata,
      },
      repositoryManifest: {
        status: "present",
        document: {
          apiVersion: "takosumi.com/v1",
          kind: "Repository",
          install: { modules: { ".": { inputs: [] } } },
        },
      },
    });
    expect((result.repositoryManifest as { digest?: unknown }).digest).toEqual(
      expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
    );
    expect(
      (result.phaseTimings as Array<{ phase: string }>).map(
        (timing) => timing.phase,
      ),
    ).toEqual([
      "source_host_policy",
      "source_git_credentials",
      "source_ref_resolve",
      "source_clone",
      "source_repository_metadata",
      "source_repository_manifest",
      "source_subtree",
      "source_repository_modules",
      "source_snapshot_reuse",
    ]);
    expect(git(sourceRoot, ["rev-parse", "HEAD"])).toBe(resolvedCommit);
    await expect(stat(join(workspaceRoot, "source.tar.zst"))).rejects.toThrow();
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("runSourceSync snapshots a tracked in-repository symlink as a regular file", async () => {
  const runId = `source_symlink_${crypto.randomUUID().replace(/-/g, "")}`;
  const fixtureRoot = await mkdtemp(join(tmpdir(), "takosumi-source-symlink-"));
  const workspaceRoot = join(fixtureRoot, "runs", runId);
  const targetContents = "tracked symlink target remains replayable";
  try {
    const repositoryRoot = join(fixtureRoot, "repo");
    git(fixtureRoot, ["init", "-b", "main", "repo"]);
    await writeFile(join(repositoryRoot, "main.tf"), "terraform {}\n");
    await writeFile(join(repositoryRoot, "target.tf"), targetContents);
    await symlink("target.tf", join(repositoryRoot, "tracked-link.tf"));
    git(repositoryRoot, ["add", "."]);
    git(repositoryRoot, [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Takosumi Test",
      "commit",
      "-m",
      "initial",
    ]);
    const resolvedCommit = git(repositoryRoot, ["rev-parse", "HEAD"]);

    // Keep the source URL policy and runner clone path under test while
    // rewriting the public-looking URL to this local fixture.
    const fakeBin = join(fixtureRoot, "bin");
    await mkdir(fakeBin, { recursive: true });
    const gitWrapper = join(fakeBin, "git");
    await writeFile(
      gitWrapper,
      [
        "#!/bin/sh",
        "set -eu",
        'if [ "$1" = "fetch" ]; then',
        `/usr/bin/git remote set-url origin ${shellQuote(repositoryRoot)}`,
        "fi",
        '/usr/bin/git "$@"',
        "",
      ].join("\n"),
    );
    await chmod(gitWrapper, 0o755);

    const request = {
      action: "source_sync",
      source: {
        url: "https://github.com/acme/repo.git",
        ref: resolvedCommit,
        path: ".",
      },
      archiveRef:
        "workspaces/space_1/sources/src_new/snapshots/snap_new/source.tar.zst",
    };
    const result = await runLocalSourceSync(fixtureRoot, runId, request);
    expect(result).toMatchObject({ status: "succeeded", resolvedCommit,
      sourceArchive: { kind: "runner-local" } });
    const archive = join(workspaceRoot, "source.tar.zst");
    expect((await stat(archive)).isFile()).toBe(true);
    const replay = join(fixtureRoot, "replay");
    await mkdir(replay);
    const unpack = Bun.spawnSync(["tar", "-x", "--zstd", "-f", archive, "-C", replay], {
      cwd: fixtureRoot, env: commandEnv(), stdout: "pipe", stderr: "pipe",
    });
    expect(unpack.exitCode, decoder.decode(unpack.stderr)).toBe(0);
    expect((await stat(join(replay, "tracked-link.tf"))).isFile()).toBe(true);
    expect(await readFile(join(replay, "tracked-link.tf"), "utf8")).toBe(targetContents);
    await writeFile(join(fixtureRoot, "outside-secret"), "not part of the commit");
    await rm(join(repositoryRoot, "tracked-link.tf"));
    await symlink("../outside-secret", join(repositoryRoot, "tracked-link.tf"));
    git(repositoryRoot, ["add", "tracked-link.tf"]);
    git(repositoryRoot, ["-c", "user.email=test@example.com", "-c", "user.name=Fixture", "commit", "-qm", "escaping link"]);
    const escapingCommit = git(repositoryRoot, ["rev-parse", "HEAD"]);
    await expect(runLocalSourceSync(fixtureRoot, `${runId}_escape`, {
      ...request,
      source: { ...request.source, ref: escapingCommit },
      reuseSnapshot: { id: "snap_old", resolvedCommit: escapingCommit,
        archiveRef: request.archiveRef, archiveDigest: `sha256:${"b".repeat(64)}`,
        archiveSizeBytes: 2048 },
    })).rejects.toThrow("source snapshot symlink escapes repository");
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("runSourceSync imports a pinned foreign-origin Gitlink without forwarding the parent token", async () => {
  const runId = `source_gitlink_${crypto.randomUUID().replace(/-/g, "")}`;
  const fixtureRoot = await mkdtemp(join(tmpdir(), "takosumi-source-gitlink-"));
  try {
    const parent = join(fixtureRoot, "parent");
    const child = join(fixtureRoot, "child");
    git(fixtureRoot, ["init", "-b", "main", "child"]);
    await writeFile(join(child, "main.tf"), 'terraform {\n  required_providers {\n    null = { source = "hashicorp/null" }\n  }\n}\n');
    git(child, ["add", "."]);
    git(child, ["-c", "user.email=test@example.com", "-c", "user.name=Fixture", "commit", "-qm", "child"]);
    const childCommit = git(child, ["rev-parse", "HEAD"]);
    git(fixtureRoot, ["init", "-b", "main", "parent"]);
    await mkdir(join(parent, "modules", "child"), { recursive: true });
    await writeFile(join(parent, ".gitmodules"), '[submodule "child"]\n path = modules/child\n url = https://other.example/team/child.git\n');
    await writeFile(join(parent, "main.tf"),
      `module "child" { source = "./modules/child" }\nmodule "remote" { source = "git::https://other.example/team/child.git?ref=${childCommit}" }\nmodule "same_origin" { source = "git::https://github.com/acme/child.git?ref=${childCommit}" }\n`);
    await mkdir(join(parent, "deploy", "other"), { recursive: true });
    await writeFile(join(parent, "deploy", "other", "main.tf"),
      `module "remote2" { source = "git::https://other.example/team/child.git?ref=${childCommit}" }\n`);
    await writeFile(join(parent, "README.md"), "internal link target\n");
    await symlink("README.md", join(parent, "alias.txt"));
    git(parent, ["add", ".gitmodules", "main.tf", "deploy/other/main.tf", "README.md", "alias.txt"]);
    git(parent, ["update-index", "--add", "--cacheinfo", "160000", childCommit, "modules/child"]);
    git(parent, ["-c", "user.email=test@example.com", "-c", "user.name=Fixture", "commit", "-qm", "parent"]);
    const parentCommit = git(parent, ["rev-parse", "HEAD"]);
    const bin = join(fixtureRoot, "bin");
    await mkdir(bin);
    const observations = join(fixtureRoot, "git-fetches.txt");
    await writeFile(join(bin, "git"), [
      "#!/bin/sh", "set -eu",
      'if [ "$1" = "fetch" ]; then',
      '  remote=$(/usr/bin/git remote get-url origin)',
      `  printf '%s:%s\\n' "$remote" "\${GIT_HTTPS_TOKEN:+token}" >> ${shellQuote(observations)}`,
      '  case "$remote" in',
      `    */parent.git) /usr/bin/git remote set-url origin ${shellQuote(parent)} ;;`,
      `    */child.git) /usr/bin/git remote set-url origin ${shellQuote(child)} ;;`,
      '    *) exit 9 ;;',
      '  esac',
      'fi',
      '/usr/bin/git "$@"',
      "",
    ].join("\n"));
    await chmod(join(bin, "git"), 0o755);
    const result = await runLocalSourceSync(fixtureRoot, runId, {
      action: "source_sync",
      source: { url: "https://github.com/acme/parent.git", ref: parentCommit, path: "." },
      archiveRef: "workspaces/space_1/sources/src_gitlink/snapshots/snap_gitlink/source.tar.zst",
      credentials: { env: { GIT_HTTPS_TOKEN: "DUMMY_SOURCE_TOKEN" }, files: [] },
    }, true);
    expect(result).toMatchObject({ status: "succeeded", resolvedCommit: parentCommit,
      sourceArchive: { kind: "runner-local" },
      restoreProof: { status: 200, rootLock: true, nestedLock: true,
        rootProviders: ["registry.opentofu.org/hashicorp/null"],
        nestedProviders: ["registry.opentofu.org/hashicorp/null"] } });
    expect((result.restoreProof as { payload: { digest: string } }).payload.digest).toBe(result.archiveDigest);
    const fetches = (await readFile(observations, "utf8")).trim().split("\n");
    expect(fetches.some(line => line.startsWith("https://github.com/acme/parent.git:token"))).toBe(true);
    expect(fetches.some(line => line.startsWith("https://other.example/team/child.git:") && !line.endsWith(":token"))).toBe(true);
    expect(fetches.some(line => line.startsWith("https://github.com/acme/child.git:") && !line.endsWith(":token"))).toBe(true);
    const replay = join(fixtureRoot, "replay");
    await mkdir(replay);
    const archive = join(fixtureRoot, "runs", runId, "source.tar.zst");
    const unpack = Bun.spawnSync(["tar", "-x", "--zstd", "-f", archive, "-C", replay], {
      cwd: fixtureRoot, env: commandEnv(), stdout: "pipe", stderr: "pipe",
    });
    expect(unpack.exitCode, decoder.decode(unpack.stderr)).toBe(0);
    expect((await stat(join(replay, "modules/child/main.tf"))).isFile()).toBe(true);
    expect((await stat(join(replay, "alias.txt"))).isFile()).toBe(true);
    const { verifyMaterializedRemoteModules } = await import("../../../runner/lib/remote_modules.ts");
    const verified = await verifyMaterializedRemoteModules(replay);
    expect(verified?.remoteModuleDirectories[".\0remote"]).toBe(".terraform/modules/remote");
    const other = await verifyMaterializedRemoteModules(replay, "deploy/other");
    expect(other?.remoteModuleDirectories[".\0remote2"]).toBe(".terraform/modules/remote2");
    const { requiredProviderSourcesFromTerraformTree } = await import("../../../runner/lib/providers.ts");
    expect((await requiredProviderSourcesFromTerraformTree(replay)).providers)
      .toContain("registry.opentofu.org/hashicorp/null");
    expect((await requiredProviderSourcesFromTerraformTree(join(replay, "deploy", "other"))).providers)
      .toContain("registry.opentofu.org/hashicorp/null");
    expect(result.repositoryModules).toMatchObject({ status: "ready", scopePath: "." });
    expect((result.repositoryModules as { modules?: Array<{ path: string }> }).modules?.map(entry => entry.path))
      .toEqual([".", "deploy/other"]);
    const priorForeignFetches = fetches.filter(line => line.startsWith("https://other.example/team/child.git:")).length;
    const reused = await runLocalSourceSync(fixtureRoot, `${runId}_reuse`, {
      action: "source_sync",
      source: { url: "https://github.com/acme/parent.git", ref: parentCommit, path: "." },
      archiveRef: "workspaces/space_1/sources/src_gitlink/snapshots/snap_next/source.tar.zst",
      credentials: { env: { GIT_HTTPS_TOKEN: "DUMMY_SOURCE_TOKEN" }, files: [] },
      reuseSnapshot: { id: "snap_gitlink", resolvedCommit: parentCommit,
        archiveRef: "workspaces/space_1/sources/src_gitlink/snapshots/snap_gitlink/source.tar.zst",
        archiveDigest: result.archiveDigest, archiveSizeBytes: result.archiveSizeBytes,
        repositoryModules: result.repositoryModules },
    });
    expect(reused).toMatchObject({ archiveDigest: result.archiveDigest,
      sourceArchive: { kind: "object-storage", reusedFromSnapshotId: "snap_gitlink" },
      repositoryModules: result.repositoryModules });
    const nextFetches = (await readFile(observations, "utf8")).trim().split("\n");
    expect(nextFetches.filter(line => line.startsWith("https://other.example/team/child.git:")).length)
      .toBe(priorForeignFetches + 1); // Gitlink only; remote OpenTofu module was not resolved again.
    await expect(stat(join(fixtureRoot, "runs", `${runId}_reuse`, "source.tar.zst"))).rejects.toThrow();
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("runSourceSync stores no OpenTofu data directory that the repository tracks", async () => {
  const runId = `source_data_${crypto.randomUUID().replace(/-/g, "")}`;
  const fixtureRoot = await mkdtemp(join(tmpdir(), "takosumi-source-data-"));
  try {
    const identity = ["-c", "user.email=test@example.com", "-c", "user.name=Fixture"];
    const parent = join(fixtureRoot, "parent");
    const child = join(fixtureRoot, "child");
    git(fixtureRoot, ["init", "-b", "main", "child"]);
    await writeFile(join(child, "main.tf"), "terraform {}\n");
    git(child, ["add", "."]);
    git(child, [...identity, "commit", "-qm", "child"]);
    const childCommit = git(child, ["rev-parse", "HEAD"]);
    git(fixtureRoot, ["init", "-b", "main", "parent"]);
    const files = {
      "main.tf": 'module "sub" { source = "./sub" }\n',
      "sub/main.tf": "terraform {}\n",
      "other/main.tf": "terraform {}\n",
      ".terraform/modules/modules.json": JSON.stringify({ Modules: [
        { Key: "", Source: "", Dir: "." }, { Key: "sub", Source: "./sub", Dir: "other" },
      ] }),
      ".terraform/modules/takosumi-module-lock.json": "{}",
      ".terraform/modules/extra/main.tf": "terraform {}\n",
      "other/.terraform/terraform.tfstate": "{}",
    };
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(parent, path)), { recursive: true });
      await writeFile(join(parent, path), text);
    }
    git(parent, ["add", "-f", "."]);
    git(parent, [...identity, "commit", "-qm", "local"]);
    const local = git(parent, ["rev-parse", "HEAD"]);
    await writeFile(join(parent, "remote.tf"),
      `module "remote" { source = "git::https://other.example/team/child.git?ref=${childCommit}" }\n`);
    git(parent, ["add", "-f", "."]);
    git(parent, [...identity, "commit", "-qm", "remote"]);
    const remote = git(parent, ["rev-parse", "HEAD"]);
    // A tracked link selects the other way to write the snapshot tree.
    await symlink("main.tf", join(parent, "alias.txt"));
    await symlink("../other", join(parent, "sub", ".terraform"));
    git(parent, ["add", "-f", "."]);
    git(parent, [...identity, "commit", "-qm", "link"]);
    const linked = git(parent, ["rev-parse", "HEAD"]);
    const bin = join(fixtureRoot, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "git"), [
      "#!/bin/sh", "set -eu",
      'if [ "$1" = "fetch" ]; then',
      '  case "$(/usr/bin/git remote get-url origin)" in',
      `    */parent.git) /usr/bin/git remote set-url origin ${shellQuote(parent)} ;;`,
      `    */child.git) /usr/bin/git remote set-url origin ${shellQuote(child)} ;;`,
      '    *) exit 9 ;;', '  esac', 'fi', '/usr/bin/git "$@"', "",
    ].join("\n"));
    await chmod(join(bin, "git"), 0o755);
    const sealed = [".terraform/modules/modules.json", ".terraform/modules/remote/main.tf",
      ".terraform/modules/takosumi-module-lock.json"];
    for (const [name, ref, expected] of [
      ["local", local, []], ["remote", remote, sealed], ["linked", linked, sealed],
    ] as const) {
      const result = await runLocalSourceSync(fixtureRoot, `${runId}_${name}`, {
        action: "source_sync",
        source: { url: "https://github.com/acme/parent.git", ref, path: "." },
        archiveRef: "workspaces/space_1/sources/src_data/snapshots/snap_data/source.tar.zst",
      });
      expect(result).toMatchObject({ status: "succeeded", repositoryModules: { status: "ready" } });
      const replay = join(fixtureRoot, `replay-${name}`);
      await mkdir(replay);
      const unpack = Bun.spawnSync(["tar", "-x", "-v", "--zstd", "-f",
        join(fixtureRoot, "runs", `${runId}_${name}`, "source.tar.zst"), "-C", replay],
      { cwd: fixtureRoot, env: commandEnv(), stdout: "pipe", stderr: "pipe" });
      expect(unpack.exitCode, decoder.decode(unpack.stderr)).toBe(0);
      const stored = decoder.decode(unpack.stdout).split("\n")
        .filter((path) => path.includes(".terraform") && path !== "" && !path.endsWith("/"))
        .map((path) => path.replace(/^\.\//, "")).sort();
      expect({ name, stored }).toEqual({ name, stored: [...expected] });
      const { verifyMaterializedRemoteModules } = await import("../../../runner/lib/remote_modules.ts");
      expect((await verifyMaterializedRemoteModules(replay))?.remoteModuleDirectories)
        .toEqual(expected.length ? { ".\0remote": ".terraform/modules/remote" } : undefined);
    }
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test("assertTrackedSourceSnapshotArchiveable rejects Git tree symlink metadata without path details", async () => {
  const root = await mkdtemp(join(tmpdir(), "takosumi-source-tree-link-"));
  try {
    git(root, ["init", "-b", "main"]);
    await writeFile(join(root, "target.tf"), "target contents");
    await symlink("target.tf", join(root, "link-with-secret.tf"));
    git(root, ["add", "."]);
    git(root, [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Takosumi Test",
      "commit",
      "-m",
      "initial",
    ]);

    await expect(
      assertTrackedSourceSnapshotArchiveable({
        repositoryRoot: root,
        scopePath: ".",
        git: { context: { env: commandEnv() } },
      }),
    ).rejects.toThrow("source snapshot contains unsupported tracked symlink");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("assertTrackedSourceSnapshotArchiveable rejects a tracked gitlink before archive reuse", async () => {
  const root = await mkdtemp(join(tmpdir(), "takosumi-source-tree-gitlink-"));
  try {
    const nested = join(root, "nested-module");
    await mkdir(nested, { recursive: true });
    git(nested, ["init", "-b", "main"]);
    await writeFile(join(nested, "main.tf"), "terraform {}\n");
    git(nested, ["add", "."]);
    git(nested, [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Takosumi Test",
      "commit",
      "-m",
      "nested",
    ]);

    git(root, ["init", "-b", "main"]);
    git(root, ["add", "nested-module"]);
    git(root, [
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Takosumi Test",
      "commit",
      "-m",
      "initial",
    ]);

    await expect(
      assertTrackedSourceSnapshotArchiveable({
        repositoryRoot: root,
        scopePath: ".",
        git: { context: { env: commandEnv() } },
      }),
    ).rejects.toThrow("source snapshot contains unsupported tracked gitlink");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("createDeterministicArchive rejects symlink entries and archives regular files", async () => {
  if (Bun.which("tar") === null || Bun.which("zstd") === null) return;
  const root = await mkdtemp(join(tmpdir(), "takosumi-source-archive-tree-"));
  try {
    const subtree = join(root, "src");
    await mkdir(join(subtree, "nested"), { recursive: true });
    await writeFile(join(subtree, "main.tf"), "terraform {}\n");
    await writeFile(join(subtree, "nested", "vars.tf"), "variable \"x\" {}\n");
    const regularArchive = join(root, "regular.tar.zst");
    await createDeterministicArchive(
      subtree,
      regularArchive,
      { context: { env: commandEnv() } },
    );
    expect((await stat(regularArchive)).isFile()).toBe(true);

    await symlink("main.tf", join(subtree, "tracked-link.tf"));
    const symlinkArchive = join(root, "symlink.tar.zst");
    await expect(
      createDeterministicArchive(
        subtree,
        symlinkArchive,
        { context: { env: commandEnv() } },
      ),
    ).rejects.toThrow("source snapshot contains unsupported tracked symlink");
    await expect(stat(symlinkArchive)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("readRepositoryInstallMetadata captures repository-root metadata independently of a nested module", async () => {
  const root = await mkdtemp(join(tmpdir(), "takosumi-repo-metadata-"));
  try {
    await mkdir(join(root, ".well-known"), { recursive: true });
    await mkdir(join(root, "deploy", "opentofu"), { recursive: true });
    const text = JSON.stringify({
      schemaVersion: "tcs.repo/v1",
      modulePath: "deploy/opentofu",
    });
    await writeFile(join(root, ".well-known", "tcs.json"), text);

    await expect(readRepositoryInstallMetadata(root)).resolves.toEqual({
      status: "present",
      text,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("readRepositoryInstallMetadata records an absent optional document", async () => {
  const root = await mkdtemp(join(tmpdir(), "takosumi-repo-metadata-"));
  try {
    await expect(readRepositoryInstallMetadata(root)).resolves.toEqual({
      status: "absent",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("repository documents are not read through a linked directory", async () => {
  const outside = await mkdtemp(join(tmpdir(), "takosumi-repo-outside-"));
  const root = await mkdtemp(join(tmpdir(), "takosumi-repo-metadata-"));
  const linked = { status: "invalid", reason: "not_regular_file" } as const;
  const readBoth = async () => [
    await readRepositoryInstallMetadata(root),
    await readRepositoryManifest(root),
  ];
  try {
    await symlink(outside, join(root, ".well-known"));
    // The answer must not depend on what is, or is not, behind the link.
    expect(await readBoth()).toEqual([linked, linked]);
    await writeFile(join(outside, "tcs.json"), "{}");
    await writeFile(join(outside, "takosumi.json"), "x".repeat(200 * 1024));
    expect(await readBoth()).toEqual([linked, linked]);

    // A plain file of that name does not stop an ordinary source.
    await rm(join(root, ".well-known"));
    await writeFile(join(root, ".well-known"), "");
    expect(await readBoth()).toEqual([linked, linked]);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("readRepositoryManifest captures a validated document and exact digest", async () => {
  const root = await mkdtemp(join(tmpdir(), "takosumi-repo-install-ux-"));
  try {
    await mkdir(join(root, ".well-known"), { recursive: true });
    const text = JSON.stringify({
      apiVersion: "takosumi.com/v1",
      kind: "Repository",
      install: { modules: { ".": { inputs: [] } } },
    });
    await writeFile(join(root, ".well-known", "takosumi.json"), text);

    const captured = await readRepositoryManifest(root);
    expect(captured).toMatchObject({
      status: "present",
      document: {
        apiVersion: "takosumi.com/v1",
        kind: "Repository",
        install: { modules: { ".": { inputs: [] } } },
      },
    });
    expect(captured.status === "present" ? captured.digest : "").toMatch(
      /^sha256:[0-9a-f]{64}$/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("readRepositoryManifest records absent, oversized, symlink, and invalid documents without adopting them", async () => {
  const root = await mkdtemp(join(tmpdir(), "takosumi-repo-install-ux-"));
  try {
    expect(await readRepositoryManifest(root)).toEqual({ status: "absent" });

    await mkdir(join(root, ".well-known"), { recursive: true });
    const path = join(root, ".well-known", "takosumi.json");
    await writeFile(path, "x".repeat(128 * 1024 + 1));
    expect(await readRepositoryManifest(root)).toEqual({
      status: "invalid",
      reason: "too_large",
    });

    await rm(path);
    await writeFile(join(root, "outside.json"), "{}");
    await symlink(join(root, "outside.json"), path);
    expect(await readRepositoryManifest(root)).toEqual({
      status: "invalid",
      reason: "not_regular_file",
    });

    await rm(path);
    await writeFile(
      path,
      '{"apiVersion":"takosumi.com/v1","kind":"Repository","install":{}}',
    );
    const invalid = await readRepositoryManifest(root);
    expect(invalid).toMatchObject({
      status: "invalid",
      reason: "invalid_document",
      diagnostic: "install.modules must be an object",
    });
    expect(invalid.status === "invalid" ? invalid.digest : "").toMatch(
      /^sha256:[0-9a-f]{64}$/u,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("readRepositoryModules indexes tracked real roots and exact provider tuples", async () => {
  const root = await mkdtemp(join(tmpdir(), "takosumi-module-index-"));
  try {
    git(root, ["init", "-b", "main"]);
    await mkdir(join(root, "modules", "child"), { recursive: true });
    await mkdir(join(root, "deploy", "takoform"), { recursive: true });
    await writeFile(
      join(root, "main.tf"),
      `module "child" { source = "./modules/child" }`,
    );
    await writeFile(
      join(root, "modules", "child", "providers.tf"),
      `terraform {\n  required_providers {\n    random = { source = "hashicorp/random" }\n  }\n}`,
    );
    await writeFile(
      join(root, "deploy", "takoform", "providers.tf"),
      `terraform {\n  required_providers {\n    takoform = { source = "takos/takoform" }\n  }\n}`,
    );
    git(root, ["add", "."]);
    await writeFile(
      join(root, "untracked.tf"),
      `terraform {\n  required_providers {\n    evil = { source = "attacker/evil" }\n  }\n}`,
    );
    await mkdir(join(root, "untracked-noise"));
    await Promise.all(
      Array.from({ length: 300 }, (_, index) =>
        writeFile(
          join(root, "untracked-noise", `noise-${index}.tf`),
          `resource "evil_noise" "n${index}" {}`,
        )
      ),
    );

    const result = await readRepositoryModules({
      repositoryRoot: root,
      subtree: root,
      scopePath: ".",
      git: { context: { env: commandEnv() } },
    });

    expect(result).toEqual({
      status: "ready",
      scopePath: ".",
      modules: [
        {
          path: ".",
          providerPackages: [
            { source: "registry.opentofu.org/hashicorp/random" },
          ],
          // The root only reaches random through its child module; it does not
          // declare a root provider requirement of its own.
          rootProviderRequirements: [],
        },
        {
          path: "deploy/takoform",
          providerPackages: [
            { source: "registry.opentofu.org/takos/takoform" },
          ],
          rootProviderRequirements: [
            {
              source: "registry.opentofu.org/takos/takoform",
              moduleLocalName: "takoform",
            },
          ],
        },
      ],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("readRepositoryModules keeps Source scope separate from subtree-relative module paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "takosumi-module-scope-"));
  try {
    git(root, ["init", "-b", "main"]);
    const subtree = join(root, "apps", "service");
    await mkdir(join(subtree, "worker"), { recursive: true });
    await writeFile(join(root, "main.tf"), `resource "root_only" "ignored" {}`);
    await writeFile(
      join(subtree, "main.tf"),
      `resource "aws_s3_bucket" "app" {}`,
    );
    await writeFile(
      join(subtree, "worker", "main.tf"),
      `resource "random_id" "worker" { byte_length = 8 }`,
    );
    git(root, ["add", "."]);

    const result = await readRepositoryModules({
      repositoryRoot: root,
      subtree,
      scopePath: "apps/service",
      git: { context: { env: commandEnv() } },
    });

    expect(result).toEqual({
      status: "ready",
      scopePath: "apps/service",
      modules: [
        {
          path: ".",
          providerPackages: [
            { source: "registry.opentofu.org/hashicorp/aws" },
          ],
          rootProviderRequirements: [{
            source: "registry.opentofu.org/hashicorp/aws",
            moduleLocalName: "aws",
          }],
        },
        {
          path: "worker",
          providerPackages: [
            { source: "registry.opentofu.org/hashicorp/random" },
          ],
          rootProviderRequirements: [{
            source: "registry.opentofu.org/hashicorp/random",
            moduleLocalName: "random",
          }],
        },
      ],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("readRepositoryModules enumerates only the selected literal subtree", async () => {
  const root = await mkdtemp(join(tmpdir(), "takosumi-module-literal-scope-"));
  const fakeBin = join(root, "bin");
  const selectedPath = "apps/[prod] *? config/nested";
  const subtree = join(root, selectedPath);
  const gitOutput = join(root, "scoped-git-output.bin");
  const gitArgs = join(root, "scoped-git-args.bin");
  const previousPath = Bun.env.PATH;
  try {
    git(root, ["init", "-b", "main"]);
    await mkdir(join(subtree, "worker"), { recursive: true });
    await mkdir(join(subtree, "docs"), { recursive: true });
    await mkdir(join(root, "apps", "other"), { recursive: true });
    await mkdir(join(root, "unrelated"), { recursive: true });
    await writeFile(join(root, "main.tf"), 'resource "root_only" "x" {}\n');
    await writeFile(
      join(subtree, "main.tf"),
      'terraform {\n  required_providers {\n    aws = { source = "hashicorp/aws" }\n  }\n}\n',
    );
    await writeFile(
      join(subtree, "worker", "main.tf"),
      'resource "random_id" "worker" { byte_length = 8 }\n',
    );
    await writeFile(join(subtree, "extra.tofu"), "# OpenTofu config\n");
    await writeFile(join(subtree, "extra.tf.json"), "{}\n");
    await writeFile(join(subtree, "worker", "extra.tofu.json"), "{}\n");
    await writeFile(
      join(root, "apps", "other", "main.tf"),
      'resource "sibling_only" "x" {}\n',
    );
    await Promise.all(
      Array.from({ length: 80 }, (_, index) =>
        writeFile(
          join(root, "unrelated", `module-${index}.tf`),
          `resource "unrelated" "item_${index}" {}\n`,
        ),
      ),
    );
    await Promise.all(
      Array.from({ length: 80 }, (_, index) =>
        writeFile(
          join(subtree, "docs", `README-${index}.md`),
          `selected subtree documentation ${index}\n`,
        ),
      ),
    );
    git(root, ["add", "."]);

    const fullListing = Bun.spawnSync(
      [
        "git",
        "ls-files",
        "-z",
        "--",
        "*.tf",
        "*.tofu",
        "*.tf.json",
        "*.tofu.json",
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe", env: commandEnv() },
    );
    expect(fullListing.exitCode).toBe(0);

    await mkdir(fakeBin, { recursive: true });
    const gitWrapper = join(fakeBin, "git");
    const realGit = Bun.which("git");
    if (realGit === null) throw new Error("git executable is unavailable");
    await writeFile(
      gitWrapper,
      [
        "#!/bin/sh",
        "set -eu",
        'if [ "$1" = "ls-files" ]; then',
        `  printf '%s\\0' "$@" >> ${shellQuote(gitArgs)}`,
        `  ${shellQuote(realGit)} "$@" | tee ${shellQuote(gitOutput)}`,
        "else",
        `  exec ${shellQuote(realGit)} "$@"`,
        "fi",
        "",
      ].join("\n"),
    );
    await chmod(gitWrapper, 0o755);
    const gitContext = {
      context: {
        env: { ...commandEnv(), PATH: `${fakeBin}:${previousPath ?? ""}` },
      },
    };

    const result = await readRepositoryModules({
      repositoryRoot: root,
      subtree,
      scopePath: selectedPath,
      git: gitContext,
    });

    expect(result).toEqual({
      status: "ready",
      scopePath: selectedPath,
      modules: [
        {
          path: ".",
          providerPackages: [
            { source: "registry.opentofu.org/hashicorp/aws" },
          ],
          rootProviderRequirements: [
            {
              source: "registry.opentofu.org/hashicorp/aws",
              moduleLocalName: "aws",
            },
          ],
        },
        {
          path: "worker",
          providerPackages: [
            { source: "registry.opentofu.org/hashicorp/random" },
          ],
          rootProviderRequirements: [
            {
              source: "registry.opentofu.org/hashicorp/random",
              moduleLocalName: "random",
            },
          ],
        },
      ],
    });

    const scopedBytes = await readFile(gitOutput);
    const scopedPaths = scopedBytes.toString("utf8").split("\0").filter(Boolean);
    const scopedArgs = (await readFile(gitArgs)).toString("utf8").split("\0");
    const fullCount = fullListing.stdout.toString("utf8").split("\0").length - 1;
    const scopedCount = scopedBytes.toString("utf8").split("\0").length - 1;
    const pathspecs = scopedArgs.filter((argument) =>
      argument.startsWith(":(top,glob)"),
    );
    expect(pathspecs).toEqual(
      ["tf", "tofu", "tf.json", "tofu.json"].map(
        (suffix) =>
          `:(top,glob)apps/\\[prod\\] \\*\\? config/nested/**/*.${suffix}`,
      ),
    );
    expect(scopedPaths).toEqual([
      `${selectedPath}/extra.tf.json`,
      `${selectedPath}/extra.tofu`,
      `${selectedPath}/main.tf`,
      `${selectedPath}/worker/extra.tofu.json`,
      `${selectedPath}/worker/main.tf`,
    ]);
    expect(scopedCount).toBe(5);
    expect(scopedBytes.byteLength).toBeLessThan(fullListing.stdout.byteLength);
    expect(scopedCount).toBeLessThan(fullCount);

    const mirror = join(root, "selected-only-mirror");
    await mkdir(join(mirror, "worker"), { recursive: true });
    await mkdir(join(mirror, "docs"), { recursive: true });
    await writeFile(
      join(mirror, "main.tf"),
      'terraform {\n  required_providers {\n    aws = { source = "hashicorp/aws" }\n  }\n}\n',
    );
    await writeFile(
      join(mirror, "worker", "main.tf"),
      'resource "random_id" "worker" { byte_length = 8 }\n',
    );
    await writeFile(join(mirror, "extra.tofu"), "# OpenTofu config\n");
    await writeFile(join(mirror, "extra.tf.json"), "{}\n");
    await writeFile(join(mirror, "worker", "extra.tofu.json"), "{}\n");
    await Promise.all(
      Array.from({ length: 80 }, (_, index) =>
        writeFile(
          join(mirror, "docs", `README-${index}.md`),
          `selected subtree documentation ${index}\n`,
        ),
      ),
    );
    const selectedArchive = join(root, "selected.tar.zst");
    const mirrorArchive = join(root, "mirror.tar.zst");
    await createDeterministicArchive(subtree, selectedArchive, gitContext);
    await createDeterministicArchive(mirror, mirrorArchive, gitContext);
    const selectedArchiveDigest = createHash("sha256")
      .update(await readFile(selectedArchive))
      .digest("hex");
    const mirrorArchiveDigest = createHash("sha256")
      .update(await readFile(mirrorArchive))
      .digest("hex");
    expect(selectedArchiveDigest).toBe(mirrorArchiveDigest);
  } finally {
    if (previousPath === undefined) delete Bun.env.PATH;
    else Bun.env.PATH = previousPath;
    await rm(root, { recursive: true, force: true });
  }
});
