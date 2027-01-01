import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, cp, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { generateOpenTofuChildModuleRoot } from "../../lib/rootgen/src/mod.ts";
import { workspaceForRun } from "../../runner/lib/artifacts.ts";
import { runCompatibilityCheck } from "../../runner/lib/compatibility.ts";
import { runCommand } from "../../runner/lib/exec.ts";
import { runPlan, runReviewedPlanApply } from "../../runner/lib/plan_apply.ts";
import {
  materializeRemoteModules,
  projectMaterializedRemoteModules,
  retainSealedModules,
  verifyMaterializedRemoteModules,
} from "../../runner/lib/remote_modules.ts";

// Every Run here uses the real OpenTofu binary: the selected module output
// shows which directory a module call really loaded.
type Files = Readonly<Record<string, string>>;
const COMMIT = "a".repeat(40);
const LOCK = ".terraform/modules/takosumi-module-lock.json";
const INDEX = ".terraform/modules/modules.json";
const SOURCE: Files = {
  "main.tf": 'module "sub" {\n  source = "./reviewed"\n}\noutput "loaded" {\n  value = module.sub.loaded\n}\n',
  "reviewed/main.tf": 'resource "terraform_data" "app" {}\noutput "loaded" {\n  value = "reviewed"\n}\n',
};
const OTHER: Files = { "other/main.tf": 'output "loaded" {\n  value = "other"\n}\n' };
const REMOTE: Files = {
  "main.tf": `module "sub" {\n  source = "git::https://example.test/child.git?ref=${COMMIT}"\n}\noutput "loaded" {\n  value = module.sub.loaded\n}\n`,
};
const CHILD_PACKAGE: Files = { "sub/main.tf": 'output "loaded" {\n  value = "remote"\n}\n' };
const CHANGED = "sourceBuild must not change the OpenTofu configuration";
const MISMATCH = "OpenTofu module index does not match the source configuration";

const cleanup: string[] = [];
afterEach(async () => {
  for (const path of cleanup.splice(0)) await rm(path, { recursive: true, force: true });
});

async function write(root: string, files: Files): Promise<void> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
    // A lock holds the exact mode, whatever the umask of the test run is.
    await chmod(join(root, path), 0o644);
  }
}

async function directory(files: Files): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "module-state-"));
  cleanup.push(root);
  await write(root, files);
  return root;
}

async function run(files: Files) {
  const runId = `module-state-${crypto.randomUUID()}`;
  const workspace = workspaceForRun(runId);
  cleanup.push(workspace.root);
  await write(workspace.sourceRoot, files);
  return { runId, workspace };
}

interface Entry { key: string; source: string; dir: string; resolvedCommit?: string }

/** Module state with the Runner's own file names and a consistent lock. */
function sealed(
  entries: readonly Entry[],
  remoteModuleDirectories: Readonly<Record<string, string>> = {},
  packages: Files = {},
  edit = (text: string) => text,
): Record<string, string> {
  const modules = [{ key: "", source: "", dir: "." }, ...entries];
  const index = edit(JSON.stringify({ Modules: modules.map(({ key, source, dir }) => ({ Key: key, Source: source, Dir: dir })) }));
  const files = Object.entries({ "modules.json": index, ...packages })
    .sort(([a], [b]) => a < b ? -1 : 1)
    .map(([path, text]) => ({ path, sha256: createHash("sha256").update(text).digest("hex"),
      size: Buffer.byteLength(text), mode: 0o644 }));
  return {
    ...Object.fromEntries(Object.entries(packages).map(([path, text]) => [`.terraform/modules/${path}`, text])),
    [INDEX]: index,
    [LOCK]: JSON.stringify({ format: "takosumi.remote-modules.v1", modules, files, remoteModuleDirectories }),
  };
}
const REDIRECT = [{ key: "sub", source: "./reviewed", dir: "other" }];

/** Module state as `tofu init` leaves it in a working copy. */
const native = (dir: string): Files => ({ [INDEX]: JSON.stringify({ Modules: [
  { Key: "", Source: "", Dir: "." }, { Key: "sub", Source: "./reviewed", Dir: dir },
] }) });

