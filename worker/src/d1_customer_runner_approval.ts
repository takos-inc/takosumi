import type { ConnectionRunnerInvocation } from "../../core/domains/deploy-control/connection_runner.ts";
import type { RunExecutionControl } from "../../core/domains/deploy-control/runner_contract.ts";
import type { LaunchApproval } from "../../core/domains/deploy-control/connection_launch.ts";
import { OpenTofuControllerError } from "../../core/domains/deploy-control/errors.ts";
import type { StoredGitInstallPlan } from "../../core/domains/install-plans/store.ts";
import type { GitRevisionPlan } from "../../contract/install-plans.ts";
import type { PlanRun } from "@takosumi/internal/deploy-control-api";
import { runnerPreferenceScope } from "../../core/domains/install-plans/store.ts";
import { deterministicPlanRunId, deterministicInstallSourceId } from "../../core/domains/install-plans/source-reservation.ts";
import { revisionSourceEvidence, revisionCompatibilityEvidence } from "../../core/domains/install-plans/revision-evidence.ts";
import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import { RUN_HEARTBEAT_STALE_MS } from "../../core/domains/deploy-control/run_lifecycle.ts";
import { currentAppExecutionApproval, currentConfigurationCompatibilityApproval, currentCustomerRunnerRun, type CustomerRunnerApprovedTask, type CustomerRunnerRunAuthority } from "./customer_runner_owner.ts";
import { currentD1CustomerRunnerEnrollment, type D1CustomerRunnerHostOption } from "./d1_customer_runner_registrations.ts";
import {
  createD1CustomerRunnerSchemaScope, hasRunnerScopeColumn,
  type CustomerRunnerSchemaHead, type D1CustomerRunnerSchemaScope,
} from "./d1_customer_runner_schema_scope.ts";
import { installPreparationMatches } from "./d1_install_preparation_fence.ts";
import type { D1Database } from "./bindings.ts";
import type { StoredSource } from "../../core/domains/sources/stored_source.ts";
import type { SourceSnapshot } from "takosumi-contract/sources";
import { reviewedInstallAttemptId, reviewedInstallSourceMatches } from "./reviewed_install_identity.ts";

type RunRow = { id: string; type: string; space_id: string; source_id: string | null;
  installation_id: string | null; status: string; lease_token: string | null;
  heartbeat_at: number | null; run_json: string };
type PlanRow = { id: string; workspace_id: string; actor_subject: string; phase: string;
  record_json: string; management_epoch: number };
type ApprovalRow = { invocation_digest: string; run_id: string; lease_digest: string;
  profile_id: string; registration_id: string; consent_digest: string; invocation_json: string;
  approval_id: string; expires_at: number };
const digest = /^sha256:[a-f0-9]{64}$/u;
function deny(): never {
  throw new OpenTofuControllerError("failed_precondition", "Customer Runner approval unavailable",
    { reason: "runner_launch_not_admitted" });
}
function parse<T>(raw: string): T | undefined { try { return JSON.parse(raw) as T; } catch { return; } }

/** The first personal namespace remains canonical even while suspended. */
const personalWorkspaceAuthorityFence = `
  and w.workspace_type='personal' and w.owner_user_id=?
  and json_extract(w.record_json,'$.type')='personal'
  and json_extract(w.record_json,'$.ownerUserId')=?
  and json_extract(w.record_json,'$.archivedAt') is null
  and w.id=(select id from workspaces where owner_user_id=?
    and workspace_type='personal' and json_extract(record_json,'$.archivedAt') is null
    order by created_at,id limit 1)
  and exists (select 1 from workspace_members wm where wm.workspace_id=w.id
    and wm.account_id=? and wm.status='active'
    and json_extract(wm.record_json,'$.workspaceId')=wm.workspace_id
    and json_extract(wm.record_json,'$.accountId')=wm.account_id
    and json_extract(wm.record_json,'$.status')='active'
    and exists (select 1 from json_each(wm.record_json,'$.roles') role
      where role.value in ('owner','admin')))`;
const personalWorkspaceAuthorityBindings = (actor: string) =>
  [actor,actor,actor,actor] as const;

async function schema(db: D1Database, scope: D1CustomerRunnerSchemaScope): Promise<CustomerRunnerSchemaHead> {
  return scope.currentHead(db);
}

