import type { ConnectionRunnerInvocation, ConnectionRunnerTarget, ConnectionRunnerHost } from "../../core/domains/deploy-control/connection_runner.ts";
import type { LaunchApproval } from "../../core/domains/deploy-control/connection_launch.ts";
import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import { validateCloudflareContainerConnection, validateCloudflarePrivateContainerHostConnection } from "../../providers/cloudflare/container-launch.ts";
import { deterministicInitialCapsuleId, deterministicInstallSourceId } from "../../core/domains/install-plans/source-reservation.ts";
import { RUN_HEARTBEAT_STALE_MS } from "../../core/domains/deploy-control/run_lifecycle.ts";
import { sourceTaskPhase, validRunnerTaskSourceInvocation } from "../../deploy/shared/runner-task-protocol.ts";
import { CUSTOMER_RUNNER_OWNER_ORIGIN, type CustomerRunnerInstance } from "../../deploy/cloudflare/customer-runner-owner.ts";
import { createCloudflareD1OpenTofuControlStore } from "./d1_opentofu_store.ts";
import { proposeD1CustomerRunner } from "./d1_connection_runner.ts";
import type { D1Database } from "./bindings.ts";
import { appExecutionPlanRunId } from "../../core/domains/deploy-control/app_execution_approval.ts";
import type { AppExecutionApproval } from "../../contract/capsules.ts";

const profilePattern = /^oci-[a-f0-9]{64}$/u;
const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const imageNamePattern = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/u;
const noncePattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const instances = new Set<CustomerRunnerInstance>(["lite", "basic", "standard-1", "standard-2", "standard-3", "standard-4"]);
type PhysicalRunRow = {
  id: string; type: string; space_id: string; source_id: string | null;
  installation_id: string | null; status: string; lease_token: string | null;
  heartbeat_at: number | null; run_json: string;
};

/** Read an existing owner decision; this handler never mints approval or a lease. */
export interface CustomerRunnerApprovedTask {
  readonly invocation: ConnectionRunnerInvocation;
  readonly approval: LaunchApproval;
  readonly leaseToken: string;
}
export interface CustomerRunnerOwnerOptions {
  readonly db: D1Database;
  readonly target: ConnectionRunnerTarget;
  readonly profileId: string;
  readonly accountId: string;
  readonly imageName: string;
  readonly instance: CustomerRunnerInstance;
  readonly launchAuthority?: "private-container-host-v1";
  readonly imagePolicy: NonNullable<ConnectionRunnerHost["imagePolicy"]>;
  readonly canRunInWorkspace: (accountId: string, workspaceId: string) => Promise<boolean>;
  readonly readApprovedTask?: (invocationDigest: string) => Promise<CustomerRunnerApprovedTask | undefined>;
  readonly now?: () => number;
}
export type CustomerRunnerRunAuthority = Pick<CustomerRunnerOwnerOptions,
  "db" | "target" | "profileId" | "canRunInWorkspace" | "now">;

