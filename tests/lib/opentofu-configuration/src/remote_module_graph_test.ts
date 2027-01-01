import { expect, test } from "bun:test";
import {
  compileOpenTofuConfigurationGraph,
  discoverOpenTofuCandidateDirectories,
  discoverOpenTofuModulesFromMaterializedSnapshot,
  readOpenTofuModuleCalls,
} from "../../../../lib/opentofu-configuration/src/mod.ts";

test("static module call parser keeps exact source and version without interpreting comments", () => {
  const parsed = readOpenTofuModuleCalls([
    { path: "main.tf", text: `# module "fake" { source = "evil" }
module "network" {
  source  = "terraform-aws-modules/vpc/aws"
  version = "5.21.0"
}
module "git" { source = "git::https://example.com/repo.git?ref=0123456789012345678901234567890123456789" }` },
  ]);
  expect(parsed.complete).toBe(true);
  expect(parsed.calls).toEqual([
    { name: "git", source: "git::https://example.com/repo.git?ref=0123456789012345678901234567890123456789", path: "main.tf" },
    { name: "network", source: "terraform-aws-modules/vpc/aws", version: "5.21.0", path: "main.tf" },
  ]);
});

test("chooser roots exclude locked installed modules while deriving their provider set", () => {
  const trackedFiles = [
    { path: "app/main.tf", text: `module "network" {\n  source = "team/network/aws"\n  version = "1.2.3"\n}` },
  ];
  const installedFiles = [
    { path: "app/.terraform/modules/network/main.tf", text: `terraform {
      required_providers { aws = { source = "hashicorp/aws", version = "= 5.0.0" } }
    }` },
  ];
  const result = discoverOpenTofuModulesFromMaterializedSnapshot({
    trackedFiles, installedFiles,
    remoteModuleDirectoriesByRoot: { app: { ".\0network": ".terraform/modules/network" } },
  });
  expect(result.complete).toBe(true);
  expect(result.modules).toEqual([{ path: "app",
    providerPackages: [{ source: "registry.opentofu.org/hashicorp/aws", version: "5.0.0" }],
    rootProviderRequirements: [] }]);
  expect(discoverOpenTofuModulesFromMaterializedSnapshot({ trackedFiles, installedFiles,
    remoteModuleDirectoriesByRoot: {} }).complete).toBe(false);
});

test("candidate root listing retains nested installable modules with remote children", () => {
  const candidates = discoverOpenTofuCandidateDirectories([
    { path: "app/main.tf", text: `module "network" {\n  source = "team/network/aws"\n  version = "1.2.3"\n}` },
    { path: "app/local/main.tf", text: `output "x" { value = true }` },
    { path: "tool/main.tf", text: `module "child" { source = "./child" }` },
    { path: "tool/child/main.tf", text: `output "y" { value = true }` },
  ]);
  expect(candidates.complete).toBe(true);
  expect(candidates.roots).toEqual(["app", "app/local", "tool"]);
});

test("verified installed remote directory contributes providers and required_version", () => {
  const files = [
    { path: "main.tf", text: `module "network" {\n  source = "terraform-aws-modules/vpc/aws"\n  version = "5.21.0"\n}` },
    { path: ".terraform/modules/network/main.tf", text: `terraform {
  required_version = ">= 1.10.0"
  required_providers { aws = { source = "hashicorp/aws", version = "= 5.0.0" } }
}` },
  ];
  expect(compileOpenTofuConfigurationGraph({ files }).complete).toBe(false);
  const graph = compileOpenTofuConfigurationGraph({ files,
    remoteModuleDirectories: { ".\0network": ".terraform/modules/network" } });
  expect(graph.complete).toBe(true);
  expect(graph.providerPackages).toEqual([{ source: "registry.opentofu.org/hashicorp/aws", version: "5.0.0" }]);
  expect(graph.requiredVersions).toEqual([
    { path: ".terraform/modules/network/main.tf", constraint: ">= 1.10.0" },
  ]);
});

test("dynamic module version is never treated as absent", () => {
  const parsed = readOpenTofuModuleCalls([
    { path: "main.tf", text: `module "x" {\n  source = "owner/name/aws"\n  version = var.version\n}` },
  ]);
  expect(parsed.complete).toBe(false);
  expect(parsed.calls).toEqual([]);
});

test("two parsers report file syntax once without hiding other module failures", () => {
  const result = compileOpenTofuConfigurationGraph({ files: [
    { path: "incomplete.tf", text: 'module "oops" { source = "' },
    { path: "broken.tf.json", text: '{"module":' },
    { path: "other.tf", text: 'module "other" {\n  source = "team/network/aws"\n  version = var.version\n}' },
  ] });
  expect(result.complete).toBe(false);
  for (const [path, code] of [
    ["incomplete.tf", "hcl_incomplete"], ["broken.tf.json", "json_invalid"],
    ["other.tf", "local_module_source_incomplete"],
  ]) {
    expect(result.diagnostics.filter((d) => d.fatal && d.path === path && d.code === code)).toHaveLength(1);
  }
});
