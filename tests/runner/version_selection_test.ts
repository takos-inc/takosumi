import { afterAll, describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOpenTofuCommand } from "../../runner/lib/exec.ts";
import { requiredProviderSourcesFromTerraformTree } from "../../runner/lib/providers.ts";
import { materializeRemoteModules } from "../../runner/lib/remote_modules.ts";
import { materializeGeneratedRootFromModule } from "../../runner/lib/generated_root_workspace.ts";
import type { RunWorkspace } from "../../runner/lib/types.ts";
import { normalizePlanArtifact } from "../../core/domains/deploy-control/projection.ts";
import {
  approvedOpenTofuToolchains,
  selectOpenTofuToolchain,
  selectedOpenTofu,
  withSelectedOpenTofu,
} from "../../runner/lib/version_selection.ts";

const scratch: string[] = [];
afterAll(async () => {
  await Promise.all(scratch.map((path) => rm(path, { recursive: true, force: true })));
});

describe("reviewed OpenTofu CLI selection", () => {
  test("the control Plan artifact retains the selected version and digest", async () => {
    const selected = await selectOpenTofuToolchain({ requirements: [] });
    const digest = `sha256:${"a".repeat(64)}`;
    const artifact = normalizePlanArtifact({
      artifact: {
        kind: "runner-local",
        ref: "runner-local://plan/tfplan",
        digest,
        tofuVersion: selected.version,
        tofuSha256: selected.sha256,
      },
      planDigest: digest,
      now: Date.now(),
    });
    expect(artifact.tofuVersion).toBe(selected.version);
    expect(artifact.tofuSha256).toBe(selected.sha256);
    expect(() => normalizePlanArtifact({
      artifact: { ...artifact, tofuSha256: undefined },
      planDigest: digest,
      now: Date.now(),
    })).toThrow(/executable identity is invalid/);
  });

  test("selects the installed compatible binary and rejects conflicting versions", async () => {
    const installed = await selectOpenTofuToolchain({ requirements: [] });
    const selected = await selectOpenTofuToolchain({
      requirements: [
        { path: "versions.tf", constraint: `>= ${installed.version}` },
        { path: "child/versions.tf", constraint: `= ${installed.version}` },
      ],
    });
    expect(selected.path).toBe(installed.path);
    expect(selected.version).toBe(installed.version);
    expect(selected.sha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(selectedOpenTofu({ ...withSelectedOpenTofu({ env: {} }, selected) })).toEqual(selected);
    await expect(selectOpenTofuToolchain({
      requirements: [],
      reviewed: { version: selected.version, sha256: `sha256:${"0".repeat(64)}` },
    })).rejects.toThrow(/No approved OpenTofu executable satisfies/);
    await expect(runOpenTofuCommand(["tofu", "version", "-json"], {
      cwd: "/",
      context: withSelectedOpenTofu({ env: {} }, {
        ...selected,
        sha256: `sha256:${"0".repeat(64)}`,
      }),
    })).rejects.toThrow(/changed after review/);
    await expect(selectOpenTofuToolchain({
      requirements: [{ path: "child/versions.tf", constraint: ">= 999.0.0" }],
    })).rejects.toThrow(/No approved OpenTofu executable satisfies/);
  });

  test("selects a canonical, immutable system executable independently of the caller's PATH", async () => {
    const oldPath = Bun.env.PATH;
    const dir = await mkdtemp(join(tmpdir(), "takosumi-untrusted-tofu-"));
    scratch.push(dir);
    await writeFile(join(dir, "tofu"), "#!/bin/sh\nexit 97\n", { mode: 0o755 });
    try {
      Bun.env.PATH = dir;
      const selected = await selectOpenTofuToolchain({ requirements: [] });
      const installed = await Promise.all(["/usr/bin/tofu", "/usr/local/bin/tofu"].map(
        (file) => realpath(file).catch(() => undefined),
      ));
      expect(installed).toContain(selected.path);
      expect(selected.path).not.toContain(dir);
      const info = await lstat(selected.path);
      expect(info.uid).toBe(0);
      expect(info.isFile()).toBe(true);
      expect(info.mode & 0o022).toBe(0);
    } finally {
      if (oldPath === undefined) delete Bun.env.PATH;
      else Bun.env.PATH = oldPath;
    }
  });

  test("operator catalog accepts only fixed immutable paths and exact hashes", () => {
    expect(approvedOpenTofuToolchains("[]")).toEqual([]);
    expect(() => approvedOpenTofuToolchains(JSON.stringify([{
      version: "1.12.3", path: "./tofu", sha256: `sha256:${"a".repeat(64)}`,
    }]))).toThrow(/catalog is invalid/);
    expect(() => approvedOpenTofuToolchains(JSON.stringify([{
      version: "1.12.3", path: "/opt/opentofu/toolchains/1.12.3/tofu", sha256: "sha256:bad",
    }]))).toThrow(/catalog is invalid/);
  });

  test("one real root and reachable child run init, plan, show and apply with the selected CLI", async () => {
    const installed = await selectOpenTofuToolchain({ requirements: [] });
    const dir = await mkdtemp(join(tmpdir(), "takosumi-tofu-version-"));
    scratch.push(dir);
    await mkdir(join(dir, "child"));
    await writeFile(join(dir, "child", "main.tf"), [
      `terraform { required_version = "= ${installed.version}" }`,
      'output "selected" { value = "same-cli" }',
      "",
    ].join("\n"));
    await writeFile(join(dir, "main.tf"), [
      `terraform { required_version = "= ${installed.version}" }`,
      'module "child" { source = "./child" }',
      'output "selected" { value = module.child.selected }',
      "",
    ].join("\n"));
    const scan = await requiredProviderSourcesFromTerraformTree(dir);
    expect(scan.complete).toBe(true);
    expect(scan.requiredVersions).toHaveLength(2);
    const selected = await selectOpenTofuToolchain({
      requirements: scan.requiredVersions,
    });
    const context = withSelectedOpenTofu({
      env: {
        PATH: "/usr/bin:/bin",
        TF_CLI_CONFIG_FILE: "/dev/null",
        TF_IN_AUTOMATION: "1",
        TF_INPUT: "0",
      },
      timeoutMs: 30_000,
    }, selected);
    const run = (args: string[]) => runOpenTofuCommand(["tofu", ...args], { cwd: dir, context });
    expect((await run(["init", "-backend=false", "-input=false", "-no-color"])).exitCode).toBe(0);
    expect((await run(["plan", "-input=false", "-no-color", "-out=tfplan"])).exitCode).toBe(0);
    const shown = await run(["show", "-json", "tfplan"]);
    expect(shown.exitCode).toBe(0);
    expect((JSON.parse(shown.stdout) as { terraform_version: string }).terraform_version)
      .toBe(selected.version);
    expect((await run(["apply", "-input=false", "-no-color", "tfplan"])).exitCode).toBe(0);
    const output = await run(["output", "-json"]);
    expect(output.exitCode).toBe(0);
    expect(output.stdout).toContain("same-cli");
  }, 30_000);

  test("locked remote child constraints participate in selection and init cannot refetch", async () => {
    const installed = await selectOpenTofuToolchain({ requirements: [] });
    const dir = await mkdtemp(join(tmpdir(), "takosumi-tofu-locked-child-"));
    scratch.push(dir);
    const commit = "a".repeat(40);
    await writeFile(join(dir, "main.tf"), [
      `module "remote" { source = "git::https://example.test/child.git?ref=${commit}" }`,
      'output "selected" { value = module.remote.selected }',
      "",
    ].join("\n"));
    await materializeRemoteModules({
      snapshotRoot: dir,
      cloneGit: async ({ ref, destination }) => {
        expect(ref).toBe(commit);
        await mkdir(destination, { recursive: true });
        await writeFile(join(destination, "main.tf"), [
          `terraform { required_version = "= ${installed.version}" }`,
          'output "selected" { value = "locked-child" }',
          "",
        ].join("\n"));
        return { resolvedCommit: commit };
      },
    });
    const scan = await requiredProviderSourcesFromTerraformTree(dir);
    expect(scan.complete).toBe(true);
    expect(scan.remoteModulesLocked).toBe(true);
    expect(scan.requiredVersions).toEqual([{
      path: ".terraform/modules/remote/main.tf",
      constraint: `= ${installed.version}`,
    }]);
    const selected = await selectOpenTofuToolchain({ requirements: scan.requiredVersions });
    const context = withSelectedOpenTofu({
      env: {
        PATH: "/usr/bin:/bin",
        TF_CLI_CONFIG_FILE: "/dev/null",
        TF_IN_AUTOMATION: "1",
        TF_INPUT: "0",
      },
      timeoutMs: 30_000,
    }, selected);
    const run = (args: string[]) => runOpenTofuCommand(["tofu", ...args], { cwd: dir, context });
    expect((await run(["init", "-get=false", "-backend=false", "-input=false", "-no-color"])).exitCode).toBe(0);
    expect((await requiredProviderSourcesFromTerraformTree(dir)).requiredVersions).toEqual(scan.requiredVersions);
    expect((await run(["plan", "-input=false", "-no-color", "-out=tfplan"])).exitCode).toBe(0);
    expect((await run(["apply", "-input=false", "-no-color", "tfplan"])).exitCode).toBe(0);
  }, 30_000);

  test("generated root projects a sealed remote child and keeps its required version", async () => {
    const installed = await selectOpenTofuToolchain({ requirements: [] });
    const dir = await mkdtemp(join(tmpdir(), "takosumi-tofu-wrapper-child-"));
    scratch.push(dir);
    const sourceModule = join(dir, "source");
    await mkdir(sourceModule);
    const commit = "b".repeat(40);
    await writeFile(join(sourceModule, "main.tf"), [
      `module "remote" { source = "git::https://example.test/child.git?ref=${commit}" }`,
      'output "selected" { value = module.remote.selected }',
      "",
    ].join("\n"));
    await materializeRemoteModules({
      snapshotRoot: sourceModule,
      cloneGit: async ({ destination }) => {
        await mkdir(destination, { recursive: true });
        await writeFile(join(destination, "main.tf"), [
          `terraform { required_version = "= ${installed.version}" }`,
          'output "selected" { value = "wrapped-child" }',
          "",
        ].join("\n"));
        return { resolvedCommit: commit };
      },
    });
    const generatedRootDir = join(dir, "generated-root");
    const workspace: RunWorkspace = {
      root: dir,
      sourceRoot: sourceModule,
      moduleDir: generatedRootDir,
      planPath: join(dir, "tfplan"),
      providerLockfilePath: join(dir, "provider-lockfile.hcl"),
      restoredStatePath: join(dir, "restored.tfstate"),
      moduleInfoPath: join(dir, "module-info.json"),
      generatedRootDir,
      childModuleDir: join(generatedRootDir, "module"),
      artifactDir: join(dir, "artifacts"),
    };
    await materializeGeneratedRootFromModule(workspace, sourceModule, {
      files: { "main.tf": [
        'module "module" { source = "./module" }',
        'output "selected" { value = module.module.selected }',
        "",
      ].join("\n") },
    });
    const scan = await requiredProviderSourcesFromTerraformTree(generatedRootDir);
    expect(scan.complete).toBe(true);
    expect(scan.remoteModulesLocked).toBe(true);
    expect(scan.requiredVersions).toEqual([{
      path: ".terraform/modules/module.remote/main.tf",
      constraint: `= ${installed.version}`,
    }]);
    const selected = await selectOpenTofuToolchain({ requirements: scan.requiredVersions });
    const context = withSelectedOpenTofu({
      env: { PATH: "/usr/bin:/bin", TF_CLI_CONFIG_FILE: "/dev/null", TF_IN_AUTOMATION: "1", TF_INPUT: "0" },
      timeoutMs: 30_000,
    }, selected);
    const run = (args: string[]) => runOpenTofuCommand(["tofu", ...args], { cwd: generatedRootDir, context });
    expect((await run(["init", "-get=false", "-backend=false", "-input=false", "-no-color"])).exitCode).toBe(0);
    expect((await requiredProviderSourcesFromTerraformTree(generatedRootDir)).requiredVersions)
      .toEqual(scan.requiredVersions);
    expect((await run(["plan", "-input=false", "-no-color", "-out=tfplan"])).exitCode).toBe(0);
    expect((await run(["apply", "-input=false", "-no-color", "tfplan"])).exitCode).toBe(0);
  }, 30_000);
});