function deny(status = 403): Response {
  return new Response(null, { status, headers: { "cache-control": "no-store" } });
}
function json(value: object): Response {
  return new Response(JSON.stringify(value), { status: 200,
    headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function currentWorkspaceMembership(db: D1Database, workspaceId: string, actor: string): Promise<boolean> {
  const row = await db.prepare("select status,record_json from workspace_members where workspace_id=? and account_id=?")
    .bind(workspaceId,actor).first<{ status: string; record_json: string }>();
  if (row?.status !== "active") return false;
  let member: Record<string, unknown>;
  try { member = JSON.parse(row.record_json) as Record<string, unknown>; }
  catch { return false; }
  return record(member) && member.workspaceId === workspaceId && member.accountId === actor &&
    member.status === "active" && Array.isArray(member.roles) &&
    member.roles.some(role => role === "owner" || role === "admin" || role === "member");
}

export type CurrentAppExecutionApproval =
  | { readonly kind: "absent" | "invalid" }
  | {
    readonly kind: "current";
    readonly approval: AppExecutionApproval & { readonly computeProvider: "customer" };
    readonly planJson: string;
    readonly runJson: string;
    readonly capsuleJson: string;
    readonly workspaceEpoch: number;
    readonly scopePlanId: string;
  };

/** The app review is private Plan provenance, never an HTTP-supplied grant. */
export async function currentAppExecutionApproval(
  db: D1Database, input: ConnectionRunnerInvocation,
): Promise<CurrentAppExecutionApproval> {
  if (input.phase === "source_sync" || input.phase === "compatibility_check") return { kind: "absent" };
  const planRow = await db.prepare(`select id,type,space_id,installation_id,status,run_json
    from runs where id=?`).bind(input.planRunId).first<PhysicalRunRow>();
  if (!planRow) return { kind: "invalid" };
  let plan: Record<string, unknown>;
  try { plan = JSON.parse(planRow.run_json) as Record<string, unknown>; }
  catch { return { kind: "invalid" }; }
  const assignment = record(plan) && record(plan.runnerAssignment) ? plan.runnerAssignment : undefined;
  if (!assignment || !Object.hasOwn(assignment, "appExecutionApproval")) return { kind: "absent" };
  const runRow = input.runId === input.planRunId ? planRow : await db.prepare(`select id,type,space_id,installation_id,status,run_json
    from runs where id=?`).bind(input.runId).first<PhysicalRunRow>();
  let run: Record<string, unknown>;
  try { run = JSON.parse(runRow?.run_json ?? "") as Record<string, unknown>; }
  catch { return { kind: "invalid" }; }
  const approval = assignment.appExecutionApproval;
  const authority = record(plan.workspaceManagementAuthority) ? plan.workspaceManagementAuthority : undefined;
  if (!record(approval) || approval.computeProvider !== "customer" ||
    typeof approval.reviewId !== "string" ||
    !/^aer_[0-9]{13}_[a-f0-9]{32}_[a-f0-9]{64}$/u.test(approval.reviewId) ||
    !["retry-initial", "plan", "configuration", "rollback", "destroy-plan", "uninstall", "remove-now"].includes(String(approval.action)) ||
    !["create", "update", "destroy"].includes(String(approval.operation)) ||
    typeof approval.actor !== "string" || !approval.actor ||
    typeof approval.registrationId !== "string" || !approval.registrationId ||
    typeof approval.registrationRevision !== "number" || !Number.isSafeInteger(approval.registrationRevision) || approval.registrationRevision < 1 ||
    typeof approval.connectionId !== "string" || approval.connectionId !== input.connectionId ||
    approval.connectionRevision !== input.connectionRevision ||
    approval.actor !== input.requestedBy || approval.actor !== input.ownerAccountId ||
    approval.workspaceId !== input.workspaceId || approval.capsuleId !== input.capsuleId ||
    approval.runnerProfileId !== input.profileId ||
    typeof approval.workspaceManagementEpoch !== "number" || !Number.isSafeInteger(approval.workspaceManagementEpoch) || approval.workspaceManagementEpoch < 0 ||
    typeof approval.ownershipEpoch !== "number" || !Number.isSafeInteger(approval.ownershipEpoch) || approval.ownershipEpoch < 0 ||
    typeof approval.appManagementEpoch !== "number" || !Number.isSafeInteger(approval.appManagementEpoch) || approval.appManagementEpoch < 0 ||
    typeof approval.baseStateGeneration !== "number" || !Number.isSafeInteger(approval.baseStateGeneration) || approval.baseStateGeneration < 0 ||
    (approval.currentStateVersionId !== null &&
      (typeof approval.currentStateVersionId !== "string" || !approval.currentStateVersionId)) ||
    planRow.id !== input.planRunId || planRow.space_id !== input.workspaceId ||
    planRow.installation_id !== input.capsuleId ||
    plan.id !== planRow.id || plan.status !== planRow.status ||
    plan.workspaceId !== input.workspaceId || plan.capsuleId !== input.capsuleId ||
    plan.createdBy !== approval.actor || plan.operation !== approval.operation ||
    plan.runnerProfileId !== input.profileId || assignment.runnerProfileId !== input.profileId ||
    assignment.executorId !== input.executorId || assignment.selfManaged !== true ||
    assignment.connectionBacked !== true ||
    plan.ownershipEpoch !== approval.ownershipEpoch ||
    plan.appManagementEpoch !== approval.appManagementEpoch ||
    plan.baseStateGeneration !== approval.baseStateGeneration ||
    (plan.capsuleCurrentStateVersionId ?? null) !== approval.currentStateVersionId ||
    authority?.workspaceId !== input.workspaceId || authority.managementState !== "active" ||
    authority.managementEpoch !== approval.workspaceManagementEpoch ||
    (input.phase === "plan" && (planRow.id !== input.runId || planRow.status !== "running")) ||
    (input.phase !== "plan" && (planRow.status !== "succeeded" || plan.appliedApplyRunId !== undefined)))
    return { kind: "invalid" };
  if (!runRow || !record(run) || runRow.id !== input.runId ||
    runRow.space_id !== input.workspaceId || runRow.installation_id !== input.capsuleId ||
    runRow.status !== "running" || run.id !== input.runId || run.status !== runRow.status ||
    run.workspaceId !== input.workspaceId || run.capsuleId !== input.capsuleId ||
    run.createdBy !== approval.actor || run.runnerProfileId !== input.profileId ||
    !record(run.workspaceManagementAuthority) ||
    run.workspaceManagementAuthority.workspaceId !== input.workspaceId ||
    run.workspaceManagementAuthority.managementState !== "active" ||
    run.workspaceManagementAuthority.managementEpoch !== approval.workspaceManagementEpoch ||
    (input.phase === "plan" && !["plan", "destroy_plan", "drift_check"].includes(runRow.type)))
    return { kind: "invalid" };
  if (input.phase !== "plan") {
    const expected = record(run.expected) ? run.expected : undefined;
    const artifact = record(plan.planArtifact) ? plan.planArtifact : undefined;
    if (run.planRunId !== input.planRunId || run.operation !== plan.operation ||
      runRow.type !== (input.phase === "apply" ? "apply" : "destroy_apply") ||
      (plan.operation === "destroy") !== (input.phase === "destroy") ||
      !expected || !record(plan.policy) || plan.policy.status !== "passed" ||
      typeof plan.planDigest !== "string" || !artifact ||
      expected.planRunId !== input.planRunId || expected.capsuleId !== input.capsuleId ||
      expected.runnerProfileId !== input.profileId ||
      expected.sourceDigest !== plan.sourceDigest ||
      expected.variablesDigest !== plan.variablesDigest ||
      expected.policyDecisionDigest !== plan.policyDecisionDigest ||
      expected.planDigest !== plan.planDigest ||
      expected.planArtifactDigest !== artifact.digest ||
      (expected.currentStateVersionId ?? null) !== approval.currentStateVersionId ||
      expected.capsuleExecutionAuthorityEpoch !== plan.capsuleExecutionAuthorityEpoch ||
      (plan.requiresApproval === true && !record(plan.approval))) return { kind: "invalid" };
  }
  const action = approval.action;
  const origin = record(plan.origin) ? plan.origin : undefined;
  if (plan.initialInstall !== undefined || plan.autoApplyRequested === true || plan.driftCheck === true ||
    plan.refreshOnly === true || origin?.kind === "revision" || plan.pendingAutoApplyRunId !== undefined ||
    (action !== "configuration" && approval.configuration !== undefined)) return { kind: "invalid" };
  try {
    const reviewed = action === "configuration" && record(approval.configuration)
      ? approval.configuration.planRunId : appExecutionPlanRunId(approval as AppExecutionApproval);
    if (input.planRunId !== reviewed) return { kind: "invalid" };
  } catch { return { kind: "invalid" }; }
  if ((action === "retry-initial" && (approval.operation !== "create" || approval.baseStateGeneration !== 0 || approval.currentStateVersionId !== null)) ||
    (action === "plan" && approval.operation !== "create" && approval.operation !== "update") ||
    (action === "rollback" && approval.operation !== "update") ||
    (action === "configuration" && approval.operation !== "create" && approval.operation !== "update") ||
    (action === "configuration" && approval.operation === "create" &&
      (approval.baseStateGeneration !== 0 || approval.currentStateVersionId !== null)) ||
    (["destroy-plan", "uninstall", "remove-now"].includes(String(action)) && approval.operation !== "destroy") ||
    (action === "configuration" && origin?.kind !== "configuration") ||
    (action !== "configuration" && origin?.kind === "configuration") ||
    (action === "rollback" && origin?.kind !== "rollback") ||
    (action !== "rollback" && origin?.kind === "rollback") ||
    (action === "uninstall" && origin?.kind !== "scheduled_uninstall") ||
    (action !== "uninstall" && origin?.kind === "scheduled_uninstall")) return { kind: "invalid" };
  if (action === "configuration") {
    const configuration = record(approval.configuration) ? approval.configuration : undefined;
    const source = record(plan.source) ? plan.source : undefined;
    if (!configuration || !/^icfg_[a-f0-9]{16}$/u.test(String(configuration.targetInstallConfigId)) ||
      !/^ccr_[a-f0-9]{16}$/u.test(String(configuration.compatibilityRunId)) ||
      configuration.planRunId !== input.planRunId ||
      configuration.sourceSnapshotId !== plan.sourceSnapshotId ||
      configuration.modulePath !== source?.modulePath) return { kind: "invalid" };
    const prior = await db.prepare("select status,run_json from runs where id=? and type='compatibility_check'")
      .bind(configuration.compatibilityRunId).first<{ status: string; run_json: string }>();
    let priorRun: Record<string, unknown>;
    try { priorRun = JSON.parse(prior?.run_json ?? "") as Record<string, unknown>; }
    catch { return { kind: "invalid" }; }
    if (!prior || prior.status !== "succeeded" || !record(priorRun) ||
      priorRun.id !== configuration.compatibilityRunId ||
      priorRun.createdBy !== `capsule-configuration-plan:${configuration.targetInstallConfigId}:${String(configuration.compatibilityRunId).slice(4)}` ||
      priorRun.sourceSnapshotId !== configuration.sourceSnapshotId ||
      priorRun.modulePath !== configuration.modulePath ||
      JSON.stringify(priorRun.appExecutionApproval) !== JSON.stringify(approval))
      return { kind: "invalid" };
  } else if (approval.configuration !== undefined) return { kind: "invalid" };
  const current = await db.prepare(`select c.id,c.space_id,c.owner_account_id,c.management_state,
      c.status,c.ownership_epoch,c.management_epoch,c.execution_authority_epoch,
      c.current_state_generation,c.current_state_version_id,c.install_config_id,c.environment,c.record_json,
      w.management_state as workspace_state,w.management_epoch as workspace_epoch,
      w.record_json as workspace_json
    from capsules c join workspaces w on w.id=c.space_id where c.id=?`)
    .bind(input.capsuleId).first<Record<string, unknown>>();
  if (!current || current.space_id !== input.workspaceId ||
    current.owner_account_id !== approval.actor || current.management_state !== "active" ||
    current.status === "destroyed" ||
    (action === "uninstall" ? current.status !== "uninstalled" : current.status === "uninstalled" && action !== "remove-now") ||
    current.ownership_epoch !== approval.ownershipEpoch ||
    current.management_epoch !== approval.appManagementEpoch ||
    current.current_state_generation !== approval.baseStateGeneration ||
    current.current_state_version_id !== approval.currentStateVersionId ||
    (action === "configuration" && current.install_config_id !==
      (approval.configuration as { targetInstallConfigId: string }).targetInstallConfigId) ||
    current.execution_authority_epoch !== plan.capsuleExecutionAuthorityEpoch ||
    current.workspace_state !== "active" || current.workspace_epoch !== approval.workspaceManagementEpoch ||
    !await currentWorkspaceMembership(db,input.workspaceId,input.requestedBy))
    return { kind: "invalid" };
  let capsule: Record<string, unknown>, workspace: Record<string, unknown>;
  try {
    capsule = JSON.parse(current.record_json as string) as Record<string, unknown>;
    workspace = JSON.parse(current.workspace_json as string) as Record<string, unknown>;
  } catch { return { kind: "invalid" }; }
  if (!record(capsule) || !record(workspace) ||
    capsule.id !== input.capsuleId || capsule.workspaceId !== input.workspaceId ||
    capsule.currentStateGeneration !== approval.baseStateGeneration ||
    (capsule.currentStateVersionId ?? null) !== approval.currentStateVersionId ||
    capsule.status !== current.status || workspace.id !== input.workspaceId ||
    workspace.archivedAt !== undefined) return { kind: "invalid" };
  if (action === "uninstall") {
    const uninstall = record(capsule.uninstall) ? capsule.uninstall : undefined;
    const requester = uninstall && record(uninstall.requester) ? uninstall.requester : undefined;
    if (!uninstall || !requester || uninstall.id !== origin?.uninstallId ||
      uninstall.destroyPlanRunId !== input.planRunId ||
      (uninstall.phase !== "scheduled" && uninstall.phase !== "destroying") ||
      uninstall.blockedReason !== undefined || requester.subject !== approval.actor ||
      JSON.stringify(requester.appExecutionApproval) !== JSON.stringify(approval))
      return { kind: "invalid" };
  }
  if (approval.currentStateVersionId !== null) {
    const state = await db.prepare(`select id,space_id,installation_id,environment,generation
      from state_versions where id=?`).bind(approval.currentStateVersionId).first<Record<string, unknown>>();
    if (!state || state.space_id !== input.workspaceId || state.installation_id !== input.capsuleId ||
      state.environment !== current.environment || state.generation !== approval.baseStateGeneration)
      return { kind: "invalid" };
  } else if (approval.baseStateGeneration !== 0) return { kind: "invalid" };
  return { kind: "current", approval: approval as AppExecutionApproval & { computeProvider: "customer" },
    planJson: planRow.run_json, runJson: runRow.run_json, capsuleJson: current.record_json as string,
    workspaceEpoch: current.workspace_epoch as number, scopePlanId: input.planRunId };
}

/** Configuration has one source-scoped compatibility Run before its Plan exists. */
export async function currentConfigurationCompatibilityApproval(
  db: D1Database, input: ConnectionRunnerInvocation,
): Promise<CurrentAppExecutionApproval> {
  if (input.phase !== "compatibility_check") return { kind: "absent" };
  const row = await db.prepare(`select id,type,space_id,installation_id,status,run_json
    from runs where id=?`).bind(input.runId).first<PhysicalRunRow>();
  let run: Record<string, unknown>;
  try { run = JSON.parse(row?.run_json ?? "") as Record<string, unknown>; }
  catch { return { kind: "invalid" }; }
  if (!record(run)) return { kind: "invalid" };
  if (!Object.hasOwn(run, "appExecutionApproval")) return String(run.createdBy).startsWith("capsule-configuration-plan:")
    ? { kind: "invalid" } : { kind: "absent" };
  const approval = run.appExecutionApproval;
  const suffix = /^ccr_([a-f0-9]{16})$/u.exec(input.runId)?.[1];
  const createdBy = /^capsule-configuration-plan:(icfg_[a-f0-9]{16}):([a-f0-9]{16})$/u.exec(String(run.createdBy));
  const authority = record(run.workspaceManagementAuthority) ? run.workspaceManagementAuthority : undefined;
  const configuration = record(approval) && record(approval.configuration) ? approval.configuration : undefined;
  if (!suffix || createdBy?.[2] !== suffix || input.planRunId !== input.runId ||
    !row || row.type !== "compatibility_check" || row.status !== "running" ||
    row.space_id !== input.workspaceId || (row.installation_id !== null && row.installation_id !== input.capsuleId) ||
    !record(approval) || approval.computeProvider !== "customer" ||
    approval.action !== "configuration" ||
    (approval.operation !== "create" && approval.operation !== "update") ||
    (approval.operation === "create" &&
      (approval.baseStateGeneration !== 0 || approval.currentStateVersionId !== null)) ||
    typeof approval.reviewId !== "string" ||
    !/^aer_[0-9]{13}_[a-f0-9]{32}_[a-f0-9]{64}$/u.test(approval.reviewId) ||
    !configuration || configuration.targetInstallConfigId !== createdBy[1] ||
    configuration.compatibilityRunId !== input.runId ||
    configuration.planRunId !== `plan_${suffix}` ||
    configuration.sourceSnapshotId !== input.sourceSnapshotId ||
    configuration.modulePath !== input.modulePath ||
    approval.actor !== input.requestedBy || approval.actor !== input.ownerAccountId ||
    approval.workspaceId !== input.workspaceId || approval.capsuleId !== input.capsuleId ||
    approval.runnerProfileId !== input.profileId || approval.connectionId !== input.connectionId ||
    approval.connectionRevision !== input.connectionRevision ||
    typeof approval.registrationId !== "string" || !approval.registrationId ||
    typeof approval.registrationRevision !== "number" || !Number.isSafeInteger(approval.registrationRevision) || approval.registrationRevision < 1 ||
    typeof approval.workspaceManagementEpoch !== "number" || !Number.isSafeInteger(approval.workspaceManagementEpoch) ||
    typeof approval.ownershipEpoch !== "number" || !Number.isSafeInteger(approval.ownershipEpoch) ||
    typeof approval.appManagementEpoch !== "number" || !Number.isSafeInteger(approval.appManagementEpoch) ||
    typeof approval.baseStateGeneration !== "number" || !Number.isSafeInteger(approval.baseStateGeneration) ||
    (approval.currentStateVersionId !== null && typeof approval.currentStateVersionId !== "string") ||
    run.id !== input.runId || run.workspaceId !== input.workspaceId ||
    run.ownerCapsuleId !== input.capsuleId || run.actorAccountId !== input.requestedBy ||
    run.runnerProfileId !== input.profileId || run.status !== "running" ||
    run.ownershipEpoch !== approval.ownershipEpoch ||
    run.appManagementEpoch !== approval.appManagementEpoch ||
    !Number.isSafeInteger(run.capsuleExecutionAuthorityEpoch) ||
    authority?.workspaceId !== input.workspaceId || authority.managementState !== "active" ||
    authority.managementEpoch !== approval.workspaceManagementEpoch) return { kind: "invalid" };
  const targetConfig = await db.prepare("select id from install_configs where id=? and space_id=?")
    .bind(configuration.targetInstallConfigId,input.workspaceId).first<{ id: string }>();
  if (!targetConfig) return { kind: "invalid" };
  const current = await db.prepare(`select c.id,c.space_id,c.owner_account_id,c.management_state,
      c.status,c.ownership_epoch,c.management_epoch,c.execution_authority_epoch,
      c.current_state_generation,c.current_state_version_id,c.environment,c.record_json,
      w.management_state as workspace_state,w.management_epoch as workspace_epoch,w.record_json as workspace_json
    from capsules c join workspaces w on w.id=c.space_id where c.id=?`)
    .bind(input.capsuleId).first<Record<string, unknown>>();
  if (!current || current.space_id !== input.workspaceId || current.owner_account_id !== approval.actor ||
    current.management_state !== "active" || current.status === "destroyed" || current.status === "uninstalled" ||
    current.ownership_epoch !== approval.ownershipEpoch || current.management_epoch !== approval.appManagementEpoch ||
    current.execution_authority_epoch !== run.capsuleExecutionAuthorityEpoch ||
    current.current_state_generation !== approval.baseStateGeneration ||
    current.current_state_version_id !== approval.currentStateVersionId ||
    current.workspace_state !== "active" || current.workspace_epoch !== approval.workspaceManagementEpoch ||
    !await currentWorkspaceMembership(db,input.workspaceId,input.requestedBy)) return { kind: "invalid" };
  let workspace: Record<string, unknown>;
  try { workspace = JSON.parse(current.workspace_json as string) as Record<string, unknown>; }
  catch { return { kind: "invalid" }; }
  if (!record(workspace) || workspace.id !== input.workspaceId || workspace.archivedAt !== undefined)
    return { kind: "invalid" };
  const stateId = approval.currentStateVersionId;
  if (stateId !== null) {
    const state = await db.prepare(`select space_id,installation_id,environment,generation from state_versions where id=?`)
      .bind(stateId).first<Record<string, unknown>>();
    if (!state || state.space_id !== input.workspaceId || state.installation_id !== input.capsuleId ||
      state.environment !== current.environment || state.generation !== approval.baseStateGeneration) return { kind: "invalid" };
  } else if (approval.baseStateGeneration !== 0) return { kind: "invalid" };
  return { kind: "current", approval: approval as AppExecutionApproval & { computeProvider: "customer" },
    planJson: row.run_json, runJson: row.run_json, capsuleJson: current.record_json as string,
    workspaceEpoch: current.workspace_epoch as number, scopePlanId: `plan_${suffix}` };
}

async function inputBody(request: Request, fields: readonly string[]): Promise<Record<string, string> | undefined> {
  if (request.method !== "POST" || request.headers.get("content-type") !== "application/json" ||
    !request.body || request.signal.aborted) return undefined;
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/u.test(length) || Number(length) > 1024)) return undefined;
  const reader = request.body.getReader();
  let total = 0;
  const parts: Uint8Array[] = [];
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      total += step.value.byteLength;
      if (total > 1024) { await reader.cancel().catch(() => {}); return undefined; }
      parts.push(step.value);
    }
  } catch { return undefined; }
  finally { reader.releaseLock(); }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.byteLength; }
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { return undefined; }
  if (!record(value) || Object.keys(value).sort().join() !== [...fields].sort().join() ||
    typeof value.nonce !== "string" || !noncePattern.test(value.nonce) ||
    fields.some(field => typeof value[field] !== "string")) return undefined;
  return value as Record<string, string>;
}

