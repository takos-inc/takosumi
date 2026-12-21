import { committedProjectionFailure } from "../../core/domains/deploy-control/run_finalization.ts";
import type { D1Database } from "./bindings.ts";
import type { StoredRunLease } from "./stored-service-owner-context.ts";
import { storedOwnerDatabase } from "./stored-object-owner-resolver.ts";

type Window = Readonly<{
  action: "plan" | "apply" | "destroy";
  attemptId: string;
  startedAt: number;
  durationMs: number;
}>;
const id = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value);
const validTime = (start: number, duration: number) =>
  Number.isSafeInteger(start) && start > 0 && Number.isSafeInteger(duration) &&
  duration > 0 && Number.isSafeInteger(start + duration);

// Only the container host writes these records. Derive the assignment from
// Core in the same statement as the lease check. Never persist lease tokens.
// A different observation of the same Run makes its timing unusable.
export async function recordRunnerRequest(
  db: D1Database, lease: StoredRunLease, planId: string, window: Window, workspaceId?: string,
): Promise<boolean> {
  if (!id(lease.runId) || !lease.leaseToken || !id(planId) || !id(window.attemptId) ||
      !["plan","apply","destroy"].includes(window.action) ||
      !validTime(window.startedAt, window.durationMs) ||
      window.startedAt + window.durationMs > Date.now() + 1) return false;
  const result = await db.prepare(`insert into runner_request_observations
    (run_id,plan_id,workspace_id,capsule_id,profile_id,executor_id,inputs_digest,
      action,attempt_id,started_at,duration_ms,disputed)
    select r.id,p.id,r.space_id,r.installation_id,json_extract(p.run_json,'$.runnerProfileId'),
      json_extract(p.run_json,'$.runnerAssignment.executorId'),json_extract(p.run_json,'$.executionInputsDigest'),
      ?1,?2,?3,?4,0
    from runs r join runs p on p.id=?5 and p.space_id=r.space_id and p.installation_id=r.installation_id
    where r.id=?6 and r.status='running' and r.lease_token=?7
      and (?8 is null or r.space_id=?8)
      and json_extract(r.run_json,'$.id')=r.id and json_extract(r.run_json,'$.status')=r.status
      and json_extract(r.run_json,'$.workspaceId')=r.space_id and json_extract(r.run_json,'$.capsuleId')=r.installation_id
      and json_extract(p.run_json,'$.id')=p.id and json_extract(p.run_json,'$.status')=p.status
      and json_extract(p.run_json,'$.workspaceId')=p.space_id and json_extract(p.run_json,'$.capsuleId')=p.installation_id
      and json_type(p.run_json,'$.runnerAssignment.selfManaged')='false'
      and json_extract(p.run_json,'$.runnerAssignment.runnerProfileId')=json_extract(p.run_json,'$.runnerProfileId')
      and json_extract(r.run_json,'$.runnerProfileId')=json_extract(p.run_json,'$.runnerProfileId')
      and length(json_extract(p.run_json,'$.runnerAssignment.executorId'))>0
      and length(json_extract(p.run_json,'$.executionInputsDigest'))>0
      and p.type in ('plan','destroy_plan')
      and ((?1='plan' and r.id=p.id) or
        (p.status='succeeded' and json_extract(r.run_json,'$.planRunId')=p.id
          and ((?1='apply' and r.type='apply') or (?1='destroy' and r.type='destroy_apply'))))
    on conflict(run_id) do update set disputed=case
    when attempt_id<>excluded.attempt_id or started_at<>excluded.started_at
       or duration_ms<>excluded.duration_ms or plan_id<>excluded.plan_id or action<>excluded.action
       or profile_id<>excluded.profile_id or executor_id<>excluded.executor_id
       or workspace_id<>excluded.workspace_id or capsule_id<>excluded.capsule_id
       or inputs_digest<>excluded.inputs_digest then 1 else disputed end
    returning disputed`).bind(window.action, window.attemptId, window.startedAt, window.durationMs,
      planId, lease.runId, lease.leaseToken, workspaceId ?? null).first<{disputed:number}>();
  return result?.disputed === 0;
}

type Execution = Readonly<{
  authorized: boolean; funding: string; workspaceId: string; capsuleId: string;
  runnerProfileId: string; planRunId: string; applyRunId?: string;
}>;
type Row = { run_id:string; action: Window["action"]; attempt_id:string; started_at:number; duration_ms:number };

