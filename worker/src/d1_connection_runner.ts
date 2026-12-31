import { bindConnectionReader } from "./connection_recovery.ts";
import type { D1CustomerRunnerSchemaScope } from "./d1_customer_runner_schema_scope.ts";
import { installPreparationMatches } from "./d1_install_preparation_fence.ts";
import type { RunnerProfile } from "@takosumi/internal/deploy-control-api";
import { D1AppOwnershipStore } from "../../core/domains/app-ownership/store.ts";
import {
  createConnectionRunner, proposeCustomerRunner, pinDormantCustomerExecutor,
  type ConnectionRunnerHost, type ConnectionRunnerInvocation, type ConnectionRunnerTarget,
} from "../../core/domains/deploy-control/connection_runner.ts";
import {
  prepareConnectionLaunch, refuseConnectionLaunch as refused, type LaunchApproval,
} from "../../core/domains/deploy-control/connection_launch.ts";
import { OpenTofuControllerError, OpenTofuRunnerExecutionError } from "../../core/domains/deploy-control/errors.ts";
import { RUNNER_MUTATION_NOT_DISPATCHED_CODE } from "./runner_protocol.ts";
import type { OpenTofuRunner, OpenTofuRunnerExecutorRegistry, RunExecutionControl } from "../../core/domains/deploy-control/runner_contract.ts";
import { RUN_HEARTBEAT_STALE_MS } from "../../core/domains/deploy-control/run_lifecycle.ts";
import { DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID } from "../../core/domains/deploy-control/runner_profiles.ts";
import { storedOwnerDatabase } from "./stored-object-owner-resolver.ts";
import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import { deterministicInitialCapsuleId, deterministicInstallSourceId } from "../../core/domains/install-plans/source-reservation.ts";
import type { D1Database, RunnerHostComposition } from "./bindings.ts";

function enrollmentFence(optionId: string | undefined, first: number, identity: {
  profile: number; owner: number; workspace: number; connection: number; executor: number;
}): string {
  if (optionId === undefined) return "1=1";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(optionId)) refused();
  return `exists (select 1 from customer_runner_registrations e
    where e.status='active' and e.host_option_id=?${first}
      and e.connection_revision=?${first + 1} and e.image_digest=?${first + 2}
      and e.profile_id=?${identity.profile} and e.owner_account_id=?${identity.owner}
      and e.workspace_id=?${identity.workspace} and e.connection_id=?${identity.connection}
      and e.executor_id=?${identity.executor}
      and (not exists (select 1 from customer_runner_task_approvals a
        where a.approval_id=?${first + 3})
        or exists (select 1 from customer_runner_task_approvals a
          join workspaces aw on aw.id=r.space_id and aw.management_state='active'
          where a.approval_id=?${first + 3} and a.run_id=r.id
            and json_extract(r.run_json,'$.workspaceManagementAuthority.workspaceId')=aw.id
            and json_extract(r.run_json,'$.workspaceManagementAuthority.managementState')='active'
            and json_extract(r.run_json,'$.workspaceManagementAuthority.managementEpoch')=aw.management_epoch
            and a.invocation_digest=?2 and a.registration_id=e.id
            and a.expires_at>cast(strftime('%s','now') as integer)*1000)))`;
}
import { createCloudflareD1OpenTofuControlStore, verifyD1OpenTofuLedgerSchemaPredeployed } from "./d1_opentofu_store.ts";

/** A refusal before the one-time launch claim cannot have changed the app.
 * Every task needs that claim, and only the live lease can still take it. So
 * a current lease without a claim proves that nothing was sent. Anything else,
 * including a redelivered Run, keeps its original, undecided failure. */
export async function unlaunchedMutationRefusal(
  db: D1Database, input: Pick<ConnectionRunnerInvocation, "runId" | "phase">,
  control: RunExecutionControl, error: unknown,
): Promise<unknown> {
  const leaseToken = control.runLease?.leaseToken;
  if ((input.phase !== "apply" && input.phase !== "destroy") || !leaseToken ||
    !(error instanceof OpenTofuControllerError) ||
    (error.details as { reason?: string } | undefined)?.reason !== "runner_launch_not_admitted") return error;
  const unlaunched = await storedOwnerDatabase(db).prepare(`select r.id from runs r
    where r.id=? and r.status='running' and r.lease_token=?
      and not exists (select 1 from connection_runner_launches l where l.run_id=r.id)`)
    .bind(input.runId, leaseToken).first<{ id: string }>().catch(() => null);
  return unlaunched?.id === input.runId
    ? new OpenTofuRunnerExecutionError(error.message,
      { reason: RUNNER_MUTATION_NOT_DISPATCHED_CODE, originalError: error })
    : error;
}

