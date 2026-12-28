import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PartitionedSecretBoundaryCrypto } from "../../../../core/adapters/secret-store/memory.ts";
import { ObjectKeyArtifactReferenceAllocator } from "../../../../core/adapters/storage/artifact-references.ts";
import { SqlOpenTofuControlStore } from "../../../../core/domains/deploy-control/store_sql.ts";
import { WorkspacesService } from "../../../../core/domains/workspaces/mod.ts";
import { createFileOpenTofuStateArtifactStore } from "../../../../deploy/node-postgres/src/local-opentofu-runner.ts";
import { LocalOpenTofuStateRecoveryArtifactStore } from "../../../../deploy/node-postgres/src/local-state-recovery-artifact-store.ts";
import { PGliteSqlClient } from "../../../helpers/deploy-control/pglite_sql_client.ts";
import { createLocalOperatorRecoveryFixture } from "../../../helpers/deploy-control/local_operator_recovery_fixture.ts";
import { runnerTestDirectory } from "../../../helpers/runner_test_directory.ts";
import { commitApprovedLocalStateRecovery } from "../../../../scripts/lib/local-operator-state-recovery.ts";

const KEY = "synthetic-operator-recovery-test-key-at-least-32-bytes";

test("isolated database and encrypted State restore retains authority fences", async () => {
  const root = await mkdtemp(join(runnerTestDirectory(), "takosumi-isolated-restore-"));
  const formerFixtureRoot = process.env.TAKOSUMI_OPERATOR_RECOVERY_TEST_ROOT;
  process.env.TAKOSUMI_OPERATOR_RECOVERY_TEST_ROOT = root;
  let source: PGliteSqlClient | undefined;
  let restored: PGliteSqlClient | undefined;
  try {
    source = await PGliteSqlClient.create();
    const original = new SqlOpenTofuControlStore({ client: source });
    const fixture = await createLocalOperatorRecoveryFixture(original);
    const committed = await commitApprovedLocalStateRecovery(fixture.input);
    expect(committed.status).toBe("committed");
    if (committed.status === "conflict") throw new Error("synthetic recovery conflict");

    const member = {
      id: "member_restore_drill", workspaceId: fixture.seeded.workspace.id,
      accountId: "revoked_account", roles: ["member"] as const,
      status: "suspended" as const,
      createdAt: "2026-06-06T00:00:00.000Z", updatedAt: "2026-06-07T00:00:00.000Z",
    };
    await original.putWorkspaceMember({ ...member, status: "active" });
    expect((await original.getWorkspaceMember(member.workspaceId, member.accountId))?.status).toBe("active");
    await original.putWorkspaceMember(member);
    expect((await original.getWorkspaceMember(member.workspaceId, member.accountId))?.status).toBe("suspended");
    const originalEpoch = await original.getCapsuleExecutionAuthorityEpoch(fixture.seeded.capsule.id);

    // A stopped, single-writer cut keeps the DB cursor and immutable object
    // bytes at one point. The two artifacts are copied to a separate target.
    const backup = join(root, "backup");
    const target = join(root, "empty-target");
    await mkdir(backup);
    await mkdir(target);
    expect(await readdir(target)).toEqual([]);
    await writeFile(join(backup, "control.pglite"), new Uint8Array(await (await source.snapshotDataDir()).arrayBuffer()));
    await cp(join(fixture.root, "state"), join(backup, "state"), { recursive: true });
    await source.close();
    source = undefined;

    await cp(join(backup, "control.pglite"), join(target, "control.pglite"));
    restored = await PGliteSqlClient.fromDataDirSnapshot(new Blob([await readFile(join(target, "control.pglite"))]));
    const recovered = new SqlOpenTofuControlStore({ client: restored });
    const capsule = await recovered.getCapsule(fixture.seeded.capsule.id);
    expect(capsule).toMatchObject({ currentStateGeneration: 1, currentStateVersionId: committed.stateVersion.id });
    expect(await recovered.getWorkspace(fixture.seeded.workspace.id)).toEqual(fixture.seeded.workspace);
    expect((await recovered.getProject(fixture.seeded.project.id))?.id).toBe(fixture.seeded.project.id);
    expect((await recovered.getSource(fixture.seeded.source.id))?.id).toBe(fixture.seeded.source.id);
    expect((await recovered.getApplyRun(fixture.failed.id))?.status).toBe("failed");
    expect(await recovered.getStateVersion(committed.stateVersion.id)).toEqual(committed.stateVersion);
    expect(await recovered.getCapsuleExecutionAuthorityEpoch(capsule!.id)).toBe(originalEpoch);

    const state = createFileOpenTofuStateArtifactStore(join(target, "state"),
      new PartitionedSecretBoundaryCrypto({ globalPassphrase: KEY }));
    expect(await state.readRecovery(committed.stateVersion.stateRef)).toBeUndefined();
    await cp(join(backup, "state"), join(target, "state"), { recursive: true });
    const wrongKey = createFileOpenTofuStateArtifactStore(join(target, "state"),
      new PartitionedSecretBoundaryCrypto({ globalPassphrase: "different-synthetic-recovery-key-at-least-32-bytes" }));
    await expect(wrongKey.readRecovery(committed.stateVersion.stateRef)).rejects.toThrow();
    const artifact = await state.readRecovery(committed.stateVersion.stateRef);
    expect(artifact?.stateDigest).toBe(committed.stateVersion.digest);
    expect(artifact?.encryptedDigest).toBe(fixture.staged.artifact.encryptedDigest);
    expect(JSON.parse(new TextDecoder().decode(artifact?.stateBytes)).serial).toBe(1);

    const workspaces = new WorkspacesService({ store: recovered });
    expect((await recovered.getWorkspaceMember(member.workspaceId, member.accountId))?.status).toBe("suspended");
    expect(await workspaces.getWorkspaceForAccount(member.accountId, member.workspaceId)).toBeUndefined();
    expect((await workspaces.getWorkspaceForAccount(fixture.seeded.workspace.ownerUserId, member.workspaceId))?.id)
      .toBe(member.workspaceId);
    await expect(recovered.patchCapsule(capsule!.id, { status: "active" },
      { currentStateVersionId: undefined, status: "error" })).rejects.toThrow();
    expect((await recovered.getCapsule(capsule!.id))?.currentStateGeneration).toBe(1);

    const replay = await commitApprovedLocalStateRecovery({ ...fixture.input, store: recovered,
      verifier: new LocalOpenTofuStateRecoveryArtifactStore({ store: state,
        allocator: new ObjectKeyArtifactReferenceAllocator(), capsules: recovered }) });
    expect(replay.status).toBe("replayed");
    expect((await recovered.getCapsule(capsule!.id))?.currentStateGeneration).toBe(1);
  } finally {
    if (formerFixtureRoot === undefined) delete process.env.TAKOSUMI_OPERATOR_RECOVERY_TEST_ROOT;
    else process.env.TAKOSUMI_OPERATOR_RECOVERY_TEST_ROOT = formerFixtureRoot;
    await restored?.close();
    await source?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 90_000);
