import { stableJsonDigest, stableStringify } from "../../core/shared/runtime/digest.ts";
import { validatePrivateExportApproval } from "./private-state-export.ts";
import type { StateExportConsent } from "./owned-state-export.ts";

interface Transaction {
  delete(key: string): Promise<boolean | void>;
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
}

interface ConsentStorage {
  transaction<T>(run: (tx: Transaction) => Promise<T>): Promise<T>;
}

type Decision =
  | { readonly status: "approved"; readonly consent: StateExportConsent }
  | { readonly status: "released" | "revoked"; readonly decidedAt: number; readonly consentDigest: string };

const id = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
function refuse(): never { throw new Error("state_export_consent_refused"); }

function key(ref: string, target: string) {
  if (typeof ref !== "string" || typeof target !== "string" || !id.test(ref) || !id.test(target)) refuse();
  return "state-export:v1:" + JSON.stringify([target, ref]);
}

export function validateStateExportConsent(consent: StateExportConsent, ref: string, target: string) {
  if (!consent || Object.keys(consent).sort().join() !== "approval,ownerAccountId,ownershipEpoch,sessionProof" ||
    typeof consent.ownerAccountId !== "string" || !id.test(consent.ownerAccountId) ||
    !Number.isSafeInteger(consent.ownershipEpoch) || consent.ownershipEpoch < 0 ||
    typeof consent.sessionProof !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(consent.sessionProof)) refuse();
  validatePrivateExportApproval(consent.approval, ref, target);
}

/** Operator-private storage. Only the authenticated confirmation handler may
 * record owner consent. This factory does not expose an RPC or an HTTP route.
 * Route a target and reference to the same Durable Object for its lifetime. */
export function createStateExportConsentStore(storage: ConsentStorage, selectedTargetId: string) {
  async function decide(value: StateExportConsent, status: "released" | "revoked") {
    const consent = structuredClone(value);
    const ref = consent.approval.approvalRef;
    const k = key(ref, selectedTargetId);
    const consentDigest = await stableJsonDigest(consent);
    return storage.transaction(async tx => {
      const row = await tx.get<Decision>(k);
      if (!row || row.status !== "approved" || stableStringify(row.consent) !== stableStringify(consent)) return false;
      if (status === "released") validateStateExportConsent(consent, ref, selectedTargetId);
      await tx.put<Decision>(k, { status, decidedAt: Date.now(), consentDigest });
      return true;
    });
  }
  return Object.freeze({
    async recordConfirmedConsent(value: StateExportConsent) {
      const consent = structuredClone(value);
      const ref = consent.approval.approvalRef;
      const k = key(ref, selectedTargetId);
      return storage.transaction(async tx => {
        const row = await tx.get<Decision>(k);
        validateStateExportConsent(consent, ref, selectedTargetId);
        if (row) {
          if (row.status !== "approved" || stableStringify(row.consent) !== stableStringify(consent)) refuse();
          return "existing" as const;
        }
        await tx.put<Decision>(k, { status: "approved", consent });
        return "created" as const;
      });
    },
    async readCurrentConsent(ref: string, target: string) {
      if (target !== selectedTargetId) return undefined;
      const k = key(ref, target);
      return storage.transaction(async tx => {
        const row = await tx.get<Decision>(k);
        if (row?.status !== "approved") return undefined;
        validateStateExportConsent(row.consent, ref, target);
        return structuredClone(row.consent);
      });
    },
    revoke: (consent: StateExportConsent) => decide(consent, "revoked"),
    release: (consent: StateExportConsent) => decide(consent, "released"),
  });
}
