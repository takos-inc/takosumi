// takos-secret-scan: synthetic — disposable fixture value and crypto key.
import { expect, setDefaultTimeout, test } from "bun:test";
import type { Capsule, InstallConfig } from "takosumi-contract/install-configs";
import { capsuleScopeRef } from "takosumi-contract/capsules";
import type { SourceSnapshot } from "takosumi-contract/sources";
import { PartitionedSecretBoundaryCrypto } from "../../../../core/adapters/secret-store/memory.ts";
import { stableJsonDigest } from "../../../../core/adapters/source/digest.ts";
import { analyzeOpenTofuCapsuleFiles } from "../../../../core/domains/sources/capsule_compatibility.ts";
import {
  hasValidDerivedTargetSeal,
  installConfigSuccessorDigest,
  reAdoptionTargetInstallConfigId,
} from "../../../../core/domains/capsules/repository_re_adoption.ts";
import {
  createModuleSecretMaterial,
  moduleSecretOwnerRef,
} from "../../../../core/domains/deploy-control/module_secret_material.ts";
import { CloudflareD1OpenTofuControlStore } from "../../../../worker/src/d1_opentofu_store.ts";
import type { D1Database } from "../../../../worker/src/bindings.ts";
import { repositoryModuleSecretNames } from "../../../../core/domains/capsules/repository_install_ux_compiler.ts";
import { isolatedD1Runtime } from "../../../helpers/deploy-control/d1_runtime.ts";
import { workerdD1Database, workerdD1Module } from "../../../helpers/deploy-control/workerd_d1.ts";

setDefaultTimeout(60_000);
const NOW = "2026-12-30T00:00:00.000Z";
const LATER = "2026-12-30T00:00:01.000Z";
const ROTATED_AT = "2026-12-30T00:00:02.000Z";
const WORKSPACE = "ws_d1_generation";
const SOURCE = "source_d1_generation";
const CAPSULE = "capsule_d1_generation";
const OWNER = "owner_d1_generation";
const SNAPSHOT = "snapshot_d1_generation";
const DIGEST = `sha256:${"a".repeat(64)}`;
const VALUE = "synthetic-private-token-123456789";
const HCL = `terraform {
  required_providers {
    service = {
      source = "example/service"
      version = "= 1.0.0"
    }
  }
}
variable "token" {
  type = string
  sensitive = true
  ephemeral = true
}
provider "service" {
  token = var.token
}
data "service_connection" "ready" {}
`;

