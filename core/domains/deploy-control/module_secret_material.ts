/** Capsule-owned user inputs; the caller atomically commits the sealed candidate. */
import {
  PlaceholderSecretBoundaryCrypto,
  type SecretBoundaryCrypto,
} from "../../adapters/secret-store/memory.ts";
import type { SecretPartition } from "../../adapters/secret-store/types.ts";
import { sha256Hex, stableJsonDigest, stableStringify } from "../../shared/runtime/digest.ts";
import type { OpenTofuControlStore, StoredSecretBlob } from "./store.ts";

export const MODULE_SECRET_KIND = "takosumi.module-secret-inputs/v1" as const;
const BLOB_SCHEME = "module-secret-inputs-aes-gcm/v1";
const PROFILE_CONTRACT = "takosumi.module-secret-profile/v1";
const NONCE_CONTRACT = "takosumi.module-secret-generation/v1";
const NAME = /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/u;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;
const MAX_NAMES = 64;
const MIN_VALUE_LENGTH = 8; // Runner exact-value redaction floor.
const MAX_VALUE_BYTES = 32_768;
const MAX_TOTAL_BYTES = 1_048_576;
const encoder = new TextEncoder();

export interface ModuleSecretScope {
  readonly workspaceId: string;
  readonly capsuleId: string;
  readonly sourceId: string;
  readonly modulePath: string;
  readonly ownerAccountId: string;
  readonly names: readonly string[];
  /** Immutable target InstallConfig id after an explicit owner-reviewed change. */
  readonly generation?: string;
}

export interface ModuleSecretMaterial {
  /** Pure preparation; the initial-authority transaction persists this row. */
  prepare(scope: ModuleSecretScope, values: Readonly<Record<string, string>>): Promise<StoredSecretBlob>;
  describe(scope: ModuleSecretScope): Promise<{ readonly nonce: string; readonly profileDigest: string }>;
  /** Original sealed owner for a separately authorized destroy dispatch. */
  describeForDestroy(
    scope: Omit<ModuleSecretScope, "ownerAccountId">,
  ): Promise<{ readonly ownerAccountId: string; readonly nonce: string; readonly profileDigest: string }>;
  open(
    scope: ModuleSecretScope,
    generation: { readonly nonce: string; readonly profileDigest: string },
  ): Promise<Readonly<Record<string, string>>>;
  /** Only after a verified terminal destroy. */
  retire(scope: ModuleSecretScope): Promise<void>;
  /** Internal finalizer when ownership changed since original installation. */
  retireDestroyed(capsuleId: string): Promise<void>;
}

type SecretStore = Pick<OpenTofuControlStore, "getSecretBlob" | "deleteSecretBlob" | "getCapsule"> & {
  /** Optional store-owned, prefix-scoped post-destroy cleanup. */
  readonly deleteModuleSecretGenerations?: (capsuleId: string) => Promise<void>;
};
type Metadata = {
  readonly ownerRef: string;
  readonly partition: SecretPartition;
  readonly workspaceId: string;
  readonly names: readonly string[];
  readonly profileDigest: string;
  readonly aad: string;
};

export function moduleSecretGenerationPrefix(capsuleId: string): string {
  if (!ID.test(capsuleId)) throw invalid();
  // Initial references use "module_secret_". Use a disjoint namespace even
  // when an imported Capsule ID contains colons or the word generation.
  return `module_secret:g:${capsuleId.length}:${capsuleId}:`;
}

export function moduleSecretOwnerRef(capsuleId: string, generation?: string): string {
  if (!ID.test(capsuleId)) throw invalid();
  if (generation !== undefined) {
    if (typeof generation !== "string" || !ID.test(generation)) throw invalid();
    return `${moduleSecretGenerationPrefix(capsuleId)}${generation}`;
  }
  return `module_secret_${capsuleId}`;
}

/** Value-free candidate identity validation for the atomic store boundary. */
export async function moduleSecretBlobMatchesScope(
  blob: StoredSecretBlob,
  scope: ModuleSecretScope,
): Promise<boolean> {
  try {
    assertBlob(blob, await scopedMetadata(scope));
    return true;
  } catch {
    return false;
  }
}

