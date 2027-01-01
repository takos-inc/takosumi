import { expect, test } from "bun:test";
import {
  analyzeOpenTofuCapsuleFiles,
  collectRootModuleVariableDeclarations,
} from "../../../../core/domains/sources/capsule_compatibility.ts";
import { parseStoredCapsuleRootModuleVariableDeclarations } from "../../../../core/domains/deploy-control/store.ts";
import {
  genericOpenTofuVariableContractDigest,
  genericOpenTofuVariableDeclarationsAreCanonical,
} from "../../../../accounts/service/src/control/generic-opentofu-variable-contract.ts";
import { stableJsonDigest } from "../../../../core/shared/runtime/digest.ts";
import type { SourceSnapshot } from "takosumi-contract/sources";

const snapshot = {
  id: "snap_variable_metadata", sourceId: "src_variable_metadata",
  url: "https://source.example.test/repo.git", ref: "main", resolvedCommit: "abc123",
  path: ".", archiveRef: "test/archive", archiveDigest: "sha256:test",
  archiveSizeBytes: 1, fetchedByRunId: "ssr_test", fetchedAt: "2026-12-30T00:00:00Z",
} satisfies SourceSnapshot;

function analyze(files: readonly { path: string; text: string }[]) {
  return analyzeOpenTofuCapsuleFiles({ sourceId: snapshot.sourceId, sourceSnapshot: snapshot, files });
}

test("HCL variable metadata distinguishes declared true, false, absent, and unproven", () => {
  const files = [{ path: "variables.tf", text: `
variable "vyline_signing_material" {
  type      = string
  sensitive = true
  ephemeral = true
}
variable "public_setting" {
  type      = string
  sensitive = false
  ephemeral = false
}
variable "legacy_setting" {
  type = string
  # sensitive = true
  validation { condition = true }
}
variable "unknown_setting" {
  type      = string
  sensitive = local.flag
  ephemeral = true
}
output "ok" { value = true }
` }];
  expect(collectRootModuleVariableDeclarations(files)).toEqual([
    { name: "legacy_setting", type: "string", hasDefault: false },
    { name: "public_setting", type: "string", hasDefault: false, sensitive: false, ephemeral: false },
    { name: "unknown_setting", type: "string", hasDefault: false, sensitive: null, ephemeral: true },
    { name: "vyline_signing_material", type: "string", hasDefault: false, sensitive: true, ephemeral: true },
  ]);
  expect(analyze(files).findings).toContainEqual(expect.objectContaining({ code: "variable_metadata_expression_unsupported" }));
});

test("HCL overrides only replace explicitly assigned metadata and later false wins", () => {
  const result = analyze([
    { path: "main.tf", text: `variable "token" {\n type = string\n sensitive = true\n ephemeral = true\n}\noutput "ok" { value = true }` },
    { path: "a_override.tf", text: `variable "token" { sensitive = false }` },
    { path: "z_override.tf", text: `variable "token" { ephemeral = false }` },
  ]);
  expect(result.rootModuleVariableDeclarations).toEqual([
    { name: "token", type: "string", hasDefault: false, sensitive: false, ephemeral: false },
  ]);
});

test("duplicate root declaration never supplies a chosen secret classification", () => {
  const result = analyze([{ path: "main.tf", text: `
variable "token" {\n type = string\n sensitive = true\n ephemeral = true\n}
variable "token" {\n type = string\n sensitive = false\n ephemeral = false\n}
output "ok" { value = true }
` }]);
  expect(result.level).toBe("unsupported");
  expect(result.rootModuleVariableDeclarations).toEqual([]);
  expect(result.findings).toContainEqual(expect.objectContaining({ code: "duplicate_root_variable_declaration" }));
});

test("JSON variables and overrides preserve literal metadata without promoting expressions", () => {
  const result = analyze([
    { path: "main.tf", text: `output "ok" { value = true }` },
    { path: "variables.tf.json", text: JSON.stringify({ variable: {
      token: { type: "string", sensitive: true, ephemeral: true },
      undecided: { type: "string", sensitive: "${local.flag}" },
    } }) },
    { path: "z_override.tf.json", text: JSON.stringify({ variable: { token: { sensitive: false } } }) },
  ]);
  expect(result.rootModuleVariableDeclarations).toEqual([
    { name: "token", type: "string", hasDefault: false, sensitive: false, ephemeral: true },
    { name: "undecided", type: "string", hasDefault: false, sensitive: null },
  ]);
  expect(result.level).toBe("unsupported");
});

test("stored metadata round trips while legacy absence stays absent and invalid flags fail", () => {
  const legacy = { name: "token", type: "string", hasDefault: false };
  const current = { ...legacy, sensitive: true, ephemeral: true };
  expect(parseStoredCapsuleRootModuleVariableDeclarations([legacy, current].map((entry, i) => ({ ...entry, name: `token_${i}` })))).toEqual([
    { ...legacy, name: "token_0" }, { ...current, name: "token_1" },
  ]);
  expect(() => parseStoredCapsuleRootModuleVariableDeclarations([{ ...legacy, sensitive: "true" }])).toThrow();
  expect(genericOpenTofuVariableDeclarationsAreCanonical([legacy, current])).toBe(false);
  expect(genericOpenTofuVariableDeclarationsAreCanonical([legacy, { ...current, name: "other" }])).toBe(true);
});

test("digest retains legacy value when flags are absent and changes for explicit metadata", async () => {
  const legacy = { name: "token", type: "string" as const, hasDefault: false };
  const oldDigest = await stableJsonDigest({
    contract: "takosumi.generic-opentofu-variable-contract/v1", modulePath: ".", declarations: [legacy],
  });
  expect(await genericOpenTofuVariableContractDigest({ modulePath: ".", declarations: [legacy] })).toBe(oldDigest);
  expect(await genericOpenTofuVariableContractDigest({ modulePath: ".", declarations: [{ ...legacy, sensitive: false }] })).not.toBe(oldDigest);
  expect(await genericOpenTofuVariableContractDigest({ modulePath: ".", declarations: [{ ...legacy, sensitive: true, ephemeral: true }] })).not.toBe(oldDigest);
});