async function currentEnrollment(options: CustomerRunnerOwnerOptions) {
  const { target, profileId, accountId, imageName, instance, db, launchAuthority } = options;
  if (!profilePattern.test(profileId) || !digestPattern.test(target.imageDigest) ||
    target.computeProvider === "operator" || !/^[a-f0-9]{32}$/u.test(accountId) ||
    !imageNamePattern.test(imageName) || !instances.has(instance) ||
    (launchAuthority !== undefined && launchAuthority !== "private-container-host-v1")) return undefined;
  const store = createCloudflareD1OpenTofuControlStore(db, { schemaMode: "predeployed" });
  const [connection, physicalConnection, workspace, profile, proposed] = await Promise.all([
    store.getConnection(target.connectionId),
    db.prepare("select status,connection_json from connections where id=? and owner_account_id=?")
      .bind(target.connectionId, target.ownerAccountId)
      .first<{ status: string; connection_json: string }>(),
    db.prepare("select management_state from workspaces where id=?")
      .bind(target.workspaceId).first<{ management_state: string }>(),
    store.getRunnerProfile(profileId),
    proposeD1CustomerRunner(db, target, {
      imagePolicy: options.imagePolicy, canRunInWorkspace: options.canRunInWorkspace,
    }).catch(() => undefined),
  ]);
  if (!workspace || workspace.management_state !== "active" ||
    !connection || !physicalConnection || physicalConnection.status !== "verified" ||
    connection.ownerAccountId !== target.ownerAccountId ||
    !(launchAuthority === "private-container-host-v1"
      ? validateCloudflarePrivateContainerHostConnection(connection, accountId)
      : validateCloudflareContainerConnection(connection, accountId)).ok ||
    !proposed || proposed.profileId !== profileId ||
    !profile || profile.id !== profileId || profile.executorId !== target.executorId ||
    profile.lifecycle.state !== "active" || profile.availability.state !== "available" ||
    profile.executionEvidenceAuthority?.executorArtifact.digest !== target.imageDigest ||
    profile.executionEvidenceAuthority.executorArtifact.immutable !== true ||
    profile.secretExposurePolicy?.providerCredentials !== "runner-only" ||
    profile.secretExposurePolicy.tenantWorkerOperatorSecrets !== "forbidden") return undefined;
  let physical: Record<string, unknown>;
  try { physical = JSON.parse(physicalConnection.connection_json) as Record<string, unknown>; }
  catch { return undefined; }
  if (!record(physical) || await stableJsonDigest({ ...physical, ownerAccountId: target.ownerAccountId }) !==
    await stableJsonDigest(connection)) return undefined;
  return { profileId, imageDigest: target.imageDigest, imageName, instance,
    ...(launchAuthority ? { launchAuthority, accountId } : {}) } as const;
}