// Recheck the connection snapshot, ownership and lease in the INSERT itself.
// Neither a new lease nor a new approval can reopen a previously claimed Run.
export async function claimD1ConnectionLaunch(
  db: D1Database, input: ConnectionRunnerInvocation, control: RunExecutionControl, approval: LaunchApproval,
  enrollmentOptionId?: string,
) {
  const { lease, approvalDigest, invocationDigest, deadline } = await prepareConnectionLaunch(input, control, approval);
  const row = await db.prepare("select connection_json from connections where id=? and owner_account_id=? and status='verified'")
    .bind(input.connectionId, input.ownerAccountId).first<{ connection_json: string }>();
  if (!row) refused();
  const connection = { ...JSON.parse(row.connection_json), ownerAccountId: input.ownerAccountId };
  if (await stableJsonDigest(connection) !== input.connectionRevision) refused();
  control.signal?.throwIfAborted();
  if (input.phase === "source_sync") {
    return claimD1ConnectionSourceLaunch(db, input, control,
      { lease, approvalDigest, invocationDigest, deadline }, row.connection_json, enrollmentOptionId, approval.approvalId);
  }
  if (input.phase === "compatibility_check") {
    return claimD1ConnectionCompatibilityLaunch(db, input, control,
      { lease, approvalDigest, invocationDigest, deadline }, row.connection_json, enrollmentOptionId, approval.approvalId);
  }
  const { currentAppExecutionApproval } = await import("./customer_runner_owner.ts");
  const app = await currentAppExecutionApproval(db, input);
  if (app.kind === "invalid" || (app.kind === "current" && !enrollmentOptionId)) refused();
  const appConsentDigest = app.kind === "current" ? await stableJsonDigest(app.approval) : undefined;
  const appFence = app.kind === "current" ? `p.run_json=?22 and r.run_json=?23
      and c.record_json=?24 and c.status=json_extract(c.record_json,'$.status')
      and (json_extract(p.run_json,'$.runnerAssignment.appExecutionApproval.action')<>'configuration'
        or (c.install_config_id=json_extract(p.run_json,'$.runnerAssignment.appExecutionApproval.configuration.targetInstallConfigId')
          and exists (select 1 from runs prior where prior.id=json_extract(p.run_json,'$.runnerAssignment.appExecutionApproval.configuration.compatibilityRunId')
            and prior.status='succeeded' and json_extract(prior.run_json,'$.appExecutionApproval.reviewId')=
              json_extract(p.run_json,'$.runnerAssignment.appExecutionApproval.reviewId'))))
      and c.current_state_generation=?26 and c.current_state_version_id is ?27
      and c.ownership_epoch=?28 and c.management_epoch=?29
      and c.execution_authority_epoch=json_extract(p.run_json,'$.capsuleExecutionAuthorityEpoch')
      and exists (select 1 from customer_runner_registrations app_registration
        where app_registration.id=json_extract(p.run_json,'$.runnerAssignment.appExecutionApproval.registrationId')
        and app_registration.revision=json_extract(p.run_json,'$.runnerAssignment.appExecutionApproval.registrationRevision')
        and app_registration.status='active')
      and exists (select 1 from workspaces w where w.id=r.space_id
        and w.management_state='active' and w.management_epoch=?25
        and json_extract(w.record_json,'$.archivedAt') is null
        and exists (select 1 from workspace_members wm where wm.workspace_id=w.id
          and wm.account_id=?11 and wm.status='active'
          and exists (select 1 from json_each(wm.record_json,'$.roles') role
            where role.value in ('owner','admin','member'))))
      and (?27 is null or exists (select 1 from state_versions sv where sv.id=?27
        and sv.space_id=r.space_id and sv.installation_id=c.id
        and sv.environment=c.environment and sv.generation=?26))
      and exists (select 1 from customer_runner_task_approvals a where a.run_id=r.id
        and a.invocation_digest=?2 and a.consent_digest=?30 and a.approval_id=?21)
      and not exists (select 1 from customer_runner_task_approvals used
        where used.consent_digest=?30 and
          (case when json_extract(used.invocation_json,'$.phase')='compatibility_check'
            then 'plan_' || substr(json_extract(used.invocation_json,'$.runId'),5)
            else json_extract(used.invocation_json,'$.planRunId') end) is not ?31)`
    : "json_type(p.run_json,'$.runnerAssignment.appExecutionApproval') is null";
  const eligible = `from runs r join runs p on p.id=?3 and p.space_id=r.space_id and p.installation_id=r.installation_id
      join capsules c on c.id=r.installation_id and c.space_id=r.space_id
      join connections k on k.id=?4 and k.owner_account_id=c.owner_account_id
    where k.connection_json=?5 and k.status='verified' and (k.space_id is null or k.space_id=r.space_id)
      and c.owner_account_id=?6 and c.management_state='active' and c.status<>'destroyed'
      and c.ownership_epoch=json_extract(p.run_json,'$.ownershipEpoch')
      and c.management_epoch=json_extract(p.run_json,'$.appManagementEpoch')
      and r.id=?7 and r.status='running' and r.lease_token=?8 and r.space_id=?9 and r.installation_id=?10
      and json_extract(r.run_json,'$.id')=r.id and json_extract(r.run_json,'$.status')=r.status
      and json_extract(r.run_json,'$.workspaceId')=r.space_id and json_extract(r.run_json,'$.capsuleId')=r.installation_id
      and json_extract(r.run_json,'$.createdBy')=?11 and json_extract(r.run_json,'$.runnerProfileId')=?12
      and json_extract(p.run_json,'$.id')=p.id and json_extract(p.run_json,'$.status')=p.status
      and json_extract(p.run_json,'$.workspaceId')=p.space_id and json_extract(p.run_json,'$.capsuleId')=p.installation_id
      and json_extract(p.run_json,'$.runnerProfileId')=?12
      and json_extract(p.run_json,'$.runnerAssignment.runnerProfileId')=?12
      and json_extract(p.run_json,'$.runnerAssignment.executorId')=?13
      and json_type(p.run_json,'$.runnerAssignment.connectionBacked')='true'
      and json_type(p.run_json,'$.runnerAssignment.selfManaged')=?14
      and ${appFence}
      and ${enrollmentFence(enrollmentOptionId, 18,
        { profile: 12, owner: 6, workspace: 9, connection: 4, executor: 13 })}
      and ((?15='plan' and r.id=p.id and p.type in ('plan','destroy_plan','drift_check'))
        or (p.status='succeeded' and json_extract(r.run_json,'$.planRunId')=p.id
          and json_extract(r.run_json,'$.operation')=json_extract(p.run_json,'$.operation')
          and ((?15='apply' and r.type='apply' and p.type='plan' and json_extract(p.run_json,'$.operation') in ('create','update'))
            or (?15='destroy' and r.type='destroy_apply' and p.type='destroy_plan' and json_extract(p.run_json,'$.operation')='destroy'))))
      and exists (select 1 from _takosumi_control_schema_maintenance
        where singleton=1 and active=0 and migration_bypass=0)
      and typeof(r.heartbeat_at)='integer'
      and cast(strftime('%s','now') as integer)*1000+cast(substr(strftime('%f','now'),4,3) as integer)
        < min(?16,r.heartbeat_at+?17)
    `;
  const leaseToken = lease.leaseToken;
  const params = [approvalDigest, invocationDigest, input.planRunId, input.connectionId, row.connection_json,
      input.ownerAccountId, input.runId, leaseToken, input.workspaceId, input.capsuleId, input.requestedBy,
      input.profileId, input.executorId, input.computeProvider === "operator" ? "false" : "true",
      input.phase, Math.floor(deadline), RUN_HEARTBEAT_STALE_MS,
      ...(enrollmentOptionId === undefined ? [] : [enrollmentOptionId, input.connectionRevision, input.imageDigest, approval.approvalId]),
      ...(app.kind === "current" ? [app.planJson, app.runJson, app.capsuleJson,
        app.workspaceEpoch, app.approval.baseStateGeneration, app.approval.currentStateVersionId,
        app.approval.ownershipEpoch, app.approval.appManagementEpoch,
        appConsentDigest, input.planRunId] : [])] as const;
  const claimed = await db.prepare(`insert into connection_runner_launches(run_id, approval_digest, invocation_digest)
    select r.id, ?1, ?2 ${eligible} on conflict do nothing returning run_id`)
    .bind(...params).first<{run_id:string}>();
  if (claimed?.run_id !== input.runId || Date.now() >= deadline) refused();
  control.signal?.throwIfAborted();

  // A cold start can outlive the lease. Check the original claim and all
  // live predicates together, without reserving a second launch.
  return async () => {
    control.signal?.throwIfAborted();
    if (Date.now() >= deadline || control.runLease?.leaseToken !== leaseToken) refused();
    const live = await storedOwnerDatabase(db).prepare(`select r.id as run_id ${eligible}
      and exists (select 1 from connection_runner_launches l where l.run_id=r.id
        and l.approval_digest=?1 and l.invocation_digest=?2)`)
      .bind(...params).first<{run_id:string}>();
    if (live?.run_id !== input.runId || Date.now() >= deadline) refused();
    control.signal?.throwIfAborted();
  };
}

