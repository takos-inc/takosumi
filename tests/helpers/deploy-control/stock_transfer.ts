import { expect } from "bun:test";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type VerifyDestination = (copy: Uint8Array) => Promise<() => Promise<void>>;

/** Synthetic provider-free state. The optional write exercise is available
 * only to callers that explicitly invoke it after source retirement. */
export async function verifyStockTransfer(
  transfer: (state: Uint8Array, verify: VerifyDestination) => Promise<Uint8Array>,
) {
  const root = await mkdtemp(join(tmpdir(), "stock-state-"));
  const source = join(root, "source");
  const dest = join(root, "dest");
  const run = async (cwd: string, ...args: string[]) => {
    const proc = Bun.spawn(["tofu", ...args], { cwd, env: { PATH: process.env.PATH, HOME: root, TMPDIR: root,
      TF_IN_AUTOMATION: "1", CHECKPOINT_DISABLE: "1" }, stdout: "ignore", stderr: "ignore" });
    return await proc.exited;
  };
  const config = 'resource "terraform_data" "example" { input = "one" }\n';
  try {
    for (const dir of [source, dest]) {
      await mkdir(dir, { mode: 0o700 });
      await writeFile(join(dir, "main.tf"), config);
      expect(await run(dir, "init", "-backend=false", "-input=false")).toBe(0);
    }
    expect(await run(source, "apply", "-auto-approve", "-input=false")).toBe(0);
    const state = await readFile(join(source, "terraform.tfstate"));
    let verified = false;
    const verify: VerifyDestination = async copy => {
      expect(state.equals(copy)).toBeTrue();
      await writeFile(join(dest, "terraform.tfstate"), copy, { mode: 0o600, flag: "wx" });
      expect(await run(dest, "state", "list")).toBe(0);
      const plan = () => run(dest, "plan", "-refresh=false", "-input=false", "-detailed-exitcode");
      expect(await plan()).toBe(0);
      await writeFile(join(dest, "main.tf"), config.replace("one", "two"));
      expect(await plan()).toBe(2);
      await writeFile(join(dest, "main.tf"), config);
      expect(await plan()).toBe(0);
      verified = true;
      return async () => {
        await writeFile(join(dest, "main.tf"), config.replace("one", "two"));
        expect(await run(dest, "apply", "-auto-approve", "-input=false")).toBe(0);
        expect(await plan()).toBe(0);
        expect(state.equals(await readFile(join(source, "terraform.tfstate")))).toBeTrue();
      };
    };
    const copy = await transfer(new Uint8Array(state), verify);
    if (!verified) await verify(copy);
  } finally { await rm(root, { recursive: true, force: true }); }
}
