import type { AppExecutionApproval } from "takosumi-contract/capsules";
import type { Run } from "takosumi-contract/runs";
import { DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID, DEFAULT_OPENTOFU_RUNNER_PROFILE_ID } from "../../core/domains/deploy-control/runner_profiles.ts";
import { RUN_HEARTBEAT_STALE_MS } from "../../core/domains/deploy-control/run_lifecycle.ts";
import type { D1Database } from "./bindings.ts";
import type { ApprovedPreparation } from "./operator_execution.ts";
import { storedOwnerDatabase } from "./stored-object-owner-resolver.ts";
import type { TakoformEphemeralRunnerProvisionInput } from "./takoform_ephemeral_runner.ts";

type CheckedRun = Run & {
  appExecutionApproval?: AppExecutionApproval;
  capsuleExecutionAuthorityEpoch?: number;
  workspaceManagementAuthority?: {workspaceId: string; managementState: string; managementEpoch: number};
};

/**
 * A configuration change checks the saved archive before the new configuration
 * exists. Its source-scoped Run has no GitInstallPlan or background authority.
 * Read the private receipt and all live fences in the same primary D1 query.
 */
export async function approvedAppCompatibility(
  db: D1Database, input: TakoformEphemeralRunnerProvisionInput, actor: string,
): Promise<ApprovedPreparation | undefined> {
  const { runId, runLease, workspaceId } = input;
  if ((input.action !== "compatibility_check" && input.action !== "compatibility_check_mirror_only") ||
    !actor.trim() || !workspaceId || !/^ccr_[0-9a-f]{16}$/u.test(runId) ||
    !runLease || runLease.runId !== runId || runLease.leaseToken.length < 16 || input.signal?.aborted) return;
  const now = Date.now();
  const row = await storedOwnerDatabase(db).prepare(`select r.run_json,c.id as capsule_id,
      c.ownership_epoch,c.management_epoch,c.execution_authority_epoch,
      c.current_state_generation,c.current_state_version_id,r.source_id,r.heartbeat_at,
      w.management_epoch as workspace_epoch
    from runs r
    join workspaces w on w.id=r.space_id and w.management_state='active'
    join capsules c on c.id=json_extract(r.run_json,'$.ownerCapsuleId') and c.space_id=w.id
    join sources s on s.id=c.source_id and s.id=r.source_id and s.space_id=w.id and s.status='active'
    join source_snapshots t on t.id=json_extract(r.run_json,'$.sourceSnapshotId') and t.source_id=s.id
    join install_configs i on i.id=c.install_config_id
    join runner_profiles p on p.id=json_extract(r.run_json,'$.runnerProfileId')
    where r.id=? and r.space_id=? and r.type='compatibility_check' and r.status='running'
      and (r.installation_id is null or r.installation_id=c.id)
      and (json_type(r.run_json,'$.capsuleId') is null or json_extract(r.run_json,'$.capsuleId')=c.id)
      and r.lease_token=? and r.heartbeat_at>?
      and c.owner_account_id=? and c.management_state='active'
      and c.status not in ('destroyed','uninstalled','disabled')
      and json_extract(w.record_json,'$.archivedAt') is null
      and json_extract(s.record_json,'$.ownerCapsuleId')=c.id
      and json_extract(t.record_json,'$.workspaceId')=w.id
      and json_extract(t.record_json,'$.sourceId')=s.id
      and json_extract(t.record_json,'$.archiveRef')=json_extract(r.run_json,'$.sourceArchiveRef')
      and coalesce(json_extract(i.record_json,'$.runnerId'),?)=p.id
      and json_extract(p.record_json,'$.executorId')=?
      and json_extract(p.record_json,'$.lifecycle.state')='active'
      and json_extract(p.record_json,'$.availability.state')='available'
      and exists (select 1 from workspace_members m where m.workspace_id=w.id
        and m.account_id=c.owner_account_id and m.status='active'
        and json_extract(m.record_json,'$.id')=m.id
        and json_extract(m.record_json,'$.workspaceId')=m.workspace_id
        and json_extract(m.record_json,'$.accountId')=m.account_id
        and json_extract(m.record_json,'$.status')=m.status
        and exists (select 1 from json_each(m.record_json,'$.roles') role
          where role.value in ('owner','admin','member')))`)
    .bind(runId, workspaceId, runLease.leaseToken, now - RUN_HEARTBEAT_STALE_MS, actor,
      DEFAULT_OPENTOFU_RUNNER_PROFILE_ID, DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID)
    .first<{
      run_json: string; capsule_id: string; ownership_epoch: number; management_epoch: number;
      workspace_epoch: number; execution_authority_epoch: number; current_state_generation: number;
      current_state_version_id: string | null; source_id: string; heartbeat_at: number;
    }>();
  if (!row || input.signal?.aborted) return;
  let run: CheckedRun;
  try { run = JSON.parse(row.run_json) as CheckedRun; } catch { return; }
  const approval = run?.appExecutionApproval;
  const creator = /^capsule-configuration-plan:icfg_[a-f0-9]{16}:([0-9a-f]{16})$/u.exec(run?.createdBy ?? "");
  if (!approval || approval.computeProvider !== "operator" || approval.action !== "configuration" ||
    (approval.operation !== "create" && approval.operation !== "update") ||
    !/^aer_[0-9]{13}_[0-9a-f]{32}_[0-9a-f]{64}$/u.test(approval.reviewId) ||
    !/^prep_[0-9a-f]{64}$/u.test(approval.priceReviewId) ||
    approval.idempotentPlanRunId !== undefined ||
    !approval.configuration || approval.configuration.compatibilityRunId !== runId ||
    approval.configuration.planRunId !== "plan_" + runId.slice(4) ||
    approval.configuration.sourceSnapshotId !== run.sourceSnapshotId ||
    approval.configuration.modulePath !== run.modulePath ||
    run.createdBy !== "capsule-configuration-plan:" + approval.configuration.targetInstallConfigId + ":" + runId.slice(4) ||
    creator?.[1] !== runId.slice(4) || run.id !== runId || run.type !== "compatibility_check" ||
    run.status !== "running" || run.installPlanId !== undefined || !run.startedAt ||
    !(Date.parse(run.startedAt) + RUN_HEARTBEAT_STALE_MS > now) || run.heartbeatAt !== row.heartbeat_at ||
    !Number.isSafeInteger(row.heartbeat_at) || row.heartbeat_at > now ||
    run.actorAccountId !== actor || approval.actor !== actor ||
    run.workspaceId !== workspaceId || approval.workspaceId !== workspaceId ||
    run.workspaceManagementAuthority?.workspaceId !== workspaceId ||
    run.workspaceManagementAuthority.managementState !== "active" ||
    run.workspaceManagementAuthority.managementEpoch !== row.workspace_epoch ||
    approval.workspaceManagementEpoch !== row.workspace_epoch ||
    run.sourceId !== row.source_id || run.ownerCapsuleId !== row.capsule_id ||
    (input.capsuleId !== undefined && input.capsuleId !== row.capsule_id) ||
    approval.capsuleId !== row.capsule_id || approval.ownershipEpoch !== row.ownership_epoch ||
    approval.appManagementEpoch !== row.management_epoch || run.ownershipEpoch !== row.ownership_epoch ||
    run.appManagementEpoch !== row.management_epoch || run.capsuleExecutionAuthorityEpoch !== row.execution_authority_epoch ||
    approval.currentStateVersionId !== row.current_state_version_id ||
    approval.baseStateGeneration !== row.current_state_generation ||
    (approval.operation === "create") !== (row.current_state_generation === 0) ||
    approval.runnerProfileId !== run.runnerProfileId) return;
  return {
    stage: "app_operation", phase: "compatibility_check", appOperation: approval.operation,
    savedSnapshotOnly: true, accountId: actor, workspaceId, runnerProfileId: approval.runnerProfileId,
    appId: row.capsule_id, capsuleId: row.capsule_id, workId: runId, priceReviewId: approval.priceReviewId,
  };
}
