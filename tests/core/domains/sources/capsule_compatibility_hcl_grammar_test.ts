import { expect, test } from "bun:test";
import {
  analyzeOpenTofuCapsuleFiles,
  collectRootModuleOutputDeclarations,
  collectRootModuleVariableNames,
} from "../../../../core/domains/sources/capsule_compatibility.ts";
import type { PolicyConfig } from "takosumi-contract/install-configs";
import type { SourceSnapshot } from "takosumi-contract/sources";

const OUTPUT = 'output "ok" {\n  value = "1"\n}\n';
const RESOURCE = 'resource "null_resource" "x" {\n  provisioner "local-exec" {\n    command = "id"\n  }\n}\n';

function analyze(files: Readonly<Record<string, string>> | string, policy?: PolicyConfig) {
  return analyzeOpenTofuCapsuleFiles({
    sourceId: "src_grammar",
    sourceSnapshot: { id: "snap_grammar", path: "." } as SourceSnapshot,
    files: Object.entries(typeof files === "string" ? { "main.tf": files } : files)
      .map(([path, text]) => ({ path, text })),
    ...(policy ? { policy } : {}),
  });
}

function seen(files: Readonly<Record<string, string>> | string) {
  const analysis = analyze(files);
  return {
    level: analysis.level,
    unsupported: analysis.findings
      .filter((finding) => finding.compatibilityImpact === "unsupported")
      .map((finding) => finding.code),
    providers: analysis.providerPackages.map((entry) => entry.source),
    resources: analysis.resources.map((entry) => entry.type),
    dataSources: analysis.dataSources.map((entry) => entry.type),
    provisioners: analysis.provisioners.map((entry) => entry.type),
  };
}

const locals = (value: string): string => `locals {\n  ${value}\n}\n`;

for (const [name, text] of [
  ["identifier labels", "resource null_resource x {\n  provisioner local-exec {\n    command = \"id\"\n  }\n}\n"],
  ["a heredoc marker with a dash",
    `${locals('a = <<EOT-X\n"\nEOT-X')}${RESOURCE}${locals('b = <<EOT-X\n"\nEOT-X')}`],
  ["a heredoc marker outside ASCII",
    `${locals('a = <<α\n"\nα')}${RESOURCE}${locals('b = <<α\n"\nα')}`],
  ["a comment opener in a nested template",
    `${locals('a = "${"/*"}"')}${RESOURCE}${locals('b = "${"*/"}"')}`],
  ["a comment between the block type and its label",
    RESOURCE.replaceAll(" \"", " /* { */ \"")],
  ["an escape in a label", RESOURCE.replace("local-exec", "local\\u002dexec")],
  ["Windows line ends", `${locals('a = <<-E\n  E }\n  E')}${RESOURCE}`.replaceAll("\n", "\r\n")],
] as const) {
  test(`the review sees a resource and its provisioner next to ${name}`, () => {
    expect(seen(text + OUTPUT)).toEqual({
      level: "unsupported",
      unsupported: ["provisioner_unsupported"],
      providers: ["registry.opentofu.org/hashicorp/null"],
      resources: ["null_resource"],
      dataSources: [],
      provisioners: ["local-exec"],
    });
  });
}

test("a data source in a check block and an import target need their provider", () => {
  expect(seen(`check "site" {
  data "http" "home" {
    url = "https://app.example.com"
  }
  assert {
    condition     = data.http.home.status_code == 200
    error_message = "The site is down."
  }
}
import {
  to = module.keys["a"].tls_private_key.main
  id = "1"
}
import {
  to       = random_id.main
  id       = "2"
  provider = null.west
}
${OUTPUT}`)).toMatchObject({
    level: "ready",
    providers: [
      "registry.opentofu.org/hashicorp/http",
      "registry.opentofu.org/hashicorp/null",
      "registry.opentofu.org/hashicorp/tls",
    ],
    dataSources: ["http"],
  });
});

test("a removed block may keep a provisioner", () => {
  expect(seen(`removed {
  from = null_resource.old
  provisioner "local-exec" {
    when    = destroy
    command = "id"
  }
}
moved {
  from = null_resource.a
  to   = null_resource.b
}
${OUTPUT}`)).toMatchObject({
    unsupported: ["provisioner_unsupported"], provisioners: ["local-exec"],
  });
});

test("only files that OpenTofu loads are part of the review", () => {
  expect(seen({
    "main.tf": OUTPUT,
    ".hidden.tf": RESOURCE,
    "twin.tf": RESOURCE,
    "twin.tofu": 'resource "random_id" "x" {}\n',
  })).toMatchObject({ level: "ready", resources: ["random_id"], provisioners: [] });
  expect(seen({
    "main.tf": `resource "null_resource" "x" {}\n${OUTPUT}`,
    "main_override.tf": RESOURCE,
  })).toMatchObject({ unsupported: ["provisioner_unsupported"], provisioners: ["local-exec"] });
});

