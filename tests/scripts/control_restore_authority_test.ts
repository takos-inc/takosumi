import { expect, test } from "bun:test";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import type {
  D1Database,
  D1PreparedStatement,
  D1Result,
} from "../../core/adapters/storage/d1.ts";
import {
  CloudflareD1OpenTofuControlStore,
  ensureD1OpenTofuLedgerSchema,
} from "../../worker/src/d1_opentofu_store.ts";
import { WorkspacesService } from "../../core/domains/workspaces/mod.ts";
import { D1AppOwnershipStore } from "../../core/domains/app-ownership/store.ts";
import { seedCapsuleModel } from "../helpers/deploy-control/model_fixture.ts";
import { isolatedD1Runtime } from "../helpers/deploy-control/d1_runtime.ts";
import {
  workerdD1Database,
  workerdD1Module,
} from "../helpers/deploy-control/workerd_d1.ts";
import {
  captureControlRestoreAuthorityReference,
  verifyControlRestoreAuthority,
} from "../../scripts/control-restore-authority.ts";

class FileD1 implements D1Database {
  readonly db: Database;
  constructor(filename: string) {
    this.db = new Database(filename);
    this.db.exec("pragma foreign_keys = on");
  }
  close() {
    this.db.close();
  }
  prepare(query: string): D1PreparedStatement {
    return new Statement(this.db, query);
  }
  async batch<T = unknown>(
    statements: readonly D1PreparedStatement[],
  ): Promise<readonly D1Result<T>[]> {
    this.db.exec("begin");
    try {
      const results: D1Result<T>[] = [];
      for (const statement of statements) {
        if (!(statement instanceof Statement))
          throw new Error("fixture batch mismatch");
        results.push(await statement.inBatch<T>());
      }
      this.db.exec("commit");
      return results;
    } catch (error) {
      this.db.exec("rollback");
      throw error;
    }
  }
  exec(query: string) {
    this.db.exec(query);
    return Promise.resolve({ count: 1, duration: 0 });
  }
}
class Statement implements D1PreparedStatement {
  constructor(
    readonly db: Database,
    readonly query: string,
    readonly values: readonly unknown[] = [],
  ) {}
  bind(...values: readonly unknown[]): D1PreparedStatement {
    return new Statement(this.db, this.query, values);
  }
  first<T = unknown>(): Promise<T | null> {
    return Promise.resolve(
      this.db
        .query(this.query)
        .get(...(this.values as SQLQueryBindings[])) as T | null,
    );
  }
  all<T = unknown>(): Promise<D1Result<T>> {
    return Promise.resolve({
      results: this.db
        .query(this.query)
        .all(...(this.values as SQLQueryBindings[])) as T[],
      success: true,
    });
  }
  run<T = unknown>(): Promise<D1Result<T>> {
    const result = this.db.run(this.query, this.values as SQLQueryBindings[]);
    return Promise.resolve({
      success: true,
      meta: {
        changes: result.changes,
        last_row_id: Number(result.lastInsertRowid),
      },
    });
  }
  raw<T = unknown>(options?: { columnNames?: boolean }): Promise<T[]> {
    const stmt = this.db.query(this.query);
    const rows = stmt.values(...(this.values as SQLQueryBindings[])) as T[];
    return Promise.resolve(
      options?.columnNames ? [stmt.columnNames as T, ...rows] : rows,
    );
  }
  inBatch<T = unknown>(): Promise<D1Result<T>> {
    return /^\s*(select|pragma)\b/iu.test(this.query)
      ? this.all<T>()
      : this.run<T>();
  }
}

const AT = "2026-12-29T14:00:00.000Z";
const scratch = () =>
  mkdtemp(
    join(process.env.TMPDIR ?? "/root/dev/tmp", "control-restore-authority-"),
  );

