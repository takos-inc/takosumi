import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import type { Capsule, InstallConfig } from "takosumi-contract/install-configs";
import type { ProviderBindingSet } from "takosumi-contract/connections";
import type { Workspace } from "takosumi-contract/workspaces";
import type { SourceSnapshot } from "takosumi-contract/sources";
import { capsuleScopeRef } from "takosumi-contract/capsules";
import { stableJsonDigest } from "../../../../core/adapters/source/digest.ts";
import { stableStringify } from "../../../../core/shared/runtime/digest.ts";
import {
  bakeWorkspacePolicy,
  canonicalPolicyJson,
} from "../../../../core/domains/deploy-control/provider_policy.ts";
import { bakeTargetInstallConfigId } from "../../../../core/domains/deploy-control/workspace_policy_bake.ts";
import { analyzeOpenTofuCapsuleFiles } from "../../../../core/domains/sources/capsule_compatibility.ts";
import {
  installConfigSuccessorDigest,
  reAdoptionTargetInstallConfigId,
} from "../../../../core/domains/capsules/repository_re_adoption.ts";
import {
  InMemoryOpenTofuControlStore,
  moduleSecretRebindValid,
  type CapsuleInitialAuthorityInput,
  type CapsuleInstallConfigRebindInput,
  type OpenTofuControlStore,
  type StoredSecretBlob,
} from "../../../../core/domains/deploy-control/store.ts";
import { SqlOpenTofuControlStore } from "../../../../core/domains/deploy-control/store_sql.ts";
import {
  MODULE_SECRET_KIND,
  moduleSecretOwnerRef,
} from "../../../../core/domains/deploy-control/module_secret_material.ts";
import { CloudflareD1OpenTofuControlStore } from "../../../../worker/src/d1_opentofu_store.ts";
import { PGliteSqlClient } from "../../../helpers/deploy-control/pglite_sql_client.ts";
import { SqliteFakeD1 } from "../../../helpers/deploy-control/sqlite_fake_d1.ts";

setDefaultTimeout(30_000);
const NOW = "2026-12-30T00:00:00.000Z";
const clients: PGliteSqlClient[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
});

async function stores(): Promise<readonly [string, OpenTofuControlStore][]> {
  const client = await PGliteSqlClient.create();
  clients.push(client);
  return [
    ["memory", new InMemoryOpenTofuControlStore()],
    ["postgres", new SqlOpenTofuControlStore({ client })],
    ["d1", new CloudflareD1OpenTofuControlStore(new SqliteFakeD1())],
  ];
}

function authority(suffix: string, sealed = true): CapsuleInitialAuthorityInput {
  const capsuleId = `cap_module_secret_${suffix}`;
  const workspaceId = `ws_module_secret_${suffix}`;
  const configId = `cfg_module_secret_${suffix}`;
  const capsule: Capsule = {
    id: capsuleId, workspaceId, projectId: `project_${suffix}`,
    name: capsuleId, slug: capsuleId, sourceId: `source_${suffix}`,
    installConfigId: configId, installingPrincipalId: `principal_${suffix}`,
    environment: "production", currentStateGeneration: 0,
    status: "pending", createdAt: NOW, updatedAt: NOW,
  };
  const installConfig: InstallConfig = {
    id: configId, workspaceId, name: configId, variableMapping: {},
    ...(sealed ? { moduleSecretNames: ["token"] } : {}),
    outputAllowlist: {}, policy: {}, createdAt: NOW, updatedAt: NOW,
  };
  const providerBindingSet: ProviderBindingSet = {
    id: `binding_${suffix}`, workspaceId, capsuleId,
    environment: "production", bindings: [], createdAt: NOW, updatedAt: NOW,
  };
  const ownerRef = moduleSecretOwnerRef(capsuleId);
  const moduleSecretBlob: StoredSecretBlob = {
    id: `secret_${ownerRef}`, connectionId: ownerRef, workspaceId,
    kind: MODULE_SECRET_KIND, ciphertext: "sealed-synthetic-1",
    encryptedDek: "wrapped-synthetic-1", nonce: "nonce-synthetic-1",
    aad: "synthetic-aad", keyVersion: 1, createdAt: NOW,
  };
  return {
    capsule, installConfig, providerBindingSet,
    ...(sealed ? { moduleSecretBlob } : {}),
  };
}

