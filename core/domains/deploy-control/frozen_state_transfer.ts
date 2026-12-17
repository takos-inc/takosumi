import { sha256Digest } from "../../shared/runtime/digest.ts";
import { parseOpenTofuStateMetadata } from "../../shared/open-tofu-state-metadata.ts";
import type { OpenTofuControlStore } from "./store.ts";
import {
  readCurrentStateVersionForCapsule,
  readValidatedPlanRunForStateVersion,
} from "./run-engine/applied_state_provenance.ts";

/** Trusted approval fields shared by local and private Worker transfer adapters. */
export interface FrozenStateSelection {
  readonly workspaceId: string;
  readonly managementEpoch: number;
  readonly capsuleId: string;
  readonly environment: string;
  readonly generation: number;
  readonly stateVersionId: string;
  readonly createdByRunId: string;
  readonly sourceSnapshotId: string;
  readonly plaintextSha256: string;
}

function refuse(): never { throw new Error("frozen_state_transfer_refused"); }

export async function frozenSource(store: OpenTofuControlStore, p: FrozenStateSelection) {
  if (!Number.isSafeInteger(p.managementEpoch) || p.managementEpoch < 1 ||
    !Number.isSafeInteger(p.generation) || p.generation < 1 || !/^sha256:[0-9a-f]{64}$/u.test(p.plaintextSha256)) refuse();
  const management = await store.getWorkspaceManagement(p.workspaceId);
  if (management?.workspaceId !== p.workspaceId || management.managementState !== "frozen" ||
    management.managementEpoch !== p.managementEpoch) refuse();
  const capsule = await store.getCapsule(p.capsuleId);
  if (capsule?.id !== p.capsuleId || capsule.workspaceId !== p.workspaceId || capsule.environment !== p.environment) refuse();
  const version = await readCurrentStateVersionForCapsule(store, capsule);
  if (version?.id !== p.stateVersionId || version.generation !== p.generation ||
    version.createdByRunId !== p.createdByRunId || version.digest !== p.plaintextSha256 || !version.stateRef) refuse();
  const provenance = await readValidatedPlanRunForStateVersion(store, capsule, version, new Set());
  if (provenance?.plan.sourceSnapshotId !== p.sourceSnapshotId || provenance.plan.operation === "destroy") refuse();
  const producer = provenance.producer;
  if (producer.id !== version.id) return { ref: version.stateRef, action: "restore" };
  const apply = await store.getApplyRun(p.createdByRunId);
  if (apply) {
    if (apply.status !== "succeeded" || apply.stateVersionId !== version.id) refuse();
    return { ref: version.stateRef, action: "apply" };
  }
  const recovery = await store.getStateRecoveryRun(p.createdByRunId);
  if (!recovery?.stateRecovery?.encryptedDigest) refuse();
  return { ref: version.stateRef, action: "state_recovery", encryptedDigest: recovery.stateRecovery.encryptedDigest };
}

export async function verifyTransferState(bytes: Uint8Array, p: FrozenStateSelection) {
  if (await sha256Digest(bytes) !== p.plaintextSha256 || !parseOpenTofuStateMetadata(bytes).lineage.trim()) refuse();
  const state = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (state.version !== 4 || !Array.isArray(state.resources) || !state.outputs ||
    typeof state.outputs !== "object" || Array.isArray(state.outputs)) refuse();
}
