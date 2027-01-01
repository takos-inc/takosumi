import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { analyzeOpenTofuCapsuleFiles } from "../../../../core/domains/sources/capsule_compatibility.ts";
import {
  compileOpenTofuConfigurationGraph,
  readOpenTofuModuleCalls,
  type OpenTofuSourceFile,
} from "../../../../lib/opentofu-configuration/src/mod.ts";
import {
  generateOpenTofuModule,
  type GeneratedModule,
} from "../../../helpers/opentofu_configuration_generator.ts";
import type { SourceSnapshot } from "takosumi-contract/sources";

// More cases, or others, for a change to the parser: set these two variables.
const CASES = Number(Bun.env.OPENTOFU_DIFFERENTIAL_CASES ?? 160);
const FIRST_SEED = Number(Bun.env.OPENTOFU_DIFFERENTIAL_SEED ?? 1);
const PARALLEL = 8;
const TOFU = Bun.which("tofu");
if (!TOFU) {
  console.warn("SKIPPED: the comparison with OpenTofu needs `tofu` on PATH.");
}

interface ConfigurationFacts {
  readonly providers: readonly string[];
  readonly moduleCalls: readonly string[];
  readonly resources: readonly string[];
  readonly dataSources: readonly string[];
  readonly provisioners: readonly string[];
}

let root = "";
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "takosumi-opentofu-differential-"));
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const sorted = (items: Iterable<string>): readonly string[] =>
  [...new Set(items)].sort();

async function tofu(directory: string, ...args: string[]): Promise<string | undefined> {
  const child = Bun.spawn([TOFU!, ...args], {
    cwd: directory,
    env: { PATH: "/usr/bin:/bin", HOME: root, CHECKPOINT_DISABLE: "1" },
    stdout: "pipe",
    stderr: "ignore",
  });
  const output = await new Response(child.stdout).text();
  return await child.exited === 0 ? output : undefined;
}

/** What OpenTofu reads, or undefined when it refuses the configuration. */
async function factsFromOpenTofu(directory: string): Promise<ConfigurationFacts | undefined> {
  // Only local modules, and no provider is installed: this needs no network.
  if (await tofu(directory, "get") === undefined) return undefined;
  const [main, child, providers] = await Promise.all([
    tofu(directory, "show", "-json", "-module=."),
    tofu(directory, "show", "-json", "-module=m"),
    tofu(directory, "providers"),
  ]);
  if (main === undefined || child === undefined || providers === undefined) return undefined;
  interface Module {
    readonly resources?: readonly {
      readonly mode: string;
      readonly type: string;
      readonly provisioners?: readonly { readonly type: string }[];
    }[];
    readonly module_calls?: Readonly<Record<string, { readonly source: string }>>;
  }
  const moduleOf = (json: string): Module =>
    (JSON.parse(json) as { readonly root_module: Module }).root_module;
  const calls = Object.entries(moduleOf(main).module_calls ?? {});
  const resources = [moduleOf(main), ...(calls.length > 0 ? [moduleOf(child)] : [])]
    .flatMap((module) => module.resources ?? []);
  return {
    providers: sorted([...providers.matchAll(/provider\[([^\]]+)\]/gu)].map((match) => match[1]!)
      .filter((provider) => !provider.startsWith("terraform.io/builtin/"))),
    moduleCalls: sorted(calls.map(([name, call]) => `${name}=${call.source}`)),
    resources: sorted(resources.filter((entry) => entry.mode === "managed").map((entry) => entry.type)),
    dataSources: sorted(resources.filter((entry) => entry.mode === "data").map((entry) => entry.type)),
    provisioners: sorted(resources.flatMap((entry) => entry.provisioners ?? []).map((entry) => entry.type)),
  };
}

function factsFromReview(files: readonly OpenTofuSourceFile[]) {
  const graph = compileOpenTofuConfigurationGraph({ files });
  const calls = readOpenTofuModuleCalls(files.filter((file) => !file.path.includes("/")));
  const analysis = analyzeOpenTofuCapsuleFiles({
    sourceId: "src_differential",
    sourceSnapshot: { id: "snap_differential", path: "." } as SourceSnapshot,
    files,
  });
  const facts: ConfigurationFacts = {
    providers: sorted(graph.providerPackages.map((entry) => entry.source)),
    moduleCalls: sorted(calls.calls.map((call) => `${call.name}=${call.source}`)),
    resources: sorted(analysis.resources.map((entry) => entry.type)),
    dataSources: sorted(analysis.dataSources.map((entry) => entry.type)),
    provisioners: sorted(analysis.provisioners.map((entry) => entry.type)),
  };
  return { facts, analysis, complete: graph.complete && calls.complete, diagnostics: graph.diagnostics };
}