async function seed(
  store: OpenTofuControlStore,
  input: CapsuleInitialAuthorityInput,
  policy?: Workspace["policy"],
): Promise<void> {
  const { capsule } = input;
  const workspace: Workspace = {
    id: capsule.workspaceId, handle: capsule.workspaceId, displayName: capsule.workspaceId,
    type: "personal", ownerUserId: `owner_${capsule.id}`,
    ...(policy ? { policy } : {}),
    createdAt: NOW, updatedAt: NOW,
  };
  await store.putWorkspace(workspace);
  await store.putSource({
    id: capsule.sourceId, workspaceId: capsule.workspaceId,
    name: capsule.name, url: "https://example.com/module-secret.git",
    defaultRef: "main", defaultPath: ".", status: "active", autoSync: false,
    hookSecretHash: `hash_${capsule.sourceId}`, createdAt: NOW, updatedAt: NOW,
  });
}

async function validBlob(input: CapsuleInitialAuthorityInput, generation?: string): Promise<StoredSecretBlob> {
  const blob = input.moduleSecretBlob!;
  const names = input.installConfig.moduleSecretNames!;
  const modulePath = input.installConfig.modulePath ?? ".";
  const ownerRef = moduleSecretOwnerRef(input.capsule.id, generation);
  const nonceBytes = Uint8Array.from({ length: 12 }, (_, index) => index + 1);
  const sealedBytes = Uint8Array.from([...nonceBytes, 13, 14, 15, 16]);
  const profileDigest = await stableJsonDigest({
    contract: "takosumi.module-secret-profile/v1",
    sourceId: input.capsule.sourceId, modulePath, names,
    ...(generation === undefined ? {} : { generation }),
  });
  return {
    ...blob,
    id: `secret_${ownerRef}`,
    connectionId: ownerRef,
    ciphertext: btoa(String.fromCharCode(...sealedBytes)),
    nonce: btoa(String.fromCharCode(...nonceBytes)),
    encryptedDek: generation === undefined
      ? `module-secret-inputs-aes-gcm/v1/module-secret-inputs:${input.capsule.id}`
      : `module-secret-inputs-aes-gcm/v1/module-secret-generation:${input.capsule.id.length}:${input.capsule.id}:${generation}`,
    aad: stableStringify({
      contract: MODULE_SECRET_KIND, ownerRef,
      workspaceId: input.capsule.workspaceId, capsuleId: input.capsule.id,
      sourceId: input.capsule.sourceId, modulePath,
      ownerAccountId: `owner_${input.capsule.id}`, names, profileDigest,
      ...(generation === undefined ? {} : { generation }),
    }),
  };
}

test("initial authority stores the exact sealed module input atomically and replays only exact ciphertext", async () => {
  for (const [label, store] of await stores()) {
    const input = authority(label);
    await seed(store, input);
    const concurrent = await Promise.all([
      store.createCapsuleInitialAuthority(input),
      store.createCapsuleInitialAuthority(input),
    ]);
    expect(concurrent.map((result) => result.status).sort(), label).toEqual([
      "created", "replayed",
    ]);
    expect(await store.getSecretBlob(moduleSecretOwnerRef(input.capsule.id))).toEqual(input.moduleSecretBlob);
    expect(await store.getInstallConfig(input.installConfig.id)).toEqual(input.installConfig);
    expect((await store.createCapsuleInitialAuthority(input)).status, label).toBe("replayed");
    expect((await store.createCapsuleInitialAuthority({
      ...input, moduleSecretBlob: { ...input.moduleSecretBlob!, ciphertext: "sealed-synthetic-2" },
    })).status, label).toBe("conflict");
    expect((await store.createCapsuleInitialAuthority({ ...input, moduleSecretBlob: undefined })).status, label)
      .toBe("conflict");
    expect(await store.getSecretBlob(moduleSecretOwnerRef(input.capsule.id))).toEqual(input.moduleSecretBlob);
  }
});