export function createModuleSecretMaterial(input: {
  readonly store: SecretStore;
  readonly crypto: SecretBoundaryCrypto;
  readonly clock?: () => Date;
}): ModuleSecretMaterial {
  if (input.crypto instanceof PlaceholderSecretBoundaryCrypto) throw invalid();
  const clock = input.clock ?? (() => new Date());
  const load = async (scope: ModuleSecretScope) => {
    const metadata = await scopedMetadata(scope);
    const blob = await input.store.getSecretBlob(metadata.ownerRef);
    if (!blob) throw invalid();
    assertBlob(blob, metadata);
    return { metadata, blob };
  };
  const read = async (scope: ModuleSecretScope) => {
    const { metadata, blob } = await load(scope);
    let values: Readonly<Record<string, string>>;
    try {
      const plain = await input.crypto.open(
        fromBase64(blob.ciphertext), metadata.partition, encoder.encode(metadata.aad),
      );
      values = JSON.parse(plain) as Readonly<Record<string, string>>;
      assertValues(metadata.names, values);
    } catch {
      throw invalid();
    }
    return { metadata, blob, values };
  };
  return {
    async prepare(scope, values) {
      const metadata = await scopedMetadata(scope);
      assertValues(metadata.names, values);
      const previous = await input.store.getSecretBlob(metadata.ownerRef);
      if (previous) {
        const opened = await read(scope);
        for (const name of metadata.names) {
          if (opened.values[name] !== values[name]) throw invalid();
        }
        // Lost-ack retry: return the exact committed ciphertext.
        return previous;
      }
      const at = clock();
      if (!(at instanceof Date) || !Number.isFinite(at.getTime())) throw invalid();
      const sealed = await input.crypto.seal(
        JSON.stringify(Object.fromEntries(metadata.names.map((name) => [name, values[name]]))),
        metadata.partition, encoder.encode(metadata.aad),
      );
      if (sealed.length <= 12) throw invalid();
      return Object.freeze({
        id: `secret_${metadata.ownerRef}`,
        connectionId: metadata.ownerRef,
        workspaceId: metadata.workspaceId,
        kind: MODULE_SECRET_KIND,
        ciphertext: toBase64(sealed),
        encryptedDek: `${BLOB_SCHEME}/${metadata.partition}`,
        nonce: toBase64(sealed.slice(0, 12)),
        aad: metadata.aad,
        keyVersion: input.crypto.keyVersion?.(metadata.partition) ?? 1,
        createdAt: at.toISOString(),
      });
    },
    async describe(scope) {
      const { metadata, blob } = await read(scope);
      return { nonce: await generationNonce(metadata, blob), profileDigest: metadata.profileDigest };
    },
    async describeForDestroy(scope) {
      const blob = await input.store.getSecretBlob(moduleSecretOwnerRef(scope.capsuleId, scope.generation));
      if (!blob) throw invalid();
      const sealedScope = scopeFromAad(blob);
      if (sealedScope.workspaceId !== scope.workspaceId ||
        sealedScope.capsuleId !== scope.capsuleId ||
        sealedScope.sourceId !== scope.sourceId ||
        sealedScope.modulePath !== scope.modulePath ||
        sealedScope.generation !== scope.generation ||
        stableStringify([...sealedScope.names].sort()) !== stableStringify([...scope.names].sort())) {
        throw invalid();
      }
      const { metadata } = await read(sealedScope);
      return {
        ownerAccountId: sealedScope.ownerAccountId,
        nonce: await generationNonce(metadata, blob),
        profileDigest: metadata.profileDigest,
      };
    },
    async open(scope, generation) {
      const { metadata, blob, values } = await read(scope);
      if (generation.profileDigest !== metadata.profileDigest ||
        generation.nonce !== await generationNonce(metadata, blob)) throw invalid();
      return Object.freeze(Object.fromEntries(metadata.names.map((name) => [name, values[name]!])));
    },
    async retire(scope) {
      const metadata = await scopedMetadata(scope);
      const capsule = await input.store.getCapsule(scope.capsuleId);
      if (!capsule || capsule.status !== "destroyed" ||
        capsule.workspaceId !== scope.workspaceId || capsule.sourceId !== scope.sourceId) throw invalid();
      const blob = await input.store.getSecretBlob(metadata.ownerRef);
      if (blob) assertBlob(blob, metadata);
      // Retirement is Capsule-wide; no generation is dropped while any
      // historical applied StateVersion might still require it for destroy.
      await this.retireDestroyed(scope.capsuleId);
    },
    async retireDestroyed(capsuleId) {
      const ownerRef = moduleSecretOwnerRef(capsuleId);
      const capsule = await input.store.getCapsule(capsuleId);
      if (!capsule || capsule.status !== "destroyed") throw invalid();
      const blob = await input.store.getSecretBlob(ownerRef);
      if (blob) {
        const sealedScope = scopeFromAad(blob);
        const metadata = await scopedMetadata(sealedScope);
        if (sealedScope.capsuleId !== capsuleId ||
          sealedScope.workspaceId !== capsule.workspaceId ||
          sealedScope.sourceId !== capsule.sourceId ||
          sealedScope.generation !== undefined) throw invalid();
        assertBlob(blob, metadata);
      }
      // The store method guards destroyed status and deletes only rows under
      // the length-framed Capsule prefix. A missing method leaves those rows
      // sealed for an explicit finalizer; it cannot silently delete another.
      await input.store.deleteModuleSecretGenerations?.(capsuleId);
      if (blob) await input.store.deleteSecretBlob(ownerRef);
    },
  };
}