test("workerd D1 atomically binds a new sealed generation and retires it only after terminal destroy", async () => {
  const runtime = await isolatedD1Runtime({
    compatibilityDate: "2026-07-17", cf: false,
    modules: [workerdD1Module("module-secret-generation.mjs")],
    d1Databases: { CONTROL: "module-secret-generation" },
  });
  try {
    const db = workerdD1Database(runtime);
    const store = new CloudflareD1OpenTofuControlStore(db);
    const material = createModuleSecretMaterial({
      store,
      crypto: new PartitionedSecretBoundaryCrypto({
        globalPassphrase: crypto.randomUUID() + crypto.randomUUID(),
      }),
      clock: () => new Date(NOW),
    });
    await store.putWorkspace({
      id: WORKSPACE, handle: WORKSPACE, displayName: WORKSPACE,
      type: "personal", ownerUserId: OWNER, createdAt: NOW, updatedAt: NOW,
    });
    await store.putSource({
      id: SOURCE, workspaceId: WORKSPACE, name: SOURCE,
      url: "https://example.test/secret.git", defaultRef: "main", defaultPath: ".",
      status: "active", autoSync: false, hookSecretHash: "synthetic",
      createdAt: NOW, updatedAt: NOW,
    });
    const manifest = {
      apiVersion: "takosumi.com/v1" as const, kind: "Repository" as const,
      install: { modules: { ".": { inputs: [{
        name: "token", type: "string" as const, required: true, secret: true,
        source: { kind: "user" as const },
      }] } } },
    };
    const snapshot: SourceSnapshot = {
      id: SNAPSHOT, origin: "git", workspaceId: WORKSPACE, sourceId: SOURCE,
      url: "https://example.test/secret.git", ref: "main", resolvedCommit: "b".repeat(40),
      path: ".", archiveRef: "fixture://secret", archiveDigest: DIGEST,
      archiveSizeBytes: 100, fetchedByRunId: "sync_d1_generation", fetchedAt: NOW,
      repositoryManifest: { status: "present", digest: DIGEST, document: manifest },
    };
    await store.putSourceSnapshot(snapshot);
    const analysis = analyzeOpenTofuCapsuleFiles({
      sourceId: SOURCE, sourceSnapshot: snapshot,
      files: [{ path: "main.tf", text: HCL }], policy: {},
    });
    await store.putCapsuleCompatibilityReport({
      id: "report_d1_generation", sourceId: SOURCE, capsuleId: CAPSULE,
      sourceSnapshotId: SNAPSHOT, modulePath: ".", level: analysis.level,
      findings: analysis.findings, providerPackages: analysis.providerPackages,
      rootProviderRequirements: analysis.rootProviderRequirements,
      resources: analysis.resources, dataSources: analysis.dataSources,
      provisioners: analysis.provisioners,
      rootModuleVariables: analysis.rootModuleVariables,
      rootModuleVariableDeclarations: analysis.rootModuleVariableDeclarations,
      rootModuleOutputs: analysis.rootModuleOutputs, createdAt: NOW,
    });
    const previous: InstallConfig = {
      id: "config_d1_previous", workspaceId: WORKSPACE, name: "previous",
      modulePath: ".", variableMapping: {}, outputAllowlist: {}, policy: {},
      createdAt: NOW, updatedAt: NOW,
    };
    const capsule: Capsule = {
      id: CAPSULE, workspaceId: WORKSPACE, projectId: "project_d1_generation",
      name: CAPSULE, slug: CAPSULE, sourceId: SOURCE, installConfigId: previous.id,
      environment: "production", currentStateGeneration: 0, status: "active",
      createdAt: NOW, updatedAt: NOW,
    };
    expect((await store.createCapsuleInitialAuthority({
      capsule, installConfig: previous,
      providerBindingSet: {
        id: "binding_d1_generation", workspaceId: WORKSPACE, capsuleId: CAPSULE,
        environment: "production", bindings: [], createdAt: NOW, updatedAt: NOW,
      },
      initialOwnership: {
        capsuleId: CAPSULE, ownerAccountId: OWNER, ownershipEpoch: 0,
        managementState: "active", managementEpoch: 0, storageRoot: `apps/${CAPSULE}`,
      },
    })).status).toBe("created");
    const management = await store.getWorkspaceManagement(WORKSPACE);
    expect(management?.managementState).toBe("active");
    const authority = {
      workspaceId: WORKSPACE, managementState: "active" as const,
      managementEpoch: management!.managementEpoch,
    };
    const previousDigest = await stableJsonDigest(previous);
    const actorSubject = OWNER;
    const idempotencyKeyHash = DIGEST;
    const targetId = await reAdoptionTargetInstallConfigId({
      scopeRef: capsuleScopeRef(capsule), capsuleId: CAPSULE,
      actorSubject, idempotencyKeyHash,
    });
    const provisional: InstallConfig = {
      ...previous, id: targetId, name: "replacement",
      sourceSelector: { url: snapshot.url, path: "." },
      moduleSecretNames: ["token"], moduleSecretGeneration: targetId,
      internal: {
        reason: "per_install_overrides", sourceSnapshotId: SNAPSHOT,
        repositoryInstallUxDigest: DIGEST,
        reAdoption: {
          capsuleId: CAPSULE, actorSubject, reason: "explicit owner secret addition",
          idempotencyKeyHash, requestDigest: DIGEST,
          previousInstallConfigId: previous.id,
          previousInstallConfigDigest: previousDigest,
          previousCapsuleStatus: capsule.status,
          previousStateGeneration: 0,
          previousExecutionAuthorityEpoch: 1,
          previousOwnerAccountId: OWNER,
          previousOwnershipEpoch: 0,
          previousManagementEpoch: 0,
          authorityGuard: DIGEST,
          derivedTargetDigest: DIGEST,
          baseInstallConfigId: previous.id,
          baseInstallConfigDigest: previousDigest,
          sourceSnapshotId: SNAPSHOT,
        },
      },
      createdAt: LATER, updatedAt: LATER,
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
    expect(await hasValidDerivedTargetSeal(target)).toBe(true);
    expect((await store.getSource(SOURCE))?.ownerCapsuleId).toBe(CAPSULE);
    const reviewed = await store.getLatestCapsuleCompatibilityReportForSourceSnapshot(
      SNAPSHOT, { sourceId: SOURCE, capsuleId: CAPSULE },
    );
    expect(reviewed).toBeDefined();
    expect(reviewed!.level).not.toBe("unsupported");
    expect(reviewed!.rootModuleVariables).toContain("token");
    expect(reviewed!.rootModuleVariableDeclarations).toContainEqual({
      name: "token", type: "string", hasDefault: false, sensitive: true, ephemeral: true,
    });
    expect(repositoryModuleSecretNames(manifest, reviewed!, ".")).toEqual(["token"]);
    expect(await store.createInstallConfigIfAbsent(target, authority)).toBe(true);
    const blob = await material.prepare({
      workspaceId: WORKSPACE, capsuleId: CAPSULE, sourceId: SOURCE,
      modulePath: ".", ownerAccountId: OWNER, names: ["token"], generation: targetId,
    }, { token: VALUE });
    const targetDigest = await stableJsonDigest(target);
    const rebind = {
      capsuleId: CAPSULE, targetInstallConfigId: targetId,
      expectedWorkspaceManagementAuthority: authority,
      moduleSecretBlob: blob,
      moduleSecretTransition: {
        ownerAccountId: OWNER, ownershipEpoch: 0, managementEpoch: 0,
        predecessorInstallConfigId: previous.id,
        predecessorInstallConfigDigest: previousDigest,
        targetInstallConfigId: targetId, targetInstallConfigDigest: targetDigest,
        targetGeneration: targetId,
      },
      expected: {
        installConfigId: previous.id, installConfigDigest: previousDigest,
        targetInstallConfigDigest: targetDigest,
        currentStateGeneration: 0, currentStateVersionId: undefined,
        status: "active" as const, executionAuthorityEpoch: 1,
      },
      updatedAt: LATER,
    };
    expect(await store.getSecretBlob(blob.connectionId)).toBeUndefined();
    const stale = { ...rebind, expected: { ...rebind.expected, executionAuthorityEpoch: 0 } };
    expect((await store.rebindCapsuleInstallConfig(stale)).status).toBe("conflict");
    expect(await store.getSecretBlob(blob.connectionId)).toBeUndefined();
    // Force an epoch change exactly between preflight and the ordered native
    // batch. The losing CAS must not leave the new encrypted generation behind.
    let interleave = false;
    const racedDb: D1Database = {
      prepare: (query) => db.prepare(query),
      batch: async (statements) => {
        if (interleave) {
          interleave = false;
          await db.prepare("UPDATE capsules SET execution_authority_epoch=execution_authority_epoch+1 WHERE id=?")
            .bind(CAPSULE).run();
        }
        return await db.batch(statements);
      },
    };
    const racedStore = new CloudflareD1OpenTofuControlStore(racedDb);
    await racedStore.getCapsule(CAPSULE);
    interleave = true;
    expect((await racedStore.rebindCapsuleInstallConfig(rebind)).status).toBe("conflict");
    expect(await store.getSecretBlob(blob.connectionId)).toBeUndefined();
    expect((await store.getCapsule(CAPSULE))?.installConfigId).toBe(previous.id);
    await db.prepare("UPDATE capsules SET execution_authority_epoch=1 WHERE id=?")
      .bind(CAPSULE).run();
    expect((await store.rebindCapsuleInstallConfig(rebind)).status).toBe("updated");
    expect(await store.getSecretBlob(blob.connectionId)).toEqual(blob);
    expect((await store.rebindCapsuleInstallConfig(rebind)).status).toBe("replayed");
    expect((await store.rebindCapsuleInstallConfig({
      ...rebind, moduleSecretBlob: { ...blob, ciphertext: "different-sealed-value" },
    })).status).toBe("conflict");
    const rotationKeyHash = `sha256:${"c".repeat(64)}`;
    const rotationId = await reAdoptionTargetInstallConfigId({
      scopeRef: capsuleScopeRef(capsule), capsuleId: CAPSULE,
      actorSubject, idempotencyKeyHash: rotationKeyHash,
    });
    const rotatedProvisional: InstallConfig = {
      ...target, id: rotationId, moduleSecretGeneration: rotationId,
      createdAt: ROTATED_AT, updatedAt: ROTATED_AT,
      internal: {
        ...target.internal!,
        reAdoption: {
          ...target.internal!.reAdoption!, idempotencyKeyHash: rotationKeyHash,
          previousInstallConfigId: target.id,
          previousInstallConfigDigest: targetDigest,
          previousExecutionAuthorityEpoch: 2,
          baseInstallConfigId: target.id,
          baseInstallConfigDigest: targetDigest,
          derivedTargetDigest: DIGEST,
        },
      },
    };
    const rotatedTarget: InstallConfig = {
      ...rotatedProvisional,
      internal: {
        ...rotatedProvisional.internal!,
        reAdoption: {
          ...rotatedProvisional.internal!.reAdoption!,
          derivedTargetDigest: await installConfigSuccessorDigest(rotatedProvisional),
        },
      },
    };
    expect(await store.createInstallConfigIfAbsent(rotatedTarget, authority)).toBe(true);
    const rotatedBlob = await material.prepare({
      workspaceId: WORKSPACE, capsuleId: CAPSULE, sourceId: SOURCE,
      modulePath: ".", ownerAccountId: OWNER, names: ["token"], generation: rotationId,
    }, { token: "synthetic-private-token-rotated-987654321" });
    const rotatedDigest = await stableJsonDigest(rotatedTarget);
    const rotate = {
      ...rebind,
      targetInstallConfigId: rotationId,
      moduleSecretBlob: rotatedBlob,
      moduleSecretTransition: {
        ...rebind.moduleSecretTransition,
        predecessorInstallConfigId: target.id,
        predecessorInstallConfigDigest: targetDigest,
        targetInstallConfigId: rotationId,
        targetInstallConfigDigest: rotatedDigest,
        previousGeneration: targetId,
        targetGeneration: rotationId,
      },
      expected: {
        ...rebind.expected, installConfigId: target.id,
        installConfigDigest: targetDigest,
        targetInstallConfigDigest: rotatedDigest,
        executionAuthorityEpoch: 2,
      },
      updatedAt: ROTATED_AT,
    };
    expect(await store.getSecretBlob(rotatedBlob.connectionId)).toBeUndefined();
    expect((await store.rebindCapsuleInstallConfig(rotate)).status).toBe("updated");
    expect((await store.rebindCapsuleInstallConfig(rotate)).status).toBe("replayed");
    expect((await store.rebindCapsuleInstallConfig({
      ...rotate, moduleSecretBlob: { ...rotatedBlob, ciphertext: "different-sealed-value" },
    })).status).toBe("conflict");
    expect(await store.getSecretBlob(blob.connectionId)).toEqual(blob);
    expect(await store.getSecretBlob(rotatedBlob.connectionId)).toEqual(rotatedBlob);
    const foreignRef = moduleSecretOwnerRef(`${CAPSULE}_other`, rotationId);
    const foreignBlob = {
      ...rotatedBlob, id: `secret_${foreignRef}`, connectionId: foreignRef,
    };
    await store.putSecretBlob(foreignBlob);
    await store.deleteModuleSecretGenerations(CAPSULE);
    expect(await store.getSecretBlob(blob.connectionId)).toEqual(blob);
    expect(await store.getSecretBlob(rotatedBlob.connectionId)).toEqual(rotatedBlob);
    await db.prepare("UPDATE capsules SET status='destroyed' WHERE id=?")
      .bind(CAPSULE).run();
    await store.deleteModuleSecretGenerations(CAPSULE);
    expect(await store.getSecretBlob(rotatedBlob.connectionId)).toEqual(rotatedBlob);
    await db.prepare("UPDATE capsules SET record_json=json_set(record_json, '$.status', 'destroyed') WHERE id=?")
      .bind(CAPSULE).run();
    await store.deleteModuleSecretGenerations(CAPSULE);
    expect(await store.getSecretBlob(blob.connectionId)).toBeUndefined();
    expect(await store.getSecretBlob(rotatedBlob.connectionId)).toBeUndefined();
    expect(await store.getSecretBlob(foreignRef)).toEqual(foreignBlob);
    expect(await store.getInstallConfig(previous.id)).toEqual(previous);
  } finally {
    await runtime.dispose();
  }
});