test("initial authority rejects a missing, foreign, or preexisting module secret without partial creation", async () => {
  for (const [label, store] of await stores()) {
    const missing = authority(`${label}_missing`);
    await seed(store, missing);
    expect((await store.createCapsuleInitialAuthority({ ...missing, moduleSecretBlob: undefined })).status)
      .toBe("conflict");
    expect(await store.getCapsule(missing.capsule.id)).toBeUndefined();
    expect(await store.getInstallConfig(missing.installConfig.id)).toBeUndefined();

    const foreign = authority(`${label}_foreign`);
    await seed(store, foreign);
    expect((await store.createCapsuleInitialAuthority({
      ...foreign, moduleSecretBlob: { ...foreign.moduleSecretBlob!, kind: "wrong-kind" },
    })).status).toBe("conflict");
    expect(await store.getCapsule(foreign.capsule.id)).toBeUndefined();

    const occupied = authority(`${label}_occupied`);
    await seed(store, occupied);
    await store.putSecretBlob({ ...occupied.moduleSecretBlob!, ciphertext: "unrelated-preexisting" });
    expect((await store.createCapsuleInitialAuthority(occupied)).status).toBe("conflict");
    expect(await store.getCapsule(occupied.capsule.id)).toBeUndefined();
    expect(await store.getInstallConfig(occupied.installConfig.id)).toBeUndefined();
    expect(await store.getSecretBlob(moduleSecretOwnerRef(occupied.capsule.id))).toMatchObject({
      ciphertext: "unrelated-preexisting",
    });

    const legacy = authority(`${label}_legacy`, false);
    await seed(store, legacy);
    expect((await store.createCapsuleInitialAuthority(legacy)).status).toBe("created");
    expect((await store.createCapsuleInitialAuthority(legacy)).status).toBe("replayed");
  }
});

test("a blob ID claimed by another owner cannot create partial initial authority", async () => {
  for (const [label, store] of await stores()) {
    const input = authority(`${label}_insert_failure`);
    await seed(store, input);
    await store.putSecretBlob({
      ...input.moduleSecretBlob!,
      connectionId: `unrelated_owner_${label}`,
      workspaceId: `unrelated_workspace_${label}`,
    });
    expect((await store.createCapsuleInitialAuthority({
      ...input,
      initialOwnership: {
        capsuleId: input.capsule.id,
        ownerAccountId: `owner_${input.capsule.id}`,
        ownershipEpoch: 0,
        managementState: "active",
        managementEpoch: 0,
        storageRoot: `apps/${input.capsule.id}`,
      },
    })).status).toBe("conflict");
    expect(await store.getCapsule(input.capsule.id)).toBeUndefined();
    expect(await store.getInstallConfig(input.installConfig.id)).toBeUndefined();
    expect(await store.getProviderBindingSetByCapsule(input.capsule.id, input.capsule.environment))
      .toBeUndefined();
    expect(await store.getSecretBlob(moduleSecretOwnerRef(input.capsule.id))).toBeUndefined();
    expect((await store.getSource(input.capsule.sourceId))?.ownerCapsuleId).toBeUndefined();
  }
});

