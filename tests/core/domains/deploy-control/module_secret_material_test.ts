// takos-secret-scan: synthetic — random test inputs never leave this in-memory fixture.
import { expect, test } from "bun:test";
import {
  PartitionedSecretBoundaryCrypto,
  PlaceholderSecretBoundaryCrypto,
} from "../../../../core/adapters/secret-store/memory.ts";
import {
  createModuleSecretMaterial,
  moduleSecretBlobMatchesScope,
  moduleSecretGenerationPrefix,
  moduleSecretOwnerRef,
  MODULE_SECRET_KIND,
  type ModuleSecretScope,
} from "../../../../core/domains/deploy-control/module_secret_material.ts";
import type { OpenTofuControlStore, StoredSecretBlob } from "../../../../core/domains/deploy-control/store.ts";
import type { Capsule } from "../../../../contract/capsules.ts";
import { stableJsonDigest, stableStringify } from "../../../../core/shared/runtime/digest.ts";

const scope: ModuleSecretScope = {
  workspaceId: "ws_test",
  capsuleId: "cap_test",
  sourceId: "src_test",
  modulePath: "deploy/example",
  ownerAccountId: "acct_test",
  names: ["API_KEY", "SERVICE_TOKEN"],
};
const cryptoBoundary = () => new PartitionedSecretBoundaryCrypto({
  globalPassphrase: crypto.randomUUID() + crypto.randomUUID(),
});

function fixture() {
  const blobs = new Map<string, StoredSecretBlob>();
  let status: Capsule["status"] = "pending";
  const store = {
    getSecretBlob: async (id: string) => blobs.get(id),
    deleteSecretBlob: async (id: string) => blobs.delete(id),
    deleteModuleSecretGenerations: async (capsuleId: string) => {
      if (status !== "destroyed") throw new TypeError("destroy required");
      for (const key of blobs.keys()) {
        if (key.startsWith(moduleSecretGenerationPrefix(capsuleId))) blobs.delete(key);
      }
    },
    getCapsule: async (id: string) => id === scope.capsuleId
      ? { id, workspaceId: scope.workspaceId, sourceId: scope.sourceId,
        installingPrincipalId: "different_installer", status } as Capsule
      : undefined,
  } satisfies Pick<OpenTofuControlStore, "getSecretBlob" | "deleteSecretBlob" | "getCapsule"> & {
    deleteModuleSecretGenerations(capsuleId: string): Promise<void>;
  };
  const material = createModuleSecretMaterial({ store, crypto: cryptoBoundary() });
  return { blobs, material, destroy: () => { status = "destroyed"; } };
}

test("module secrets are sealed, replay exact rows, and remain run-scoped", async () => {
  const { blobs, material } = fixture();
  const values = { API_KEY: crypto.randomUUID(), SERVICE_TOKEN: crypto.randomUUID() };
  const candidate = await material.prepare(scope, values);
  expect(candidate.kind).toBe(MODULE_SECRET_KIND);
  expect(candidate.connectionId).toBe(moduleSecretOwnerRef(scope.capsuleId));
  expect(JSON.stringify(candidate)).not.toContain(values.API_KEY);
  expect(JSON.stringify(candidate)).not.toContain(values.SERVICE_TOKEN);
  blobs.set(candidate.connectionId, candidate);
  expect(await material.prepare(scope, values)).toBe(candidate);
  const generation = await material.describe(scope);
  expect(generation.profileDigest).toMatch(/^sha256:[0-9a-f]{64}$/u);
  expect(generation.nonce).toMatch(/^[0-9a-f]{64}$/u);
  expect(await material.open(scope, generation)).toEqual(values);
  expect(await material.describeForDestroy({
    workspaceId: scope.workspaceId, capsuleId: scope.capsuleId,
    sourceId: scope.sourceId, modulePath: scope.modulePath, names: scope.names,
  })).toEqual({ ownerAccountId: scope.ownerAccountId, ...generation });
  expect(JSON.stringify(generation)).not.toContain(values.API_KEY);
  await expect(material.prepare(scope, { ...values, API_KEY: crypto.randomUUID() }))
    .rejects.toThrow("module secret material unavailable");
  await expect(material.open(scope, { ...generation, nonce: "stale" }))
    .rejects.toThrow("module secret material unavailable");
  await expect(material.open({ ...scope, ownerAccountId: "acct_other" }, generation))
    .rejects.toThrow("module secret material unavailable");
});

test("module secrets refuse invalid inputs and plaintext crypto", async () => {
  const { material } = fixture();
  await expect(material.prepare(scope, { API_KEY: "short", SERVICE_TOKEN: crypto.randomUUID() }))
    .rejects.toThrow("module secret material unavailable");
  await expect(material.prepare(scope, { API_KEY: crypto.randomUUID() } as Record<string, string>))
    .rejects.toThrow("module secret material unavailable");
  await expect(material.prepare({ ...scope, names: ["API_KEY", "API_KEY"] },
    { API_KEY: crypto.randomUUID() }))
    .rejects.toThrow("module secret material unavailable");
  expect(() => createModuleSecretMaterial({
    store: fixtureStore(),
    crypto: new PlaceholderSecretBoundaryCrypto(),
  })).toThrow("module secret material unavailable");
});