export async function currentCustomerRunnerRun(options: CustomerRunnerRunAuthority, approved: CustomerRunnerApprovedTask): Promise<boolean> {
  const { invocation, leaseToken, approval } = approved;
  const now = options.now?.() ?? Date.now();
  if (!leaseToken || invocation.computeProvider !== undefined ||
    invocation.connectionId !== options.target.connectionId ||
    invocation.ownerAccountId !== options.target.ownerAccountId ||
    invocation.workspaceId !== options.target.workspaceId ||
    invocation.executorId !== options.target.executorId ||
    invocation.imageDigest !== options.target.imageDigest ||
    invocation.profileId !== options.profileId ||
    !(await options.canRunInWorkspace(invocation.requestedBy, invocation.workspaceId)) ||
    approval.executionApproved !== true || approval.spendingApproved !== true ||
    typeof approval.approvalId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(approval.approvalId) ||
    !Number.isSafeInteger(approval.expiresAt) || approval.expiresAt <= now) return false;
  const row = await options.db.prepare(`select id,type,space_id,source_id,installation_id,status,
    lease_token,heartbeat_at,run_json from runs where id=?`).bind(invocation.runId).first<PhysicalRunRow>();
  if (!row || row.status !== "running" || row.lease_token !== leaseToken ||
    row.space_id !== invocation.workspaceId || row.id !== invocation.runId ||
    !Number.isSafeInteger(row.heartbeat_at) || row.heartbeat_at! + RUN_HEARTBEAT_STALE_MS <= now) return false;
  let run: Record<string, unknown>;
  try { run = JSON.parse(row.run_json) as Record<string, unknown>; }
  catch { return false; }
  if (!record(run) || run.id !== row.id || run.status !== row.status ||
    run.workspaceId !== row.space_id ||
    (sourceTaskPhase(invocation.phase) && !validRunnerTaskSourceInvocation(invocation))) return false;
  if (invocation.phase === "source_sync" || invocation.phase === "compatibility_check") {
    const configuration = await currentConfigurationCompatibilityApproval(options.db, invocation);
    if (configuration.kind === "invalid") return false;
    return currentSourceRun(options, invocation, row, run, now, configuration.kind === "current");
  }
  return currentAppRun(options, invocation, row, run);
}