test("generic config writers retain an existing sealed profile but cannot mint, alter, erase, or rebind it", async () => {
  for (const [label, store] of await stores()) {
    const input = authority(`${label}_config_guard`);
    await seed(store, input);
    await expect(store.putInstallConfig(input.installConfig)).rejects.toThrow();
    await expect(store.createInstallConfigIfAbsent(input.installConfig)).rejects.toThrow();
    expect(await store.getInstallConfig(input.installConfig.id)).toBeUndefined();
    expect((await store.createCapsuleInitialAuthority(input)).status).toBe("created");
    expect(await store.createInstallConfigIfAbsent(input.installConfig)).toBe(false);

    const updated = { ...input.installConfig, name: `${input.installConfig.name}_updated` };
    expect(await store.putInstallConfig(updated)).toEqual(updated);
    const { moduleSecretNames: _removed, ...withoutProfile } = updated;
    void _removed;
    await expect(store.putInstallConfig(withoutProfile)).rejects.toThrow();
    await expect(store.putInstallConfig({ ...updated, moduleSecretNames: ["other"] }))
      .rejects.toThrow();
    expect(await store.getInstallConfig(input.installConfig.id)).toEqual(updated);
    expect(await store.getSecretBlob(moduleSecretOwnerRef(input.capsule.id))).toEqual(input.moduleSecretBlob);

    const peerOriginal = authority(`${label}_peer`);
    const peer: CapsuleInitialAuthorityInput = {
      ...peerOriginal,
      capsule: { ...peerOriginal.capsule, workspaceId: input.capsule.workspaceId },
      installConfig: { ...peerOriginal.installConfig, workspaceId: input.capsule.workspaceId },
      providerBindingSet: { ...peerOriginal.providerBindingSet, workspaceId: input.capsule.workspaceId },
      moduleSecretBlob: { ...peerOriginal.moduleSecretBlob!, workspaceId: input.capsule.workspaceId },
    };
    await store.putSource({
      id: peer.capsule.sourceId, workspaceId: peer.capsule.workspaceId,
      name: peer.capsule.name, url: "https://example.com/peer.git",
      defaultRef: "main", defaultPath: ".", status: "active", autoSync: false,
      hookSecretHash: `hash_${peer.capsule.sourceId}`, createdAt: NOW, updatedAt: NOW,
    });
    expect((await store.createCapsuleInitialAuthority(peer)).status).toBe("created");
    const expected = {
      installConfigId: input.installConfig.id,
      installConfigDigest: await stableJsonDigest(updated),
      targetInstallConfigDigest: await stableJsonDigest(peer.installConfig),
      currentStateGeneration: input.capsule.currentStateGeneration,
      currentStateVersionId: input.capsule.currentStateVersionId,
      status: input.capsule.status,
      executionAuthorityEpoch: 1,
    };
    expect((await store.rebindCapsuleInstallConfig({
      capsuleId: input.capsule.id,
      targetInstallConfigId: peer.installConfig.id,
      expected,
      updatedAt: NOW,
    })).status).toBe("conflict");
    expect((await store.getCapsule(input.capsule.id))?.installConfigId).toBe(input.installConfig.id);

    const shared: InstallConfig = {
      id: `shared_${label}`, name: `shared_${label}`, variableMapping: {},
      outputAllowlist: {}, policy: {}, createdAt: NOW, updatedAt: NOW,
    };
    await store.putInstallConfig(shared);
    expect(await store.replaceUnreferencedSharedInstallConfig(shared, {
      ...shared, moduleSecretNames: ["token"],
    })).toBe(false);
    expect(await store.getInstallConfig(shared.id)).toEqual(shared);
  }
});

