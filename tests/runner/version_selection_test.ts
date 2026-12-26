import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOpenTofuCommand } from "../../runner/lib/exec.ts";
import { requiredProviderSourcesFromTerraformTree } from "../../runner/lib/providers.ts";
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
      approved: [],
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
      approved: [],
    })).rejects.toThrow(/No approved OpenTofu executable satisfies/);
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
});