async function currentSourceRun(
  options: CustomerRunnerRunAuthority, input: ConnectionRunnerInvocation,
  row: PhysicalRunRow, run: Record<string, unknown>, now: number,
  configurationCompatibility = false,
): Promise<boolean> {
  if (!input.sourceId || row.source_id !== input.sourceId ||
    run.sourceId !== input.sourceId || run.runnerProfileId !== input.profileId ||
    run.actorAccountId !== input.requestedBy || input.requestedBy !== input.ownerAccountId) return false;
  if (input.phase === "source_sync") {
    if (row.type !== "source_sync" || row.installation_id !== null ||
      run.kind !== "source_sync" || run.url !== input.sourceUrl ||
      run.ref !== input.sourceRef || run.path !== input.sourcePath ||
      run.archiveRef !== input.sourceArchiveRef) return false;
  } else {
    if (row.type !== "compatibility_check" || run.type !== "compatibility_check" ||
      run.sourceSnapshotId !== input.sourceSnapshotId ||
      run.sourceArchiveRef !== input.sourceArchiveRef || run.modulePath !== input.modulePath ||
      run.requireProviderMirror !== input.requireProviderMirror ||
      JSON.stringify(run.allowedProviders ?? []) !== JSON.stringify(input.allowedProviders ?? [])) return false;
    const snapshot = await options.db.prepare("select record_json from source_snapshots where id=? and source_id=?")
      .bind(input.sourceSnapshotId, input.sourceId).first<{ record_json: string }>();
    if (!snapshot) return false;
    let value: Record<string, unknown>;
    try { value = JSON.parse(snapshot.record_json) as Record<string, unknown>; }
    catch { return false; }
    if (!record(value) || value.workspaceId !== input.workspaceId ||
      value.archiveRef !== input.sourceArchiveRef ||
      value.archiveDigest !== input.sourceArchiveDigest) return false;
  }
  const sourceRow = await options.db.prepare("select status,record_json from sources where id=? and space_id=?")
    .bind(input.sourceId, input.workspaceId).first<{ status: string; record_json: string }>();
  if (!sourceRow || (sourceRow.status !== "active" &&
    !(input.phase === "source_sync" && sourceRow.status === "error"))) return false;
  let source: Record<string, unknown>;
  try { source = JSON.parse(sourceRow.record_json) as Record<string, unknown>; }
  catch { return false; }
  if (!record(source) || source.id !== input.sourceId || source.workspaceId !== input.workspaceId ||
    source.status !== sourceRow.status || source.ownerCapsuleId !== input.capsuleId) return false;
  const capsule = await options.db.prepare(`select id,space_id,source_id,owner_account_id,
    management_state,status,ownership_epoch,management_epoch from capsules where id=?`)
    .bind(input.capsuleId).first<Record<string, unknown>>();
  if (capsule) return (row.installation_id === (input.phase === "compatibility_check" ? input.capsuleId : null) ||
    (configurationCompatibility && row.installation_id === null)) &&
    capsule.space_id === input.workspaceId && capsule.source_id === input.sourceId &&
    capsule.owner_account_id === input.ownerAccountId && capsule.management_state === "active" &&
    capsule.status !== "destroyed" && capsule.ownership_epoch === input.ownershipEpoch &&
    capsule.management_epoch === input.appManagementEpoch &&
    run.ownershipEpoch === input.ownershipEpoch && run.appManagementEpoch === input.appManagementEpoch;
  return currentReservedInstaller(options, input, row, run, source, now);
}