test("an exact Workspace policy bake may retain the sealed profile, while stale or foreign owner metadata cannot", async () => {
  for (const [label, store] of await stores()) {
    const plain = authority(`${label}_bake`);
    const input: CapsuleInitialAuthorityInput = {
      ...plain,
      moduleSecretBlob: await validBlob(plain),
      initialOwnership: {
        capsuleId: plain.capsule.id,
        ownerAccountId: `owner_${plain.capsule.id}`,
        ownershipEpoch: 0,
        managementState: "active",
        managementEpoch: 0,
        storageRoot: `apps/${plain.capsule.id}`,
      },
    };
    const ceiling = { destructiveChanges: { requireExplicitConfirmation: true } };
    await seed(store, input, ceiling);
    expect((await store.createCapsuleInitialAuthority(input)).status).toBe("created");
    const predecessorDigest = await stableJsonDigest(input.installConfig);
    const bakedPolicy = bakeWorkspacePolicy(ceiling, input.installConfig.policy)!;
    const bakedPolicyDigest = await stableJsonDigest(JSON.parse(canonicalPolicyJson(bakedPolicy)));
    const ceilingDigest = await stableJsonDigest(JSON.parse(canonicalPolicyJson(ceiling)));
    const targetId = await bakeTargetInstallConfigId({
      scopeRef: capsuleScopeRef(input.capsule), capsuleId: input.capsule.id,
      installConfigId: input.installConfig.id,
      installConfigDigest: predecessorDigest, bakedPolicyDigest,
    });
    const successor: InstallConfig = {
      ...input.installConfig, id: targetId, policy: bakedPolicy,
      internal: {
        reason: "per_install_overrides",
        workspacePolicyBake: {
          workspaceId: input.capsule.workspaceId,
          workspacePolicyDigest: ceilingDigest,
          previousInstallConfigId: input.installConfig.id,
          previousInstallConfigDigest: predecessorDigest,
        },
      },
      createdAt: "2026-12-30T00:00:01.000Z",
      updatedAt: "2026-12-30T00:00:01.000Z",
    };
    const management = await store.getWorkspaceManagement(input.capsule.workspaceId);
    expect(management?.managementState).toBe("active");
    const active = {
      workspaceId: input.capsule.workspaceId, managementState: "active" as const,
      managementEpoch: management!.managementEpoch,
    };
    const stale: InstallConfig = {
      ...successor,
      internal: { ...successor.internal!, workspacePolicyBake: {
        ...successor.internal!.workspacePolicyBake!,
        previousInstallConfigDigest: "sha256:stale",
      } },
    };
    await expect(store.createInstallConfigIfAbsent(stale, active)).rejects.toThrow();
    expect(await store.getInstallConfig(successor.id)).toBeUndefined();
    await store.putSecretBlob({
      ...input.moduleSecretBlob!,
      aad: stableStringify({
        ...JSON.parse(input.moduleSecretBlob!.aad) as Record<string, unknown>,
        ownerRef: "another_capsule_owner",
      }),
    });
    await expect(store.createInstallConfigIfAbsent(successor, active)).rejects.toThrow();
    await store.putSecretBlob(input.moduleSecretBlob!);
    expect(await store.createInstallConfigIfAbsent(successor, active), label).toBe(true);
    expect(await store.createInstallConfigIfAbsent(successor, active), label).toBe(false);
    expect((await store.rebindCapsuleInstallConfig({
      capsuleId: input.capsule.id, targetInstallConfigId: successor.id,
      expectedWorkspaceManagementAuthority: active,
      expected: {
        installConfigId: input.installConfig.id,
        installConfigDigest: predecessorDigest,
        targetInstallConfigDigest: await stableJsonDigest(successor),
        currentStateGeneration: 0, currentStateVersionId: undefined,
        status: "pending", executionAuthorityEpoch: 1,
      },
      updatedAt: successor.updatedAt,
    })).status, label).toBe("updated");

    const invalid = { ...successor, id: `${successor.id}_foreign` };
    await expect(store.createInstallConfigIfAbsent(invalid, active)).rejects.toThrow();
    expect(await store.getInstallConfig(invalid.id)).toBeUndefined();
  }
});

