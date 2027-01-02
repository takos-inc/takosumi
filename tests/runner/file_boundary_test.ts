import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { probeFileBoundary } from "../../runner/lib/file_boundary.ts";

// The image proof is tests/proofs/runner-file-boundary-proof.ts. These tests
// cover the rules around it on any host. A Runner keeps one decision for its
// process, so each case runs in a process of its own.
const LIB = join(import.meta.dir, "../../runner/lib");
let root: string;
let bare: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "takosumi-file-boundary-test-"));
  // A PATH without `unshare`, as on a host that cannot make the mount tree.
  bare = join(root, "bare");
  await mkdir(bare);
  for (const name of ["sh", "env", "tofu"]) {
    await symlink(name === "tofu" ? join(root, "bin/tofu") : Bun.which(name)!, join(bare, name));
  }
  await mkdir(join(root, "bin"));
  await writeFile(join(root, "bin/tofu"), FAKE_TOFU);
  await chmod(join(root, "bin/tofu"), 0o755);
});
afterAll(async () => await rm(root, { recursive: true, force: true }));

/** Writes what a command can see into its working directory. */
const FAKE_TOFU = `#!/bin/sh
can() { if "$@" >/dev/null 2>&1; then echo yes; else echo no; fi; }
{
  echo "own=$(cat own.txt)"
  echo "credential=$(cat "$TOKEN_FILE" 2>/dev/null)"
  echo "credentials_listed=$(can ls "$(dirname "$(dirname "$TOKEN_FILE")")")"
  echo "other_run=$(can cat "$OTHER_RUN")"
  echo "proc=$(can cat /proc/self/environ)"
  echo "accounts=$(can cat /etc/passwd)"
  echo "root_listed=$(can ls /)"
  echo "temporary=$(can touch "$TMPDIR/file")"
  echo "umask=$(umask)"
  echo "environment=$TOKEN"
} > seen.txt
for argument in "$@"; do last=$argument; done
[ "$1" != plan ] || [ -n "$FAIL" ] || echo saved > "$last"
[ -z "$FAIL" ]
`;