async function approvedPlan(
  db: D1Database, invocation: ConnectionRunnerInvocation, run: RunRow,
): Promise<{ row: PlanRow; plan: StoredGitInstallPlan } | undefined> {
  const record = parse<Record<string, unknown>>(run.run_json);
  if (!record || record.id !== run.id || record.status !== run.status ||
    record.workspaceId !== run.space_id) return;
  let planId: string | undefined;
  let reviewedCreate: PlanRun | undefined;
  if (invocation.phase === "source_sync" || invocation.phase === "compatibility_check") {
    if (typeof record.coordinatorPlanId === "string") planId = record.coordinatorPlanId;
    else if (invocation.phase === "compatibility_check" && typeof record.createdBy === "string") {
      planId = /^git-revision-plan:(grp_[a-f0-9]{16}):[a-f0-9]{16}$/u.exec(record.createdBy)?.[1];
    }
    if (!planId && typeof record.installPlanId === "string") planId = record.installPlanId;
    if (!planId && run.source_id) {
      const source = await db.prepare("select record_json from sources where id=? and space_id=?")
        .bind(run.source_id, run.space_id).first<{ record_json: string }>();
      planId = source ? parse<{ createdByInstallPlanId?: string }>(source.record_json)?.createdByInstallPlanId : undefined;
    }
  } else {
    const planRun = run.id === invocation.planRunId ? run : await db.prepare(
      "select id,type,space_id,source_id,installation_id,status,lease_token,heartbeat_at,run_json from runs where id=?",
    ).bind(invocation.planRunId).first<RunRow>();
    if (!planRun || planRun.space_id !== run.space_id ||
      planRun.installation_id !== invocation.capsuleId) return;
    const planRecord = parse<PlanRun>(planRun.run_json);
    planId = planRecord?.initialInstall?.attemptId ??
      (planRecord?.origin?.kind === "revision" ? planRecord.origin.coordinatorPlanId : undefined);
    if (!planId && planRecord && (invocation.phase === "plan" || invocation.phase === "apply") &&
      planRun.type === "plan" &&
      planRun.status === (invocation.phase === "plan" ? "running" : "succeeded") &&
      planRecord.status === planRun.status && planRecord.workspaceId === planRun.space_id &&
      planRecord.capsuleId === planRun.installation_id &&
      (invocation.phase !== "plan" || planRun.id === run.id) &&
      (invocation.phase !== "apply" || (run.type === "apply" && run.status === "running"))) {
      planId = reviewedInstallAttemptId(planRecord);
      if (planId) reviewedCreate = planRecord;
    }
  }
  if (!planId) return;
  const row = await db.prepare(`select p.id,p.workspace_id,p.actor_subject,p.phase,p.record_json,w.management_epoch
    from git_install_plans p join workspaces w on w.id=p.workspace_id and w.management_state='active'
    where p.id=?`)
    .bind(planId).first<PlanRow>();
  const plan = row && parse<StoredGitInstallPlan>(row.record_json);
  const runAuthority = record.workspaceManagementAuthority as Record<string, unknown> | undefined;
  if (!row || !plan || row.id !== plan.id || row.workspace_id !== plan.workspaceId ||
    runAuthority?.workspaceId !== run.space_id || runAuthority.managementState !== "active" ||
    runAuthority.managementEpoch !== row.management_epoch ||
    row.actor_subject !== plan.actorSubject || row.phase !== plan.phase ||
    plan.id !== planId || plan.workspaceId !== invocation.workspaceId ||
    plan.workspaceManagementAuthority?.workspaceId !== plan.workspaceId ||
    plan.workspaceManagementAuthority.managementState !== "active" ||
    !Number.isSafeInteger(row.management_epoch) || row.management_epoch < 1 ||
    plan.workspaceManagementAuthority.managementEpoch !== row.management_epoch ||
    plan.actorSubject !== invocation.requestedBy || plan.createdBy !== invocation.requestedBy ||
    plan.createdBy !== invocation.ownerAccountId ||
    plan.options.runnerProfileId !== invocation.profileId ||
    (plan.mode !== "attempt" && plan.operation !== "revision") ||
    ((invocation.phase === "source_sync" || invocation.phase === "compatibility_check") && !plan.expiresAt) ||
    (plan.expiresAt !== undefined && !(Date.parse(plan.expiresAt) > Date.now()))) return;
  if (!await planProvenance(db, invocation, record, plan)) return;
  if (reviewedCreate && !await reviewedCreateProvenance(db, invocation, run, record, plan, reviewedCreate)) return;
  return { row, plan };
}

/** A manual first install has no automatic-continuation marker. Rejoin its
 * deterministic plan only through the committed source, snapshot and consent. */