async function currentReservedInstaller(
  options: CustomerRunnerRunAuthority, input: ConnectionRunnerInvocation,
  row: PhysicalRunRow, run: Record<string, unknown>, source: Record<string, unknown>, now: number,
): Promise<boolean> {
  const planId = source.createdByInstallPlanId;
  if (typeof planId !== "string" || !planId ||
    input.sourceId !== deterministicInstallSourceId(planId) ||
    input.capsuleId !== deterministicInitialCapsuleId(planId) ||
    (row.installation_id !== null && row.installation_id !== input.capsuleId) ||
    input.ownershipEpoch !== undefined || input.appManagementEpoch !== undefined ||
    run.ownershipEpoch !== undefined || run.appManagementEpoch !== undefined) return false;
  const planRow = await options.db.prepare("select phase,record_json from git_install_plans where id=? and workspace_id=?")
    .bind(planId, input.workspaceId).first<{ phase: string; record_json: string }>();
  if (!planRow) return false;
  let plan: Record<string, unknown>;
  try { plan = JSON.parse(planRow.record_json) as Record<string, unknown>; }
  catch { return false; }
  if (!record(plan) || !record(plan.options) || !record(plan.source) ||
    plan.id !== planId || plan.workspaceId !== input.workspaceId ||
    plan.phase !== planRow.phase || plan.operation !== "install" || plan.mode !== "attempt" ||
    plan.actorSubject !== input.ownerAccountId || plan.createdBy !== input.ownerAccountId ||
    plan.creationAttempted === true || plan.options.runnerProfileId !== input.profileId ||
    plan.sourceId !== input.sourceId || typeof plan.expiresAt !== "string" ||
    !(Date.parse(plan.expiresAt) > now)) return false;
  if (input.phase === "source_sync") return plan.phase === "syncing_source" &&
    plan.source.url === input.sourceUrl && plan.source.ref === input.sourceRef &&
    plan.source.path === input.sourcePath && source.url === input.sourceUrl;
  return run.installPlanId === planId && input.installPlanId === planId &&
    run.createdBy === `git-install-plan:${planId}:${input.runId.replace(/^ccr_/u, "")}` &&
    plan.sourceSnapshotId === input.sourceSnapshotId &&
    (plan.phase === "compiling_install" && plan.compatibilityCheckRunId === undefined ||
      plan.phase === "analyzing_compatibility" && plan.compatibilityCheckRunId === input.runId);
}

