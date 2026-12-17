import { stableJsonDigest, stableStringify } from "../../shared/runtime/digest.ts";
import { readCurrentStatePlanProvenance, readCurrentStateVersionForCapsule } from "./run-engine/applied_state_provenance.ts";
import type { OpenTofuControlStore } from "./store.ts";

interface Scope {
  readonly sourceId: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly managementEpoch: number;
}

interface Destination extends Scope {
  readonly destinationId: string;
  readonly inventoryDigest: string;
  readonly evidenceDigest: string;
}

export type TransferApproval = Scope & {
  readonly approvalRef: string;
  readonly expiresAt: number;
} & (
  | { readonly action: "drain" | "freeze" | "abort-drain" | "inventory" }
  | ({ readonly action: "release" } & Destination)
);

export interface TransferDecisionStorage {
  transaction<T>(run: (tx: {
    get<V>(key: string): Promise<V | undefined>;
    put<V>(key: string, value: V): Promise<void>;
  }) => Promise<T>): Promise<T>;
}

/** Only a qualified operator may supply these ports. Never reconstruct a
 * permission or a destination readback from fields of the calling request. */
export interface TransferOperator {
  readonly sourceId: string;
  readonly store: OpenTofuControlStore;
  readonly decisions: TransferDecisionStorage;
  readCurrentApproval(ref: string): Promise<TransferApproval | undefined>;
  readDestinationEvidence(input: Destination): Promise<(Destination & {
    readonly sourceCredentialsRetired: true;
    readonly allAppOwnersConfirmed: true;
    readonly destinationWritesDisabled: true;
    readonly planExitCode: 0;
  }) | undefined>;
}

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/u;
const digest = /^sha256:[0-9a-f]{64}$/u;
function refuse(): never { throw new Error("workspace_transfer_refused"); }

async function inventory(store: OpenTofuControlStore, scope: Scope) {
  const entries: string[] = [];
  const seen = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await store.listCapsulesPage(scope.workspaceId, { limit: 100, cursor, includeDestroyed: true });
    for (const capsule of page.items) {
      if (capsule.workspaceId !== scope.workspaceId || !capsule.id || seen.has(capsule.id)) refuse();
      seen.add(capsule.id);
      const state = await readCurrentStateVersionForCapsule(store, capsule);
      const applied = state ? await readCurrentStatePlanProvenance(store, capsule) : undefined;
      if (!state && (capsule.currentStateVersionId || capsule.currentStateGeneration !== 0)) refuse();
      if (state && (!applied || !digest.test(state.digest) || !applied.plan.sourceSnapshotId)) refuse();
      // Only digests leave the ledger reader. Include pending apps and retained
      // history, not just apps visible to the operator's dashboard.
      entries.push(await stableJsonDigest({
        capsuleId: capsule.id, environment: capsule.environment, status: capsule.status,
        sourceId: capsule.sourceId, installConfigId: capsule.installConfigId,
        state: state ?? null, plan: applied?.plan ?? null,
      }));
    }
    cursor = page.nextCursor;
    if (cursor !== undefined) {
      if (!cursor || !page.items.length || cursors.has(cursor)) refuse();
      cursors.add(cursor);
    }
  } while (cursor !== undefined);
  const inventoryDigest = await stableJsonDigest({ kind: "workspace-transfer/v1", ...scope, entries: entries.sort() });
  return { inventoryDigest, count: entries.length };
}

/** Operator-only, one action per approval. Release is an acknowledgement
 * of retirement at the source, never an automatic destination Apply. */
export async function runWorkspaceTransfer(operator: TransferOperator, approvalRef: string) {
  try {
    if (typeof approvalRef !== "string" || !identifier.test(approvalRef)) refuse();
    const { store, decisions, sourceId } = operator;
    const read = async () => {
      const p = structuredClone(await operator.readCurrentApproval(approvalRef));
      if (!p || p.approvalRef !== approvalRef || p.sourceId !== sourceId ||
        ![sourceId, p.workspaceId, p.ownerUserId].every(v => typeof v === "string" && identifier.test(v)) ||
        !Number.isSafeInteger(p.managementEpoch) || p.managementEpoch < 1 ||
        !Number.isSafeInteger(p.expiresAt) || p.expiresAt <= Date.now()) refuse();
      return p;
    };
    const p = await read();
    const { workspaceId, managementEpoch, ownerUserId } = p;
    const scope = { workspaceId, managementEpoch, ownerUserId, sourceId };
    const recheck = async () => {
      const owner = await store.getWorkspace(workspaceId);
      if (owner?.id !== workspaceId || owner.ownerUserId !== ownerUserId ||
        stableStringify(await read()) !== stableStringify(p)) refuse();
    };
    await recheck();
    if (p.action === "drain") return await store.beginWorkspaceDraining(workspaceId,
      { workspaceId, managementState: "active", managementEpoch }, ownerUserId);
    if (p.action === "abort-drain") return await store.decideWorkspaceManagement({
      action: "abort-drain", workspaceId, ownerUserId, managementState: "draining", managementEpoch });
    if (p.action === "freeze") return await store.freezeWorkspaceManagementIfQuiescent({
      workspaceId, managementState: "draining", managementEpoch }, ownerUserId);
    const observe = async () => {
      const m = await store.getWorkspaceManagement(workspaceId);
      if (m?.workspaceId !== workspaceId || m.managementEpoch !== managementEpoch ||
        (m.managementState !== "frozen" && m.managementState !== "released")) refuse();
      return m.managementState;
    };
    const state = await observe();
    const manifest = await inventory(store, scope);
    await recheck();
    if (p.action === "inventory") {
      if (state !== "frozen" || await observe() !== "frozen") refuse();
      return { status: "inventory" as const, ...manifest };
    }
    if (p.action !== "release" || typeof p.destinationId !== "string" || !identifier.test(p.destinationId) ||
      sourceId === p.destinationId || manifest.inventoryDigest !== p.inventoryDigest ||
      typeof p.evidenceDigest !== "string" || !digest.test(p.evidenceDigest)) refuse();
    const destination: Destination = { ...scope, destinationId: p.destinationId,
      inventoryDigest: p.inventoryDigest, evidenceDigest: p.evidenceDigest };
    const proof = await operator.readDestinationEvidence({ ...destination });
    if (!proof || stableStringify(proof) !== stableStringify({ ...destination,
      sourceCredentialsRetired: true, allAppOwnersConfirmed: true, destinationWritesDisabled: true, planExitCode: 0 })) refuse();
    await recheck();
    const key = "workspace-transfer:" + await stableJsonDigest([sourceId, workspaceId, managementEpoch]);
    const pin = await stableJsonDigest(destination);
    // Persist the exact destination before attempting the terminal CAS. A
    // lost ACK may be reconciled only against this pin, never another writer.
    await decisions.transaction(async tx => {
      const existing = await tx.get<string>(key);
      if (existing === pin) return;
      if (existing !== undefined || state !== "frozen") refuse();
      await tx.put(key, pin);
    });
    if ((await inventory(store, scope)).inventoryDigest !== manifest.inventoryDigest) refuse();
    await recheck();
    const result = await store.decideWorkspaceManagement({ action: "release", workspaceId, ownerUserId,
      managementState: "frozen", managementEpoch });
    if ((result.status !== "released" && result.status !== "existing") || await observe() !== "released") refuse();
    await recheck();
    return { status: "source-retired" as const, ...destination };
  } catch { refuse(); }
}