async function reviewedCreateProvenance(
  db: D1Database, invocation: ConnectionRunnerInvocation, run: RunRow,
  record: Record<string, unknown>, plan: StoredGitInstallPlan, planRun: PlanRun,
): Promise<boolean> {
  const sourceId = deterministicInstallSourceId(plan.id);
  if (plan.operation !== "install" || plan.mode !== "attempt" || !plan.installConfigId ||
    plan.creationAttempted !== true || plan.capsuleId !== invocation.capsuleId ||
    plan.sourceId !== sourceId || !planRun.sourceSnapshotId || plan.sourceSnapshotId !== planRun.sourceSnapshotId ||
    plan.createdBy !== planRun.createdBy || plan.workspaceId !== planRun.workspaceId ||
    plan.runnerComputeProvider !== "customer" || plan.delegateCapsuleId !== undefined ||
    plan.operatorPlanApplyApproval !== undefined || plan.operatorExecutionReview !== undefined ||
    (plan.planRunId !== planRun.id && !(invocation.phase === "plan" && plan.planRunId === undefined)) ||
    plan.phase !== (invocation.phase === "apply" ? "reviewable" : "planning") ||
    plan.customerPlanApplyConsent?.planRunId !== planRun.id ||
    !Number.isSafeInteger(planRun.capsuleExecutionAuthorityEpoch)) return false;
  // Check the live source assignment and execution fence together. An
  // approved lease alone cannot authorize an app after re-adoption.
  const evidence = await db.prepare(`select s.record_json as source_json,t.record_json as snapshot_json
    from capsules c join sources s on c.source_id=s.id and c.space_id=s.space_id
    join source_snapshots t on t.source_id=s.id
    where c.id=? and c.space_id=? and c.install_config_id=? and c.execution_authority_epoch=?
      and c.status='pending' and c.current_state_generation=0 and c.current_state_version_id is null
      and s.id=? and s.status='active' and t.id=?`)
    .bind(invocation.capsuleId, plan.workspaceId, plan.installConfigId, planRun.capsuleExecutionAuthorityEpoch!,
      sourceId, planRun.sourceSnapshotId).first<{ source_json: string; snapshot_json: string }>();
  if (!evidence || !reviewedInstallSourceMatches(planRun, plan,
    parse<StoredSource>(evidence.source_json), parse<SourceSnapshot>(evidence.snapshot_json))) return false;
  if (invocation.phase === "apply") {
    if (planRun.policy?.status !== "passed" || !planRun.planDigest || !planRun.planArtifact?.digest)
      return false;
    const expected = record.expected;
    if (!expected || typeof expected !== "object" || Array.isArray(expected)) return false;
    const e = expected as Record<string, unknown>;
    if (run.installation_id !== planRun.capsuleId || record.planRunId !== planRun.id ||
      record.createdBy !== invocation.requestedBy || record.operation !== "create" ||
      record.runnerProfileId !== invocation.profileId || e.planRunId !== planRun.id ||
      e.capsuleId !== planRun.capsuleId || e.runnerProfileId !== planRun.runnerProfileId ||
      e.sourceDigest !== planRun.sourceDigest || e.variablesDigest !== planRun.variablesDigest ||
      e.policyDecisionDigest !== planRun.policyDecisionDigest || e.planDigest !== planRun.planDigest ||
      e.planArtifactDigest !== planRun.planArtifact?.digest || e.currentStateVersionId !== null ||
      e.capsuleExecutionAuthorityEpoch !== planRun.capsuleExecutionAuthorityEpoch) return false;
  }
  return true;
}

async function planProvenance(
  db: D1Database, invocation: ConnectionRunnerInvocation,
  run: Record<string, unknown>, plan: StoredGitInstallPlan,
): Promise<boolean> {
  if (plan.operation !== "revision") {
    if (plan.operation !== "install" || plan.mode !== "attempt") return false;
    if (invocation.phase === "source_sync" || invocation.phase === "compatibility_check") {
      if ((plan.sourceId ?? deterministicInstallSourceId(plan.id)) !== invocation.sourceId) return false;
      return invocation.phase === "compatibility_check"
        ? plan.sourceSnapshotId === invocation.sourceSnapshotId
        : plan.source.url === invocation.sourceUrl && plan.source.ref === invocation.sourceRef &&
          plan.source.path === invocation.sourcePath;
    }
    return plan.capsuleId === invocation.capsuleId &&
      plan.customerPlanApplyConsent?.planRunId === invocation.planRunId;
  }
  if (!plan.revision || !plan.capsuleId || !plan.sourceId ||
    plan.capsuleId !== invocation.capsuleId || plan.sourceId !== invocation.sourceId &&
      (invocation.phase === "source_sync" || invocation.phase === "compatibility_check")) return false;
  const revision = plan as GitRevisionPlan;
  if (invocation.phase === "source_sync") {
    if (run.coordinatorPlanId !== plan.id ||
      run.sourceId !== plan.sourceId || run.url !== plan.source.url ||
      run.ref !== plan.revision.targetRef || run.path !== plan.source.path) return false;
    return (await revisionSourceEvidence(revision)).runId === invocation.runId;
  }
  if (invocation.phase === "compatibility_check") {
    if (typeof invocation.sourceSnapshotId !== "string" ||
      run.sourceSnapshotId !== invocation.sourceSnapshotId ||
      run.sourceId !== plan.sourceId) return false;
    const snapshot = await db.prepare("select record_json from source_snapshots where id=? and source_id=?")
      .bind(invocation.sourceSnapshotId, plan.sourceId)
      .first<{ record_json: string }>();
    const value = snapshot && parse<{ id?: string; archiveDigest?: string }>(snapshot.record_json);
    if (!value || value.id !== invocation.sourceSnapshotId || !value.archiveDigest) return false;
    const expected = await revisionCompatibilityEvidence(revision,
      { id: value.id, archiveDigest: value.archiveDigest });
    return expected.runId === invocation.runId && expected.createdBy === run.createdBy;
  }
  if (invocation.phase === "destroy" || invocation.planRunId !== deterministicPlanRunId(plan.id)) return false;
  const planRun = invocation.runId === invocation.planRunId ? run :
    parse<Record<string, unknown>>((await db.prepare("select run_json from runs where id=?")
      .bind(invocation.planRunId).first<{ run_json: string }>())?.run_json ?? "");
  const origin = planRun?.origin as Record<string, unknown> | undefined;
  return planRun?.id === invocation.planRunId && origin?.kind === "revision" &&
    origin.coordinatorPlanId === plan.id && origin.ref === plan.revision.targetRef;
}