// A private caller first verifies the historical payer and execution with
// Core. One primary read then checks both observations against the same Plan.
export async function readRunnerRequests(db: D1Database, execution: Execution) {
  const {workspaceId, capsuleId, runnerProfileId, planRunId, applyRunId} = execution;
  if (execution.authorized !== true || execution.funding !== "official" ||
      ![workspaceId,capsuleId,runnerProfileId,planRunId,applyRunId].every(id) ||
      planRunId === applyRunId) return null;
  const result = await storedOwnerDatabase(db).prepare(`select o.run_id,o.action,o.attempt_id,o.started_at,o.duration_ms,
      r.status, case when r.status='failed' then json_extract(r.run_json,'$.stateVersionId') end as state_id,
      case when r.status='failed' and json_type(r.run_json,'$.auditEvents')='array'
        then json_extract(r.run_json,'$.auditEvents') end as events
    from runner_request_observations o join runs p on p.id=o.plan_id join runs r on r.id=o.run_id
    where o.run_id in (?1,?2) and o.plan_id=?1 and o.workspace_id=?3 and o.capsule_id=?4 and o.profile_id=?5
      and o.disputed=0 and r.space_id=?3 and r.installation_id=?4
      and (r.status='succeeded' or (r.id=?2 and r.status='failed')) and r.lease_token is null
      and json_extract(r.run_json,'$.workspaceId')=r.space_id and json_extract(r.run_json,'$.capsuleId')=r.installation_id
      and json_extract(r.run_json,'$.id')=r.id and json_extract(r.run_json,'$.status')=r.status
      and json_extract(r.run_json,'$.runnerProfileId')=o.profile_id
      and json_extract(p.run_json,'$.appliedApplyRunId')=?2
      and json_type(p.run_json,'$.runnerAssignment.selfManaged')='false'
      and json_extract(p.run_json,'$.runnerAssignment.executorId')=o.executor_id
      and json_extract(p.run_json,'$.runnerAssignment.runnerProfileId')=o.profile_id
      and json_extract(p.run_json,'$.executionInputsDigest')=o.inputs_digest
      and ((o.run_id=?1 and o.action='plan' and r.type in ('plan','destroy_plan')) or
        (o.run_id=?2 and json_extract(r.run_json,'$.planRunId')=?1 and
         ((o.action='apply' and r.type='apply' and p.type='plan') or (o.action='destroy' and r.type='destroy_apply' and p.type='destroy_plan'))))`)
    .bind(planRunId,applyRunId,workspaceId,capsuleId,runnerProfileId)
    .all<Row & {status:string;state_id:unknown;events:string|null}>();
  const rows = result.results ?? [];
  const plan = rows.find(r => r.run_id === planRunId);
  const apply = rows.find(r => r.run_id === applyRunId);
  if (rows.length !== 2 || !plan || !apply || plan.attempt_id === apply.attempt_id ||
      !rows.every(r => id(r.attempt_id) && validTime(r.started_at,r.duration_ms)) ||
      plan.started_at + plan.duration_ms > apply.started_at || apply.started_at + apply.duration_ms > Date.now() + 1) return null;
  if (apply.status === "failed" &&
      !committedProjectionFailure(apply.state_id, apply.events ? JSON.parse(apply.events) : null)) return null;
  return [plan,apply].map(r => ({
    runId:r.run_id, action:r.action, startedAt:r.started_at, durationMs:r.duration_ms,
  }));
}

