import { expect, test } from "bun:test";
import type { Capsule, InstallConfig } from "takosumi-contract/install-configs";
import type { CapsuleCompatibilityReport } from "takosumi-contract/capsules";
import type { SourceSnapshot } from "takosumi-contract/sources";
import { stableJsonDigest, stableStringify } from "../../../../core/shared/runtime/digest.ts";
import type { SqlClient, SqlParameters, SqlQueryResult, SqlTransaction } from "../../../../core/adapters/storage/sql.ts";
import { SqlOpenTofuControlStore } from "../../../../core/domains/deploy-control/store_sql.ts";
import { MODULE_SECRET_KIND, moduleSecretOwnerRef } from "../../../../core/domains/deploy-control/module_secret_material.ts";
import type { StoredSecretBlob } from "../../../../core/domains/deploy-control/store.ts";
import { installConfigSuccessorDigest, reAdoptionTargetInstallConfigId } from "../../../../core/domains/capsules/repository_re_adoption.ts";
import { PGliteSqlClient } from "../../../helpers/deploy-control/pglite_sql_client.ts";

const NOW = "2026-12-30T00:00:00.000Z";

function capsule(id: string): Capsule {
  return {
    id,
    workspaceId: "ws_pg_generation",
    projectId: "project_pg_generation",
    name: id,
    slug: id,
    sourceId: `source_${id}`,
    installConfigId: `config_${id}`,
    installingPrincipalId: "principal_pg_generation",
    environment: "production",
    currentStateGeneration: 0,
    status: "pending",
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function blob(capsuleId: string, generation?: string): StoredSecretBlob {
  const ref = moduleSecretOwnerRef(capsuleId, generation);
  return {
    id: `secret_${ref}`,
    connectionId: ref,
    workspaceId: "ws_pg_generation",
    kind: MODULE_SECRET_KIND,
    ciphertext: "synthetic-sealed-input",
    encryptedDek: "synthetic-wrapped-key",
    nonce: "synthetic-nonce",
    aad: "synthetic-aad",
    keyVersion: 1,
    createdAt: NOW,
  };
}

class FailGenerationInsertClient implements SqlClient {
  constructor(private readonly base: SqlClient) {}

  query<Row extends Record<string, unknown> = Record<string, unknown>>(
    query: string, parameters?: SqlParameters,
  ): Promise<SqlQueryResult<Row>> {
    return this.base.query<Row>(query, parameters);
  }

  transaction<T>(fn: (transaction: SqlTransaction) => T | Promise<T>): Promise<T> {
    return this.base.transaction((transaction) => fn({
      query: <Row extends Record<string, unknown> = Record<string, unknown>>(
        query: string, parameters?: SqlParameters,
      ): Promise<SqlQueryResult<Row>> => {
        if (/insert into\s+"?takosumi_connection_secret_blobs/iu.test(query)) {
          throw new Error("injected generation insert failure");
        }
        return transaction.query<Row>(query, parameters);
      },
      transaction: transaction.transaction.bind(transaction),
    }));
  }
}

test("Postgres collects only one confirmed terminal Capsule's generated module secrets", async () => {
  const client = await PGliteSqlClient.create();
  try {
    const store = new SqlOpenTofuControlStore({ client });
    const first = capsule("cap_pg_generation");
    const other = capsule("cap_pg_generation_other");
    for (const record of [first, other]) {
      await store.putCapsule(record);
      await store.putSecretBlob(blob(record.id));
      await store.putSecretBlob(blob(record.id, "generation_1"));
    }
    const foreignRef = moduleSecretOwnerRef(first.id, "foreign_workspace");
    const mismatchedWorkspaceRef = moduleSecretOwnerRef(first.id, "mismatched_workspace_json");
    const mismatchedIdRef = moduleSecretOwnerRef(first.id, "mismatched_id_json");
    await store.putSecretBlob({ ...blob(first.id, "foreign_workspace"), workspaceId: "ws_foreign" });
    await store.putSecretBlob(blob(first.id, "mismatched_workspace_json"));
    await store.putSecretBlob(blob(first.id, "mismatched_id_json"));
    await client.query(
      `update takosumi_connection_secret_blobs
          set blob_json = jsonb_set(blob_json, '{workspaceId}', '"ws_foreign"'::jsonb)
        where connection_id = $1`,
      [mismatchedWorkspaceRef],
    );
    await client.query(
      `update takosumi_connection_secret_blobs
          set blob_json = jsonb_set(blob_json, '{id}', '"secret_wrong"'::jsonb)
        where connection_id = $1`,
      [mismatchedIdRef],
    );
    await store.deleteModuleSecretGenerations(first.id);
    expect(await store.getSecretBlob(moduleSecretOwnerRef(first.id, "generation_1"))).toBeDefined();

    // An inconsistent physical status is not proof that the stored Capsule is terminal.
    await client.query("update takosumi_capsules set status = 'destroyed' where id = $1", [first.id]);
    await store.deleteModuleSecretGenerations(first.id);
    expect(await store.getSecretBlob(moduleSecretOwnerRef(first.id, "generation_1"))).toBeDefined();

    await store.putCapsule({ ...first, status: "destroyed" });
    await store.deleteModuleSecretGenerations(first.id);
    expect(await store.getSecretBlob(moduleSecretOwnerRef(first.id, "generation_1"))).toBeUndefined();
    expect(await store.getSecretBlob(moduleSecretOwnerRef(first.id))).toBeDefined();
    expect(await store.getSecretBlob(moduleSecretOwnerRef(other.id, "generation_1"))).toBeDefined();
    expect(await store.getSecretBlob(foreignRef)).toBeDefined();
    expect(await store.getSecretBlob(mismatchedWorkspaceRef)).toBeDefined();
    expect(await store.getSecretBlob(mismatchedIdRef)).toBeDefined();
  } finally {
    await client.close();
  }
});

test("Postgres rotates a reviewed generation with the pointer CAS, rejecting stale owner and stale Capsule state", async () => {
  const client = await PGliteSqlClient.create();
  try {
    const store = new SqlOpenTofuControlStore({ client });
    const current = capsule("cap_pg_rotate");
    const workspaceId = current.workspaceId;
    const ownerAccountId = "owner_pg_rotate";
    const sourceUrl = "https://example.com/pg-rotate.git";
    const digest = `sha256:${"a".repeat(64)}`;
    await store.putWorkspace({
      id: workspaceId, handle: workspaceId, displayName: workspaceId,
      type: "personal", ownerUserId: ownerAccountId,
      createdAt: NOW, updatedAt: NOW,
    });
    await store.putSource({
      id: current.sourceId, workspaceId, name: current.name,
      url: sourceUrl, defaultRef: "release", defaultPath: "infra",
      status: "active", autoSync: false, hookSecretHash: "synthetic-hash",
      createdAt: NOW, updatedAt: NOW,
    });
    const predecessor: InstallConfig = {
      id: current.installConfigId, workspaceId, name: "initial",
      variableMapping: {}, outputAllowlist: {}, policy: {},
      sourceSelector: { url: sourceUrl, path: "infra" },
      createdAt: NOW, updatedAt: NOW,
    };
    const initial = await store.createCapsuleInitialAuthority({
      capsule: current,
      installConfig: predecessor,
      providerBindingSet: {
        id: "binding_pg_rotate", workspaceId, capsuleId: current.id,
        environment: current.environment, bindings: [], createdAt: NOW, updatedAt: NOW,
      },
      initialOwnership: {
        capsuleId: current.id, ownerAccountId, ownershipEpoch: 0,
        managementState: "active", managementEpoch: 0,
        storageRoot: `apps/${current.id}`,
      },
    });
    expect(initial.status).toBe("created");
    const snapshotId = "snap_pg_rotate";
    await store.putSourceSnapshot({
      id: snapshotId, origin: "git", workspaceId, sourceId: current.sourceId,
      url: sourceUrl, ref: "release", resolvedCommit: "a".repeat(40),
      path: "infra", archiveRef: "synthetic-archive", archiveDigest: digest,
      archiveSizeBytes: 1, fetchedByRunId: "synthetic-sync", fetchedAt: NOW,
      repositoryManifest: {
        status: "present", digest,
        document: {
          apiVersion: "takosumi.com/v1", kind: "Repository",
          install: { modules: { infra: { inputs: [{
            name: "token", source: { kind: "user" }, type: "string",
            secret: true, required: true,
          }] } } },
        },
      },
    } as SourceSnapshot);
    await store.putCapsuleCompatibilityReport({
      id: "report_pg_rotate", sourceId: current.sourceId,
      sourceSnapshotId: snapshotId, modulePath: ".", level: "ready",
      findings: [], providerPackages: [], rootProviderRequirements: [],
      resources: [], dataSources: [], provisioners: [],
      rootModuleVariables: ["token"],
      rootModuleVariableDeclarations: [{
        name: "token", type: "string", hasDefault: false,
        sensitive: true, ephemeral: true,
      }],
      createdAt: NOW,
    } as CapsuleCompatibilityReport);

    const authority = await store.getWorkspaceManagement(workspaceId);
    expect(authority?.managementState).toBe("active");
    const management = {
      workspaceId, managementState: "active" as const,
      managementEpoch: authority!.managementEpoch,
    };
    const predecessorDigest = await stableJsonDigest(predecessor);
    const targetId = await reAdoptionTargetInstallConfigId({
      scopeRef: workspaceId, capsuleId: current.id,
      actorSubject: ownerAccountId, idempotencyKeyHash: digest,
    });
    const provisional: InstallConfig = {
      ...predecessor, id: targetId, name: "reviewed rotation",
      moduleSecretNames: ["token"], moduleSecretGeneration: targetId,
      internal: {
        reason: "per_install_overrides", sourceSnapshotId: snapshotId,
        repositoryInstallUxDigest: digest,
        reAdoption: {
          capsuleId: current.id, actorSubject: ownerAccountId,
          reason: "reviewed secret addition", idempotencyKeyHash: digest,
          requestDigest: digest, previousInstallConfigId: predecessor.id,
          previousInstallConfigDigest: predecessorDigest,
          previousCapsuleStatus: current.status,
          previousStateGeneration: current.currentStateGeneration,
          previousExecutionAuthorityEpoch: 1,
          previousOwnerAccountId: ownerAccountId,
          previousOwnershipEpoch: 0,
          previousManagementEpoch: 0,
          authorityGuard: "synthetic-reviewed-guard",
          baseInstallConfigId: predecessor.id,
          baseInstallConfigDigest: predecessorDigest,
          sourceSnapshotId: snapshotId,
          derivedTargetDigest: digest,
        },
      },
    };
    const target: InstallConfig = {
      ...provisional,
      internal: {
        ...provisional.internal!,
        reAdoption: {
          ...provisional.internal!.reAdoption!,
          derivedTargetDigest: await installConfigSuccessorDigest(provisional),
        },
      },
    };
    expect(await store.createInstallConfigIfAbsent(target, management)).toBe(true);
    const targetDigest = await stableJsonDigest(target);
    const ref = moduleSecretOwnerRef(current.id, targetId);
    const profileDigest = await stableJsonDigest({
      contract: "takosumi.module-secret-profile/v1", sourceId: current.sourceId,
      modulePath: ".", names: ["token"], generation: targetId,
    });
    const sealed = btoa("0123456789abcdef");
    const generationBlob: StoredSecretBlob = {
      ...blob(current.id, targetId),
      ciphertext: sealed, nonce: btoa("0123456789ab"),
      encryptedDek: `module-secret-inputs-aes-gcm/v1/module-secret-generation:${current.id.length}:${current.id}:${targetId}`,
      aad: stableStringify({
        contract: MODULE_SECRET_KIND, ownerRef: ref, workspaceId,
        capsuleId: current.id, sourceId: current.sourceId,
        modulePath: ".", ownerAccountId, names: ["token"],
        profileDigest, generation: targetId,
      }),
    };
    const input = {
      capsuleId: current.id,
      targetInstallConfigId: targetId,
      expectedWorkspaceManagementAuthority: management,
      moduleSecretBlob: generationBlob,
      moduleSecretTransition: {
        ownerAccountId, ownershipEpoch: 0, managementEpoch: 0,
        predecessorInstallConfigId: predecessor.id,
        predecessorInstallConfigDigest: predecessorDigest,
        targetInstallConfigId: targetId, targetInstallConfigDigest: targetDigest,
        targetGeneration: targetId,
      },
      expected: {
        installConfigId: predecessor.id, installConfigDigest: predecessorDigest,
        targetInstallConfigDigest: targetDigest,
        currentStateGeneration: 0, currentStateVersionId: undefined,
        status: "pending" as const, executionAuthorityEpoch: 1,
      },
      updatedAt: NOW,
    };

    await client.query("update takosumi_capsules set owner_account_id = $2 where id = $1", [current.id, "stale_owner"]);
    expect((await store.rebindCapsuleInstallConfig(input)).status).toBe("conflict");
    expect(await store.getSecretBlob(ref)).toBeUndefined();
    await client.query("update takosumi_capsules set owner_account_id = $2 where id = $1", [current.id, ownerAccountId]);

    await store.putCapsule({ ...current, status: "error" });
    expect((await store.rebindCapsuleInstallConfig(input)).status).toBe("conflict");
    expect(await store.getSecretBlob(ref)).toBeUndefined();
    expect((await store.getCapsule(current.id))?.installConfigId).toBe(predecessor.id);

    await store.putCapsule(current);
    let insertFailure: unknown;
    try {
      await new SqlOpenTofuControlStore({ client: new FailGenerationInsertClient(client) })
        .rebindCapsuleInstallConfig(input);
    } catch (error) {
      insertFailure = error;
    }
    expect((insertFailure as { cause?: Error } | undefined)?.cause?.message)
      .toBe("injected generation insert failure");
    expect(await store.getSecretBlob(ref)).toBeUndefined();
    expect((await store.getCapsule(current.id))?.installConfigId).toBe(predecessor.id);
    expect(await store.getCapsuleExecutionAuthorityEpoch(current.id)).toBe(1);

    expect((await store.rebindCapsuleInstallConfig(input)).status).toBe("updated");
    expect(await store.getSecretBlob(ref)).toEqual(generationBlob);
    expect((await store.getCapsule(current.id))?.installConfigId).toBe(targetId);
    expect((await store.rebindCapsuleInstallConfig(input)).status).toBe("replayed");
    expect((await store.rebindCapsuleInstallConfig({
      ...input, moduleSecretBlob: { ...generationBlob, ciphertext: btoa("different-sealed!") },
    })).status).toBe("conflict");
    expect(await store.getSecretBlob(ref)).toEqual(generationBlob);

    const nextId = await reAdoptionTargetInstallConfigId({
      scopeRef: workspaceId, capsuleId: current.id,
      actorSubject: ownerAccountId, idempotencyKeyHash: `sha256:${"b".repeat(64)}`,
    });
    const nextProvisional: InstallConfig = {
      ...target, id: nextId, name: "reviewed second generation",
      moduleSecretGeneration: nextId,
      internal: {
        ...target.internal!,
        reAdoption: {
          ...target.internal!.reAdoption!,
          idempotencyKeyHash: `sha256:${"b".repeat(64)}`,
          previousInstallConfigId: target.id,
          previousInstallConfigDigest: targetDigest,
          previousExecutionAuthorityEpoch: 2,
          baseInstallConfigId: target.id,
          baseInstallConfigDigest: targetDigest,
          derivedTargetDigest: digest,
        },
      },
    };
    const next: InstallConfig = {
      ...nextProvisional,
      internal: {
        ...nextProvisional.internal!,
        reAdoption: {
          ...nextProvisional.internal!.reAdoption!,
          derivedTargetDigest: await installConfigSuccessorDigest(nextProvisional),
        },
      },
    };
    expect(await store.createInstallConfigIfAbsent(next, management)).toBe(true);
    const nextDigest = await stableJsonDigest(next);
    const nextRef = moduleSecretOwnerRef(current.id, nextId);
    const nextProfileDigest = await stableJsonDigest({
      contract: "takosumi.module-secret-profile/v1", sourceId: current.sourceId,
      modulePath: ".", names: ["token"], generation: nextId,
    });
    const nextBlob: StoredSecretBlob = {
      ...generationBlob,
      id: `secret_${nextRef}`, connectionId: nextRef,
      ciphertext: btoa("abcdefghijklmnop"), nonce: btoa("abcdefghijkl"),
      encryptedDek: `module-secret-inputs-aes-gcm/v1/module-secret-generation:${current.id.length}:${current.id}:${nextId}`,
      aad: stableStringify({
        contract: MODULE_SECRET_KIND, ownerRef: nextRef, workspaceId,
        capsuleId: current.id, sourceId: current.sourceId,
        modulePath: ".", ownerAccountId, names: ["token"],
        profileDigest: nextProfileDigest, generation: nextId,
      }),
    };
    const rotate = {
      ...input,
      targetInstallConfigId: nextId,
      moduleSecretBlob: nextBlob,
      moduleSecretTransition: {
        ...input.moduleSecretTransition,
        predecessorInstallConfigId: target.id,
        predecessorInstallConfigDigest: targetDigest,
        targetInstallConfigId: nextId,
        targetInstallConfigDigest: nextDigest,
        previousGeneration: targetId,
        targetGeneration: nextId,
      },
      expected: {
        ...input.expected,
        installConfigId: target.id,
        installConfigDigest: targetDigest,
        targetInstallConfigDigest: nextDigest,
        executionAuthorityEpoch: 2,
      },
    };
    expect((await store.rebindCapsuleInstallConfig(rotate)).status).toBe("updated");
    expect(await store.getSecretBlob(nextRef)).toEqual(nextBlob);
    expect(await store.getSecretBlob(ref)).toEqual(generationBlob);
    expect((await store.rebindCapsuleInstallConfig(rotate)).status).toBe("replayed");
  } finally {
    await client.close();
  }
});