/** One compatibility Run buys at most one isolated customer OCI read. */
async function claimD1ConnectionCompatibilityLaunch(
  db: D1Database,
  input: ConnectionRunnerInvocation,
  control: RunExecutionControl,
  prepared: Awaited<ReturnType<typeof prepareConnectionLaunch>>,
  connectionJson: string,
  enrollmentOptionId?: string,
  approvalId?: string,
): Promise<() => Promise<void>> {
  if (input.computeProvider === "operator" || !input.sourceId || !input.sourceSnapshotId ||
    !input.sourceArchiveRef || !input.sourceArchiveDigest || !input.capsuleId ||
    !input.modulePath ||
    input.planRunId !== input.runId || input.requestedBy !== input.ownerAccountId ||
    (input.allowedProviders !== undefined &&
      (!Array.isArray(input.allowedProviders) ||
        input.allowedProviders.some(item => typeof item !== "string" || !item))) ||
    (input.ownershipEpoch === undefined) !== (input.appManagementEpoch === undefined)) refused();
  const snapshotRow = await db.prepare(`select record_json from source_snapshots where id=? and source_id=?`)
    .bind(input.sourceSnapshotId, input.sourceId).first<{ record_json: string }>();
  const sourceRow = await db.prepare(`select record_json from sources where id=? and space_id=? and status='active'`)
    .bind(input.sourceId, input.workspaceId).first<{ record_json: string }>();
  if (!snapshotRow || !sourceRow) refused();
  let snapshot: { id?: string; sourceId?: string; workspaceId?: string; archiveRef?: string; archiveDigest?: string };
  let source: { id?: string; workspaceId?: string; ownerCapsuleId?: string; createdByInstallPlanId?: string; status?: string };
  try {
    snapshot = JSON.parse(snapshotRow.record_json) as typeof snapshot;
    source = JSON.parse(sourceRow.record_json) as typeof source;
  } catch { refused(); }
  if (snapshot.id !== input.sourceSnapshotId || snapshot.sourceId !== input.sourceId ||
    snapshot.workspaceId !== input.workspaceId || snapshot.archiveRef !== input.sourceArchiveRef ||
    snapshot.archiveDigest !== input.sourceArchiveDigest || source.id !== input.sourceId ||
    source.workspaceId !== input.workspaceId || source.ownerCapsuleId !== input.capsuleId ||
    source.status !== "active") refused();
  const { currentConfigurationCompatibilityApproval } = await import("./customer_runner_owner.ts");
  const configuration = await currentConfigurationCompatibilityApproval(db, input);
  if (configuration.kind === "invalid" || (configuration.kind === "current" && !enrollmentOptionId)) refused();
  const appOwned = input.ownershipEpoch !== undefined;
  let planJson: string | null = null;
  if (appOwned) {
    if (!Number.isSafeInteger(input.ownershipEpoch) || input.ownershipEpoch! < 0 ||
      !Number.isSafeInteger(input.appManagementEpoch) || input.appManagementEpoch! < 0) refused();
  } else {
    const planId = input.installPlanId;
    if (!planId || source.createdByInstallPlanId !== planId ||
      source.id !== deterministicInstallSourceId(planId) ||
      source.ownerCapsuleId !== deterministicInitialCapsuleId(planId)) refused();
    const planRow = await db.prepare(`select record_json from git_install_plans
      where id=? and workspace_id=? and actor_subject=?
        and phase in ('compiling_install','analyzing_compatibility')`)
      .bind(planId, input.workspaceId, input.ownerAccountId).first<{ record_json: string }>();
    if (!planRow) refused();
    planJson = planRow.record_json;
    let plan: { id?: string; workspaceId?: string; actorSubject?: string; createdBy?: string;
      operation?: string; mode?: string; phase?: string; sourceId?: string;
      sourceSnapshotId?: string; compatibilityCheckRunId?: string;
      options?: { runnerProfileId?: string }; expiresAt?: string; creationAttempted?: boolean };
    try { plan = JSON.parse(planJson) as typeof plan; } catch { refused(); }
    if (plan.id !== planId || plan.workspaceId !== input.workspaceId ||
      plan.actorSubject !== input.ownerAccountId || plan.createdBy !== input.ownerAccountId ||
      plan.operation !== "install" || plan.mode !== "attempt" ||
      !["compiling_install", "analyzing_compatibility"].includes(plan.phase ?? "") ||
      plan.creationAttempted || plan.sourceId !== input.sourceId ||
      plan.sourceSnapshotId !== input.sourceSnapshotId ||
      (plan.phase === "compiling_install" && plan.compatibilityCheckRunId !== undefined) ||
      (plan.phase === "analyzing_compatibility" && plan.compatibilityCheckRunId !== input.runId) ||
      plan.options?.runnerProfileId !== input.profileId ||
      !plan.expiresAt || Date.parse(plan.expiresAt) <= Date.now()) refused();
  }
  const { lease, approvalDigest, invocationDigest, deadline } = prepared;
  const leaseToken = lease.leaseToken;
  const configurationDigest = configuration.kind === "current" ? await stableJsonDigest(configuration.approval) : undefined;
  const configurationFence = configuration.kind === "current" ? `
      and r.run_json=?31 and (r.installation_id is null or r.installation_id=?17)
      and json_extract(r.run_json,'$.appExecutionApproval.action')='configuration'
      and exists (select 1 from customer_runner_registrations app_registration
        where app_registration.id=json_extract(r.run_json,'$.appExecutionApproval.registrationId')
        and app_registration.revision=json_extract(r.run_json,'$.appExecutionApproval.registrationRevision')
        and app_registration.status='active')
      and exists (select 1 from install_configs i where i.id=
        json_extract(r.run_json,'$.appExecutionApproval.configuration.targetInstallConfigId')
        and i.space_id=r.space_id)
      and exists (select 1 from capsules c where c.id=?17 and c.space_id=r.space_id
        and c.source_id=s.id and c.record_json=?32 and c.owner_account_id=?8
        and c.management_state='active' and c.status not in ('destroyed','uninstalled')
        and c.current_state_generation=?34 and c.current_state_version_id is ?35
        and c.execution_authority_epoch=json_extract(r.run_json,'$.capsuleExecutionAuthorityEpoch'))
      and (?35 is null or exists (select 1 from state_versions sv where sv.id=?35
        and sv.space_id=r.space_id and sv.installation_id=?17
        and sv.generation=?34 and sv.environment=(select c2.environment from capsules c2 where c2.id=?17)))
      and w.management_epoch=?33
      and json_extract(w.record_json,'$.archivedAt') is null
      and exists (select 1 from workspace_members wm where wm.workspace_id=w.id
        and wm.account_id=?8 and wm.status='active'
        and exists (select 1 from json_each(wm.record_json,'$.roles') role
          where role.value in ('owner','admin','member')))
      and exists (select 1 from customer_runner_task_approvals a where a.run_id=r.id
        and a.invocation_digest=?2 and a.consent_digest=?36 and a.approval_id=?30)
      and not exists (select 1 from customer_runner_task_approvals used
        where used.consent_digest=?36 and
          (case when json_extract(used.invocation_json,'$.phase')='compatibility_check'
            then 'plan_' || substr(json_extract(used.invocation_json,'$.runId'),5)
            else json_extract(used.invocation_json,'$.planRunId') end) is not ?37)` : "";
  const eligible = `from runs r
    join sources s on s.id=r.source_id and s.space_id=r.space_id
    join source_snapshots ss on ss.id=json_extract(r.run_json,'$.sourceSnapshotId') and ss.source_id=s.id
    join workspaces w on w.id=r.space_id and w.management_state='active'
    join connections k on k.id=?6 and k.owner_account_id=?8
    where r.id=?3 and r.source_id=?4 and r.space_id=?5 and r.type='compatibility_check'
      and r.status='running' and r.lease_token=?9
      and (r.installation_id is null or r.installation_id=?17)
      and s.status='active' and s.record_json=?15 and ss.record_json=?16
      and k.connection_json=?7 and k.status='verified' and (k.space_id is null or k.space_id=r.space_id)
      and json_extract(r.run_json,'$.id')=r.id and json_extract(r.run_json,'$.type')=r.type
      and json_extract(r.run_json,'$.status')=r.status and json_extract(r.run_json,'$.workspaceId')=r.space_id
      and json_extract(r.run_json,'$.sourceId')=s.id and json_extract(r.run_json,'$.sourceSnapshotId')=ss.id
      and json_extract(r.run_json,'$.runnerProfileId')=?10
      and json_extract(r.run_json,'$.actorAccountId')=?8
      and json_extract(r.run_json,'$.ownerCapsuleId')=?17
      and json_extract(r.run_json,'$.sourceArchiveRef')=?18
      and json_extract(ss.record_json,'$.archiveRef')=?18
      and json_extract(ss.record_json,'$.archiveDigest')=?19
      and json_extract(r.run_json,'$.modulePath') is ?20
      and json_type(r.run_json,'$.requireProviderMirror')=?21
      and json_extract(r.run_json,'$.allowedProviders') is ?22
      and ${enrollmentFence(enrollmentOptionId, appOwned ? 27 : 25,
        { profile: 10, owner: 8, workspace: 5, connection: 6, executor: 11 })}
      and exists (select 1 from _takosumi_control_schema_maintenance
        where singleton=1 and active=0 and migration_bypass=0)
      and typeof(r.heartbeat_at)='integer'
      and cast(strftime('%s','now') as integer)*1000+cast(substr(strftime('%f','now'),4,3) as integer)
        < min(?13,r.heartbeat_at+?14)
      and ${appOwned
        ? `exists (select 1 from capsules c where c.id=?17 and c.space_id=r.space_id
            and c.source_id=s.id and c.owner_account_id=?8 and c.management_state='active'
            and c.status<>'destroyed' and c.ownership_epoch=?25 and c.management_epoch=?26)
          and ${configuration.kind === "current"
            ? `(r.installation_id is null or r.installation_id=?17) and json_extract(r.run_json,'$.ownerCapsuleId')=?17`
            : `r.installation_id=?17 and json_extract(r.run_json,'$.capsuleId')=?17`}
          and json_extract(r.run_json,'$.ownershipEpoch')=?25
          and json_extract(r.run_json,'$.appManagementEpoch')=?26`
        : `json_type(r.run_json,'$.ownershipEpoch') is null
          and json_type(r.run_json,'$.appManagementEpoch') is null
          and json_extract(r.run_json,'$.installPlanId')=?23
          and not exists (select 1 from capsules c where c.id=?17)
          and substr(r.id,1,4)='ccr_'
          and json_extract(r.run_json,'$.createdBy')=
            ('git-install-plan:' || ?23 || ':' || substr(r.id,5))
          and exists (select 1 from git_install_plans g where g.id=?23
            and g.workspace_id=r.space_id and g.actor_subject=?8
            and g.phase in ('compiling_install','analyzing_compatibility')
            and ${installPreparationMatches("?24", "compatibility_check")}
            and json_extract(g.record_json,'$.mode')='attempt'
            and json_extract(g.record_json,'$.operation')='install'
            and json_extract(g.record_json,'$.createdBy')=?8
            and json_extract(g.record_json,'$.options.runnerProfileId')=?10
            and json_extract(g.record_json,'$.sourceId')=s.id
            and json_extract(g.record_json,'$.sourceSnapshotId')=ss.id
            and ((g.phase='compiling_install' and json_extract(g.record_json,'$.compatibilityCheckRunId') is null)
              or (g.phase='analyzing_compatibility' and json_extract(g.record_json,'$.compatibilityCheckRunId')=r.id))
            and json_extract(g.record_json,'$.creationAttempted') is null
            and json_extract(g.record_json,'$.expiresAt')>strftime('%Y-%m-%dT%H:%M:%fZ','now'))`}
      ${configurationFence}`;
  const params = [approvalDigest, invocationDigest, input.runId, input.sourceId,
    input.workspaceId, input.connectionId, connectionJson, input.ownerAccountId,
    leaseToken, input.profileId, input.executorId, "true", Math.floor(deadline),
    RUN_HEARTBEAT_STALE_MS, sourceRow.record_json, snapshotRow.record_json,
    input.capsuleId, input.sourceArchiveRef, input.sourceArchiveDigest,
    input.modulePath ?? null, input.requireProviderMirror ? "true" : "false",
    input.allowedProviders === undefined ? null : JSON.stringify(input.allowedProviders),
    input.installPlanId ?? null, planJson,
    ...(appOwned ? [input.ownershipEpoch, input.appManagementEpoch] : []),
    ...(enrollmentOptionId === undefined ? [] : [enrollmentOptionId, input.connectionRevision, input.imageDigest, approvalId]),
    ...(configuration.kind === "current" ? [configuration.runJson, configuration.capsuleJson,
      configuration.workspaceEpoch, configuration.approval.baseStateGeneration,
      configuration.approval.currentStateVersionId, configurationDigest,
      configuration.scopePlanId] : [])];
  const claimed = await db.prepare(`insert into connection_runner_launches(run_id, approval_digest, invocation_digest)
    select r.id, ?1, ?2 ${eligible} on conflict do nothing returning run_id`)
    .bind(...params).first<{ run_id: string }>();
  if (claimed?.run_id !== input.runId || Date.now() >= deadline) refused();
  control.signal?.throwIfAborted();
  return async () => {
    control.signal?.throwIfAborted();
    if (Date.now() >= deadline || control.runLease?.leaseToken !== leaseToken) refused();
    const live = await storedOwnerDatabase(db).prepare(`select r.id as run_id ${eligible}
      and exists (select 1 from connection_runner_launches l where l.run_id=r.id
        and l.approval_digest=?1 and l.invocation_digest=?2)`)
      .bind(...params).first<{ run_id: string }>();
    if (live?.run_id !== input.runId || Date.now() >= deadline) refused();
    control.signal?.throwIfAborted();
  };
}