function scopeFromAad(blob: StoredSecretBlob): ModuleSecretScope {
  let value: unknown;
  try {
    value = JSON.parse(blob.aad) as unknown;
  } catch {
    throw invalid();
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const row = value as Record<string, unknown>;
  if (row.contract !== MODULE_SECRET_KIND ||
    typeof row.workspaceId !== "string" || typeof row.capsuleId !== "string" ||
    typeof row.sourceId !== "string" || typeof row.modulePath !== "string" ||
    typeof row.ownerAccountId !== "string" || !Array.isArray(row.names) ||
    (row.generation !== undefined && (typeof row.generation !== "string" || !ID.test(row.generation)))) throw invalid();
  return {
    workspaceId: row.workspaceId,
    capsuleId: row.capsuleId,
    sourceId: row.sourceId,
    modulePath: row.modulePath,
    ownerAccountId: row.ownerAccountId,
    names: row.names as string[],
    ...(row.generation === undefined ? {} : { generation: row.generation as string }),
  };
}

async function scopedMetadata(scope: ModuleSecretScope): Promise<Metadata> {
  for (const id of [scope.workspaceId, scope.capsuleId, scope.sourceId, scope.ownerAccountId]) {
    if (typeof id !== "string" || !ID.test(id)) throw invalid();
  }
  if (typeof scope.modulePath !== "string" || scope.modulePath.length > 512 ||
    (scope.modulePath !== "." && (scope.modulePath.startsWith("/") ||
      scope.modulePath.split("/").some((part) => !part || part === "." || part === ".." ||
        /[\u0000-\u001f\u007f\\]/u.test(part))))) throw invalid();
  if (!Array.isArray(scope.names) || scope.names.length < 1 || scope.names.length > MAX_NAMES ||
    scope.names.some((name) => typeof name !== "string" || !NAME.test(name))) throw invalid();
  const names = [...scope.names].sort();
  if (new Set(names).size !== names.length) throw invalid();
  const generation = scope.generation;
  const ownerRef = moduleSecretOwnerRef(scope.capsuleId, generation);
  const partition: SecretPartition = generation === undefined
    ? `module-secret-inputs:${scope.capsuleId}`
    : `module-secret-generation:${scope.capsuleId.length}:${scope.capsuleId}:${generation}`;
  const profileDigest = await stableJsonDigest({
    contract: PROFILE_CONTRACT, sourceId: scope.sourceId, modulePath: scope.modulePath, names,
    ...(generation === undefined ? {} : { generation }),
  });
  const aad = stableStringify({
    contract: MODULE_SECRET_KIND, ownerRef, workspaceId: scope.workspaceId,
    capsuleId: scope.capsuleId, sourceId: scope.sourceId, modulePath: scope.modulePath,
    ownerAccountId: scope.ownerAccountId, names, profileDigest,
    ...(generation === undefined ? {} : { generation }),
  });
  return { ownerRef, partition, workspaceId: scope.workspaceId, names, profileDigest, aad };
}

function assertValues(names: readonly string[], value: unknown): asserts value is Readonly<Record<string, string>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const entries = Object.entries(value);
  if (entries.length !== names.length || entries.some(([name]) => !names.includes(name))) throw invalid();
  let total = 0;
  for (const name of names) {
    if (!Object.prototype.hasOwnProperty.call(value, name)) throw invalid();
    const secret = (value as Record<string, unknown>)[name];
    if (typeof secret !== "string" || secret.length < MIN_VALUE_LENGTH) throw invalid();
    const bytes = encoder.encode(secret).length;
    if (bytes > MAX_VALUE_BYTES) throw invalid();
    total += bytes;
  }
  if (total > MAX_TOTAL_BYTES) throw invalid();
}

function assertBlob(blob: StoredSecretBlob, metadata: Metadata): void {
  const sealed = fromBase64(blob.ciphertext);
  if (blob.id !== `secret_${metadata.ownerRef}` || blob.connectionId !== metadata.ownerRef ||
    blob.workspaceId !== metadata.workspaceId || blob.kind !== MODULE_SECRET_KIND ||
    blob.encryptedDek !== `${BLOB_SCHEME}/${metadata.partition}` || blob.aad !== metadata.aad ||
    !Number.isSafeInteger(blob.keyVersion) || blob.keyVersion < 1 ||
    sealed.length <= 12 || blob.ciphertext !== toBase64(sealed) ||
    blob.nonce !== toBase64(sealed.slice(0, 12))) throw invalid();
}

async function generationNonce(metadata: Metadata, blob: StoredSecretBlob): Promise<string> {
  const ciphertextDigest = await sha256Hex(fromBase64(blob.ciphertext));
  return await sha256Hex(encoder.encode(stableStringify({
    contract: NONCE_CONTRACT, ownerRef: metadata.ownerRef,
    profileDigest: metadata.profileDigest, ciphertextDigest,
  })));
}

function toBase64(bytes: Uint8Array): string {
  let data = "";
  for (const byte of bytes) data += String.fromCharCode(byte);
  return btoa(data);
}
function fromBase64(value: string): Uint8Array {
  try {
    return Uint8Array.from(atob(value), (character) => character.charCodeAt(0));
  } catch {
    throw invalid();
  }
}
function invalid(): TypeError {
  return new TypeError("module secret material unavailable");
}
