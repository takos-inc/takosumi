import { isAbsolute, join } from "node:path";
import { sha256Digest } from "../../core/shared/runtime/digest.ts";
import { parseOpenTofuStateMetadata } from "../../core/shared/open-tofu-state-metadata.ts";
import type { OpenTofuControlStore } from "../../core/domains/deploy-control/store.ts";
import {
  readCurrentStateVersionForCapsule,
  readValidatedPlanRunForStateVersion,
} from "../../core/domains/deploy-control/run-engine/applied_state_provenance.ts";
import type { LocalOpenTofuStateArtifactStore } from "../../deploy/node-postgres/src/local-opentofu-runner.ts";
import type { LocalRecoveryApprovalSelection } from "./local-operator-state-recovery.ts";
import {
  assertNewOwnerPrivateEvidenceTarget,
  readOwnerPrivateApprovalTextFile,
  writeNewPrivateEvidenceBytes,
} from "./private-evidence-file.ts";

type Selection = LocalRecoveryApprovalSelection;
type Source = Selection & {
  readonly store: OpenTofuControlStore;
  readonly artifacts: Pick<LocalOpenTofuStateArtifactStore, "read">;
};
const fields = ["format", "purpose", "approvedOperatorId", "caseId", "selectedTargetId", "workspaceId",
  "managementEpoch", "capsuleId", "environment", "generation", "stateVersionId", "createdByRunId",
  "sourceSnapshotId", "plaintextSha256", "commandTimestamp", "expiresAt"] as const;
type Approval = { [K in typeof fields[number]]: K extends "generation" | "managementEpoch" ? number : string };

function refuse(): never { throw new Error("local_state_export_refused"); }

async function approval(input: Selection) {
  const uid = process.getuid?.();
  const id = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u;
  if (uid === undefined || process.geteuid?.() !== uid || !isAbsolute(input.approvalDirectory) ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(input.caseId) || !id.test(input.selectedTargetId)) refuse();
  const path = join(input.approvalDirectory, input.caseId + ".export.json");
  const raw = await readOwnerPrivateApprovalTextFile(path, { sourceRoots: input.sourceRoots, maxBytes: 16384 });
  const p: Approval = JSON.parse(raw);
  const now = Date.now();
  if (!p || Object.keys(p).length !== fields.length || !fields.every(k => Object.hasOwn(p, k) &&
    (k === "generation" || k === "managementEpoch" ? Number.isSafeInteger(p[k]) && p[k] > 0 : typeof p[k] === "string")) ||
    p.format !== "takosumi.local-operator-state-export/v1" || p.purpose !== "export-frozen-opentofu-state" ||
    p.approvedOperatorId !== "local-unix-account:" + uid || p.caseId !== input.caseId ||
    p.selectedTargetId !== input.selectedTargetId ||
    ![p.workspaceId, p.capsuleId, p.environment, p.stateVersionId, p.createdByRunId, p.sourceSnapshotId].every(v => id.test(v)) ||
    !/^sha256:[0-9a-f]{64}$/u.test(p.plaintextSha256) ||
    ![p.commandTimestamp, p.expiresAt].every(v => new Date(v).toISOString() === v) ||
    !(Date.parse(p.commandTimestamp) <= now && now < Date.parse(p.expiresAt))) refuse();
  return { p, raw };
}

function destination(input: Selection) {
  return assertNewOwnerPrivateEvidenceTarget(join(input.approvalDirectory, input.caseId + ".export.tfstate"),
    { sourceRoots: input.sourceRoots });
}

export async function checkLocalStateExportApproval(input: Selection) {
  try { await approval(input); await destination(input); } catch { refuse(); }
}

async function frozenSource(store: OpenTofuControlStore, p: Approval) {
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

/** A local operator may copy a frozen generation. Never switch writers or resume the source. */
export async function exportFrozenLocalState(input: Source): Promise<void> {
  try {
    const { p, raw } = await approval(input);
    const target = await destination(input);
    const source = await frozenSource(input.store, p);
    const { ref } = source;
    const a = await input.artifacts.read(ref);
    if (!a || a.stateRef !== ref || a.workspaceId !== p.workspaceId || a.subject.kind !== "capsule" ||
      a.subject.id !== p.capsuleId || a.environment !== p.environment || a.generation !== p.generation ||
      a.createdByRunId !== p.createdByRunId || a.action !== source.action ||
      (a.action === "state_recovery" && a.encryptedDigest !== source.encryptedDigest) || a.stateDigest !== p.plaintextSha256) refuse();
    const bytes = new Uint8Array(a.stateBytes);
    if (await sha256Digest(bytes) !== p.plaintextSha256 || !parseOpenTofuStateMetadata(bytes).lineage.trim()) refuse();
    const state = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (state.version !== 4 || !Array.isArray(state.resources) || !state.outputs ||
      typeof state.outputs !== "object" || Array.isArray(state.outputs)) refuse();
    const revalidate = async () => {
      const current = await frozenSource(input.store, p);
      if (current.ref !== ref || current.action !== source.action || current.encryptedDigest !== source.encryptedDigest ||
        await destination(input) !== target || (await approval(input)).raw !== raw) refuse();
    };
    await revalidate();
    await writeNewPrivateEvidenceBytes(target, bytes, revalidate);
  } catch { refuse(); }
}