// The platform boot check owns catalog integrity. Before admitting work,
// verify the required table is reachable and an Apply has a usable Plan.
export async function runnerObservationReady(db: D1Database, execution: Execution, phase: "admit" | "apply") {
  if (execution.authorized !== true || execution.funding !== "official") return false;
  const row = await storedOwnerDatabase(db).prepare(`select p.status, o.plan_id, o.started_at, o.duration_ms, o.disputed,
    o.attempt_id, o.action, o.run_id, o.inputs_digest, o.executor_id, o.profile_id, o.workspace_id, o.capsule_id,
    json_extract(p.run_json,'$.executionInputsDigest') as current_inputs,
    json_extract(p.run_json,'$.runnerAssignment.executorId') as current_executor
    from runs p left join runner_request_observations o on p.id=o.run_id
    where p.id=? and p.space_id=? and p.installation_id=? and p.type in ('plan','destroy_plan')
      and json_extract(p.run_json,'$.id')=p.id and json_extract(p.run_json,'$.status')=p.status
      and json_extract(p.run_json,'$.workspaceId')=p.space_id and json_extract(p.run_json,'$.capsuleId')=p.installation_id
      and (p.status<>'succeeded' or p.lease_token is null)
      and json_type(p.run_json,'$.runnerAssignment.selfManaged')='false'
      and json_extract(p.run_json,'$.runnerProfileId')=?
      and json_extract(p.run_json,'$.runnerAssignment.runnerProfileId')=?`)
    .bind(execution.planRunId,execution.workspaceId,execution.capsuleId,execution.runnerProfileId,execution.runnerProfileId)
    .first<Row & { status:string;plan_id:string;disputed:number;inputs_digest:string;current_inputs:string;executor_id:string;
      current_executor:string;profile_id:string;workspace_id:string;capsule_id:string }>();
  if (!row || !row.current_inputs || !row.current_executor) return false;
  if (!row.run_id) return phase==="admit" && (row.status==="queued" || row.status==="running");
  return (phase==="admit" || row.status==="succeeded") && row.plan_id===execution.planRunId && row.disputed===0 && row.action==="plan" &&
    id(row.attempt_id) && row.inputs_digest===row.current_inputs && row.executor_id===row.current_executor &&
    row.profile_id===execution.runnerProfileId && row.workspace_id===execution.workspaceId &&
    row.capsule_id===execution.capsuleId && validTime(row.started_at,row.duration_ms) &&
    row.started_at + row.duration_ms <= Date.now() + 1;
}

// A missing measurement alone is never a cancellation. The owner wins the
// queued -> cancelled CAS before it removes inputs and notifies observers.
// Keep this terminal proof separate from the payer's release authorization.
export async function readCancelledRunnerPlan(db:D1Database, input:{
  workspaceId:string; planRunId:string; phase:"cancelled";
}) {
  if (!input || Object.keys(input).sort().join() !== "phase,planRunId,workspaceId" ||
    input.phase !== "cancelled" || !id(input.workspaceId) || !id(input.planRunId)) return null;
  const {workspaceId,planRunId} = input;
  const row = await storedOwnerDatabase(db).prepare(`select p.installation_id as capsule,
      json_extract(p.run_json,'$.runnerProfileId') as profile,
      json_extract(p.run_json,'$.finishedAt') as finished
    from runs p where p.id=?1 and p.space_id=?2 and p.type='plan'
      and p.status='cancelled' and p.lease_token is null
      and json_extract(p.run_json,'$.id')=p.id
      and json_extract(p.run_json,'$.status')=p.status
      and json_extract(p.run_json,'$.workspaceId')=p.space_id
      and json_extract(p.run_json,'$.capsuleId')=p.installation_id
      and json_type(p.run_json,'$.startedAt') is null
      and json_type(p.run_json,'$.appliedApplyRunId') is null
      and json_type(p.run_json,'$.runnerAssignment.selfManaged')='false'
      and length(json_extract(p.run_json,'$.executionInputsDigest'))>0
      and length(json_extract(p.run_json,'$.runnerAssignment.executorId'))>0
      and json_extract(p.run_json,'$.runnerAssignment.runnerProfileId')=json_extract(p.run_json,'$.runnerProfileId')
      and json_type(p.run_json,'$.auditEvents')='array'
      and json_extract(p.run_json,'$.auditEvents[#-1].type')='plan.cancelled'
      and json_extract(p.run_json,'$.auditEvents[#-1].at')=json_extract(p.run_json,'$.finishedAt')
      and not exists(select 1 from json_each(p.run_json,'$.auditEvents') e
        where json_extract(e.value,'$.type')='plan.started')
      and not exists(select 1 from runner_request_observations o where o.run_id=p.id or o.plan_id=p.id)
    `).bind(planRunId,workspaceId).first<{capsule:string;profile:string;finished:number}>();
  if (!row || !id(row.capsule) || !id(row.profile) || !Number.isSafeInteger(row.finished) ||
      row.finished <= 0 || row.finished > Date.now()) return null;
  return {workspaceId,planRunId,capsuleId:row.capsule,runnerProfileId:row.profile,
    state:"cancelled-before-start" as const,cancelledAt:row.finished};
}