async function currentAppRun(
  options: CustomerRunnerRunAuthority, input: ConnectionRunnerInvocation,
  row: PhysicalRunRow, run: Record<string, unknown>,
): Promise<boolean> {
  if (row.installation_id !== input.capsuleId || run.capsuleId !== input.capsuleId ||
    run.runnerProfileId !== input.profileId || run.createdBy !== input.requestedBy) return false;
  const kind = input.phase === "plan" ? ["plan", "destroy_plan", "drift_check"] :
    input.phase === "apply" ? ["apply"] : input.phase === "destroy" ? ["destroy_apply"] : [];
  if (!kind.includes(row.type)) return false;
  const planRow = input.planRunId === input.runId ? row : await options.db.prepare(
    "select id,type,space_id,source_id,installation_id,status,lease_token,heartbeat_at,run_json from runs where id=?",
  ).bind(input.planRunId).first<PhysicalRunRow>();
  if (!planRow || planRow.id !== input.planRunId || planRow.space_id !== input.workspaceId ||
    planRow.installation_id !== input.capsuleId ||
    !["plan", "destroy_plan", "drift_check"].includes(planRow.type) ||
    (input.phase !== "plan" && planRow.status !== "succeeded")) return false;
  let plan: Record<string, unknown>;
  try { plan = JSON.parse(planRow.run_json) as Record<string, unknown>; }
  catch { return false; }
  if (!record(plan) || !record(plan.runnerAssignment) ||
    plan.id !== input.planRunId || plan.workspaceId !== input.workspaceId ||
    plan.capsuleId !== input.capsuleId || plan.status !== planRow.status ||
    plan.runnerProfileId !== input.profileId ||
    plan.runnerAssignment.runnerProfileId !== input.profileId ||
    plan.runnerAssignment.executorId !== input.executorId ||
    plan.runnerAssignment.selfManaged !== true ||
    plan.runnerAssignment.connectionBacked !== true ||
    (input.phase !== "plan" && (run.planRunId !== plan.id ||
      run.operation !== plan.operation ||
      (plan.operation === "destroy") !== (input.phase === "destroy")))) return false;
  const app = await currentAppExecutionApproval(options.db, input);
  if (app.kind === "invalid") return false;
  if (app.kind === "current") {
    const runAuthority = record(run.workspaceManagementAuthority) ? run.workspaceManagementAuthority : undefined;
    if (runAuthority?.workspaceId !== input.workspaceId ||
      runAuthority.managementState !== "active" ||
      runAuthority.managementEpoch !== app.workspaceEpoch ||
      (input.phase === "plan" && run.id !== input.planRunId)) return false;
    if (input.phase !== "plan") {
      const expected = record(run.expected) ? run.expected : undefined;
      const artifact = record(plan.planArtifact) ? plan.planArtifact : undefined;
      if (!expected || !record(plan.policy) || plan.policy.status !== "passed" ||
        typeof plan.planDigest !== "string" || !artifact ||
        expected.planRunId !== input.planRunId || expected.capsuleId !== input.capsuleId ||
        expected.runnerProfileId !== input.profileId ||
        expected.sourceDigest !== plan.sourceDigest ||
        expected.variablesDigest !== plan.variablesDigest ||
        expected.policyDecisionDigest !== plan.policyDecisionDigest ||
        expected.planDigest !== plan.planDigest ||
        expected.planArtifactDigest !== artifact.digest ||
        (expected.currentStateVersionId ?? null) !== app.approval.currentStateVersionId ||
        expected.capsuleExecutionAuthorityEpoch !== plan.capsuleExecutionAuthorityEpoch ||
        (plan.requiresApproval === true && !record(plan.approval))) return false;
    }
  }
  const capsule = await options.db.prepare(`select id,space_id,owner_account_id,management_state,status,
    ownership_epoch,management_epoch from capsules where id=?`).bind(input.capsuleId)
    .first<Record<string, unknown>>();
  return !!capsule && capsule.space_id === input.workspaceId &&
    capsule.owner_account_id === input.ownerAccountId && capsule.management_state === "active" &&
    capsule.status !== "destroyed" && capsule.ownership_epoch === plan.ownershipEpoch &&
    capsule.management_epoch === plan.appManagementEpoch;
}

