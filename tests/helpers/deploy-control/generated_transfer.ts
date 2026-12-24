import { expect } from "bun:test";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { unzipSync } from "fflate";
import { generateOpenTofuChildModuleRoot } from "../../../lib/rootgen/src/mod.ts";
import type { VerifyDestination } from "./stock_transfer.ts";

export interface AppliedFiles { plan: Uint8Array; lock: Uint8Array }

/** Opt-in. Only the supplied offline mirror may resolve the test provider.
 * The actual resource is built in and makes no cloud request. */
export async function verifyGeneratedTransfer(mirror: string,
  transfer: (bytes: Uint8Array, verify: VerifyDestination, artifacts: AppliedFiles) => Promise<Uint8Array>) {
  if (!isAbsolute(mirror) || !/^\/[A-Za-z0-9._/-]+$/u.test(mirror)) throw Error("invalid fixture mirror");
  const root = await mkdtemp(join(tmpdir(), "generated-transfer-"));
  const origin = join(root, "from"), dest = join(root, "to"), cli = join(root, "terraform.rc");
  const run = (cwd: string, ...args: string[]) => Bun.spawn(["tofu", ...args], {
    cwd, env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, TF_CLI_CONFIG_FILE: cli,
      CHECKPOINT_DISABLE: "1", TF_IN_AUTOMATION: "1" }, stdout: "ignore", stderr: "ignore",
  }).exited;
  const provider = "registry.terraform.io/tako0614/takoform";
  const { files } = generateOpenTofuChildModuleRoot({
    rootProviderRequirements: [{ source: provider, moduleLocalName: "takoform", version: "4.0.0" }],
    inputs: { label: "before" }, outputAllowlist: {}, providerBindings: [{ provider, moduleLocalName: "takoform" }],
  });
  const child = `terraform {
  required_providers {
    takoform = {
      source = "${provider}"
      version = "4.0.0"
    }
  }
}
variable "label" { type = string }
resource "terraform_data" "app" { input = var.label }
`;
  try {
    await writeFile(cli, 'provider_installation { filesystem_mirror { path = "' + mirror + '" } }');
    await mkdir(join(origin, "module"), { recursive: true });
    for (const [name, text] of Object.entries(files)) await writeFile(join(origin, name), text);
    await writeFile(join(origin, "module/main.tf"), child);
    expect(await run(origin, "init", "-input=false", "-backend=false")).toBe(0);
    expect(await run(origin, "plan", "-out=plan", "-input=false")).toBe(0);
    expect(await run(origin, "apply", "-input=false", "plan")).toBe(0);
    const state = await readFile(join(origin, "terraform.tfstate"));
    const artifacts = { plan: await readFile(join(origin, "plan")), lock: await readFile(join(origin, ".terraform.lock.hcl")) };
    let updated = false;
    await transfer(state, async bundle => {
      const received = unzipSync(bundle);
      const expected = [...Object.keys(files), "module/main.tf", ".terraform.lock.hcl", "terraform.tfstate"];
      expect(Object.keys(received).sort()).toEqual([...expected, "takosumi-source.json"].sort());
      await mkdir(join(dest, "module"), { recursive: true });
      for (const name of expected) {
        expect((await readFile(join(origin, name))).equals(received[name]!)).toBeTrue();
        await writeFile(join(dest, name), received[name]!, { mode: 0o600, flag: "wx" });
      }
      expect(await run(dest, "init", "-input=false", "-backend=false", "-lockfile=readonly")).toBe(0);
      const plan = () => run(dest, "plan", "-refresh=false", "-input=false", "-detailed-exitcode");
      expect(await plan()).toBe(0);
      expect(artifacts.lock.equals(await readFile(join(dest, ".terraform.lock.hcl")))).toBeTrue();
      return async () => {
        await writeFile(join(dest, "main.tf"), files["main.tf"]!.replace('"before"', '"after"'));
        expect(await plan()).toBe(2);
        expect(await run(dest, "apply", "-input=false", "-auto-approve")).toBe(0);
        expect(await plan()).toBe(0);
        expect(state.equals(await readFile(join(origin, "terraform.tfstate")))).toBeTrue();
        updated = true;
      };
    }, artifacts);
    expect(updated).toBeTrue();
  } finally { await rm(root, { recursive: true, force: true }); }
}