const index = JSON.parse(native("other")[INDEX]!) as { Modules: unknown };
const STATES = {
  native: native("other"),
  "foreign lock": sealed(REDIRECT),
  "path outside the root": sealed([{ ...REDIRECT[0]!, dir: ".terraform/modules/sub/../../../../other" }], {}, CHILD_PACKAGE),
  // Go accepts any letter case for a JSON key and keeps the last one.
  "ambiguous index": sealed([{ ...REDIRECT[0]!, dir: "reviewed" }], {}, {},
    (text) => `${text.slice(0, -1)},"modules":${JSON.stringify(index.Modules)}}`),
} satisfies Record<string, Files>;

const build = (files: Files) => ({
  commands: [{ argv: [process.execPath, "-e", `
    const fs = require("node:fs"), path = require("node:path");
    for (const [name, text] of Object.entries(${JSON.stringify({ "out.js": "ok", ...files })})) {
      fs.mkdirSync(path.dirname(name), { recursive: true });
      fs.writeFileSync(name, text);
      fs.chmodSync(name, 0o644);
    }`] }],
  outputs: ["out.js"],
});

const ROOTS = ["direct", "generated"] as const;
function request(root: typeof ROOTS[number], { source, ...extra }: { source?: object; sourceBuild?: object } = {},
  operation = "create") {
  return {
    planRun: {
      operation,
      source: source ?? { kind: "git", url: "https://git.example.test/repo.git", commit: COMMIT },
      requiredProviders: [],
    },
    ...(root === "generated" ? { generatedRoot: generateOpenTofuChildModuleRoot({
      rootProviderRequirements: [], inputs: {},
      outputAllowlist: { loaded: { from: "loaded", type: "string" } },
    }) } : {}),
    ...extra,
  };
}

/**
 * One Plan and its Apply. Like in production, each starts from the same stored
 * source and the previous State.
 */
async function planAndApply(runId: string, root: typeof ROOTS[number],
  extra: Parameters<typeof request>[1] = {}, operation = "create") {
  const workspace = workspaceForRun(runId);
  const snapshot = await directory({});
  await cp(workspace.sourceRoot, snapshot, { recursive: true });
  const restore = async () => {
    await rm(workspace.sourceRoot, { recursive: true });
    await rm(workspace.generatedRootDir, { recursive: true, force: true });
    await cp(snapshot, workspace.sourceRoot, { recursive: true });
  };
  const body = request(root, extra, operation);
  const plan = await runPlan(runId, body);
  expect(plan.status, String(plan.stderr)).toBe("succeeded");
  await restore();
  const action = operation === "destroy" ? "destroy" : "apply";
  const apply = await runReviewedPlanApply(runId, action, { ...body, planArtifact: plan.planArtifact });
  expect(apply.status, String(apply.stderr)).toBe("succeeded");
  const { moduleDir } = JSON.parse(await readFile(workspace.moduleInfoPath, "utf8")) as { moduleDir: string };
  await cp(join(moduleDir, "terraform.tfstate"), workspace.restoredStatePath);
  await restore();
  return {
    summary: plan.summary,
    output: (apply.outputs as { loaded?: { value?: unknown } } | undefined)?.loaded,
  };
}

async function seal(root: string, packages: Files): Promise<void> {
  await materializeRemoteModules({ snapshotRoot: root, cloneGit: async ({ ref, destination }) => {
    await write(destination, packages);
    return { resolvedCommit: ref };
  } });
}
const CHILD: Files = { "main.tf": 'resource "terraform_data" "app" {}\noutput "loaded" {\n  value = "remote"\n}\n' };

