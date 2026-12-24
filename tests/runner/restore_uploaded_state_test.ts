import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runnerTestDirectory } from "../helpers/runner_test_directory.ts";
import { restoreUploadedState, workspaceForRun } from "../../runner/lib/artifacts.ts";

test("only an absent State upload allows initial creation, failed reads or copies stop the Run", async () => {
  const root = await mkdtemp(join(runnerTestDirectory(), "state-copy-"));
  const restoredStatePath = join(root, "restored.tfstate");
  const workspace = { ...workspaceForRun("state-copy-test"), restoredStatePath };
  try {
    await restoreUploadedState(workspace, root);
    await expect(readFile(join(root, "terraform.tfstate"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(restoreUploadedState(workspace, root, { priorState: { legacyDigestMissing: true } }))
      .rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(restoredStatePath);
    await expect(restoreUploadedState(workspace, root)).rejects.toThrow();
    await rm(restoredStatePath, { recursive: true });
    await writeFile(restoredStatePath, "");
    await expect(restoreUploadedState(workspace, root)).rejects.toThrow("empty");
    const state = '{"version":4,"serial":1}';
    await writeFile(restoredStatePath, state);
    await expect(restoreUploadedState(workspace, join(root, "missing"))).rejects.toMatchObject({ code: "ENOENT" });
    const priorState = { digest: "sha256:" + createHash("sha256").update(state).digest("hex") };
    for (const invalid of [{}, { digest: "wrong" }, { ...priorState, legacyDigestMissing: true }]) {
      await expect(restoreUploadedState(workspace, root, { priorState, stateScope: { priorState: invalid } }))
        .rejects.toThrow("does not match");
    }
    await expect(readFile(join(root, "terraform.tfstate"))).rejects.toMatchObject({ code: "ENOENT" });
    await restoreUploadedState(workspace, root, { priorState, stateScope: { priorState } });
    expect(await readFile(join(root, "terraform.tfstate"), "utf8")).toBe(state);
  } finally { await rm(root, { recursive: true, force: true }); }
});