test("generation transition requires one owner-bound blob and exact replay evidence", async () => {
  const sealed = authority("generation_helper");
  const capsule = sealed.capsule;
  const owner = {
    capsuleId: capsule.id, ownerAccountId: `owner_${capsule.id}`,
    ownershipEpoch: 0, managementState: "active" as const,
    managementEpoch: 0, storageRoot: `apps/${capsule.id}`,
  };
  const { moduleSecretNames: _oldNames, ...predecessor } = sealed.installConfig;
  void _oldNames;
  const predecessorDigest = await stableJsonDigest(predecessor);
  const targetId = `cfg_generation_helper_target`;
  const target: InstallConfig = {
    ...sealed.installConfig, id: targetId, moduleSecretGeneration: targetId,
    internal: {
      reason: "per_install_overrides",
      reAdoption: {
        capsuleId: capsule.id, actorSubject: owner.ownerAccountId,
        reason: "owner_secret_entry", idempotencyKeyHash: "synthetic-key-hash",
        requestDigest: "sha256:synthetic-request", previousInstallConfigId: predecessor.id,
        previousInstallConfigDigest: predecessorDigest,
        previousCapsuleStatus: "pending", previousStateGeneration: 0,
        previousExecutionAuthorityEpoch: 1,
        previousOwnerAccountId: owner.ownerAccountId,
        previousOwnershipEpoch: owner.ownershipEpoch,
        previousManagementEpoch: owner.managementEpoch,
        authorityGuard: "synthetic-authority-guard",
        derivedTargetDigest: "sha256:synthetic-target",
        baseInstallConfigId: predecessor.id,
        baseInstallConfigDigest: predecessorDigest,
        sourceSnapshotId: "synthetic-snapshot",
      },
    },
  };
  const targetDigest = await stableJsonDigest(target);
  const blob = await validBlob({ ...sealed, installConfig: target }, targetId);
  const input: CapsuleInstallConfigRebindInput = {
    capsuleId: capsule.id, targetInstallConfigId: target.id,
    moduleSecretBlob: blob,
    moduleSecretTransition: {
      ownerAccountId: owner.ownerAccountId,
      ownershipEpoch: owner.ownershipEpoch,
      managementEpoch: owner.managementEpoch,
      predecessorInstallConfigId: predecessor.id,
      predecessorInstallConfigDigest: predecessorDigest,
      targetInstallConfigId: target.id,
      targetInstallConfigDigest: targetDigest,
      targetGeneration: target.id,
    },
    expectedWorkspaceManagementAuthority: {
      workspaceId: capsule.workspaceId, managementState: "active", managementEpoch: 1,
    },
    expected: {
      installConfigId: predecessor.id, installConfigDigest: predecessorDigest,
      targetInstallConfigDigest: targetDigest, currentStateGeneration: 0,
      currentStateVersionId: undefined, status: "pending", executionAuthorityEpoch: 1,
    },
    updatedAt: NOW,
  };
  expect(await moduleSecretRebindValid(input, capsule, predecessor, target, owner))
    .toBe("replacement");
  expect(await moduleSecretRebindValid({ ...input, moduleSecretBlob: undefined }, capsule, predecessor, target, owner))
    .toBeUndefined();
  expect(await moduleSecretRebindValid(input, capsule, predecessor, target, {
    ...owner, ownershipEpoch: 1,
  })).toBeUndefined();
  expect(await moduleSecretRebindValid(input, capsule, predecessor, {
    ...target, moduleSecretGeneration: undefined,
  }, owner)).toBeUndefined();
  const activated = { ...capsule, installConfigId: target.id };
  expect(await moduleSecretRebindValid(input, activated, predecessor, target, owner, blob, target))
    .toBe("replayed");
  expect(await moduleSecretRebindValid(input, activated, predecessor, target, owner, {
    ...blob, ciphertext: "another-ciphertext",
  }, target)).toBeUndefined();
  expect(await moduleSecretRebindValid({
    ...input, moduleSecretBlob: undefined, moduleSecretTransition: undefined,
  }, activated, predecessor, target, owner, blob, target)).toBeUndefined();

  const inheritedTarget: InstallConfig = { ...sealed.installConfig, id: "cfg_generation_helper_inherited" };
  const inheritedInput: CapsuleInstallConfigRebindInput = {
    ...input, targetInstallConfigId: inheritedTarget.id,
    moduleSecretBlob: undefined, moduleSecretTransition: undefined,
    expected: {
      ...input.expected,
      installConfigId: sealed.installConfig.id,
      installConfigDigest: await stableJsonDigest(sealed.installConfig),
      targetInstallConfigDigest: await stableJsonDigest(inheritedTarget),
    },
  };
  const initialBlob = await validBlob(sealed);
  expect(await moduleSecretRebindValid(inheritedInput, capsule, sealed.installConfig, inheritedTarget, owner, initialBlob))
    .toBe("inherit");
  expect(await moduleSecretRebindValid(inheritedInput, capsule, sealed.installConfig, inheritedTarget, owner))
    .toBeUndefined();
  expect(await moduleSecretRebindValid(inheritedInput, capsule, sealed.installConfig, inheritedTarget, {
    ...owner, ownershipEpoch: 2,
  }, initialBlob)).toBeUndefined();
});