test("a current authority reference catches restored membership, owner, connection and State rollback", async () => {
  const root = await scratch();
  const referenceFile = join(root, "reference.sqlite");
  const candidateFile = join(root, "candidate.sqlite");
  let reference: FileD1 | undefined;
  let candidate: FileD1 | undefined;
  try {
    reference = new FileD1(referenceFile);
    await ensureD1OpenTofuLedgerSchema(reference);
    const store = new CloudflareD1OpenTofuControlStore(reference);
    let serial = 0;
    const workspaces = new WorkspacesService({
      store,
      newId: (kind) => `${kind}_restore_${++serial}`,
      now: () => new Date(AT),
    });
    const workspace = await workspaces.createWorkspaceForSharedAccount({
      handle: "restore-guard",
      displayName: "Restore guard",
      type: "organization",
      ownerUserId: "owner",
    });
    await workspaces.upsertWorkspaceMember({
      workspaceId: workspace.id,
      actorAccountId: "owner",
      accountId: "guest",
      roles: ["member"],
      status: "active",
    });
    const seeded = await seedCapsuleModel(store, {
      workspaceId: "workspace_state_restore",
      capsuleId: "cap_state_restore",
    });
    const owners = new D1AppOwnershipStore(reference, store);
    const firstOwner = {
      capsuleId: seeded.capsule.id,
      ownerAccountId: "former_owner",
      ownershipEpoch: 0,
      managementState: "active" as const,
      managementEpoch: 0,
      storageRoot: "apps/cap_state_restore",
    };
    expect(await owners.initializeOwnershipIfMissing(firstOwner)).toBe(true);
    await store.putStateVersion({
      id: "state_first",
      workspaceId: seeded.workspace.id,
      capsuleId: seeded.capsule.id,
      environment: seeded.capsule.environment,
      generation: 1,
      stateRef: "apps/cap_state_restore/state-first.tfstate.enc",
      digest: `sha256:${"a".repeat(64)}`,
      createdByRunId: "run_first",
      createdAt: AT,
    });
    await reference
      .prepare(
        "update capsules set current_state_version_id=?, current_state_generation=? where id=?",
      )
      .bind("state_first", 1, seeded.capsule.id)
      .run();
    await store.putConnection({
      id: "conn_restore",
      workspaceId: seeded.workspace.id,
      scope: "workspace",
      provider: "registry.opentofu.org/hashicorp/random",
      providerSource: "registry.opentofu.org/hashicorp/random",
      status: "verified",
      materialization: "secret",
      envNames: [],
      createdAt: AT,
      updatedAt: AT,
    });
    reference.close();
    reference = undefined;
    await copyFile(referenceFile, candidateFile); // exact old physical snapshot
    reference = new FileD1(referenceFile);
    candidate = new FileD1(candidateFile);
    const currentStore = new CloudflareD1OpenTofuControlStore(reference);
    const currentWorkspaces = new WorkspacesService({
      store: currentStore,
      now: () => new Date(AT),
    });
    await currentWorkspaces.upsertWorkspaceMember({
      workspaceId: workspace.id,
      actorAccountId: "owner",
      accountId: "guest",
      status: "suspended",
    });
    const currentOwners = new D1AppOwnershipStore(reference, currentStore);
    expect(
      await currentOwners.putOwnership(
        { ...firstOwner, ownerAccountId: "new_owner", ownershipEpoch: 1 },
        0,
      ),
    ).toBe(true);
    const connection = await currentStore.getConnection("conn_restore");
    if (!connection) throw new Error("fixture connection missing");
    await currentStore.putConnection({
      ...connection,
      status: "revoked",
      updatedAt: "2026-12-29T14:01:00.000Z",
    });
    await currentStore.putStateVersion({
      id: "state_second",
      workspaceId: seeded.workspace.id,
      capsuleId: seeded.capsule.id,
      environment: seeded.capsule.environment,
      generation: 2,
      stateRef: "apps/cap_state_restore/state-second.tfstate.enc",
      digest: `sha256:${"b".repeat(64)}`,
      createdByRunId: "run_second",
      createdAt: "2026-12-29T14:01:00.000Z",
    });
    await reference
      .prepare(
        "update capsules set current_state_version_id=?, current_state_generation=? where id=?",
      )
      .bind("state_second", 2, seeded.capsule.id)
      .run();
    const seedRunnerAuthority = async (db: FileD1) => {
      await db
        .prepare(
          "insert into install_runner_preferences(actor_subject,scope_key,revision,runner_profile_id) values (?,?,?,?)",
        )
        .bind("tsub_runner_fixture", "workspace:ws_restore_1", 1, null)
        .run();
      await db
        .prepare(
          "insert into customer_runner_registrations(id,profile_id,owner_account_id,workspace_id,connection_id,connection_revision,host_option_id,executor_id,image_digest,revision,status,created_at,updated_at,scope_kind) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .bind(
          "reg_runner_fixture",
          "profile_runner_fixture",
          "owner",
          workspace.id,
          "conn_restore",
          "rev_1",
          "host_fixture",
          "executor_fixture",
          `sha256:${"c".repeat(64)}`,
          1,
          "active",
          AT,
          AT,
          "workspace",
        )
        .run();
    };
    await seedRunnerAuthority(reference);
    expect(
      await currentWorkspaces.getWorkspaceForAccount("guest", workspace.id),
    ).toBeUndefined();
    const restoredWorkspaces = new WorkspacesService({
      store: new CloudflareD1OpenTofuControlStore(candidate),
    });
    expect(
      await restoredWorkspaces.getWorkspaceForAccount("guest", workspace.id),
    ).toBeDefined();

    const pinned = await captureControlRestoreAuthorityReference(reference);
    const result = await verifyControlRestoreAuthority({
      referenceDb: reference,
      candidateDb: candidate,
      expectedReferenceDigest: pinned.digest,
    });
    expect(result.status).toBe("blocked");
    expect(result).toMatchObject({ reason: "authority_mismatch" });
    if (result.status !== "blocked") throw new Error("rollback was accepted");
    const categories = new Set(
      result.differences?.map((value) => value.category),
    );
    expect(categories).toContain("workspace_members");
    expect(categories).toContain("capsules");
    expect(categories).toContain("connections");
    expect(categories).toContain("state_versions");
    expect(categories).toContain("install_runner_preferences");
    expect(categories).toContain("customer_runner_registrations");
    expect(JSON.stringify(result)).not.toContain("former_owner");
    expect(JSON.stringify(result)).not.toContain("conn_restore");

    expect(
      await verifyControlRestoreAuthority({
        referenceDb: reference,
        candidateDb: candidate,
        expectedReferenceDigest: "",
      }),
    ).toMatchObject({ status: "blocked", reason: "invalid_reference" });
    expect(
      await verifyControlRestoreAuthority({
        referenceDb: reference,
        candidateDb: candidate,
        expectedReferenceDigest: `sha256:${"0".repeat(64)}`,
      }),
    ).toMatchObject({ status: "blocked", reason: "invalid_reference" });
    expect(
      await verifyControlRestoreAuthority({
        referenceDb: reference,
        candidateDb: reference,
        expectedReferenceDigest: pinned.digest,
      }),
    ).toMatchObject({ status: "blocked", reason: "aliased_binding" });

    const empty = new FileD1(join(root, "empty-reference.sqlite"));
    try {
      await ensureD1OpenTofuLedgerSchema(empty);
      await expect(
        captureControlRestoreAuthorityReference(empty),
      ).rejects.toThrow("authority_reference_unreadable");
      expect(
        await verifyControlRestoreAuthority({
          referenceDb: empty,
          candidateDb: candidate,
          expectedReferenceDigest: pinned.digest,
        }),
      ).toMatchObject({ status: "blocked", reason: "reference_unreadable" });
    } finally {
      empty.close();
    }

    const candidateStore = new CloudflareD1OpenTofuControlStore(candidate);
    const candidateWorkspaces = new WorkspacesService({
      store: candidateStore,
      now: () => new Date(AT),
    });
    await candidateWorkspaces.upsertWorkspaceMember({
      workspaceId: workspace.id,
      actorAccountId: "owner",
      accountId: "guest",
      status: "suspended",
    });
    const candidateOwners = new D1AppOwnershipStore(candidate, candidateStore);
    expect(
      await candidateOwners.putOwnership(
        { ...firstOwner, ownerAccountId: "new_owner", ownershipEpoch: 1 },
        0,
      ),
    ).toBe(true);
    const candidateConnection =
      await candidateStore.getConnection("conn_restore");
    if (!candidateConnection) throw new Error("candidate connection missing");
    await candidateStore.putConnection({
      ...candidateConnection,
      status: "revoked",
      updatedAt: "2026-12-29T14:01:00.000Z",
    });
    await seedRunnerAuthority(candidate);
    const stateOnly = await verifyControlRestoreAuthority({
      referenceDb: reference,
      candidateDb: candidate,
      expectedReferenceDigest: pinned.digest,
    });
    expect(stateOnly).toMatchObject({
      status: "blocked",
      reason: "state_reconciliation_required",
    });
    if (stateOnly.status !== "blocked")
      throw new Error("older State was automatically accepted");
    expect(
      stateOnly.differences?.every(
        (value) =>
          value.category === "capsule_state" ||
          value.category === "state_versions",
      ),
    ).toBe(true);

    candidate.close();
    candidate = undefined;
    await copyFile(referenceFile, candidateFile);
    candidate = new FileD1(candidateFile);
    const equal = await verifyControlRestoreAuthority({
      referenceDb: reference,
      candidateDb: candidate,
      expectedReferenceDigest: pinned.digest,
    });
    expect(equal).toMatchObject({
      status: "matched",
      referenceDigest: pinned.digest,
    });
  } finally {
    candidate?.close();
    reference?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("native workerd D1 reference catches a restored member and owner", async () => {
  const runtime = await isolatedD1Runtime({
    compatibilityDate: "2026-07-17",
    modules: [
      workerdD1Module("control-restore-authority-native.mjs", [
        "CONTROL",
        "CANDIDATE",
      ]),
    ],
    d1Databases: {
      CONTROL: "restore-authority-reference",
      CANDIDATE: "restore-authority-candidate",
    },
  });
  try {
    const reference = workerdD1Database(runtime, "CONTROL");
    const candidate = workerdD1Database(runtime, "CANDIDATE");
    for (const [db, current] of [
      [reference, true],
      [candidate, false],
    ] as const) {
      await ensureD1OpenTofuLedgerSchema(db);
      const store = new CloudflareD1OpenTofuControlStore(db);
      let serial = 0;
      const workspaces = new WorkspacesService({
        store,
        newId: (kind) => `${kind}_native_${++serial}`,
        now: () => new Date(AT),
      });
      const workspace = await workspaces.createWorkspaceForSharedAccount({
        handle: "restore-native",
        displayName: "Restore native",
        type: "organization",
        ownerUserId: "owner",
      });
      await workspaces.upsertWorkspaceMember({
        workspaceId: workspace.id,
        actorAccountId: "owner",
        accountId: "guest",
        roles: ["member"],
        status: "active",
      });
      const seeded = await seedCapsuleModel(store, {
        workspaceId: "workspace_native_state",
        capsuleId: "cap_native_state",
      });
      const owners = new D1AppOwnershipStore(db, store);
      const first = {
        capsuleId: seeded.capsule.id,
        ownerAccountId: "former_owner",
        ownershipEpoch: 0,
        managementState: "active" as const,
        managementEpoch: 0,
        storageRoot: "apps/cap_native_state",
      };
      expect(await owners.initializeOwnershipIfMissing(first)).toBe(true);
      await db
        .prepare(
          "insert into capsule_members(capsule_id,account_id,status,created_at,updated_at) values (?,?,?,?,?)",
        )
        .bind(seeded.capsule.id, "member_native", "active", AT, AT)
        .run();
      if (current) {
        await workspaces.upsertWorkspaceMember({
          workspaceId: workspace.id,
          actorAccountId: "owner",
          accountId: "guest",
          status: "suspended",
        });
        expect(
          await owners.putOwnership(
            { ...first, ownerAccountId: "new_owner", ownershipEpoch: 1 },
            0,
          ),
        ).toBe(true);
      }
    }
    const pinned = await captureControlRestoreAuthorityReference(reference);
    expect(pinned.counts.capsule_members).toBe(1);
    const result = await verifyControlRestoreAuthority({
      referenceDb: reference,
      candidateDb: candidate,
      expectedReferenceDigest: pinned.digest,
    });
    expect(result).toMatchObject({
      status: "blocked",
      reason: "authority_mismatch",
    });
    if (result.status !== "blocked")
      throw new Error("native rollback was accepted");
    const categories = result.differences?.map((value) => value.category);
    expect(categories).toContain("workspace_members");
    expect(categories).toContain("capsules");
  } finally {
    await runtime.dispose();
  }
}, 60_000);