// A failed Plan did run. Prove one complete attempt, with no Apply or
// measurement, in a single primary snapshot. These are lifecycle timestamps,
// not a metered duration or a decision about the reservation.
export async function readFailedRunnerPlan(db:D1Database, input:{
  workspaceId:string; planRunId:string; phase:"failed-plan";
}) {
  if (!input || Object.keys(input).sort().join() !== "phase,planRunId,workspaceId" ||
      input.phase !== "failed-plan" || !id(input.workspaceId) || !id(input.planRunId)) return null;
  const {workspaceId,planRunId} = input;
  const row = await storedOwnerDatabase(db).prepare(`select p.installation_id as capsule,
      json_extract(p.run_json,'$.runnerProfileId') as profile,
      json_extract(p.run_json,'$.startedAt') as started,
      json_extract(p.run_json,'$.finishedAt') as finished
    from runs p where p.id=?1 and p.space_id=?2 and p.type='plan'
      and p.status='failed' and p.lease_token is null
      and json_extract(p.run_json,'$.id')=p.id
      and json_extract(p.run_json,'$.status')=p.status
      and json_extract(p.run_json,'$.workspaceId')=p.space_id
      and json_extract(p.run_json,'$.capsuleId')=p.installation_id
      and json_extract(p.run_json,'$.operation') in ('create','update')
      and json_type(p.run_json,'$.runnerAssignment.selfManaged')='false'
      and json_type(p.run_json,'$.executionInputsDigest')='text'
      and length(trim(json_extract(p.run_json,'$.executionInputsDigest')))>0
      and json_type(p.run_json,'$.runnerAssignment.executorId')='text'
      and length(trim(json_extract(p.run_json,'$.runnerAssignment.executorId')))>0
      and json_extract(p.run_json,'$.runnerAssignment.runnerProfileId')=json_extract(p.run_json,'$.runnerProfileId')
      and json_type(p.run_json,'$.planRunId') is null
      and json_type(p.run_json,'$.appliedApplyRunId') is null
      and json_type(p.run_json,'$.pendingAutoApplyRunId') is null
      and json_type(p.run_json,'$.applyRunId') is null
      and json_type(p.run_json,'$.stateVersionId') is null
      and json_type(p.run_json,'$.approval') is null
      and json_type(p.run_json,'$.planArtifact') is null
      and json_type(p.run_json,'$.planDigest') is null
      and json_array_length(p.run_json,'$.diagnostics')=1
      and json_extract(p.run_json,'$.diagnostics[0].severity')='error'
      and json_extract(p.run_json,'$.diagnostics[0].code')='opentofu_plan_failed'
      and json_type(p.run_json,'$.startedAt')='integer'
      and json_type(p.run_json,'$.finishedAt')='integer'
      and json_extract(p.run_json,'$.updatedAt')=json_extract(p.run_json,'$.finishedAt')
      and json_array_length(p.run_json,'$.auditEvents')=4
      and json_extract(p.run_json,'$.auditEvents[0].type')='plan.requested'
      and json_extract(p.run_json,'$.auditEvents[0].data.runnerProfileId')=json_extract(p.run_json,'$.runnerProfileId')
      and json_extract(p.run_json,'$.auditEvents[1].type')='plan.policy_evaluated'
      and json_extract(p.run_json,'$.auditEvents[1].data.status')='passed'
      and json_extract(p.run_json,'$.auditEvents[2].type')='plan.started'
      and json_extract(p.run_json,'$.auditEvents[2].at')=json_extract(p.run_json,'$.startedAt')
      and json_extract(p.run_json,'$.auditEvents[2].id')=p.id||':plan.started:'||json_extract(p.run_json,'$.startedAt')
      and json_extract(p.run_json,'$.auditEvents[3].type')='plan.failed'
      and json_extract(p.run_json,'$.auditEvents[3].at')=json_extract(p.run_json,'$.finishedAt')
      and json_extract(p.run_json,'$.auditEvents[3].id')=p.id||':plan.failed:'||json_extract(p.run_json,'$.finishedAt')
      and not exists(select 1 from runs a where a.type in ('apply','destroy_apply')
        and json_extract(a.run_json,'$.planRunId')=p.id)
      and not exists(select 1 from runner_request_observations o where o.run_id=p.id or o.plan_id=p.id)
    `).bind(planRunId,workspaceId).first<{capsule:string;profile:string;started:number;finished:number}>();
  if (!row || !id(row.capsule) || !id(row.profile) ||
      !validTime(row.started,row.finished-row.started) || row.finished > Date.now()) return null;
  return {workspaceId,planRunId,capsuleId:row.capsule,runnerProfileId:row.profile,
    state:"failed-before-apply" as const,startedAt:row.started,finishedAt:row.finished};
}