test("retirement requires the exact destroyed Capsule", async () => {
  const { blobs, material, destroy } = fixture();
  const values = { API_KEY: crypto.randomUUID(), SERVICE_TOKEN: crypto.randomUUID() };
  const candidate = await material.prepare(scope, values);
  blobs.set(candidate.connectionId, candidate);
  await expect(material.retire(scope)).rejects.toThrow("module secret material unavailable");
  destroy();
  await expect(material.retire({ ...scope, sourceId: "src_other" }))
    .rejects.toThrow("module secret material unavailable");
  expect(blobs.has(candidate.connectionId)).toBe(true);
  await material.retire(scope);
  expect(blobs.has(candidate.connectionId)).toBe(false);
});

test("destroy finalizer finds the original sealed owner after transfer", async () => {
  const { blobs, material, destroy } = fixture();
  const candidate = await material.prepare(scope, {
    API_KEY: crypto.randomUUID(), SERVICE_TOKEN: crypto.randomUUID(),
  });
  blobs.set(candidate.connectionId, candidate);
  destroy();
  await material.retireDestroyed(scope.capsuleId);
  expect(blobs.has(candidate.connectionId)).toBe(false);
});

test("explicit generation is isolated; historical material survives until destroy", async () => {
  const { blobs, material, destroy } = fixture();
  const oldValues = { API_KEY: crypto.randomUUID(), SERVICE_TOKEN: crypto.randomUUID() };
  const newValues = { API_KEY: crypto.randomUUID(), SERVICE_TOKEN: crypto.randomUUID() };
  const initial = await material.prepare(scope, oldValues);
  const originalProfileDigest = await stableJsonDigest({
    contract: "takosumi.module-secret-profile/v1",
    sourceId: scope.sourceId, modulePath: scope.modulePath, names: scope.names,
  });
  expect(initial.connectionId).toBe("module_secret_cap_test");
  expect(initial.encryptedDek).toBe("module-secret-inputs-aes-gcm/v1/module-secret-inputs:cap_test");
  expect(initial.aad).toBe(stableStringify({
    contract: MODULE_SECRET_KIND, ownerRef: initial.connectionId,
    workspaceId: scope.workspaceId, capsuleId: scope.capsuleId,
    sourceId: scope.sourceId, modulePath: scope.modulePath,
    ownerAccountId: scope.ownerAccountId, names: scope.names,
    profileDigest: originalProfileDigest,
  }));
  blobs.set(initial.connectionId, initial);
  const oldGeneration = await material.describe(scope);
  const changedScope = { ...scope, generation: "icfg_new" };
  const replacement = await material.prepare(changedScope, newValues);
  expect(replacement.connectionId).toBe(
    moduleSecretOwnerRef(scope.capsuleId, "icfg_new"),
  );
  expect(replacement.connectionId.startsWith(moduleSecretGenerationPrefix(scope.capsuleId))).toBe(true);
  expect(moduleSecretOwnerRef(scope.capsuleId).startsWith(moduleSecretGenerationPrefix(scope.capsuleId))).toBe(false);
  expect(moduleSecretGenerationPrefix("cap_test_more").startsWith(
    moduleSecretGenerationPrefix(scope.capsuleId),
  )).toBe(false);
  expect(moduleSecretOwnerRef("generation:8:cap_test:icfg_new")).not.toBe(replacement.connectionId);
  expect(moduleSecretOwnerRef("cap_test:x", "y")).not.toBe(moduleSecretOwnerRef("cap_test", "x:y"));
  const combined = await material.prepare({ ...scope, capsuleId: "cap_test:icfg_new" }, oldValues);
  expect(combined.encryptedDek).not.toBe(replacement.encryptedDek);
  expect(replacement.aad).not.toBe(initial.aad);
  expect(await moduleSecretBlobMatchesScope(replacement, changedScope)).toBe(true);
  expect(await moduleSecretBlobMatchesScope(replacement, scope)).toBe(false);
  blobs.set(replacement.connectionId, replacement);
  expect(await material.prepare(changedScope, newValues)).toBe(replacement);
  await expect(material.prepare(changedScope, oldValues))
    .rejects.toThrow("module secret material unavailable");
  const nextGeneration = await material.describe(changedScope);
  expect(nextGeneration).not.toEqual(oldGeneration);
  expect(await material.open(scope, oldGeneration)).toEqual(oldValues);
  expect(await material.open(changedScope, nextGeneration)).toEqual(newValues);
  await expect(material.open(scope, nextGeneration))
    .rejects.toThrow("module secret material unavailable");
  expect(await material.describeForDestroy({
    workspaceId: scope.workspaceId, capsuleId: scope.capsuleId,
    sourceId: scope.sourceId, modulePath: scope.modulePath, names: scope.names,
    generation: changedScope.generation,
  })).toEqual({ ownerAccountId: scope.ownerAccountId, ...nextGeneration });
  await expect(material.retireDestroyed(scope.capsuleId))
    .rejects.toThrow("module secret material unavailable");
  destroy();
  await material.retireDestroyed(scope.capsuleId);
  expect(blobs.has(initial.connectionId)).toBe(false);
  expect(blobs.has(replacement.connectionId)).toBe(false);
});

function fixtureStore(): Pick<OpenTofuControlStore, "getSecretBlob" | "deleteSecretBlob" | "getCapsule"> {
  return {
    getSecretBlob: async () => undefined,
    deleteSecretBlob: async () => false,
    getCapsule: async () => undefined,
  };
}