describe("module state that comes with a source", () => {
  test.each(
    ROOTS.flatMap((root) => Object.keys(STATES).map((state) => [root, state as keyof typeof STATES] as const)),
  )("a stored %s-root source with %s state loads only the directory that its configuration names", async (root, state) => {
    const { runId } = await run({ ...OTHER, ...Object.fromEntries(
      Object.entries({ ...SOURCE, ...OTHER, ...STATES[state] }).map(([path, text]) => [`app/${path}`, text])) });
    const source = { ...request(root).planRun.source, modulePath: "app" };
    for (const operation of ["create", "update"]) {
      expect(await planAndApply(runId, root, { source }, operation)).toMatchObject({ output: { value: "reviewed" } });
    }
    expect(await planAndApply(runId, root, { source }, "destroy")).toMatchObject({ summary: { destroy: 1 } });
  });

  test.each(Object.keys(STATES) as (keyof typeof STATES)[])("compatibility check ignores %s state", async (state) => {
    const { runId, workspace } = await run({ ...SOURCE, ...OTHER, ...STATES[state] });
    expect((await runCompatibilityCheck(runId, {})).status).toBe("succeeded");
    expect(JSON.parse(await readFile(join(workspace.sourceRoot, INDEX), "utf8")).Modules)
      .toContainEqual({ Key: "sub", Source: "./reviewed", Dir: "reviewed" });
  });

  // A Plan with this State would delete `terraform_data.foreign`.
  const foreignState = JSON.stringify({
    version: 4, terraform_version: "1.12.0", serial: 7, lineage: crypto.randomUUID(), outputs: {},
    resources: [{ mode: "managed", type: "terraform_data", name: "foreign",
      provider: 'provider["terraform.io/builtin/terraform"]',
      instances: [{ schema_version: 0, attributes: { id: "foreign", input: null, output: null, triggers_replace: null } }] }],
  });
  test.each(ROOTS.flatMap((root) => [[root, "stored"], [root, "built"]] as const))(
    "a %s root starts without the State file of a %s source", async (root, origin) => {
      const state = { "terraform.tfstate": foreignState };
      const { runId } = await run({ ...SOURCE, ...(origin === "stored" ? state : {}) });
      const extra = origin === "built" ? { sourceBuild: build(state) } : {};
      const create = await planAndApply(runId, root, extra);
      expect(create).toMatchObject({ summary: { add: 1, destroy: 0 }, output: { value: "reviewed" } });
      // The Run's own State is still there for the next one.
      expect(await planAndApply(runId, root, extra, "update")).toMatchObject({ summary: { add: 0, destroy: 0 } });
      expect(await planAndApply(runId, root, extra, "destroy")).toMatchObject({ summary: { destroy: 1 } });
    });

  test("compatibility check ignores the State file of a source", async () => {
    const { runId, workspace } = await run({ ...SOURCE, "terraform.tfstate": "not a State" });
    expect((await runCompatibilityCheck(runId, {})).status).toBe("succeeded");
    await expect(lstat(join(workspace.sourceRoot, "terraform.tfstate"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("a remote module without the Runner's seal is refused", async () => {
    const { runId } = await run({ ...REMOTE, ...OTHER, [INDEX]: JSON.stringify({ Modules: [
      { Key: "", Source: "", Dir: "." },
      { Key: "sub", Source: `git::https://example.test/child.git?ref=${COMMIT}`, Dir: "other" },
    ] }) });
    await expect(runPlan(runId, request("direct")))
      .rejects.toThrow("Reachable OpenTofu module scan is incomplete before CLI selection");
  });

  test("provider packages and backend state of a source are not used", async () => {
    const { runId, workspace } = await run({ ...SOURCE,
      ".terraform/providers/registry.opentofu.org/a/b/1.0.0/linux_amd64/terraform-provider-b": "x",
      ".terraform/terraform.tfstate": JSON.stringify({ version: 3, backend: { type: "local", config: { path: "x.tfstate" } } }),
    });
    expect(await planAndApply(runId, "direct")).toMatchObject({ output: { value: "reviewed" } });
    await retainSealedModules(workspace.sourceRoot);
    await expect(lstat(join(workspace.sourceRoot, ".terraform"))).rejects.toThrow();
  });
});

describe("module state that a source build writes", () => {
  test.each(ROOTS)("cannot redirect a %s-root module call", async (root) => {
    // State for another graph is not used. A seal that appears is a change.
    for (const [name, state, expected] of [
      ...Object.entries(STATES).map(([name, files]) => [name, files, "reviewed"] as const),
      ["matching lock", sealed([{ ...REDIRECT[0]!, dir: "reviewed" }]), CHANGED],
    ] as const) {
      const { runId } = await run(SOURCE);
      const outcome = await planAndApply(runId, root, { sourceBuild: build({ ...OTHER, ...state }) })
        .then(({ output }) => output?.value, (error: Error) => error.message);
      expect({ name, outcome }).toEqual({ name, outcome: expected });
    }
  });

  test("cannot replace, redirect or remove a sealed package", async () => {
    const replaced = { "sub/main.tf": OTHER["other/main.tf"]! };
    const remote = { key: "sub", source: `git::https://example.test/child.git?ref=${COMMIT}`, resolvedCommit: COMMIT };
    const map = (dir: string) => ({ ".\0sub": dir });
    for (const [name, sourceBuild] of Object.entries({
      bytes: build({ ".terraform/modules/sub/main.tf": OTHER["other/main.tf"]! }),
      lock: build(sealed([{ ...remote, dir: ".terraform/modules/sub" }], map(".terraform/modules/sub"), replaced)),
      extra: build(sealed([{ ...remote, dir: ".terraform/modules/sub" }], map(".terraform/modules/sub"), { ...CHILD, ...replaced })),
      removed: { ...build({}), commands: [...build({}).commands, { argv: ["rm", "-r", ".terraform"] }] },
    })) {
      const { runId, workspace } = await run(REMOTE);
      await seal(workspace.sourceRoot, CHILD);
      const outcome = await runPlan(runId, request("direct", { sourceBuild }))
        .then(() => "planned", (error: Error) => error.message);
      expect({ name, outcome }).toEqual({ name, outcome: CHANGED });
    }
  });
});

describe("a module index", () => {
  const verify = async (files: Files) => verifyMaterializedRemoteModules(await directory(files));
  const remoteEntry = (dir: string): Entry => ({ key: "sub",
    source: `git::https://example.test/child.git?ref=${COMMIT}`, dir, resolvedCommit: COMMIT });

  test("keeps every directory inside the selected root", async () => {
    const outside = ".terraform/modules/sub/../../../../outside";
    const root = await directory({ "outside/main.tf": OTHER["other/main.tf"]!, ...Object.fromEntries(
      Object.entries({ ...REMOTE, ...sealed([remoteEntry(outside)], { ".\0sub": outside }, CHILD_PACKAGE) })
        .map(([path, text]) => [`app/${path}`, text])) });
    await expect(verifyMaterializedRemoteModules(root, "app")).rejects.toThrow("OpenTofu module lock graph entry is invalid");
    const generated = await directory({ "main.tf": 'module "child" {\n  source = "./module"\n}\n' });
    await cp(join(root, "app"), join(generated, "module"), { recursive: true });
    await expect(projectMaterializedRemoteModules(join(root, "app"), generated)).rejects.toThrow();
    await expect(lstat(join(generated, ".terraform", "modules"))).rejects.toThrow();
  });

  test("keeps directories inside the selected root after following links", async () => {
    const outside = await directory({ "main.tf": SOURCE["reviewed/main.tf"]! });
    const root = await directory({ "main.tf": SOURCE["main.tf"]!,
      ...sealed([{ key: "sub", source: "./reviewed", dir: "reviewed" }]) });
    await symlink(outside, join(root, "reviewed"));
    await expect(verifyMaterializedRemoteModules(root)).rejects.toThrow();
    const linked = await directory(SOURCE);
    await symlink(join(await directory(sealed([{ key: "sub", source: "./reviewed", dir: "reviewed" }])), ".terraform"),
      join(linked, ".terraform"));
    await expect(verifyMaterializedRemoteModules(linked)).rejects.toThrow();
  });

  test("names exactly the calls of the source", async () => {
    const ok = [{ key: "sub", source: "./reviewed", dir: "reviewed" }];
    expect(await verify({ ...SOURCE, ...sealed(ok) })).not.toBeNull();
    for (const entries of [
      REDIRECT,
      [],
      [{ ...ok[0]!, source: "./other" }],
      [...ok, { key: "more", source: "./other", dir: "other" }],
    ]) {
      await expect(verify({ ...SOURCE, ...OTHER, ...sealed(entries) })).rejects.toThrow(MISMATCH);
    }
    await expect(verify({ ...SOURCE, ...OTHER, ...STATES["ambiguous index"] }))
      .rejects.toThrow("OpenTofu native module index differs from sealed lock");
    const packages = { "sub/main.tf": CHILD["main.tf"]!, "else/main.tf": OTHER["other/main.tf"]! };
    for (const [dir, map] of [
      [".terraform/modules/else", ".terraform/modules/else"],
      [".terraform/modules/sub", ".terraform/modules/else"],
      ["other", "other"],
    ] as const) {
      await expect(verify({ ...REMOTE, ...OTHER, ...sealed([remoteEntry(dir)], { ".\0sub": map }, packages) }))
        .rejects.toThrow();
    }
  });

  test("two installed copies of one call must have the same bytes", async () => {
    const files = { "main.tf": 'module "a" {\n  source = "./shared"\n}\nmodule "b" {\n  source = "./shared"\n}\noutput "loaded" {\n  value = module.a.loaded\n}\n',
      "shared/main.tf": REMOTE["main.tf"]! };
    const install = async (root: string, versions: readonly Files[]) => {
      let copies = 0;
      await materializeRemoteModules({ snapshotRoot: root, cloneGit: async ({ ref, destination }) => {
        await write(destination, versions[copies++]!);
        return { resolvedCommit: ref };
      } });
    };
    const same = await run(files);
    await install(same.workspace.sourceRoot, [CHILD, CHILD]);
    expect(await planAndApply(same.runId, "direct")).toMatchObject({ output: { value: "remote" } });
    const different = await directory(files);
    await install(different, [{ "main.tf": OTHER["other/main.tf"]! }, CHILD]);
    await expect(verifyMaterializedRemoteModules(different)).rejects.toThrow(MISMATCH);
  });
});

describe("the saved Plan", () => {
  test("is applied only when it holds the verified configuration", async () => {
    const { runId, workspace } = await run({ ...SOURCE, ...OTHER });
    const reviewed = await runPlan(runId, request("direct"));
    expect(reviewed.status).toBe("succeeded");
    const earlier = await directory({ ...SOURCE, ...OTHER, ...native("other") });
    const env = { PATH: "/usr/bin:/bin", TF_CLI_CONFIG_FILE: "/dev/null" };
    for (const argv of [["init"], ["plan", "-out", workspace.planPath]]) {
      const result = await runCommand(["/usr/bin/tofu", ...argv, "-input=false"], { cwd: earlier, context: { env } });
      expect(result.exitCode, result.stderr).toBe(0);
    }
    const digest = `sha256:${createHash("sha256").update(await readFile(workspace.planPath)).digest("hex")}`;
    await expect(runReviewedPlanApply(runId, "apply", { ...request("direct"),
      planArtifact: { ...(reviewed.planArtifact as object), digest } }))
      .rejects.toThrow("Saved Plan holds another OpenTofu configuration; create a new Plan");
    const sealedPlan = '{"encrypted_data":"","encryption_version":"v0"}';
    await writeFile(workspace.planPath, sealedPlan);
    await expect(runReviewedPlanApply(runId, "apply", { ...request("direct"), planArtifact: {
      ...(reviewed.planArtifact as object),
      digest: `sha256:${createHash("sha256").update(sealedPlan).digest("hex")}`,
    } })).rejects.toThrow("OpenTofu saved Plan metadata preflight rejected");
  });
});

describe("honest sources", () => {
  test.each(ROOTS)("install, update and remove as a %s root with local or sealed remote modules and a build", async (root) => {
    for (const [files, value] of [[SOURCE, "reviewed"], [REMOTE, "remote"]] as const) {
      const { runId, workspace } = await run(files);
      if (files === REMOTE) await seal(workspace.sourceRoot, CHILD);
      const sourceBuild = build({ "node_modules/x/main.tf": "terraform {}\n" });
      expect(await planAndApply(runId, root, { sourceBuild }))
        .toMatchObject({ output: { value }, summary: { add: 1 } });
      expect(await planAndApply(runId, root, { sourceBuild }, "update"))
        .toMatchObject({ output: { value }, summary: { add: 0, destroy: 0 } });
      expect(await planAndApply(runId, root, { sourceBuild }, "destroy"))
        .toMatchObject({ summary: { destroy: 1 } });
    }
  });

  test("a root with only local calls stays valid when the Runner sealed it", async () => {
    const { runId, workspace } = await run(SOURCE);
    await seal(workspace.sourceRoot, CHILD);
    expect((await verifyMaterializedRemoteModules(workspace.sourceRoot))?.remoteModuleDirectories).toEqual({});
    expect(await planAndApply(runId, "generated")).toMatchObject({ output: { value: "reviewed" } });
  });

  test("a source build may initialize OpenTofu for its own checks", async () => {
    const { runId } = await run(SOURCE);
    const sourceBuild = { ...build({}), commands: [...build({}).commands,
      { argv: ["/usr/bin/tofu", "init", "-backend=false", "-input=false"] }] };
    expect(await planAndApply(runId, "direct", { sourceBuild })).toMatchObject({ output: { value: "reviewed" } });
  });
});