/** Source-scope claim: no PlanRun or Capsule is invented before install. */
async function claimD1ConnectionSourceLaunch(
  db: D1Database,
  input: ConnectionRunnerInvocation,
  control: RunExecutionControl,
  prepared: Awaited<ReturnType<typeof prepareConnectionLaunch>>,
  connectionJson: string,
  enrollmentOptionId?: string,
  approvalId?: string,
): Promise<() => Promise<void>> {
  if (input.computeProvider === "operator" || !input.sourceId ||
    !input.sourceUrl || !input.sourceRef || !input.sourcePath || !input.sourceArchiveRef ||
    input.planRunId !== input.runId || input.requestedBy !== input.ownerAccountId ||
    !input.capsuleId ||
    (input.ownershipEpoch === undefined) !== (input.appManagementEpoch === undefined)) refused();
  const sourceRow = await db.prepare(`select record_json, status from sources
    where id=? and space_id=? and status in ('active','error')`)
    .bind(input.sourceId, input.workspaceId)
    .first<{ record_json: string; status: string }>();
  if (!sourceRow) refused();
  let source: {
    id?: string; workspaceId?: string; ownerCapsuleId?: string;
    createdByInstallPlanId?: string; url?: string; defaultRef?: string; defaultPath?: string;
  };
  try { source = JSON.parse(sourceRow.record_json) as typeof source; } catch { refused(); }
  if (source.id !== input.sourceId || source.workspaceId !== input.workspaceId ||
    source.ownerCapsuleId !== input.capsuleId || !source.url) refused();

  const appOwned = input.ownershipEpoch !== undefined;
  let planId: string | null = null;
  let planJson: string | null = null;
  if (appOwned) {
    if (!Number.isSafeInteger(input.ownershipEpoch) || input.ownershipEpoch! < 0 ||
      !Number.isSafeInteger(input.appManagementEpoch) || input.appManagementEpoch! < 0) refused();
  } else {
    planId = source.createdByInstallPlanId ?? null;
    if (!planId || source.id !== deterministicInstallSourceId(planId) ||
      source.ownerCapsuleId !== deterministicInitialCapsuleId(planId)) refused();
    const planRow = await db.prepare(`select record_json from git_install_plans
      where id=? and workspace_id=? and actor_subject=? and phase='syncing_source'`)
      .bind(planId, input.workspaceId, input.ownerAccountId).first<{ record_json: string }>();
    if (!planRow) refused();
    planJson = planRow.record_json;
    let plan: {
      id?: string; workspaceId?: string; actorSubject?: string; createdBy?: string;
      operation?: string; mode?: string; phase?: string; sourceId?: string;
      source?: { url?: string; ref?: string; path?: string };
      options?: { runnerProfileId?: string }; expiresAt?: string;
      creationAttempted?: boolean;
    };
    try { plan = JSON.parse(planJson) as typeof plan; } catch { refused(); }
    if (plan.id !== planId || plan.workspaceId !== input.workspaceId ||
      plan.actorSubject !== input.ownerAccountId || plan.createdBy !== input.ownerAccountId ||
      plan.operation !== "install" || plan.mode !== "attempt" ||
      plan.phase !== "syncing_source" || plan.creationAttempted ||
      (plan.sourceId !== undefined && plan.sourceId !== source.id) ||
      plan.source?.url !== source.url || plan.source?.ref !== source.defaultRef ||
      plan.source?.path !== source.defaultPath ||
      plan.options?.runnerProfileId !== input.profileId ||
      !plan.expiresAt || Date.parse(plan.expiresAt) <= Date.now()) refused();
  }
  const { lease, approvalDigest, invocationDigest, deadline } = prepared;
  const leaseToken = lease.leaseToken;
  const eligible = `from runs r
    join sources s on s.id=r.source_id and s.space_id=r.space_id
    join workspaces w on w.id=r.space_id and w.management_state='active'
    join connections k on k.id=?6 and k.owner_account_id=?8
    where r.id=?3 and r.source_id=?4 and r.space_id=?5 and r.installation_id is null
      and r.type='source_sync' and r.status='running' and r.lease_token=?9
      and s.record_json=?15 and s.status in ('active','error')
      and json_extract(s.record_json,'$.status')=s.status
      and json_extract(s.record_json,'$.id')=s.id
      and json_extract(s.record_json,'$.workspaceId')=r.space_id
      and json_extract(s.record_json,'$.ownerCapsuleId')=?16
      and json_extract(s.record_json,'$.url')=json_extract(r.run_json,'$.url')
      and json_extract(r.run_json,'$.url')=?21
      and json_extract(r.run_json,'$.ref')=?22
      and json_extract(r.run_json,'$.path')=?23
      and json_extract(r.run_json,'$.archiveRef')=?24
      and k.connection_json=?7 and k.status='verified'
      and (k.space_id is null or k.space_id=r.space_id)
      and json_extract(r.run_json,'$.id')=r.id
      and json_extract(r.run_json,'$.kind')='source_sync'
      and json_extract(r.run_json,'$.status')=r.status
      and json_extract(r.run_json,'$.workspaceId')=r.space_id
      and json_extract(r.run_json,'$.sourceId')=s.id
      and json_extract(r.run_json,'$.runnerProfileId')=?10
      and json_extract(r.run_json,'$.actorAccountId')=?8
      and ${enrollmentFence(enrollmentOptionId, 25,
        { profile: 10, owner: 8, workspace: 5, connection: 6, executor: 11 })}
      and exists (select 1 from _takosumi_control_schema_maintenance
        where singleton=1 and active=0 and migration_bypass=0)
      and typeof(r.heartbeat_at)='integer'
      and cast(strftime('%s','now') as integer)*1000+cast(substr(strftime('%f','now'),4,3) as integer)
        < min(?13,r.heartbeat_at+?14)
      and ${appOwned
        ? `exists (select 1 from capsules c where c.id=?16 and c.space_id=r.space_id
            and c.source_id=s.id and c.owner_account_id=?8 and c.management_state='active'
            and c.status<>'destroyed' and c.ownership_epoch=?19 and c.management_epoch=?20)
          and json_extract(r.run_json,'$.ownershipEpoch')=?19
          and json_extract(r.run_json,'$.appManagementEpoch')=?20`
        : `json_type(r.run_json,'$.ownershipEpoch') is null
          and json_type(r.run_json,'$.appManagementEpoch') is null
          and not exists (select 1 from capsules c where c.id=?16)
          and exists (select 1 from git_install_plans g where g.id=?17
            and g.workspace_id=r.space_id and g.actor_subject=?8
            and g.phase='syncing_source' and ${installPreparationMatches("?18", "source_sync")}
            and json_extract(g.record_json,'$.mode')='attempt'
            and json_extract(g.record_json,'$.operation')='install'
            and json_extract(g.record_json,'$.createdBy')=?8
            and json_extract(g.record_json,'$.options.runnerProfileId')=?10
            and json_extract(g.record_json,'$.creationAttempted') is null
            and json_extract(g.record_json,'$.expiresAt')>strftime('%Y-%m-%dT%H:%M:%fZ','now')
            and json_extract(g.record_json,'$.source.url')=json_extract(s.record_json,'$.url')
            and json_extract(g.record_json,'$.source.ref')=json_extract(s.record_json,'$.defaultRef')
            and json_extract(g.record_json,'$.source.path')=json_extract(s.record_json,'$.defaultPath'))`}`;
  const params = [approvalDigest, invocationDigest, input.runId, input.sourceId,
    input.workspaceId, input.connectionId, connectionJson, input.ownerAccountId,
    leaseToken, input.profileId, input.executorId,
    "true", Math.floor(deadline),
    RUN_HEARTBEAT_STALE_MS, sourceRow.record_json, input.capsuleId,
    planId, planJson,
    ...(appOwned ? [input.ownershipEpoch, input.appManagementEpoch] : [null, null]),
    input.sourceUrl, input.sourceRef, input.sourcePath, input.sourceArchiveRef,
    ...(enrollmentOptionId === undefined ? [] : [enrollmentOptionId, input.connectionRevision, input.imageDigest, approvalId])];
  const claimed = await db.prepare(`insert into connection_runner_launches(run_id, approval_digest, invocation_digest)
    select r.id, ?1, ?2 ${eligible} on conflict do nothing returning run_id`)
    .bind(...params).first<{ run_id: string }>();
  if (claimed?.run_id !== input.runId || Date.now() >= deadline) refused();
  control.signal?.throwIfAborted();
  return async () => {
    control.signal?.throwIfAborted();
    if (Date.now() >= deadline || control.runLease?.leaseToken !== leaseToken) refused();
    const live = await storedOwnerDatabase(db).prepare(`select r.id as run_id ${eligible}
      and exists (select 1 from connection_runner_launches l where l.run_id=r.id
        and l.approval_digest=?1 and l.invocation_digest=?2)`)
      .bind(...params).first<{ run_id: string }>();
    if (live?.run_id !== input.runId || Date.now() >= deadline) refused();
    control.signal?.throwIfAborted();
  };
}

