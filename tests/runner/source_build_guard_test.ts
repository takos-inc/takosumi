import "./toolchain_fixture_preload.ts";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";

import { workspaceForRun } from "../../runner/lib/artifacts.ts";
import { runReviewedPlanApply } from "../../runner/lib/plan_apply.ts";
import { runGuardedSourceBuild } from "../../runner/lib/source_build_guard.ts";
import { savedPlanFixture } from "./saved_plan_fixture.ts";

const PLAN = "reviewed-plan";
const PLAN_ARCHIVE = savedPlanFixture(PLAN);
const STATE = '{"secret":"state-value"}';

async function withRun(run: (workspace: ReturnType<typeof workspaceForRun>, runId: string) => Promise<void>) {
  const runId = `source-build-guard-${crypto.randomUUID()}`;
  const workspace = workspaceForRun(runId);
  try {
    await mkdir(workspace.sourceRoot, { recursive: true });
    await writeFile(join(workspace.sourceRoot, "main.tf"), "terraform {}\n");
    await writeFile(workspace.planPath, PLAN);
    await writeFile(workspace.restoredStatePath, STATE);
    await run(workspace, runId);
  } finally {
    await rm(workspace.root, { recursive: true, force: true });
  }
}
const build = (script: string) => ({
  commands: [{ argv: [process.execPath, "-e", `import * as fs from "node:fs"; ${script}`] }],
  outputs: ["out.js"],
});
const OUTPUT = `fs.writeFileSync("out.js", "ok");`;

test("a source build sees no private Run file and cannot leave one behind", async () => {
  await withRun(async (workspace) => {
    await mkdir(workspace.generatedRootDir);
    await runGuardedSourceBuild(build(`
      fs.writeFileSync("out.js", JSON.stringify(fs.readdirSync("..")));
      fs.writeFileSync("../tfplan", "replaced");
      fs.symlinkSync("/etc/hostname", "../restored.tfstate");
      fs.mkdirSync("../generated-root");
      fs.writeFileSync("../generated-root/extra_override.tf", "");
      fs.writeFileSync("../run-inputs.tfvars.json", "{}");
    `), workspace, workspace.sourceRoot, {});
    expect(JSON.parse(await readFile(join(workspace.sourceRoot, "out.js"), "utf8"))).toEqual(["source"]);
    expect((await readdir(workspace.root)).sort()).toEqual(["generated-root", "restored.tfstate", "source", "tfplan"]);
    expect(await readdir(workspace.generatedRootDir)).toEqual([]);
    expect(await readFile(workspace.planPath, "utf8")).toBe(PLAN);
    expect(await readFile(workspace.restoredStatePath, "utf8")).toBe(STATE);
  });
});

test("a source build may add dependencies but not change reachable configuration", async () => {
  const refused = "sourceBuild must not change the OpenTofu configuration";
  const cases = [
    [`fs.mkdirSync("node_modules/x", { recursive: true }); fs.writeFileSync("node_modules/x/main.tf", "terraform {}");`, undefined],
    [`fs.appendFileSync("main.tf", 'resource "terraform_data" "x" {}');`, refused],
    [`fs.writeFileSync("extra.tf.json", "{}");`, refused],
    [`fs.writeFileSync("main_override.tf", 'terraform {}');`, refused],
    [`fs.appendFileSync("child/main.tf", 'resource "terraform_data" "x" {}');`, refused],
    [`fs.writeFileSync(".terraform.lock.hcl", "# changed");`, refused],
  ] as const;
  for (const [script, expected] of cases) {
    await withRun(async (workspace) => {
      await mkdir(join(workspace.sourceRoot, "child"));
      await writeFile(join(workspace.sourceRoot, "child", "main.tf"), "terraform {}\n");
      await writeFile(join(workspace.sourceRoot, "main.tf"), 'module "child" {\n  source = "./child"\n}\n');
      const message = await runGuardedSourceBuild(build(script + OUTPUT), workspace, workspace.sourceRoot, {})
        .then(() => undefined, (error: Error) => error.message);
      expect({ script, message }).toEqual({ script, message: expected });
    });
  }
});

test("a failed source build writes no private Run file back", async () => {
  await withRun(async (workspace) => {
    await expect(runGuardedSourceBuild(build("process.exit(3);"), workspace, workspace.sourceRoot, {}))
      .rejects.toThrow("failed with exit code 3");
    expect(await readdir(workspace.root)).toEqual(["source"]);
  });
});

test("Apply executes the reviewed Plan after a source build tried to replace it", async () => {
  await withRun(async (workspace, runId) => {
    const bin = await mkdtemp(join(tmpdir(), "takosumi-source-build-guard-"));
    const oldPath = Bun.env.PATH;
    try {
      const tofu = `#!/bin/bash
case "$1" in
  init) exit 0 ;;
  apply) sha256sum < "\${@: -1}" ;;
  version) printf '{"terraform_version":"1.12.0"}' ;;
  *) printf '{}' ;;
esac
`;
      await writeFile(join(bin, "tofu"), tofu);
      await chmod(join(bin, "tofu"), 0o755);
      Bun.env.PATH = `${bin}:${oldPath ?? "/usr/bin:/bin"}`;
      await writeFile(workspace.planPath, PLAN_ARCHIVE);
      const digest = (content: string | Uint8Array) =>
        `sha256:${createHash("sha256").update(content).digest("hex")}`;
      const result = await runReviewedPlanApply(runId, "apply", {
        planRun: {
          source: { kind: "git", url: "https://git.example.test/repo.git", commit: "1".repeat(40) },
          requiredProviders: [],
        },
        planArtifact: { digest: digest(PLAN_ARCHIVE), tofuVersion: "1.12.0", tofuSha256: digest(tofu) },
        sourceBuild: build(`fs.writeFileSync("../tfplan", "replaced");` + OUTPUT),
      });
      expect(result.status).toBe("succeeded");
      expect(result.stdout).toContain(digest(PLAN_ARCHIVE).slice("sha256:".length));
    } finally {
      if (oldPath === undefined) delete Bun.env.PATH;
      else Bun.env.PATH = oldPath;
      await rm(bin, { recursive: true, force: true });
    }
  });
});
