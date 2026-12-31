import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import {
  materializeRemoteModules,
  projectMaterializedRemoteModules,
  verifyMaterializedRemoteModules,
  type RegistryResponse,
} from "../../runner/lib/remote_modules.ts";

const ROOT_COMMIT = "a".repeat(40);
const NESTED_COMMIT = "b".repeat(40);

function zipFixture(name: string, content: string, mode = 0o100644): Uint8Array {
  const nameBytes = new TextEncoder().encode(name);
  const plain = new TextEncoder().encode(content);
  const compressed = deflateRawSync(plain);
  let crc = 0xffffffff;
  for (const byte of plain) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  const local = new Uint8Array(30 + nameBytes.length + compressed.length);
  const l = new DataView(local.buffer);
  l.setUint32(0, 0x04034b50, true);
  l.setUint16(4, 20, true);
  l.setUint16(8, 8, true);
  l.setUint32(14, crc, true);
  l.setUint32(18, compressed.length, true);
  l.setUint32(22, plain.length, true);
  l.setUint16(26, nameBytes.length, true);
  local.set(nameBytes, 30);
  local.set(compressed, 30 + nameBytes.length);
  const central = new Uint8Array(46 + nameBytes.length);
  const c = new DataView(central.buffer);
  c.setUint32(0, 0x02014b50, true);
  c.setUint16(4, 3 << 8, true);
  c.setUint16(6, 20, true);
  c.setUint16(10, 8, true);
  c.setUint32(16, crc, true);
  c.setUint32(20, compressed.length, true);
  c.setUint32(24, plain.length, true);
  c.setUint16(28, nameBytes.length, true);
  c.setUint32(38, mode << 16, true);
  central.set(nameBytes, 46);
  const end = new Uint8Array(22);
  const e = new DataView(end.buffer);
  e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, 1, true);
  e.setUint16(10, 1, true);
  e.setUint32(12, central.length, true);
  e.setUint32(16, local.length, true);
  const archive = new Uint8Array(local.length + central.length + end.length);
  archive.set(local);
  archive.set(central, local.length);
  archive.set(end, local.length + central.length);
  return archive;
}

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "takosumi-remote-modules-"));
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
          await writeFile(join(destination, "sub", "README.md"), "reviewed auxiliary bytes\n");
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
    await writeFile(join(root, ".terraform/modules/registry/sub/README.md"), "tampered\n");
    await expect(verifyMaterializedRemoteModules(root)).rejects.toThrow(/differ/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Registry HTTPS ZIP is bounded, expanded, and content locked without Runner dependencies", async () => {
  const root = await fixture();
  const zip = zipFixture("package/main.tf", `terraform { required_version = ">= 1.12.0" }
output "ready" { value = true }`);
  let fetched = 0;
  try {
    await materializeRemoteModules({ snapshotRoot: root,
      registryRequest: async (url) => url.endsWith("/.well-known/terraform.json")
        ? { status: 200, headers: {}, body: JSON.stringify({ "modules.v1": "/v1/modules/" }) }
        : { status: 204, headers: { "x-terraform-get": "https://cdn.example.test/module.zip" }, body: "" },
      archiveRequest: async (url) => {
        expect(url).toBe("https://cdn.example.test/module.zip");
        fetched += 1;
        return zip;
      },
      cloneGit: async () => { throw new Error("archive must not clone Git"); },
    });
    expect(fetched).toBe(1);
    expect((await verifyMaterializedRemoteModules(root))?.remoteModuleDirectories).toEqual({
      ".\0registry": ".terraform/modules/registry/package",
    });
    const lock = JSON.parse(await readFile(join(root, ".terraform/modules/takosumi-module-lock.json"), "utf8")) as {
      modules: Array<{ archiveSha256?: string }>;
    };
    expect(lock.modules[1]?.archiveSha256).toMatch(/^[0-9a-f]{64}$/);
    const init = Bun.spawn(["tofu", "init", "-backend=false", "-get=false", "-input=false", "-no-color"], {
      cwd: root, stdout: "pipe", stderr: "pipe",
    });
    expect(await init.exited).toBe(0);
    expect(await verifyMaterializedRemoteModules(root)).not.toBeNull();
    await writeFile(join(root, ".terraform/modules/registry/package/main.tf"), "changed");
    await expect(verifyMaterializedRemoteModules(root)).rejects.toThrow(/differ/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Registry ZIP traversal and symlink fail before cache publication", async () => {
  for (const zip of [
    zipFixture("../outside.tf", "evil"),
    zipFixture("package/main.tf", "evil", 0o120777),
  ]) {
    const root = await fixture();
    try {
      await expect(materializeRemoteModules({ snapshotRoot: root,
        registryRequest: async (url) => url.endsWith("/.well-known/terraform.json")
          ? { status: 200, headers: {}, body: JSON.stringify({ "modules.v1": "/v1/modules/" }) }
          : { status: 204, headers: { "x-terraform-get": "https://cdn.example.test/module.zip" }, body: "" },
        archiveRequest: async () => zip,
        cloneGit: async () => { throw new Error("archive must not clone Git"); },
      })).rejects.toThrow();
      expect(await verifyMaterializedRemoteModules(root)).toBeNull();
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test("unpinned Git is refused before network or snapshot publication", async () => {
  const root = await mkdtemp(join(tmpdir(), "takosumi-remote-modules-"));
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
  const root = await mkdtemp(join(tmpdir(), "takosumi-local-modules-"));
  try {
    await mkdir(join(root, ".terraform", "modules"), { recursive: true });
    await writeFile(join(root, ".terraform", "modules", "modules.json"),
      JSON.stringify({ Modules: [{ Key: "", Source: "", Dir: "." }] }));
    expect(await verifyMaterializedRemoteModules(root)).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("generated root projects sealed child module bytes and native call keys", async () => {
  const source = await mkdtemp(join(tmpdir(), "takosumi-remote-projection-"));
  const generated = await mkdtemp(join(tmpdir(), "takosumi-generated-projection-"));
  try {
    await writeFile(join(source, "main.tf"),
      `module "child" { source = "git::https://example.com/child.git?ref=${ROOT_COMMIT}" }`);
    await materializeRemoteModules({ snapshotRoot: source,
      cloneGit: async ({ destination, ref }) => {
        await mkdir(destination, { recursive: true });
        await writeFile(join(destination, "main.tf"), `output "x" { value = "ok" }`);
        return { resolvedCommit: ref };
      },
    });
    await mkdir(join(generated, "module"));
    await writeFile(join(generated, "main.tf"), `module "module" { source = "./module" }`);
    await writeFile(join(generated, "module", "main.tf"),
      await readFile(join(source, "main.tf")));
    expect(await projectMaterializedRemoteModules(source, generated)).toBe(true);
    expect((await verifyMaterializedRemoteModules(generated))?.remoteModuleDirectories).toEqual({
      "module\0child": ".terraform/modules/module.child",
    });
    const native = JSON.parse(await readFile(join(generated, ".terraform/modules/modules.json"), "utf8")) as {
      Modules: Array<{ Key: string; Dir: string }>;
    };
    expect(native.Modules.map(({ Key, Dir }) => [Key, Dir])).toEqual([
      ["", "."], ["module", "module"], ["module.child", ".terraform/modules/module.child"],
    ]);
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(generated, { recursive: true, force: true });
  }
});