test("generation cleanup is terminal-only and scoped to one Capsule", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const input = authority("cleanup");
  await seed(store, input);
  expect((await store.createCapsuleInitialAuthority(input)).status).toBe("created");
  const generated = await validBlob(input, "cfg_cleanup_v2");
  await store.putSecretBlob(generated);
  const neighborOwnerRef = moduleSecretOwnerRef(`${input.capsule.id}_other`, "cfg_cleanup_v2");
  await store.putSecretBlob({
    ...generated,
    id: `secret_${neighborOwnerRef}`,
    connectionId: neighborOwnerRef,
  });
  const foreignRef = moduleSecretOwnerRef(input.capsule.id, "cfg_foreign");
  await store.putSecretBlob({
    ...generated, id: `secret_${foreignRef}`, connectionId: foreignRef, workspaceId: "ws_foreign",
  });
  await expect(store.deleteModuleSecretGenerations(input.capsule.id)).rejects.toThrow();
  expect(await store.getSecretBlob(generated.connectionId)).toBeDefined();
  await store.putCapsule({ ...input.capsule, status: "destroyed" });
  await store.deleteModuleSecretGenerations(input.capsule.id);
  expect(await store.getSecretBlob(generated.connectionId)).toBeUndefined();
  expect(await store.getSecretBlob(moduleSecretOwnerRef(input.capsule.id))).toEqual(input.moduleSecretBlob);
  expect(await store.getSecretBlob(neighborOwnerRef)).toBeDefined();
  expect(await store.getSecretBlob(foreignRef)).toBeDefined();
});

