/** Private composition only. The caller can select an approval reference, never
 * a Workspace, object key, destination, or encryption recipient. */
import { readTransferBundle, transferConfiguration } from "./transfer-configuration.ts";
import { Encrypter } from "age-encryption";
import { SECRET_STORE_KEY_ENV_KEYS, SECRET_STORE_PARTITION_KEYS_ENV, type SecretCryptoEnvLike } from "../../core/adapters/secret-store/memory.ts";
import { ObjectKeyArtifactReferenceAllocator } from "../../core/adapters/storage/artifact-references.ts";
import { createCloudflareD1OpenTofuControlStore, initializeD1OpenTofuLedgerSchemaBinding } from "../../core/adapters/storage/control-d1/store.ts";
import { frozenSource, verifyTransferState, type FrozenStateSelection } from "../../core/domains/deploy-control/frozen_state_transfer.ts";
import { stableStringify } from "../../core/shared/runtime/digest.ts";
import type { D1Database, R2Bucket } from "./bindings.ts";
import { readVerifiedTransferState } from "./durable/OpenTofuRunnerObject.ts";
import { StateArtifactCrypto } from "./state_crypto.ts";

export interface PrivateStateExportApproval extends FrozenStateSelection {
  readonly format: "takosumi.private-worker-state-export/v1";
  readonly purpose: "export-frozen-opentofu-state";
  readonly approvalRef: string;
  readonly selectedTargetId: string;
  readonly approvedOperatorId: string;
  readonly ageRecipient: string;
  readonly configurationDigest?: string;
  readonly commandTimestamp: string;
  readonly expiresAt: string;
}

const id = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
const ids = ["workspaceId", "capsuleId", "environment", "stateVersionId", "createdByRunId",
  "sourceSnapshotId", "selectedTargetId", "approvedOperatorId"] as const;
const keys = [...ids, "format", "purpose", "approvalRef", "ageRecipient", "commandTimestamp",
  "expiresAt", "managementEpoch", "generation", "plaintextSha256"].sort().join(",");
function refuse(): never { throw new Error("private_state_export_refused"); }

export function validatePrivateExportApproval(value: PrivateStateExportApproval | undefined, ref: string, selectedTargetId: string) {
  const p = Object.freeze({ ...value });
  const now = Date.now();
  if ((Object.hasOwn(p, "configurationDigest") && (typeof p.configurationDigest !== "string" ||
    !/^sha256:[0-9a-f]{64}$/u.test(p.configurationDigest))) ||
    Object.keys(p).filter(k => k !== "configurationDigest").sort().join(",") !== keys || p.format !== "takosumi.private-worker-state-export/v1" ||
    p.purpose !== "export-frozen-opentofu-state" || p.approvalRef !== ref || p.selectedTargetId !== selectedTargetId ||
    !ids.every(k => typeof p[k] === "string" && id.test(p[k])) ||
    typeof p.ageRecipient !== "string" || !/^age1[a-z0-9]{58}$/u.test(p.ageRecipient) ||
    typeof p.plaintextSha256 !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(p.plaintextSha256) ||
    ![p.managementEpoch, p.generation].every(n => typeof n === "number" && Number.isSafeInteger(n) && n > 0) ||
    typeof p.commandTimestamp !== "string" || typeof p.expiresAt !== "string" ||
    new Date(p.commandTimestamp).toISOString() !== p.commandTimestamp || new Date(p.expiresAt).toISOString() !== p.expiresAt ||
    !(Date.parse(p.commandTimestamp) <= now && now < Date.parse(p.expiresAt))) refuse();
  return p as PrivateStateExportApproval;
}

/** The trusted owner verifies the current user, owner consent and recipient
 * on every lookup. A previously signed grant alone is insufficient. */
export function createPrivateR2StateExportOperator(input: {
  readonly selectedTargetId: string;
  readonly readCurrentApproval: (ref: string, target: string) => Promise<PrivateStateExportApproval | undefined>;
  readonly openBindings: () => { readonly database: D1Database; readonly bucket: Pick<R2Bucket, "get">;
    readonly artifacts?: Pick<R2Bucket, "get">; readonly artifactsBucket?: string;
    readonly cryptoEnv: SecretCryptoEnvLike };
}) {
  const { selectedTargetId, readCurrentApproval, openBindings } = input;
  async function approval(ref: string) {
    return validatePrivateExportApproval(await readCurrentApproval(ref, selectedTargetId), ref, selectedTargetId);
  }
  return Object.freeze({
    async exportState(request: unknown): Promise<Uint8Array> {
      try {
        if (!request || typeof request !== "object" || Array.isArray(request) ||
          Object.keys(request).join(",") !== "approvalRef" || !("approvalRef" in request)) refuse();
        const ref = request.approvalRef;
        if (typeof ref !== "string" || !id.test(ref) || !id.test(selectedTargetId)) refuse();
        const p = await approval(ref);
        const encrypter = new Encrypter();
        encrypter.addRecipient(p.ageRecipient);
        const { database, bucket, cryptoEnv, artifacts, artifactsBucket } = openBindings();
        const production: Record<string, string | undefined> = {};
        for (const key of [...SECRET_STORE_KEY_ENV_KEYS, SECRET_STORE_PARTITION_KEYS_ENV]) production[key] = cryptoEnv[key];
        const crypto = StateArtifactCrypto.fromEnv(production);
        await initializeD1OpenTofuLedgerSchemaBinding(database, "predeployed");
        const store = createCloudflareD1OpenTofuControlStore(database, { schemaMode: "predeployed" });
        const observe = async () => {
          const source = await frozenSource(store, p);
          const storageRoot = await store.getCapsuleStorageRoot(p.capsuleId);
          if (!storageRoot) refuse();
          const canonicalRef = new ObjectKeyArtifactReferenceAllocator().allocate({ kind: "state",
            workspaceId: p.workspaceId, subject: { kind: "capsule", id: p.capsuleId },
            generation: p.generation, environment: p.environment, storageRoot });
          const configuration = p.configurationDigest && artifacts && artifactsBucket
            ? await transferConfiguration(store, p.capsuleId, artifactsBucket) : undefined;
          if (p.configurationDigest !== configuration?.digest || (configuration && configuration.source.sourceSnapshotId !== p.sourceSnapshotId)) refuse();
          if (stableStringify(await approval(ref)) !== stableStringify(p)) refuse();
          return { ...source, canonicalRef, ...(configuration ? { configuration } : {}) };
        };
        const source = await observe();
        const bytes = await readVerifiedTransferState(database, bucket, crypto, {
          workspaceId: p.workspaceId, capsuleId: p.capsuleId, environment: p.environment,
          stateVersionId: p.stateVersionId, generation: p.generation, createdByRunId: p.createdByRunId,
          stateRef: source.ref, digest: p.plaintextSha256,
        }, source.canonicalRef, source.action);
        try {
          await verifyTransferState(bytes, p);
          const payload = source.configuration
            ? await readTransferBundle(source.configuration, artifacts!, crypto, bytes) : bytes;
          try {
            const sealed = await encrypter.encrypt(payload);
            if (stableStringify(await observe()) !== stableStringify(source)) refuse();
            return sealed;
          } finally { if (payload !== bytes) payload.fill(0); }
        } finally { bytes.fill(0); }
      } catch { refuse(); }
    },
  });
}