/** Mount only behind the private CUSTOMER_RUNNER_OWNER service binding. */
export function createCustomerRunnerOwnerHandler(options: CustomerRunnerOwnerOptions) {
  if (!options.db?.prepare || !options.imagePolicy?.verify ||
    typeof options.canRunInWorkspace !== "function") throw new TypeError("Customer Runner owner is not configured");
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const profilePath = "/v1/runner-owner/profile";
    const taskPath = "/v1/runner-owner/task";
    if (url.origin !== CUSTOMER_RUNNER_OWNER_ORIGIN || url.search || url.hash ||
      (url.pathname !== profilePath && url.pathname !== taskPath)) return deny(404);
    if (!options.readApprovedTask) return deny(503);
    const input = await inputBody(request, url.pathname === profilePath
      ? ["profileId", "nonce"] : ["invocationDigest", "nonce"]);
    if (!input) return deny(400);
    if (url.pathname === profilePath && input.profileId !== options.profileId) return deny();
    if (url.pathname === taskPath && !digestPattern.test(input.invocationDigest ?? "")) return deny();
    try {
      const current = await currentEnrollment(options);
      if (!current || request.signal.aborted) return deny();
      if (url.pathname === profilePath) return json({ nonce: input.nonce,
        enrollmentCurrent: true, ...current });
      const approved = await options.readApprovedTask(input.invocationDigest!);
      if (!approved || !record(approved.invocation) ||
        await stableJsonDigest(approved.invocation) !== input.invocationDigest ||
        !await currentCustomerRunnerRun(options, approved)) return deny();
      const claim = await options.db.prepare("select approval_digest,invocation_digest from connection_runner_launches where run_id=?")
        .bind(approved.invocation.runId)
        .first<{ approval_digest: string; invocation_digest: string }>();
      if (claim && (claim.invocation_digest !== input.invocationDigest ||
        claim.approval_digest !== await stableJsonDigest(approved.approval.approvalId))) return deny();
      const now = options.now?.() ?? Date.now();
      const expiresAt = Math.min(approved.approval.expiresAt, now + RUN_HEARTBEAT_STALE_MS);
      if (expiresAt <= now || request.signal.aborted) return deny();
      return json({ nonce: input.nonce, enrollmentCurrent: true, ...current,
        leaseCurrent: true, invocationDigest: input.invocationDigest,
        invocation: approved.invocation, executionApproved: true, spendingApproved: true,
        approvalId: approved.approval.approvalId, expiresAt });
    } catch { return deny(503); }
  };
}
