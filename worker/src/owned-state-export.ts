import { D1AppOwnershipStore } from "../../core/domains/app-ownership/store.ts";
import { createCloudflareD1OpenTofuControlStore } from "../../core/adapters/storage/control-d1/store.ts";
import { stableStringify } from "../../core/shared/runtime/digest.ts";
import { frozenSource } from "../../core/domains/deploy-control/frozen_state_transfer.ts";
import { createPrivateR2StateExportOperator, validatePrivateExportApproval, type PrivateStateExportApproval } from "./private-state-export.ts";

export interface StateExportSessionReader {
  readStateExportSession(request: Request, workspaceId: string, capsuleId: string): Promise<{
    readonly accountId: string;
    readonly workspaceId: string;
    readonly capsuleId: string;
    readonly sessionProof: string;
    readonly expiresAt: number;
  } | null>;
}

/** Private, revocable owner consent. Never populated from a browser form or a billing grant. */
export interface StateExportConsent {
  readonly approval: PrivateStateExportApproval;
  readonly ownerAccountId: string;
  readonly ownershipEpoch: number;
  readonly sessionProof: string;
}

type Bindings = ReturnType<Parameters<typeof createPrivateR2StateExportOperator>[0]["openBindings"]>;
const id = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
function refuse(): never { throw new Error("private_state_export_refused"); }

/** Compose once per authenticated operation. The original cookie stays on the
 * private identity channel. No session or principal is accepted over export RPC. */
export async function exportOwnedState(input: {
  readonly request: Request;
  readonly approvalRef: string;
  readonly selectedTargetId: string;
  readonly sessions: StateExportSessionReader;
  readonly readCurrentConsent: (ref: string, target: string) => Promise<StateExportConsent | undefined>;
  /** Atomically consume this exact, still-live consent before any bytes leave the owner. */
  readonly release: (consent: StateExportConsent) => Promise<boolean>;
  readonly openBindings: () => Bindings;
}): Promise<Uint8Array> {
  try {
    const { request, approvalRef, selectedTargetId, sessions, readCurrentConsent, openBindings, release } = input;
    if (request.method !== "GET" || request.body !== null || request.signal.aborted) refuse();
    const original = new Request(request.url, { headers: new Headers(request.headers) });
    let bindings: Bindings | undefined;
    let pinned: string | undefined;
    let confirmed: StateExportConsent | undefined;
    let sessionDeadline = 0;
    const currentOwner = async (consent: StateExportConsent, currentConsent: boolean) => {
      const approval = consent.approval;
      const session = await sessions.readStateExportSession(new Request(original.url, { headers: original.headers, signal: request.signal }),
        approval.workspaceId, approval.capsuleId);
      if (!session || session.accountId !== consent.ownerAccountId || session.sessionProof !== consent.sessionProof ||
        session.workspaceId !== approval.workspaceId || session.capsuleId !== approval.capsuleId ||
        !Number.isSafeInteger(session.expiresAt) || session.expiresAt <= Date.now() || request.signal.aborted) refuse();
      if (currentConsent && stableStringify(await readCurrentConsent(approval.approvalRef, selectedTargetId)) !==
        stableStringify(consent)) refuse();
      const currentBindings = bindings ??= openBindings();
      const store = createCloudflareD1OpenTofuControlStore(currentBindings.database, { schemaMode: "predeployed" });
      const owners = new D1AppOwnershipStore(currentBindings.database, store);
      const [storageRoot, owner] = await Promise.all([
        store.getCapsuleStorageRoot(approval.capsuleId), owners.getOwnership(approval.capsuleId),
      ]);
      if (!owner || owner.ownerAccountId !== consent.ownerAccountId || owner.ownershipEpoch !== consent.ownershipEpoch ||
        owner.capsuleId !== approval.capsuleId || !storageRoot || owner.storageRoot !== storageRoot ||
        request.signal.aborted || session.expiresAt <= Date.now()) refuse();
      await frozenSource(store, approval);
      if (request.signal.aborted || session.expiresAt <= Date.now()) refuse();
      return session.expiresAt;
    };
    const operator = createPrivateR2StateExportOperator({
      selectedTargetId,
      openBindings() { return bindings ?? refuse(); },
      async readCurrentApproval(ref, target) {
        const consent = structuredClone(await readCurrentConsent(ref, target));
        if (!consent || Object.keys(consent).sort().join() !== "approval,ownerAccountId,ownershipEpoch,sessionProof" ||
          typeof consent.ownerAccountId !== "string" || !id.test(consent.ownerAccountId) ||
          !Number.isSafeInteger(consent.ownershipEpoch) || consent.ownershipEpoch < 0 ||
          typeof consent.sessionProof !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(consent.sessionProof)) refuse();
        const approval = validatePrivateExportApproval(consent.approval, ref, target);
        const snapshot = stableStringify(consent);
        if (pinned !== undefined && pinned !== snapshot) refuse();
        pinned = snapshot;
        const deadline = await currentOwner(consent, true);
        confirmed = consent;
        sessionDeadline = deadline;
        return approval;
      },
    });
    const sealed = await operator.exportState({ approvalRef });
    if (!confirmed || request.signal.aborted || sessionDeadline <= Date.now() ||
      await currentOwner(confirmed, true) <= Date.now() ||
      await release(confirmed) !== true || request.signal.aborted || sessionDeadline <= Date.now() ||
      Date.parse(confirmed.approval.expiresAt) <= Date.now() ||
      await currentOwner(confirmed, false) <= Date.now()) refuse();
    return sealed;
  } catch { refuse(); }
}