async function currentConsent(
  db: D1Database, invocation: ConnectionRunnerInvocation, plan: StoredGitInstallPlan,
  enrollment: NonNullable<Awaited<ReturnType<typeof currentD1CustomerRunnerEnrollment>>>,
  head: CustomerRunnerSchemaHead,
) {
  const preparation = invocation.phase === "source_sync" || invocation.phase === "compatibility_check";
  const consent = preparation || plan.operation === "revision"
    ? plan.customerPreparationConsent : plan.customerPlanApplyConsent;
  if (!consent || consent.actorAccountId !== invocation.requestedBy ||
    (hasRunnerScopeColumn(head) && consent.scope !== (enrollment.workspaceId === undefined ? "account" : "workspace")) ||
    consent.workspaceId !== invocation.workspaceId ||
    consent.runnerProfileId !== invocation.profileId ||
    consent.registrationId !== enrollment.id ||
    consent.registrationRevision !== enrollment.revision ||
    consent.connectionId !== invocation.connectionId ||
    consent.connectionRevision !== invocation.connectionRevision ||
    consent.phase !== (plan.operation === "revision" ? "revision" :
      preparation ? "source_preparation" : "plan_apply")) return;
  const accountPreferenceInPersonalWorkspace = consent.scope === "workspace" &&
    consent.preferenceScope === "account";
  if (consent.preferenceScope !== undefined && !accountPreferenceInPersonalWorkspace) return;
  if (accountPreferenceInPersonalWorkspace) {
    // The account preference may fund only the actor's canonical personal
    // Workspace on an ordinary first install. A delegated or revision Plan
    // cannot borrow it, even when it names the same registered destination.
    if (!hasRunnerScopeColumn(head) || plan.operation !== "install" || plan.mode !== "attempt" ||
      plan.delegateCapsuleId !== undefined || plan.revision !== undefined ||
      !Number.isSafeInteger(consent.runnerPreferenceRevision) ||
      consent.runnerPreferenceRevision! < 1) return;
    const personal = await db.prepare(`select w.id from workspaces w
      where w.id=? and w.management_state='active' ${personalWorkspaceAuthorityFence}`)
      .bind(invocation.workspaceId,...personalWorkspaceAuthorityBindings(invocation.requestedBy))
      .first<{ id: string }>();
    if (personal?.id !== invocation.workspaceId) return;
  }
  if (plan.operation !== "revision" && !preparation) {
    if (!plan.customerPlanApplyConsent ||
      plan.customerPlanApplyConsent.capsuleId !== invocation.capsuleId ||
      plan.customerPlanApplyConsent.planRunId !== invocation.planRunId ||
      plan.customerPlanApplyConsent.confirmedGeneration >= plan.generation) return;
  }
  if (plan.operation === "revision" && invocation.phase === "destroy") return;
  const preference = await db.prepare(`select revision,runner_profile_id from install_runner_preferences
    where actor_subject=? and scope_key=?`)
    .bind(invocation.requestedBy,
      runnerPreferenceScope(consent.preferenceScope === "account" || consent.scope === "account"
        ? undefined : invocation.workspaceId))
    .first<{ revision: number; runner_profile_id: string | null }>();
  if (consent.runnerPreferenceRevision !== undefined &&
    (!preference || preference.revision !== consent.runnerPreferenceRevision ||
      preference.runner_profile_id !== invocation.profileId)) return;
  return consent;
}