async function runner(script: string, env: Record<string, string>) {
  const child = Bun.spawn([process.execPath, "-e", script], {
    cwd: root,
    env: { PATH: `${join(root, "bin")}:${process.env.PATH}`, HOME: root, TMPDIR: root, ...env },
    stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  return { stdout, stderr, code };
}

const INITIALIZE = `
  const boundary = await import(${JSON.stringify(join(LIB, "file_boundary.ts"))});
  await boundary.initializeRunnerFileBoundary();
  console.log("active", boundary.runnerFileBoundaryActive());
`;

test("a Runner without support continues and tells its operator", async () => {
  const result = await runner(INITIALIZE, { PATH: bare });
  expect(result).toMatchObject({ code: 0, stdout: "active false\n" });
  expect(result.stderr).toContain("WARNING: The Runner file boundary is not available");
  expect(result.stderr).toContain("docs/operations/runner-sandbox-security.md");
});

test("a Runner that requires the boundary does not start without it", async () => {
  const result = await runner(INITIALIZE, { PATH: bare, TAKOSUMI_RUNNER_FILE_BOUNDARY: "required" });
  expect(result.code).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("The Runner file boundary is required but not available");

  const entrypoint = Bun.spawnSync([process.execPath, join(LIB, "../entrypoint.ts")], {
    env: { PATH: bare, HOME: root, TMPDIR: root, PORT: "0", TAKOSUMI_RUNNER_FILE_BOUNDARY: "required" },
    timeout: 60_000,
  });
  expect(entrypoint.exitCode).toBe(1);
  expect(entrypoint.stderr.toString()).toContain("runner startup refused");
});

test("an unknown setting is refused and not read as off", async () => {
  const result = await runner(INITIALIZE, { TAKOSUMI_RUNNER_FILE_BOUNDARY: "off" });
  expect(result.code).not.toBe(0);
});

test("a required boundary that was never set up refuses the command", async () => {
  const result = await runner(`
    const { runOpenTofuCommand } = await import(${JSON.stringify(join(LIB, "exec.ts"))});
    await runOpenTofuCommand(["tofu", "plan"], { cwd: ${JSON.stringify(root)} });
  `, { TAKOSUMI_RUNNER_FILE_BOUNDARY: "required" });
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("The Runner file boundary is required but not available");
  expect(await Bun.file(join(root, "seen.txt")).exists()).toBe(false);
});

/** Runs the fake OpenTofu through the Runner's one command path. */
async function plan(name: string, env: Record<string, string>) {
  const run = join(root, name);
  const home = join(run, "home");
  const credentials = join(run, "credentials", "random-name");
  for (const directory of [home, credentials, join(run, "module"), join(run, "other")]) {
    await mkdir(directory, { recursive: true });
  }
  await writeFile(join(credentials, "token"), "MARK_FILE");
  await writeFile(join(run, "module/own.txt"), "own");
  await writeFile(join(run, "other/state"), "MARK_OTHER");
  const result = await runner(`
    const boundary = await import(${JSON.stringify(join(LIB, "file_boundary.ts"))});
    const { runOpenTofuCommand } = await import(${JSON.stringify(join(LIB, "exec.ts"))});
    await boundary.initializeRunnerFileBoundary();
    const result = await runOpenTofuCommand(["tofu", "plan", "-out", ${JSON.stringify(join(run, "tfplan"))}], {
      cwd: ${JSON.stringify(join(run, "module"))},
      context: {
        env: {
          PATH: Bun.env.PATH, HOME: ${JSON.stringify(home)}, TOKEN: "MARK_ENV",
          TOKEN_FILE: ${JSON.stringify(join(credentials, "token"))},
          OTHER_RUN: ${JSON.stringify(join(run, "other/state"))},
          FAIL: Bun.env.FAIL ?? "",
        },
        credentialDirectory: ${JSON.stringify(credentials)},
      },
    });
    console.log(result.exitCode, result.stderr);
  `, env);
  const seen = await readFile(join(run, "module/seen.txt"), "utf8").catch(() => "");
  return { ...result, plan: join(run, "tfplan"), seen: Object.fromEntries(seen.trim().split("\n").map((line) => line.split("="))) };
}

test("a command sees its own files and its credential, and nothing else", async () => {
  const support = await probeFileBoundary();
  if (!support.available) {
    // This host cannot make the mount tree. The Runner must say so and refuse.
    expect(support.reason).not.toBe("");
    const refused = await plan("refused", { TAKOSUMI_RUNNER_FILE_BOUNDARY: "required" });
    expect(refused.code).not.toBe(0);
    expect(refused.seen).toEqual({ "": undefined });
    return;
  }
  const result = await plan("confined", { TAKOSUMI_RUNNER_FILE_BOUNDARY: "required" });
  expect(result).toMatchObject({ code: 0, stdout: "0 \n" });
  expect(result.seen).toEqual({
    own: "own", credential: "MARK_FILE", environment: "MARK_ENV", temporary: "yes", umask: "0022",
    credentials_listed: "no", other_run: "no", proc: "no", accounts: "no", root_listed: "no",
  });
  expect(await readFile(result.plan, "utf8")).toBe("saved\n");

  // An operator can add a path for a provider that needs a file of the host.
  const added = await plan("added", {
    TAKOSUMI_RUNNER_FILE_BOUNDARY: "required",
    TAKOSUMI_RUNNER_FILE_BOUNDARY_PATHS: join(root, "added/other/state"),
  });
  expect(added.seen.other_run).toBe("yes");

  // A failed Plan leaves no empty file that looks like a saved one.
  const failed = await plan("failed", { TAKOSUMI_RUNNER_FILE_BOUNDARY: "required", FAIL: "1" });
  expect(failed.stdout).toStartWith("1 ");
  expect(await stat(failed.plan).catch(() => undefined)).toBeUndefined();
});