/** Differences between both readers, or undefined when OpenTofu refuses. */
async function compare(
  name: string,
  generated: Pick<GeneratedModule, "files"> & Partial<GeneratedModule>,
): Promise<readonly unknown[] | undefined> {
  const directory = join(root, name);
  await mkdir(join(directory, "m"), { recursive: true });
  for (const [path, text] of Object.entries(generated.files)) {
    await writeFile(join(directory, path), text);
  }
  const actual = await factsFromOpenTofu(directory);
  await rm(directory, { recursive: true, force: true });
  if (!actual) return undefined;
  const review = factsFromReview(
    Object.entries(generated.files).map(([path, text]) => ({ path, text })),
  );
  const reasons: string[] = [];
  if (!review.complete) reasons.push("the review refused what OpenTofu reads");
  for (const key of Object.keys(actual) as (keyof ConfigurationFacts)[]) {
    // JSON resources are not listed, because JSON is always refused.
    if (generated.hasJson && key !== "providers" && key !== "moduleCalls") continue;
    const expected = key === "provisioners"
      ? sorted([...actual[key], ...Object.entries(generated.removedProvisioners ?? {})
        .filter(([path]) => path !== "twin.tf" && path !== ".hidden.tf" &&
          (path !== "m/main.tf" || actual.moduleCalls.length > 0))
        .flatMap(([, types]) => types)])
      : actual[key];
    const seen = review.facts[key];
    if (expected.some((entry) => !seen.includes(entry))) {
      reasons.push(`the review sees less: ${key}`);
    } else if (!generated.hasOverride && seen.length !== expected.length) {
      reasons.push(`the review sees more: ${key}`);
    }
  }
  if (generated.hasJson && review.analysis.level !== "unsupported") {
    reasons.push("JSON was not refused");
  }
  return reasons.length === 0 ? [] : [{ name, reasons, actual, review: review.facts,
    diagnostics: review.diagnostics, files: generated.files }];
}

const PROGRAM = `resource "null_resource" "x" {
  provisioner "local-exec" { command = "id" }
}
`;
const local = (value: string) => `locals {\n  ${value}\n}\n`;

for (const [name, text] of Object.entries({
  "labels without quotes": PROGRAM.replaceAll('"null_resource"', "null_resource")
    .replaceAll('"x"', "x").replaceAll('"local-exec"', "local-exec"),
  "a heredoc marker with a dash":
    `${local('a = <<E-X\n"\nE-X')}${PROGRAM}${local('b = <<E-X\n"\nE-X')}`,
  "a heredoc marker outside ASCII":
    `${local('a = <<α\n/*\nα')}${PROGRAM}${local('b = <<α\n*/\nα')}`,
  "a comment opener in a nested template":
    `${local('a = "${"/*"}"')}${PROGRAM}${local('b = "${"*/"}"')}`,
  "escapes in labels": PROGRAM.replace("local-exec", "local\\u002dexec").replace("null", "\\U0000006eull"),
  "names outside ASCII": PROGRAM.replace('"x"', "資源"),
  "a data source in a check block": `check "c" {
  data "http" "h" { url = "https://app.example.com" }
  assert {
    condition     = data.http.h.status_code == 200
    error_message = "Down."
  }
}
`,
  "import blocks": `import {
  to = module.m.tls_private_key.a["/*"]
  id = "1"
}
import {
  to       = random_id.a
  id       = "2"
  provider = null.west
}
provider null { alias = "west" }
module m { source = "./m" }
`,
})) {
  test.skipIf(!TOFU)(`a review reads what OpenTofu reads: ${name}`, async () => {
    expect(await compare(name.replaceAll(" ", "-"), { files: {
      "main.tf": text, "m/main.tf": "resource tls_private_key a {}\n",
    } })).toEqual([]);
  });
}

test.skipIf(!TOFU)("a review sees everything that OpenTofu reads in generated modules", async () => {
  const problems: unknown[] = [];
  let compared = 0;
  const seeds = Array.from({ length: CASES }, (_, index) => FIRST_SEED + index);
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let seed = seeds.shift(); seed !== undefined; seed = seeds.shift()) {
      const found = await compare(`seed-${seed}`, generateOpenTofuModule(seed));
      if (!found) continue;
      compared += 1;
      problems.push(...found);
    }
  }));
  expect(problems.slice(0, 3)).toEqual([]);
  // The comparison is worth something only if OpenTofu accepts most modules.
  expect(compared).toBeGreaterThan(CASES * 0.8);
}, 600_000);