/** Trusted host.authorize hook; registration consent alone never authorizes a Run. */
export async function writeD1CustomerRunnerApproval(
  options: CustomerRunnerRunAuthority, host: D1CustomerRunnerHostOption,
  invocation: ConnectionRunnerInvocation, control: RunExecutionControl,
): Promise<LaunchApproval> {
  const db = options.db;
  const scope = createD1CustomerRunnerSchemaScope(db);
  const head = await schema(db, scope);
  if (head === 83 && host.registrationScope === "account") deny();
  const leaseToken = control.runLease?.leaseToken;
  const now = options.now?.() ?? Date.now();
  if (!leaseToken || control.runLease?.runId !== invocation.runId ||
    invocation.profileId !== host.profileId ||
    invocation.connectionId !== host.target.connectionId ||
    invocation.ownerAccountId !== host.target.ownerAccountId ||
    invocation.workspaceId !== host.target.workspaceId ||
    invocation.executorId !== host.target.executorId ||
    invocation.imageDigest !== host.target.imageDigest ||
    invocation.computeProvider !== undefined || control.signal?.aborted) deny();
  const enrollment = await currentD1CustomerRunnerEnrollment(db, host, scope);
  if (!enrollment) deny();
  const run = await db.prepare(`select id,type,space_id,source_id,installation_id,status,
    lease_token,heartbeat_at,run_json from runs where id=?`)
    .bind(invocation.runId).first<RunRow>();
  if (!run || run.status !== "running" || run.lease_token !== leaseToken ||
    !Number.isSafeInteger(run.heartbeat_at) || run.heartbeat_at! + RUN_HEARTBEAT_STALE_MS <= now) deny();
  const configuration = await currentConfigurationCompatibilityApproval(db, invocation);
  const app = configuration.kind === "absent" ? await currentAppExecutionApproval(db, invocation) : configuration;
  if (app.kind === "invalid") deny();
  const found = app.kind === "absent" ? await approvedPlan(db, invocation, run) : undefined;
  if (app.kind === "absent" && !found) deny();
  if (app.kind === "current" &&
    (app.approval.registrationId !== enrollment.id ||
      app.approval.registrationRevision !== enrollment.revision)) deny();
  const consent = app.kind === "current" ? app.approval :
    found && await currentConsent(db, invocation, found.plan, enrollment, head);
  if (!consent) deny();
  // The Runner host ends the task at this time, so it has to cover the whole
  // job, not only its start. Every relayed request rechecks the live lease.
  const expiresAt = Math.min(run.heartbeat_at! + RUN_HEARTBEAT_STALE_MS,
    control.deadlineAt ?? Number.MAX_SAFE_INTEGER,
    found?.plan.expiresAt === undefined ? Number.MAX_SAFE_INTEGER : Date.parse(found.plan.expiresAt));
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) deny();
  const approval: LaunchApproval = { executionApproved: true, spendingApproved: true,
    approvalId: `cra_${crypto.randomUUID().replaceAll("-", "")}`, expiresAt };
  const approved: CustomerRunnerApprovedTask = { invocation, leaseToken, approval };
  if (!await currentCustomerRunnerRun(options, approved)) deny();
  const invocationDigest = await stableJsonDigest(invocation);
  const leaseDigest = await stableJsonDigest(leaseToken);
  const consentDigest = await stableJsonDigest(consent);
  const connection = await db.prepare("select connection_json from connections where id=? and owner_account_id=? and status='verified'")
    .bind(invocation.connectionId, invocation.ownerAccountId).first<{ connection_json: string }>();
  if (!connection || !digest.test(invocationDigest) || !digest.test(leaseDigest) ||
    !digest.test(consentDigest)) deny();
  const enrollmentScopeFence = hasRunnerScopeColumn(head)
    ? `e.scope_kind='${host.registrationScope === "account" ? "account" : "workspace"}'`
    : "1=1";
  const storedConsent = found && (invocation.phase === "source_sync" ||
    invocation.phase === "compatibility_check" || found.plan.operation === "revision"
    ? found.plan.customerPreparationConsent : found.plan.customerPlanApplyConsent);
  const accountPreferenceInPersonalWorkspace = found?.plan.operation === "install" &&
    storedConsent?.scope === "workspace" && storedConsent.preferenceScope === "account";
  const personalAccountPreferenceFence = accountPreferenceInPersonalWorkspace ? `
      ${personalWorkspaceAuthorityFence}
      and exists (select 1 from install_runner_preferences pref
        where pref.actor_subject=? and pref.scope_key='account'
          and pref.revision=? and pref.runner_profile_id=?)` : "";
  const personalAccountPreferenceBindings = accountPreferenceInPersonalWorkspace
    ? [...personalWorkspaceAuthorityBindings(invocation.requestedBy),invocation.requestedBy,
      storedConsent?.runnerPreferenceRevision,
      invocation.profileId] : [];
  if (app.kind === "current" && invocation.phase === "compatibility_check") {
    await db.prepare(`insert into customer_runner_task_approvals
      (invocation_digest,run_id,lease_digest,profile_id,registration_id,consent_digest,
        invocation_json,approval_id,expires_at,created_at)
      select ?,?,?,?,?,?,?,?,?,? from runs r
      join capsules c on c.id=? and c.space_id=r.space_id and c.record_json=?
      join workspaces w on w.id=r.space_id and w.management_state='active' and w.management_epoch=?
        and json_extract(w.record_json,'$.archivedAt') is null
      join customer_runner_registrations e on e.id=? and e.status='active'
      join connections k on k.id=e.connection_id and k.status='verified'
      where r.id=? and r.type='compatibility_check' and r.status='running'
        and r.lease_token=? and r.run_json=? and r.space_id=? and r.heartbeat_at+? > ?
        and (r.installation_id is null or r.installation_id=c.id)
        and c.owner_account_id=? and c.management_state='active' and c.status<>'destroyed'
        and c.ownership_epoch=? and c.management_epoch=?
        and c.current_state_generation=? and c.current_state_version_id is ?
        and c.execution_authority_epoch=json_extract(r.run_json,'$.capsuleExecutionAuthorityEpoch')
        and exists (select 1 from install_configs i where i.id=
          json_extract(r.run_json,'$.appExecutionApproval.configuration.targetInstallConfigId')
          and i.space_id=r.space_id)
        and e.profile_id=? and e.revision=? and e.owner_account_id=?
        and e.workspace_id=r.space_id and e.connection_revision=?
        and e.executor_id=? and e.image_digest=?
        and k.owner_account_id=e.owner_account_id and k.connection_json=?
        and (k.space_id is null or k.space_id=r.space_id)
        and exists (select 1 from workspace_members wm where wm.workspace_id=w.id
          and wm.account_id=? and wm.status='active'
          and exists (select 1 from json_each(wm.record_json,'$.roles') role
            where role.value in ('owner','admin','member')))
        and not exists (select 1 from customer_runner_task_approvals used
          where used.consent_digest=? and
            (case when json_extract(used.invocation_json,'$.phase')='compatibility_check'
              then 'plan_' || substr(json_extract(used.invocation_json,'$.runId'),5)
              else json_extract(used.invocation_json,'$.planRunId') end) is not ?)
        and exists (select 1 from _takosumi_control_schema_maintenance
          where singleton=1 and active=0 and migration_bypass=0)
        and (select max(version) from schema_migrations)=${head}
        and ${enrollmentScopeFence}
      on conflict do nothing`)
      .bind(invocationDigest,invocation.runId,leaseDigest,invocation.profileId,
        enrollment.id,consentDigest,JSON.stringify(invocation),approval.approvalId,expiresAt,now,
        invocation.capsuleId,app.capsuleJson,app.workspaceEpoch,enrollment.id,
        invocation.runId,leaseToken,app.runJson,invocation.workspaceId,RUN_HEARTBEAT_STALE_MS,now,
        invocation.ownerAccountId,app.approval.ownershipEpoch,app.approval.appManagementEpoch,
        app.approval.baseStateGeneration,app.approval.currentStateVersionId,
        invocation.profileId,enrollment.revision,invocation.ownerAccountId,
        invocation.connectionRevision,invocation.executorId,invocation.imageDigest,
        connection.connection_json,invocation.requestedBy,consentDigest,app.scopePlanId).run();
  } else if (app.kind === "current") {
    await db.prepare(`insert into customer_runner_task_approvals
      (invocation_digest,run_id,lease_digest,profile_id,registration_id,consent_digest,
        invocation_json,approval_id,expires_at,created_at)
      select ?,?,?,?,?,?,?,?,?,? from runs r
      join runs p on p.id=? and p.run_json=? and p.space_id=r.space_id
        and p.installation_id=r.installation_id
      join capsules c on c.id=r.installation_id and c.space_id=r.space_id and c.record_json=?
      join workspaces w on w.id=r.space_id and w.management_state='active' and w.management_epoch=?
        and json_extract(w.record_json,'$.archivedAt') is null
      join customer_runner_registrations e on e.id=? and e.status='active'
      join connections k on k.id=e.connection_id and k.status='verified'
      where r.id=? and r.status='running' and r.lease_token=? and r.run_json=?
        and r.space_id=? and r.installation_id=? and r.heartbeat_at+? > ?
        and c.owner_account_id=? and c.management_state='active' and c.status<>'destroyed'
        and c.status=json_extract(c.record_json,'$.status')
        and (json_extract(p.run_json,'$.runnerAssignment.appExecutionApproval.action')<>'configuration'
          or (c.install_config_id=json_extract(p.run_json,'$.runnerAssignment.appExecutionApproval.configuration.targetInstallConfigId')
            and exists (select 1 from runs prior where prior.id=
              json_extract(p.run_json,'$.runnerAssignment.appExecutionApproval.configuration.compatibilityRunId')
              and prior.status='succeeded' and json_extract(prior.run_json,'$.appExecutionApproval.reviewId')=
                json_extract(p.run_json,'$.runnerAssignment.appExecutionApproval.reviewId'))))
        and c.ownership_epoch=? and c.management_epoch=?
        and c.current_state_generation=? and c.current_state_version_id is ?
        and (? is null or exists (select 1 from state_versions sv where sv.id=?
          and sv.space_id=r.space_id and sv.installation_id=c.id
          and sv.environment=c.environment and sv.generation=?))
        and e.profile_id=? and e.revision=? and e.owner_account_id=?
        and e.workspace_id=r.space_id and e.connection_revision=?
        and e.executor_id=? and e.image_digest=?
        and k.owner_account_id=e.owner_account_id and k.connection_json=?
        and (k.space_id is null or k.space_id=r.space_id)
        and exists (select 1 from workspace_members wm where wm.workspace_id=w.id
          and wm.account_id=? and wm.status='active'
          and exists (select 1 from json_each(wm.record_json,'$.roles') role
            where role.value in ('owner','admin','member')))
        and not exists (select 1 from customer_runner_task_approvals used
          where used.consent_digest=? and
            (case when json_extract(used.invocation_json,'$.phase')='compatibility_check'
              then 'plan_' || substr(json_extract(used.invocation_json,'$.runId'),5)
              else json_extract(used.invocation_json,'$.planRunId') end) is not ?)
        and exists (select 1 from _takosumi_control_schema_maintenance
          where singleton=1 and active=0 and migration_bypass=0)
        and (select max(version) from schema_migrations)=${head}
        and ${enrollmentScopeFence}
      on conflict do nothing`)
      .bind(invocationDigest,invocation.runId,leaseDigest,invocation.profileId,
        enrollment.id,consentDigest,JSON.stringify(invocation),approval.approvalId,expiresAt,now,
        invocation.planRunId,app.planJson,app.capsuleJson,app.workspaceEpoch,
        enrollment.id,invocation.runId,leaseToken,run.run_json,invocation.workspaceId,
        invocation.capsuleId,RUN_HEARTBEAT_STALE_MS,now,invocation.ownerAccountId,
        app.approval.ownershipEpoch,app.approval.appManagementEpoch,
        app.approval.baseStateGeneration,app.approval.currentStateVersionId,
        app.approval.currentStateVersionId,app.approval.currentStateVersionId,
        app.approval.baseStateGeneration,
        invocation.profileId,enrollment.revision,invocation.ownerAccountId,
        invocation.connectionRevision,invocation.executorId,invocation.imageDigest,
        connection.connection_json,invocation.requestedBy,consentDigest,app.scopePlanId).run();
  } else {
  if (!found) deny();
  // A progress poll can advance the plan while these Runs start. An update's
  // Apply can start before the poll that settles its plan. No poll can claim a
  // settled plan, so any other Apply compares it exactly.
  const unsettled = invocation.phase === "apply" && found.plan.operation === "revision" &&
    found.row.phase === "planning";
  const planFence = invocation.phase === "source_sync" ||
    invocation.phase === "compatibility_check" || invocation.phase === "plan" ||
    (invocation.phase === "apply" && unsettled)
    ? installPreparationMatches("?", invocation.phase, found.plan.operation) : "g.record_json=?";
  await db.prepare(`insert into customer_runner_task_approvals
    (invocation_digest,run_id,lease_digest,profile_id,registration_id,consent_digest,
      invocation_json,approval_id,expires_at,created_at)
    select ?,?,?,?,?,?,?,?,?,? from runs r
    join git_install_plans g on g.id=? and ${planFence} and g.phase in (?${unsettled ? ",'reviewable'" : ""})
      and g.actor_subject=? and g.workspace_id=r.space_id
    join customer_runner_registrations e on e.id=? and e.status='active'
    join connections k on k.id=e.connection_id and k.status='verified'
    join workspaces w on w.id=r.space_id and w.management_state='active' and w.management_epoch=?
    where r.id=? and r.status='running' and r.lease_token=? and r.run_json=?
      and r.space_id=? and r.heartbeat_at+? > ?
      and e.profile_id=? and e.revision=? and e.owner_account_id=?
      and e.workspace_id=r.space_id and e.connection_revision=?
      and e.executor_id=? and e.image_digest=?
      and k.owner_account_id=e.owner_account_id and k.connection_json=?
      and (k.space_id is null or k.space_id=r.space_id)
      and exists (select 1 from _takosumi_control_schema_maintenance
        where singleton=1 and active=0 and migration_bypass=0)
      and (select max(version) from schema_migrations)=${head}
      and ${enrollmentScopeFence}
      ${personalAccountPreferenceFence}
    on conflict do nothing`)
    .bind(invocationDigest,invocation.runId,leaseDigest,invocation.profileId,
      enrollment.id,consentDigest,JSON.stringify(invocation),approval.approvalId,expiresAt,now,
      found.row.id,found.row.record_json,found.row.phase,invocation.requestedBy,
      enrollment.id,found.row.management_epoch,
      invocation.runId,leaseToken,run.run_json,invocation.workspaceId,RUN_HEARTBEAT_STALE_MS,now,
      invocation.profileId,enrollment.revision,invocation.ownerAccountId,
      invocation.connectionRevision,invocation.executorId,invocation.imageDigest,
      connection.connection_json,...personalAccountPreferenceBindings).run();
  }
  const row = await db.prepare(`select invocation_digest,run_id,lease_digest,profile_id,
    registration_id,consent_digest,invocation_json,approval_id,expires_at
    from customer_runner_task_approvals where run_id=?`).bind(invocation.runId).first<ApprovalRow>();
  if (await schema(db, scope) !== head || !row || row.invocation_digest !== invocationDigest || row.lease_digest !== leaseDigest ||
    row.profile_id !== invocation.profileId || row.registration_id !== enrollment.id ||
    row.consent_digest !== consentDigest || row.invocation_json !== JSON.stringify(invocation) ||
    row.expires_at <= now || !await currentD1CustomerRunnerEnrollment(db, host, scope)) deny();
  const issued: LaunchApproval = { executionApproved: true, spendingApproved: true,
    approvalId: row.approval_id, expiresAt: row.expires_at };
  if (!await currentCustomerRunnerRun(options, { invocation, leaseToken, approval: issued })) deny();
  return issued;
}

