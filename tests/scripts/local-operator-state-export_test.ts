import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { InMemoryOpenTofuControlStore } from "../../core/domains/deploy-control/store.ts";
import { InMemoryGitInstallPlanStore } from "../../core/domains/install-plans/store.ts";
import { commitApprovedLocalStateRecovery } from "../../scripts/lib/local-operator-state-recovery.ts";
import { exportFrozenLocalState } from "../../scripts/lib/local-operator-state-export.ts";
import { createLocalOperatorRecoveryFixture } from "../helpers/deploy-control/local_operator_recovery_fixture.ts";

async function prepare(bytes?: Uint8Array) {
  const store = new InMemoryOpenTofuControlStore();
  store.attachGitInstallPlanStore(new InMemoryGitInstallPlanStore(store));
  const f = await createLocalOperatorRecoveryFixture(store, bytes);
  try {
    const committed = await commitApprovedLocalStateRecovery(f.input);
    if (committed.status === "conflict") throw Error("fixture conflict");
    const { workspaceId, capsuleId, environment, caseId, selectedTargetId, approvedOperatorId,
      plaintextSha256, commandTimestamp, expiresAt } = f.profile;
    const profile = { format: "takosumi.local-operator-state-export/v1", purpose: "export-frozen-opentofu-state",
      workspaceId, capsuleId, environment, caseId, selectedTargetId, approvedOperatorId, plaintextSha256,
      commandTimestamp, expiresAt, generation: 1, managementEpoch: 2, sourceSnapshotId: f.plan.sourceSnapshotId,
      createdByRunId: committed.run.id, stateVersionId: committed.stateVersion.id };
    if (bytes) {
      // Model a subsequent normal Apply with its own encrypted artifact and generation.
      const version = { ...committed.stateVersion, id: "state_second", generation: 2,
        createdByRunId: "apply_second", stateRef: "second.tfstate.enc" };
      const plan = { ...f.plan, id: "plan_second", operation: "update" as const, baseStateGeneration: 1,
        capsuleCurrentStateVersionId: committed.stateVersion.id, appliedApplyRunId: version.createdByRunId };
      await store.putPlanRun(plan);
      await store.putApplyRun({ ...f.failed, id: version.createdByRunId, planRunId: plan.id, operation: "update",
        status: "succeeded", auditEvents: [], stateVersionId: version.id,
        expected: { ...f.failed.expected, planRunId: plan.id, currentStateVersionId: committed.stateVersion.id } });
      await f.artifactStore.commit({ stateRef: version.stateRef, workspaceId, environment, generation: 2,
        subject: { kind: "capsule", id: capsuleId }, createdByRunId: version.createdByRunId, action: "apply",
        stateDigest: plaintextSha256, stateBytes: bytes, result: { stateDigest: plaintextSha256 } });
      await store.putStateVersion(version);
      await store.patchCapsule(capsuleId, { currentStateVersionId: version.id, currentStateGeneration: 2 });
      Object.assign(profile, { generation: 2, stateVersionId: version.id, createdByRunId: version.createdByRunId });
    }
    const prefix = join(f.input.approvalDirectory, caseId + ".export");
    const write = (patch = {}) => writeFile(prefix + ".json", JSON.stringify({ ...profile, ...patch }), { mode: 0o600 });
    await write();
    const freeze = async () => {
      await store.beginWorkspaceDraining(workspaceId, { workspaceId, managementState: "active", managementEpoch: 1 });
      const result = await store.freezeWorkspaceManagementIfQuiescent({ workspaceId, managementState: "draining", managementEpoch: 2 });
      expect(result.status).toBe("frozen");
    };
    return { input: { ...f.input, artifacts: f.artifactStore }, root: f.root, freeze, write, workspaceId, target: prefix + ".tfstate" };
  } catch (error) { await rm(f.root, { recursive: true, force: true }); throw error; }
}

test("export requires exact frozen lineage and publishes once, preserving native bytes and freeze", async () => {
  const f = await prepare();
  try {
    await expect(exportFrozenLocalState(f.input)).rejects.toThrow("local_state_export_refused");
    await f.freeze();
    for (const patch of [{ managementEpoch: 1 }, { purpose: "stage-initial-create-state" }, { extra: true },
      { generation: 2 }, { sourceSnapshotId: "wrong" }, { workspaceId: "other" }, { environment: "other" },
      { createdByRunId: "other" }, { stateVersionId: "other" }, { plaintextSha256: "sha256:" + "0".repeat(64) },
      { expiresAt: new Date(0).toISOString() }, { approvedOperatorId: "other" }]) {
      await f.write(patch);
      await expect(exportFrozenLocalState(f.input)).rejects.toThrow("local_state_export_refused");
    }
    await f.write();
    await exportFrozenLocalState(f.input);
    expect((await stat(f.target)).mode & 0o777).toBe(0o600);
    const before = await readFile(f.target);
    expect(JSON.parse(before.toString()).serial).toBe(1);
    await expect(exportFrozenLocalState(f.input)).rejects.toThrow("local_state_export_refused");
    expect(await readFile(f.target)).toEqual(before);
    expect((await f.input.store.getWorkspaceManagement(f.workspaceId))?.managementState).toBe("frozen");
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("a corrupt artifact or withdrawn approval during decryption leaves no output or temporary file", async () => {
  const f = await prepare();
  try {
    await f.freeze();
    const files = await readdir(f.input.approvalDirectory);
    for (const corrupt of [true, false]) {
      const artifacts = { read: async (ref: string) => {
        const a = (await f.input.artifacts.read(ref))!;
        if (corrupt) return { ...a, stateBytes: new Uint8Array([1]) };
        await f.write({ approvedOperatorId: "withdrawn" });
        return a;
      } };
      await expect(exportFrozenLocalState({ ...f.input, artifacts })).rejects.toThrow("local_state_export_refused");
      expect(await readdir(f.input.approvalDirectory)).toEqual(files);
    }
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("a changed current generation before the final link discards the private temporary file", async () => {
  const f = await prepare();
  try {
    await f.freeze();
    const files = await readdir(f.input.approvalDirectory);
    const store = f.input.store;
    const get = store.getCapsule.bind(store);
    let reads = 0;
    store.getCapsule = async id => {
      const capsule = await get(id);
      return ++reads === 3 && capsule ? { ...capsule, currentStateGeneration: 2 } : capsule;
    };
    await expect(exportFrozenLocalState(f.input)).rejects.toThrow("local_state_export_refused");
    expect(reads).toBe(3);
    expect(await readdir(f.input.approvalDirectory)).toEqual(files);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

if (process.env.TAKOSUMI_TEST_STOCK_TOFU === "1") {
  test("stock OpenTofu plans no changes from a transferred state and detects a changed input", async () => {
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
      const f = await prepare(new Uint8Array(state));
      try {
        await f.freeze();
        await exportFrozenLocalState(f.input);
        const copy = await readFile(f.target);
        expect(copy.equals(state)).toBeTrue();
        await writeFile(join(dest, "terraform.tfstate"), copy, { mode: 0o600, flag: "wx" });
        expect(await run(dest, "state", "list")).toBe(0);
        const plan = () => run(dest, "plan", "-refresh=false", "-input=false", "-detailed-exitcode");
        expect(await plan()).toBe(0);
        await writeFile(join(dest, "main.tf"), config.replace("one", "two"));
        expect(await plan()).toBe(2);
      } finally { await rm(f.root, { recursive: true, force: true }); }
    } finally { await rm(root, { recursive: true, force: true }); }
  });
}
