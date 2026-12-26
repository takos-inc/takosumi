import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  materializeRemoteModules,
  verifyMaterializedRemoteModules,
  type RegistryResponse,
} from "../../runner/lib/remote_modules.ts";

const ROOT_COMMIT = "a".repeat(40);
const NESTED_COMMIT = "b".repeat(40);

async function fixture(): Promise<string> {
  const root = await mkdtemp("/root/dev/tmp/takosumi-remote-modules-");
  await writeFile(join(root, "main.tf"), `module "registry" {
  source = "registry.example.test/team/network/aws"
  version = "1.2.3"
}\n`);
  return root;
}

test("exact custom Registry and nested pinned Git modules are sealed and verified", async () => {
  const root = await fixture();
  const requested: string[] = [];
  try {
    const result = await materializeRemoteModules({
      snapshotRoot: root,
      registryRequest: async (url): Promise<RegistryResponse> => {
        requested.push(url);
        return url.endsWith("/.well-known/terraform.json")
          ? { status: 200, headers: {}, body: JSON.stringify({ "modules.v1": "/v1/modules/" }) }
          : { status: 200, headers: {}, body: JSON.stringify({
              location: `git::https://github.com/example/network.git?ref=${ROOT_COMMIT}`,
            }) };
      },
      cloneGit: async ({ url, ref, destination }) => {
        await mkdir(destination, { recursive: true });
        if (url.endsWith("network.git")) {
          expect(ref).toBe(ROOT_COMMIT);
          await writeFile(join(destination, "main.tf"), `terraform { required_version = ">= 1.11.0" }
module "sub" { source = "./sub" }
module "nested" { source = "git::https://example.com/inner.git?ref=${NESTED_COMMIT}" }`);
          await mkdir(join(destination, "sub"));
          await writeFile(join(destination, "sub", "main.tf"), `output "x" { value = "ok" }`);
        } else {
          expect(url).toBe("https://example.com/inner.git");
          expect(ref).toBe(NESTED_COMMIT);
          await writeFile(join(destination, "main.tf"), `output "nested" { value = true }`);
        }
        return { resolvedCommit: ref };
      },
    });
    expect(result).not.toBeNull();
    expect(requested).toEqual([
      "https://registry.example.test/.well-known/terraform.json",
      "https://registry.example.test/v1/modules/team/network/aws/1.2.3/download",
    ]);
    const verified = await verifyMaterializedRemoteModules(root);
    expect(verified?.remoteModuleDirectories).toEqual({
      ".\0registry": ".terraform/modules/registry",
      ".terraform/modules/registry\0nested": ".terraform/modules/registry.nested",
    });
    const native = JSON.parse(await readFile(join(root, ".terraform/modules/modules.json"), "utf8")) as {
      Modules: Array<{ Key: string; Dir: string; Version?: string }>;
    };
    expect(native.Modules.map((item) => [item.Key, item.Dir, item.Version ?? null])).toEqual([
      ["", ".", null],
      ["registry", ".terraform/modules/registry", "1.2.3"],
      ["registry.nested", ".terraform/modules/registry.nested", null],
      ["registry.sub", ".terraform/modules/registry/sub", null],
    ]);
    await writeFile(join(root, ".terraform/modules/registry/sub/main.tf"), "tampered");
    await expect(verifyMaterializedRemoteModules(root)).rejects.toThrow(/differ/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unpinned Git is refused before network or snapshot publication", async () => {
  const root = await mkdtemp("/root/dev/tmp/takosumi-remote-modules-");
  try {
    await writeFile(join(root, "main.tf"), `module "bad" {
      source = "git::https://example.com/thing.git?ref=main"
    }`);
    let cloned = false;
    await expect(materializeRemoteModules({ snapshotRoot: root,
      cloneGit: async () => { cloned = true; return { resolvedCommit: ROOT_COMMIT }; },
    })).rejects.toThrow(/full commit SHA/);
    expect(cloned).toBe(false);
    expect(await verifyMaterializedRemoteModules(root)).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("native local-only OpenTofu module cache needs no remote lock", async () => {
  const root = await mkdtemp("/root/dev/tmp/takosumi-local-modules-");
  try {
    await mkdir(join(root, ".terraform", "modules"), { recursive: true });
    await writeFile(join(root, ".terraform", "modules", "modules.json"),
      JSON.stringify({ Modules: [{ Key: "", Source: "", Dir: "." }] }));
    expect(await verifyMaterializedRemoteModules(root)).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