/** Private, single-launch control. Never copy this object into the guest job. */
export interface D1LaunchControl extends RunExecutionControl {
  readonly approvalExpiresAt: number;
  readonly checkClaim: () => Promise<void>;
}

export type D1RunnerRegistration = {
  readonly target: ConnectionRunnerTarget;
  /** Trusted static catalog pin allows construction before this Connection exists. */
  readonly trustedProfileId?: string;
  readonly profile: Omit<RunnerProfile, "id" | "executorId">;
  readonly host: Omit<ConnectionRunnerHost<LaunchApproval, D1LaunchControl>,
    "getOwnership" | "getConnection" | "imageArtifact"> & {
      /** Only configured customer hosts use the v83 enrollment fence. */
      readonly enrollmentOptionId?: string;
    };
};

async function runnerStore(db: D1Database, scope?: D1CustomerRunnerSchemaScope) {
  if (scope) await scope.currentHead(db);
  else await verifyD1OpenTofuLedgerSchemaPredeployed(db);
  if (!await db.prepare("select version from schema_migrations where version=82").first()) refused();
  return createCloudflareD1OpenTofuControlStore(db, { schemaMode: "predeployed" });
}

/** Operator preparation only. Approval is independent and must pin this exact
 * proposal on both the Worker and task host before the profile is enabled. */