/** Private owner reader; a revoked registration/consent/lease never reopens a task. */
export function readD1CustomerRunnerApprovedTask(
  options: CustomerRunnerRunAuthority, host: D1CustomerRunnerHostOption,
): (invocationDigest: string) => Promise<CustomerRunnerApprovedTask | undefined> {
  return async (invocationDigest) => {
    try {
      const db = options.db;
      const scope = createD1CustomerRunnerSchemaScope(db);
      const head = await schema(db, scope);
      if (head === 83 && host.registrationScope === "account") return;
      if (!digest.test(invocationDigest)) return;
      const row = await db.prepare(`select invocation_digest,run_id,lease_digest,profile_id,
        registration_id,consent_digest,invocation_json,approval_id,expires_at
        from customer_runner_task_approvals where invocation_digest=?`)
        .bind(invocationDigest).first<ApprovalRow>();
      const now = options.now?.() ?? Date.now();
      if (!row || row.expires_at <= now || row.profile_id !== host.profileId) return;
      const invocation = parse<ConnectionRunnerInvocation>(row.invocation_json);
      if (!invocation || await stableJsonDigest(invocation) !== invocationDigest ||
        invocation.runId !== row.run_id || invocation.profileId !== row.profile_id) return;
      const run = await db.prepare(`select id,type,space_id,source_id,installation_id,status,
        lease_token,heartbeat_at,run_json from runs where id=?`).bind(row.run_id).first<RunRow>();
      if (!run?.lease_token || await stableJsonDigest(run.lease_token) !== row.lease_digest) return;
      const enrollment = await currentD1CustomerRunnerEnrollment(db, host, scope);
      if (!enrollment || enrollment.id !== row.registration_id) return;
      if (await schema(db, scope) !== head) return;
      const configuration = await currentConfigurationCompatibilityApproval(db, invocation);
      const app = configuration.kind === "absent" ? await currentAppExecutionApproval(db, invocation) : configuration;
      if (app.kind === "invalid") return;
      const found = app.kind === "absent" ? await approvedPlan(db, invocation, run) : undefined;
      const consent = app.kind === "current"
        ? app.approval.registrationId === enrollment.id &&
          app.approval.registrationRevision === enrollment.revision ? app.approval : undefined
        : found && await currentConsent(db, invocation, found.plan, enrollment, head);
      if (!consent || await stableJsonDigest(consent) !== row.consent_digest) return;
      const approval: LaunchApproval = { executionApproved: true, spendingApproved: true,
        approvalId: row.approval_id, expiresAt: row.expires_at };
      const approved = { invocation, leaseToken: run.lease_token, approval };
      return await currentCustomerRunnerRun(options, approved) && await schema(db, scope) === head ? approved : undefined;
    } catch { return; }
  };
}