test("memory rebind commits a new generation with its Capsule pointer and replays exactly", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const initial = authority("memory_generation", false);
  const capsule = initial.capsule;
  const ownerAccountId = `owner_${capsule.id}`;
  await seed(store, initial);
  const snapshotId = "snapshot_memory_generation";
  const manifestDigest = `sha256:${"a".repeat(64)}`;
  const manifest = {
    apiVersion: "takosumi.com/v1" as const,
    kind: "Repository" as const,
    install: { modules: { ".": { inputs: [{
      name: "token", type: "string" as const, required: true, secret: true,
      source: { kind: "user" as const },
    }] } } },
  };
  const snapshot: SourceSnapshot = {
    id: snapshotId, origin: "git", workspaceId: capsule.workspaceId,
    sourceId: capsule.sourceId, url: "https://example.com/module-secret.git",
    ref: "main", resolvedCommit: "b".repeat(40), path: ".",
    archiveRef: "fixture://memory-generation", archiveDigest: manifestDigest,
    archiveSizeBytes: 100, fetchedByRunId: "sync_memory_generation",
    fetchedAt: NOW,
    repositoryManifest: { status: "present", digest: manifestDigest, document: manifest },
  };
  await store.putSourceSnapshot(snapshot);
  const analysis = analyzeOpenTofuCapsuleFiles({
    sourceId: capsule.sourceId, sourceSnapshot: snapshot,
    files: [{ path: "main.tf", text: `terraform {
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
` }],
    policy: {},
  });
  expect(analysis.level).not.toBe("unsupported");
  expect(analysis.rootModuleVariableDeclarations).toContainEqual({
    name: "token", type: "string", hasDefault: false,
    sensitive: true, ephemeral: true,
  });
  await store.putCapsuleCompatibilityReport({
    id: "report_memory_generation", sourceId: capsule.sourceId,
    capsuleId: capsule.id, sourceSnapshotId: snapshotId,
    modulePath: ".", level: analysis.level, findings: analysis.findings,
    providerPackages: analysis.providerPackages,
    rootProviderRequirements: analysis.rootProviderRequirements,
    resources: analysis.resources, dataSources: analysis.dataSources,
    provisioners: analysis.provisioners,
    rootModuleVariables: analysis.rootModuleVariables,
    rootModuleVariableDeclarations: analysis.rootModuleVariableDeclarations,
    rootModuleOutputs: analysis.rootModuleOutputs, createdAt: NOW,
  });
  expect((await store.createCapsuleInitialAuthority({
    ...initial,
    initialOwnership: {
      capsuleId: capsule.id, ownerAccountId, ownershipEpoch: 0,
      managementState: "active", managementEpoch: 0,
      storageRoot: `apps/${capsule.id}`,
    },
  })).status).toBe("created");
  const management = await store.getWorkspaceManagement(capsule.workspaceId);
  const workspaceAuthority = {
    workspaceId: capsule.workspaceId, managementState: "active" as const,
    managementEpoch: management!.managementEpoch,
  };
  const previousDigest = await stableJsonDigest(initial.installConfig);
  const targetId = await reAdoptionTargetInstallConfigId({
    scopeRef: capsuleScopeRef(capsule), capsuleId: capsule.id,
    actorSubject: ownerAccountId, idempotencyKeyHash: manifestDigest,
  });
  const provisional: InstallConfig = {
    ...initial.installConfig,
    id: targetId, name: "generation-target",
    sourceSelector: { url: snapshot.url, path: snapshot.path },
    moduleSecretNames: ["token"], moduleSecretGeneration: targetId,
    internal: {
      reason: "per_install_overrides", sourceSnapshotId: snapshot.id,
      repositoryInstallUxDigest: manifestDigest,
      reAdoption: {
        capsuleId: capsule.id, actorSubject: ownerAccountId,
        reason: "owner entry", idempotencyKeyHash: manifestDigest,
        requestDigest: manifestDigest,
        previousInstallConfigId: initial.installConfig.id,
        previousInstallConfigDigest: previousDigest,
        previousCapsuleStatus: capsule.status, previousStateGeneration: 0,
        previousExecutionAuthorityEpoch: 1,
        previousOwnerAccountId: ownerAccountId,
        previousOwnershipEpoch: 0, previousManagementEpoch: 0,
        authorityGuard: manifestDigest, derivedTargetDigest: manifestDigest,
        baseInstallConfigId: initial.installConfig.id,
        baseInstallConfigDigest: previousDigest, sourceSnapshotId: snapshot.id,
      },
    },
    createdAt: NOW, updatedAt: NOW,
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
  expect(await store.createInstallConfigIfAbsent(target, workspaceAuthority)).toBe(true);
  const blob = await validBlob({ ...authority("memory_generation"), installConfig: target }, targetId);
  const targetDigest = await stableJsonDigest(target);
  const rebind: CapsuleInstallConfigRebindInput = {
    capsuleId: capsule.id, targetInstallConfigId: targetId,
    moduleSecretBlob: blob,
    moduleSecretTransition: {
      ownerAccountId, ownershipEpoch: 0, managementEpoch: 0,
      predecessorInstallConfigId: initial.installConfig.id,
      predecessorInstallConfigDigest: previousDigest,
      targetInstallConfigId: targetId, targetInstallConfigDigest: targetDigest,
      targetGeneration: targetId,
    },
    expectedWorkspaceManagementAuthority: workspaceAuthority,
    expected: {
      installConfigId: initial.installConfig.id,
      installConfigDigest: previousDigest, targetInstallConfigDigest: targetDigest,
      currentStateGeneration: 0, currentStateVersionId: undefined,
      status: capsule.status, executionAuthorityEpoch: 1,
    },
    updatedAt: NOW,
  };
  expect((await store.rebindCapsuleInstallConfig({
    ...rebind, expected: { ...rebind.expected, executionAuthorityEpoch: 0 },
  })).status).toBe("conflict");
  expect(await store.getSecretBlob(blob.connectionId)).toBeUndefined();
  expect((await store.rebindCapsuleInstallConfig(rebind)).status).toBe("updated");
  expect((await store.getCapsule(capsule.id))?.installConfigId).toBe(target.id);
  expect(await store.getSecretBlob(blob.connectionId)).toEqual(blob);
  expect((await store.rebindCapsuleInstallConfig(rebind)).status).toBe("replayed");
  expect((await store.rebindCapsuleInstallConfig({
    ...rebind, moduleSecretBlob: { ...blob, ciphertext: "different" },
  })).status).toBe("conflict");
});
