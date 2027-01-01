import { expect } from "bun:test";
import { createDefaultRunnerProfiles } from "../../core/domains/deploy-control/runner_profiles.ts";
import type { OpenTofuControlStore } from "../../core/domains/deploy-control/store.ts";
import { deterministicInitialCapsuleId, deterministicInstallSourceId } from "../../core/domains/install-plans/source-reservation.ts";
import type { D1Database } from "../../worker/src/bindings.ts";

const [defaultProfile] = createDefaultRunnerProfiles(1);
export const customerCompatibilityProfiles = [defaultProfile!, {
  ...defaultProfile!, id: `oci-${"b".repeat(64)}`, executorId: "oci.customer.test",
}] as const;

/** One first install that reached its check on a customer-hosted runner. */
export async function seedCustomerCompatibility(db: D1Database, store: OpenTofuControlStore) {
  const profile = customerCompatibilityProfiles[1];
  const workspaceId = "ws_compat", planId = "gip_1234567890abcdef";
  const sourceId = deterministicInstallSourceId(planId);
  const capsuleId = deterministicInitialCapsuleId(planId);
  const at = new Date().toISOString();
  const url = "https://example.test/repo.git";
  await store.putWorkspace({ id: workspaceId, handle: "compat", displayName: "Compat", type: "personal",
    ownerUserId: "owner", createdAt: at, updatedAt: at });
  const authority = await store.getWorkspaceManagement(workspaceId);
  expect(authority?.managementState).toBe("active");
  await store.putRunnerProfile(profile);
  await store.putSource({ id: sourceId, workspaceId, name: "App", url,
    defaultRef: "main", defaultPath: ".", status: "active", ownerCapsuleId: capsuleId,
    createdByInstallPlanId: planId, createdAt: at, updatedAt: at });
  const snapshotId = "snap_compat";
  const archiveRef = `apps/${capsuleId}/sources/${sourceId}/snapshots/${snapshotId}/source.tar.zst`;
  await store.putSourceSnapshot({ id: snapshotId, origin: "git", workspaceId, sourceId,
    url, ref: "main", resolvedCommit: "a".repeat(40), path: ".", archiveRef,
    archiveDigest: `sha256:${"c".repeat(64)}`, archiveSizeBytes: 100,
    fetchedByRunId: "sync_compat", fetchedAt: at });
  const plan = { id: planId, workspaceId, actorSubject: "owner", createdBy: "owner",
    idempotencyKeyHash: "hash", requestDigest: "digest",
    operation: "install", mode: "attempt", phase: "compiling_install", generation: 4,
    sourceId, sourceSnapshotId: snapshotId, source: { name: "App", url, ref: "main", path: "." },
    options: { runnerProfileId: profile.id }, workspaceManagementAuthority: authority,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(), createdAt: at, updatedAt: at };
  await db.prepare(`insert into git_install_plans
    (id,workspace_id,actor_subject,idempotency_key_hash,request_digest,phase,generation,record_json,created_at,updated_at)
    values (?,?,?,?,?,?,?,?,?,?)`).bind(planId,workspaceId,"owner","hash","digest",plan.phase,4,
      JSON.stringify(plan),at,at).run();
  const suffix = "0011223344556677";
  return {
    workspaceId, planId, sourceId, snapshotId, authority: authority!,
    request: {
      sourceSnapshotId: snapshotId, modulePath: ".",
      installPlanIdentity: { runId: `ccr_${suffix}`, reportId: `caprep_${suffix}`,
        createdBy: `git-install-plan:${planId}:${suffix}` },
    },
  };
}
