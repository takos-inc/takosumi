import type { GitRevisionPlan } from "takosumi-contract";
import type { SourceSnapshot } from "takosumi-contract/sources";
import { stableJsonDigest } from "../../shared/runtime/digest.ts";

type RevisionEvidencePlan = Pick<GitRevisionPlan,
  "id" | "requestDigest" | "workspaceId" | "capsuleId" | "sourceId" |
  "source" | "revision" | "installConfigId" | "installModulePath">;

export interface RevisionSourceEvidence {
  readonly requestDigest: string;
  readonly runId: string;
  readonly snapshotId: string;
}

/** Exact revision Source sync identity, shared with the physical Run verifier. */
export async function revisionSourceEvidence(plan: RevisionEvidencePlan): Promise<RevisionSourceEvidence> {
  const requestDigest = await stableJsonDigest({
    kind: "git_revision_source_sync_v1",
    revisionPlanId: plan.id,
    revisionRequestDigest: plan.requestDigest,
    workspaceId: plan.workspaceId,
    capsuleId: plan.capsuleId,
    sourceId: plan.sourceId,
    targetRef: plan.revision.targetRef,
    sourcePath: plan.source.path,
    base: plan.revision.base,
  });
  const suffix = digestSuffix(requestDigest);
  return { requestDigest, runId: `ssr_${suffix}`, snapshotId: `snap_${suffix}` };
}

export interface RevisionCompatibilityEvidence {
  readonly requestDigest: string;
  readonly runId: string;
  readonly reportId: string;
  readonly createdBy: string;
}

/** Exact snapshot/config/module identity for a revision compatibility Run. */
export async function revisionCompatibilityEvidence(
  plan: RevisionEvidencePlan, snapshot: Pick<SourceSnapshot, "id" | "archiveDigest">,
): Promise<RevisionCompatibilityEvidence> {
  const requestDigest = await stableJsonDigest({
    kind: "git_revision_plan_compatibility_v1",
    revisionPlanId: plan.id,
    revisionRequestDigest: plan.requestDigest,
    workspaceId: plan.workspaceId,
    capsuleId: plan.capsuleId,
    sourceId: plan.sourceId,
    sourceSnapshotId: snapshot.id,
    sourceSnapshotDigest: snapshot.archiveDigest,
    installConfigId: plan.installConfigId,
    installConfigDigest: plan.revision.base.installConfigDigest,
    modulePath: plan.installModulePath,
  });
  const suffix = digestSuffix(requestDigest);
  return { requestDigest, runId: `ccr_${suffix}`, reportId: `caprep_${suffix}`,
    createdBy: `git-revision-plan:${plan.id}:${suffix}` };
}

function digestSuffix(digest: string): string {
  return digest.replace(/^sha256:/u, "").slice(0, 16);
}
