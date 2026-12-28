import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const sourceModule = pathToFileURL(
  resolve(import.meta.dir, "../../runner/lib/source_sync.ts"),
).href;

async function runOutputCapScenario(input: {
  readonly mode:
    | "stable_tag_flood_stdout"
    | "stable_tag_flood_stderr"
    | "stable_tag_valid"
    | "resolve_ref_flood_stdout"
    | "resolve_ref_flood_stderr"
    | "resolve_ref_valid"
    | "fetch_flood_stderr";
}): Promise<{
  readonly error: string | null;
  readonly tag: string | null;
  readonly commit: string | null;
  readonly invocations: number;
}> {
  const root = await mkdtemp(join(tmpdir(), "source-output-cap-"));
  try {
    const bin = join(root, "bin");
    await mkdir(bin);
    await mkdir(join(root, "home"), { recursive: true });
    const countFile = join(root, "invocations.txt");
    const gitShim = join(root, "git-shim.ts");
    const validCommit = "a".repeat(40);
    await writeFile(
      gitShim,
      `
      import { appendFileSync } from "node:fs";
      const args = process.argv.slice(2);
      const mode = ${JSON.stringify(input.mode)};
      if (args[0] === "--version") {
        process.stdout.write("git version 2.43.0\\n");
        process.exit(0);
      }
      if (args[0] === "init" || args[0] === "remote") {
        process.exit(0);
      }
      appendFileSync(${JSON.stringify(countFile)}, args[0] + "\\n");
      async function flood(stream: NodeJS.WriteStream, data: string, count: number) {
        stream.on("error", () => process.exit(1));
        for (let i = 0; i < count; i += 1) {
          await new Promise<void>((resolve) => {
            stream.write(data, () => resolve());
          });
        }
      }
      const chunk = "${validCommit}\\trefs/tags/v1.0.0\\n".repeat(2000);
      if (mode === "stable_tag_flood_stdout" || mode === "resolve_ref_flood_stdout") {
        await flood(process.stdout, chunk, 400);
        process.exit(0);
      }
      if (mode === "stable_tag_flood_stderr" || mode === "resolve_ref_flood_stderr" || mode === "fetch_flood_stderr") {
        const stderrChunk = ("remote: " + "x".repeat(4096) + "\\n").repeat(32);
        await flood(process.stderr, stderrChunk, 64);
        process.exit(1);
      }
      if (mode === "stable_tag_valid") {
        process.stdout.write("${validCommit}\\trefs/tags/v2.1.0\\n");
        process.exit(0);
      }
      if (mode === "resolve_ref_valid") {
        process.stdout.write("${validCommit}\\trefs/heads/main\\n");
        process.exit(0);
      }
      process.exit(0);
      `,
    );
    await writeFile(
      join(bin, "git"),
      `#!/bin/sh\nexec '${process.execPath}' '${gitShim}' "$@"\n`,
    );
    await chmod(join(bin, "git"), 0o700);

    const program = `
      import { mock } from "bun:test";
      import { readFile } from "node:fs/promises";
      const policyUrl = ${JSON.stringify(sourceModule.replace("source_sync.ts", "policy.ts"))};
      const policy = await import(policyUrl);
      const validate = policy.assertResolvedHostNotBlocked;
      mock.module(policyUrl, () => ({
        ...policy,
        assertResolvedHostNotBlocked: (host, label, selected) =>
          validate(host, label, selected ?? (async () => ["93.184.216.34"])),
      }));
      const runtimeUrl = ${JSON.stringify(sourceModule.replace("source_sync.ts", "git_curl_runtime.ts"))};
      mock.module(runtimeUrl, () => ({
        readGitCurlRuntime: async () => ({ versionNumber: 0x073b00, ipv6: true }),
      }));
      const {
        runStableSemverTagResolution,
        resolveSourceRef,
        shallowCloneAtCommit,
        prepareSourceGitContext,
      } = await import(${JSON.stringify(sourceModule)});
      const mode = ${JSON.stringify(input.mode)};
      let error = null;
      let tag = null;
      let commit = null;
      try {
        if (mode.startsWith("stable_tag_")) {
          const out = await runStableSemverTagResolution("cap_tags", {
            url: "https://git.example.test/repo.git",
          });
          tag = typeof out.tag === "string" ? out.tag : null;
          commit = typeof out.commit === "string" ? out.commit : null;
        } else {
          const source = { url: "https://git.example.test/repo.git", ref: "main", path: "." };
          const git = await prepareSourceGitContext(
            source,
            { env: {}, files: [] },
            ${JSON.stringify(join(root, "creds"))},
            undefined,
            undefined,
            ["93.184.216.34"],
          );
          if (mode.startsWith("resolve_ref_")) {
            const out = await resolveSourceRef(source, git);
            commit = out.commit;
          } else {
            await shallowCloneAtCommit(
              source,
              ${JSON.stringify(validCommit)},
              ${JSON.stringify(join(root, "clone"))},
              git,
            );
          }
        }
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
      }
      const rawCount = await readFile(${JSON.stringify(countFile)}, "utf8").catch(() => "");
      const invocations = rawCount.trim() ? rawCount.trim().split("\\n").length : 0;
      console.log(JSON.stringify({ error, tag, commit, invocations }));
    `;
    const result = Bun.spawnSync(
      [process.execPath, "--no-env-file", "-e", program],
      {
        env: {
          PATH: `${bin}:/usr/bin:/bin`,
          HOME: join(root, "home"),
          TMPDIR: root,
          BUN_RUNTIME_TRANSPILER_CACHE_PATH: join(root, "cache"),
          TAKOSUMI_OPENTOFU_RUN_ROOT: join(root, "runs"),
          LANG: "C.UTF-8",
          TZ: "UTC",
          CI: "1",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(result.exitCode, new TextDecoder().decode(result.stderr)).toBe(0);
    return JSON.parse(new TextDecoder().decode(result.stdout));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("stable tag discovery terminates streaming git ls-remote when stdout or stderr exceeds cap without retrying", async () => {
  for (const mode of ["stable_tag_flood_stdout", "stable_tag_flood_stderr"] as const) {
    const result = await runOutputCapScenario({ mode });
    expect(result.error, mode).toBe(
      "public Git tag discovery output exceeds the safe limit",
    );
    expect(result.invocations, mode).toBe(1);
  }
  const ok = await runOutputCapScenario({ mode: "stable_tag_valid" });
  expect(ok.error).toBeNull();
  expect(ok.tag).toBe("v2.1.0");
  expect(ok.invocations).toBe(1);
});

test("resolveSourceRef terminates streaming git ls-remote when stdout or stderr exceeds cap without retrying", async () => {
  for (const mode of ["resolve_ref_flood_stdout", "resolve_ref_flood_stderr"] as const) {
    const result = await runOutputCapScenario({ mode });
    expect(result.error, mode).toContain("command output exceeds");
    expect(result.invocations, mode).toBe(1);
  }
  const ok = await runOutputCapScenario({ mode: "resolve_ref_valid" });
  expect(ok.error).toBeNull();
  expect(ok.commit).toBe("a".repeat(40));
  expect(ok.invocations).toBe(1);
});

test("shallowCloneAtCommit terminates streaming git fetch when remote stderr exceeds cap", async () => {
  const result = await runOutputCapScenario({ mode: "fetch_flood_stderr" });
  expect(result.error).toContain("command output exceeds");
  // One attempt for sha fetch + one fallback attempt for ref fetch (no transient retries on cap violation).
  expect(result.invocations).toBe(2);
});