export async function proposeD1CustomerRunner(db: D1Database, target: ConnectionRunnerTarget,
  host: Pick<D1RunnerRegistration["host"], "canRunInWorkspace"> & {
    readonly imagePolicy: NonNullable<D1RunnerRegistration["host"]["imagePolicy"]>;
  },
  scope?: D1CustomerRunnerSchemaScope,
) {
  if (target.executorId === DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(target.executorId)) refused();
  const store = await runnerStore(db, scope);
  return proposeCustomerRunner(target, {
    getConnection: id => store.getConnection(id),
    canRunInWorkspace: (account, workspace) => host.canRunInWorkspace(account, workspace),
    imagePolicy: host.imagePolicy,
  });
}

/** Private composition only. Explicitly enable the resulting profile in both the API and RunOwner. */
export async function d1ConnectionRunnerComposition(
  db: D1Database, registrations: readonly D1RunnerRegistration[],
): Promise<RunnerHostComposition> {
  const store = await runnerStore(db);
  const owners = new D1AppOwnershipStore(db, store);
  const profiles: RunnerProfile[] = [];
  const executors = new Map<string, OpenTofuRunner>();
  const reserved = new Set([DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID]);
  for (const { host, profile, target, trustedProfileId } of registrations) {
    const { executorId } = target;
    // platformExecutionEvidenceReleasePins binds the relay to runnerArtifact
    // and the OCI image to executorArtifact. Never accept the relay as the image.
    const artifact = profile.executionEvidenceAuthority?.executorArtifact;
    if (reserved.has(executorId) ||
        artifact?.immutable !== true || artifact.digest !== target.imageDigest) refused();
    reserved.add(executorId);
    // A custom image belongs to the same destination as its standard
    // image. Keep that destination's display name across both variants.
    const destinationLabel = host.enrollmentOptionId && host.imagePolicy
      ? registrations.find((candidate) => candidate.host.enrollmentOptionId &&
          candidate.target.ownerAccountId === target.ownerAccountId &&
          candidate.target.workspaceId === target.workspaceId &&
          candidate.target.connectionId === target.connectionId &&
          candidate.target.executorId === host.imagePolicy?.standardExecutorId &&
          candidate.target.imageDigest === host.imagePolicy?.standardImageDigest)?.host.destinationLabel
      : undefined;
    const createBinding = () => createConnectionRunner<LaunchApproval>(target, {
      ...(destinationLabel ? { destinationLabel } : {}),
      ...(target.computeProvider === "operator" ? {} : { sourceSyncSupported: true }),
      ...(target.computeProvider === "operator" ? {} : { compatibilityCheckSupported: true }),
      imageArtifact: "executorArtifact",
      getConnection: id => store.getConnection(id),
      getOwnership: id => owners.getOwnership(id),
      ...(host.launchVerifier ? { launchVerifier: host.launchVerifier } : {}),
      ...(host.availabilityVerifier ? { availabilityVerifier: host.availabilityVerifier } : {}),
      ...(host.imagePolicy ? { imagePolicy: host.imagePolicy } : {}),
      canRunInWorkspace: (account, workspace) => host.canRunInWorkspace(account, workspace),
      authorize: async (invocation, control) => {
        try { return await host.authorize(invocation, control); }
        catch (error) { throw await unlaunchedMutationRefusal(db, invocation, control, error); }
      },
      async withIsolatedRunner(invocation, control, dispatch, approval) {
        if (host.availabilityVerifier && await host.availabilityVerifier().catch(() => false) !== true) refused();
        const checkCurrentApproval = async () => {
          if (!host.enrollmentOptionId) return;
          const primary = storedOwnerDatabase(db);
          const native = await primary.prepare("select approval_id from customer_runner_task_approvals where run_id=?")
            .bind(invocation.runId).first<{ approval_id: string }>();
          if (!native) return; // The independently approved owner-CLI path remains separate.
          if (!host.imagePolicy || native.approval_id !== approval.approvalId) refused();
          const { readD1CustomerRunnerApprovedTask } = await import("./d1_customer_runner_approval.ts");
          const reader = readD1CustomerRunnerApprovedTask({ db: primary, target,
            profileId: invocation.profileId, canRunInWorkspace: host.canRunInWorkspace },
          { hostOptionId: host.enrollmentOptionId, destinationLabel: host.imagePolicy.label,
            target, profileId: invocation.profileId, imagePolicy: host.imagePolicy,
            canRunInWorkspace: host.canRunInWorkspace });
          const current = await reader(await stableJsonDigest(invocation));
          if (!current || current.leaseToken !== control.runLease?.leaseToken ||
              current.approval.approvalId !== approval.approvalId ||
              current.approval.expiresAt !== approval.expiresAt) refused();
        };
        const checkClaim = await (async () => {
          await checkCurrentApproval();
          return claimD1ConnectionLaunch(db, invocation, control, approval, host.enrollmentOptionId);
        })().catch(async (error: unknown) => {
          throw await unlaunchedMutationRefusal(db, invocation, control, error);
        });
        await checkCurrentApproval();
        const launchControl = Object.freeze({
          ...control, checkClaim, approvalExpiresAt: approval.expiresAt,
        });
        return host.withIsolatedRunner(invocation, launchControl,
          async (executor, receipt, beforeSend) => {
            // Finish host readiness before Core refreshes access and image trust.
            await checkCurrentApproval();
            if (beforeSend) await beforeSend();
            await checkCurrentApproval();
            return dispatch(executor, receipt, checkClaim);
          }, approval);
      },
    });
    const binding = await createBinding().catch((error: unknown) => {
      if (error instanceof OpenTofuControllerError &&
          (error.details as { reason?: string } | undefined)?.reason === "runner_connection_unavailable") return undefined;
      throw error;
    });
    if (!binding) {
      // The account can add its existing Connection after this Worker isolate
      // started. Keep only the operator-pinned, inert executor in the catalog.
      if (target.computeProvider === "operator" || !trustedProfileId ||
        !host.availabilityVerifier || !host.enrollmentOptionId ||
        !/^oci-[a-f0-9]{64}$/u.test(trustedProfileId) || !host.imagePolicy ||
        (host.launchVerifier && (host.launchVerifier.profileId !== trustedProfileId ||
          host.launchVerifier.imageDigest !== target.imageDigest))) continue;
      let dormant!: OpenTofuRunner;
      let image: OpenTofuRunner["connectionImage"];
      const resolve = async (): Promise<OpenTofuRunner> => {
        const live = await createBinding();
        if (live.profileId !== trustedProfileId) {
          throw new OpenTofuControllerError("failed_precondition", "Runner connection is unavailable.",
            { reason: "runner_connection_unavailable" });
        }
        bindConnectionReader(dormant, target, live.connectionRevision, live.profileId, host.withIsolatedRunner);
        image = live.runner.connectionImage;
        return live.runner;
      };
      dormant = Object.freeze({
        customerOwnerAccountId: target.ownerAccountId,
        computeProvider: "customer" as const,
        get connectionImage() { return image; },
        async connectionTarget(value, workspace) {
          const live = await resolve();
          if (!live.connectionTarget) refused();
          return live.connectionTarget(value, workspace);
        },
        async plan(job, control) { return (await resolve()).plan(job, control); },
        async apply(job, control) { return (await resolve()).apply(job, control); },
        async destroy(job, control) {
          const live = await resolve();
          if (!live.destroy) refused();
          return live.destroy(job, control);
        },
        async sourceSync(job, control) {
          const live = await resolve();
          if (!live.sourceSync) refused();
          return live.sourceSync(job, control);
        },
        async readCapsuleSourceFiles(job, control) {
          const live = await resolve();
          if (!live.readCapsuleSourceFiles) refused();
          return live.readCapsuleSourceFiles(job, control);
        },
      } satisfies OpenTofuRunner);
      if (host.launchVerifier) pinDormantCustomerExecutor(dormant, trustedProfileId, executorId, target.imageDigest);
      profiles.push({ ...profile, id: trustedProfileId, executorId });
      executors.set(executorId, dormant);
      continue;
    }
    if (trustedProfileId && binding.profileId !== trustedProfileId) continue;
    profiles.push({ ...profile, id: binding.profileId, executorId });
    bindConnectionReader(binding.runner, target, binding.connectionRevision, binding.profileId, host.withIsolatedRunner);
    executors.set(executorId, binding.runner);
  }
  return { profiles, executors };
}

