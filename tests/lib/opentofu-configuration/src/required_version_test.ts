import { expect, test } from "bun:test";
import {
  compileOpenTofuConfigurationGraph,
  satisfiesOpenTofuVersionConstraint,
} from "../../../../lib/opentofu-configuration/src/mod.ts";

test("required_version follows only reachable HCL and JSON modules", () => {
  const result = compileOpenTofuConfigurationGraph({
    files: [
      { path: "main.tf", text: `terraform { required_version = ">= 1.10.0, < 2.0.0" }
module "child" { source = "./child" }` },
      { path: "child/main.tf.json", text: JSON.stringify({
        terraform: { required_version: "~> 1.11.0" },
      }) },
      { path: "other/main.tf", text: `terraform { required_version = ">= 99.0.0" }` },
    ],
  });
  expect(result.complete).toBe(true);
  expect(result.requiredVersions).toEqual([
    { path: "child/main.tf.json", constraint: "~> 1.11.0" },
    { path: "main.tf", constraint: ">= 1.10.0, < 2.0.0" },
  ]);
  expect(result.requiredVersions.every(({ constraint }) =>
    satisfiesOpenTofuVersionConstraint("1.11.8", constraint))).toBe(true);
  expect(satisfiesOpenTofuVersionConstraint("1.12.0", "~> 1.11.0")).toBe(false);
});

test("required_version rejects dynamic and duplicate HCL declarations", () => {
  for (const [text, code] of [
    [`terraform { required_version = var.version }`, "required_version_incomplete"],
    // One block cannot repeat an argument, so the file itself is unreadable.
    [`terraform {
  required_version = ">= 1.0.0"
  required_version = "< 2.0.0"
}`, "hcl_incomplete"],
  ] as const) {
    const result = compileOpenTofuConfigurationGraph({ files: [{ path: "main.tf", text }] });
    expect(result.complete).toBe(false);
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain(code);
  }
});
