import type { SqlClient } from "../../../core/adapters/storage/sql.ts";
import type { ConnectionRunnerApproval, ConnectionRunnerInvocation } from "../../../core/domains/deploy-control/connection_runner.ts";
import { OpenTofuControllerError, RUN_HEARTBEAT_STALE_MS, type RunExecutionControl } from "../../../core/domains/deploy-control/mod.ts";
import { stableJsonDigest } from "../../../core/shared/runtime/digest.ts";

export interface LaunchApproval extends ConnectionRunnerApproval {
  /** A globally unique, single-use identifier issued by the host, never a credential. */
  readonly approvalId: string;
  readonly expiresAt: number;
}

function refused(): never {
  throw new OpenTofuControllerError("failed_precondition", "Runner launch was not admitted.",
    { reason: "runner_launch_not_admitted" });
}

/** Commit before contacting the launcher. Never erase a claim on an ambiguous response. */
export async function claimConnectionLaunch(
  client: SqlClient, input: ConnectionRunnerInvocation, control: RunExecutionControl, approval: LaunchApproval,
): Promise<void> {
  const lease = control.runLease;
  const deadline = Math.min(approval.expiresAt, control.deadlineAt ?? Infinity);
  if (!lease?.leaseToken || lease.runId !== input.runId ||
      approval.executionApproved !== true || approval.spendingApproved !== true ||
      typeof approval.approvalId !== "string" || !approval.approvalId.trim() ||
      approval.approvalId !== approval.approvalId.trim() || approval.approvalId.length > 256 ||
      !Number.isSafeInteger(approval.expiresAt) || !Number.isFinite(deadline) || deadline <= Date.now()) refused();
  control.signal?.throwIfAborted();
  const approvalDigest = await stableJsonDigest(approval.approvalId);
  const invocationDigest = await stableJsonDigest(input);
  // Lock the same Run as takeover/settlement. Check time after acquiring the
  // lock, then let both unique keys arbitrate competing admissions.
  const result = await client.query<{ run_id: string }>(
    `with owner as materialized (
       select ownership_epoch, management_epoch from takosumi_capsules
       where id = $4 and space_id = $3 and owner_account_id = $14 and management_state = 'active'
       for share
     ), candidate as materialized (
       select id, heartbeat_at from takosumi_runs
       where exists (
         select 1 from owner, takosumi_runs p
         where p.id = $8 and p.space_id = $3 and p.installation_id = $4
           and p.kind in ('plan','destroy_plan','drift_check')
           and p.run_json ->> 'runnerProfileId' = $5
           and p.run_json #>> '{runnerAssignment,runnerProfileId}' = $5
           and p.run_json #>> '{runnerAssignment,executorId}' = $9
           and p.run_json #> '{runnerAssignment,connectionBacked}' = 'true'::jsonb
           and p.run_json #> '{runnerAssignment,selfManaged}' = to_jsonb($15::boolean)
           and p.run_json ->> 'ownershipEpoch' = owner.ownership_epoch::text
           and p.run_json ->> 'appManagementEpoch' = owner.management_epoch::text
           and ($7 = 'plan' or (p.status = 'succeeded'
             and p.run_json ->> 'operation' = takosumi_runs.run_json ->> 'operation'))
       ) and id = $1 and status = 'running' and lease_token = $2
         and space_id = $3 and installation_id = $4
         and run_json ->> 'id' = id and run_json ->> 'status' = 'running'
         and run_json ->> 'workspaceId' = space_id and run_json ->> 'capsuleId' = installation_id
         and run_json ->> 'runnerProfileId' = $5 and run_json ->> 'createdBy' = $6
         and (($7 = 'plan' and kind in ('plan','destroy_plan','drift_check') and id = $8)
           or (run_json ->> 'planRunId' = $8 and
               (($7 = 'apply' and kind = 'apply' and run_json ->> 'operation' in ('create','update'))
                or ($7 = 'destroy' and kind = 'destroy_apply' and run_json ->> 'operation' = 'destroy'))))
       for update
     )
     insert into takosumi_connection_runner_launches(run_id, approval_digest, invocation_digest)
       select id, $10, $11 from candidate
       where extract(epoch from clock_timestamp()) * 1000 < least($12::bigint, heartbeat_at + $13::bigint)
         and heartbeat_at is not null
       on conflict do nothing returning run_id`,
    [input.runId, lease.leaseToken, input.workspaceId, input.capsuleId, input.profileId, input.requestedBy,
      input.phase, input.planRunId, input.executorId, approvalDigest, invocationDigest, Math.floor(deadline), RUN_HEARTBEAT_STALE_MS, input.ownerAccountId,
      input.computeProvider !== "operator"],
  );
  if (result.rows.length !== 1 || result.rows[0]?.run_id !== input.runId || Date.now() >= deadline) refused();
  control.signal?.throwIfAborted();
}