// The API and RunOwner use the same enabled list. A rotated connection must
// be enrolled with its new profile ID before any new Run can use it.
export async function resolveD1RunnerExecutors(db: D1Database, options: {
  readonly runnerProfiles?: readonly RunnerProfile[];
  readonly defaultRunnerProfileId?: string;
  readonly runnerExecutors?: OpenTofuRunnerExecutorRegistry;
  readonly connectionRunners?: RunnerHostComposition["connectionRunners"];
}) {
  const executors = new Map(options.runnerExecutors);
  const catalog = new Map<string, D1RunnerRegistration & {profile: RunnerProfile}>();
  for (const { target, host } of options.connectionRunners ?? []) {
    const profile = options.runnerProfiles?.find(item => item.executorId === target.executorId);
    if (!profile) continue;
    if (profile.id === options.defaultRunnerProfileId || executors.has(target.executorId) || catalog.has(target.executorId)) refused();
    catalog.set(target.executorId, { target, host, profile, trustedProfileId: profile.id });
  }
  if (catalog.size) {
    const active = await d1ConnectionRunnerComposition(db, [...catalog.values()]);
    for (const profile of active.profiles) {
      const executor = active.executors?.get(profile.executorId);
      if (executor && catalog.get(profile.executorId)?.profile.id === profile.id) executors.set(profile.executorId, executor);
    }
  }
  return executors;
}