test("text that cannot be read exactly is refused once, with its place", () => {
  for (const text of [
    'locals {\n  a = "first\nsecond"\n}\n',
    'terraform { required_providers { null = { source = "hashicorp/null" } } }\n',
    'variable "a" { type = string default = "b" }\n',
    "locals {\n  a = <<EOT\n}\n",
  ]) {
    const analysis = analyze({ "main.tf": OUTPUT, "broken.tf": text });
    expect(analysis.level).toBe("unsupported");
    expect(analysis.findings.filter((finding) => finding.severity === "error")).toEqual([
      expect.objectContaining({
        code: "opentofu_configuration_hcl_incomplete",
        path: "broken.tf",
        message: expect.stringMatching(/^OpenTofu configuration could not be read exactly at line \d+\.$/u) as string,
      }),
    ]);
  }
});

test("a block or argument without a known meaning is refused, not ignored", () => {
  for (const [text, message] of [
    ['action "run" "x" {}\n', "Block type action at the top of a file is not known to this review."],
    ['terraform {\n  plugin "x" {}\n}\n', "Block type plugin in terraform is not known to this review."],
    ['check "x" {\n  ephemeral "a" "b" {}\n}\n', "Block type ephemeral in check is not known to this review."],
    ['resource "null_resource" {}\n', "Block resource at the top of a file must have 2 labels."],
    ["a = 1\n", "Argument a is not known at the top of a file."],
    ["terraform {\n  plugins = []\n}\n", "Argument plugins is not known in terraform."],
    ['terraform {\n  encryption {\n    key_provider "external" "x" {\n      command = ["id"]\n    }\n  }\n}\n',
      "Encryption key_provider external starts a program."],
  ] as const) {
    const analysis = analyze(text + OUTPUT);
    expect(analysis.level).toBe("unsupported");
    expect(analysis.findings).toContainEqual(expect.objectContaining({
      code: "opentofu_configuration_block_type_unsupported", severity: "error", path: "main.tf", message,
    }));
  }
  expect(analyze(`terraform {
  required_version = ">= 1.8.0"
  encryption {
    key_provider "pbkdf2" "main" {
      passphrase = var.passphrase
    }
    method "aes_gcm" "main" {
      keys = key_provider.pbkdf2.main
    }
    state {
      method = method.aes_gcm.main
    }
  }
}
variable "passphrase" {
  type = string
}
${OUTPUT}`).level).toBe("ready");
});

test("a JSON file shows the provider of every repeated block", () => {
  expect(seen({
    "main.tf": OUTPUT,
    "more.tf.json": `{
  "resource": {"null_resource": {"a": {}}},
  "resource": [{"random_id": {"a": {"provisioner": [{"local-exec": {"command": "id"}}]}}}],
  "check": {"c": {"data": {"http": {"h": {"url": "x"}}}}},
  "import": [{"to": "tls_private_key.a", "id": "1"}]
}`,
  })).toMatchObject({
    level: "unsupported",
    unsupported: ["opentofu_json_semantics_unsupported"],
    providers: [
      "registry.opentofu.org/hashicorp/http",
      "registry.opentofu.org/hashicorp/null",
      "registry.opentofu.org/hashicorp/random",
      "registry.opentofu.org/hashicorp/tls",
    ],
  });
});

test("only real calls count as file access, with the path that OpenTofu reads", () => {
  const findings = (text: string) => analyze(text + OUTPUT).findings
    .filter((finding) => finding.code.startsWith("filesystem_"))
    .map((finding) => finding.message);
  expect(findings(locals(`# file("/etc/hosts") and path.root
  a = "file(\\"/etc/hosts\\") path.root"
  b = <<-E
    abspath("x") $\${pathexpand("~")}
  E`))).toEqual([]);
  expect(findings(locals(`a = <<-E
    \${core::file("\\u002fetc/hosts")} \${path.root}
  E`))).toEqual([
    "Module-local OpenTofu filesystem expressions were detected: file().",
    'Host-path-sensitive OpenTofu expressions were detected: path.root, file("\\u002fetc/hosts").',
  ]);
  expect(findings(locals('a = fileset("${path.module}/../x", "*")'))).toEqual([
    "Module-local OpenTofu filesystem expressions were detected: fileset(), path.module.",
    'Host-path-sensitive OpenTofu expressions were detected: fileset("${path.module}/../x").',
  ]);
});

test("an override file changes only the output arguments that it names", () => {
  const output = (body: string) => `output "token" {\n${body}}\n`;
  const files = [
    { path: "a_override.tf", text: output("  value = 2\n") },
    { path: "main.tf", text: output("  value = 1\n  sensitive = true\n") },
  ];
  expect(collectRootModuleOutputDeclarations(files)).toEqual([
    { name: "token", sensitive: true, ephemeral: false },
  ]);
  expect(collectRootModuleOutputDeclarations([
    ...files, { path: "b_override.tf", text: output("  sensitive = false\n") },
  ])).toEqual([{ name: "token", sensitive: false, ephemeral: false }]);
});

test("standalone readers refuse text that they cannot read", () => {
  expect(collectRootModuleVariableNames([
    { path: "main.tf", text: 'variable b {}\nvariable "a" {}\n' },
    { path: "child/main.tf", text: "not HCL" },
  ])).toEqual(["a", "b"]);
  expect(() => collectRootModuleVariableNames([{ path: "main.tf", text: 'variable "a" {' }]))
    .toThrow("OpenTofu configuration main.tf could not be read exactly at line 1.");
});
