import type { GitInstallPlan } from "takosumi-contract";
import { stableJsonDigest } from "../../shared/runtime/digest.ts";

/** Identities reserved before the install coordinator creates its Capsule. */
export interface InstallSourceSyncEvidence {
  readonly requestDigest: string;
  readonly runId: string;
  readonly snapshotId: string;
}

/** Exact value-free identity shared by Accounts and the runner admission. */
export async function installSourceSyncEvidence(
  plan: Pick<GitInstallPlan, "id" | "requestDigest" | "workspaceId" | "source">,
  sourceId: string,
): Promise<InstallSourceSyncEvidence> {
  const requestDigest = await stableJsonDigest({
    kind: "git_install_source_sync_v1",
    installPlanId: plan.id,
    installRequestDigest: plan.requestDigest,
    workspaceId: plan.workspaceId,
    capsuleId: deterministicInitialCapsuleId(plan.id),
    sourceId,
    url: plan.source.url,
    ref: plan.source.ref,
    path: plan.source.path,
    authConnectionId: plan.source.authConnectionId ?? null,
  });
  const suffix = requestDigest.replace(/^sha256:/u, "").slice(0, 16);
  return { requestDigest, runId: `ssr_${suffix}`, snapshotId: `snap_${suffix}` };
}

export function deterministicPlanRunId(planId: string): string {
  const suffix = planId.replace(/[^A-Za-z0-9]/gu, "").slice(-16);
  return `plan_${suffix.padStart(16, "0")}`;
}

export function deterministicInitialCapsuleId(planId: string): string {
  const suffix = planId.replace(/[^A-Za-z0-9]/gu, "").slice(-16);
  return `cap_${suffix.padStart(16, "0")}`;
}

export function deterministicInstallSourceId(planId: string): string {
  const suffix = planId.replace(/[^A-Za-z0-9]/gu, "").slice(-16);
  return `src_${suffix.padStart(16, "0")}`;
}

/** Distinguishes an uncreated owner reservation from an arbitrary dangling owner. */
export function isInstallPlanSourceReservation(source: {
  readonly id: string;
  readonly ownerCapsuleId?: string;
  readonly createdByInstallPlanId?: string;
}): boolean {
  return !!source.createdByInstallPlanId &&
    source.id === deterministicInstallSourceId(source.createdByInstallPlanId) &&
    source.ownerCapsuleId === deterministicInitialCapsuleId(source.createdByInstallPlanId);
}
