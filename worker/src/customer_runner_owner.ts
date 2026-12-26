import type { ConnectionRunnerInvocation, ConnectionRunnerTarget, ConnectionRunnerHost } from "../../core/domains/deploy-control/connection_runner.ts";
import type { LaunchApproval } from "../../core/domains/deploy-control/connection_launch.ts";
import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import { validateCloudflareContainerConnection } from "../../providers/cloudflare/container-launch.ts";
import { deterministicInitialCapsuleId, deterministicInstallSourceId } from "../../core/domains/install-plans/source-reservation.ts";
import { RUN_HEARTBEAT_STALE_MS } from "../../core/domains/deploy-control/run_lifecycle.ts";
import { sourceTaskPhase, validRunnerTaskSourceInvocation } from "../../deploy/shared/runner-task-protocol.ts";
import { CUSTOMER_RUNNER_OWNER_ORIGIN, type CustomerRunnerInstance } from "../../deploy/cloudflare/customer-runner-owner.ts";
import { createCloudflareD1OpenTofuControlStore } from "./d1_opentofu_store.ts";
import { proposeD1CustomerRunner } from "./d1_connection_runner.ts";
import type { D1Database } from "./bindings.ts";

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
  const { target, profileId, accountId, imageName, instance, db } = options;
  if (!profilePattern.test(profileId) || !digestPattern.test(target.imageDigest) ||
    target.computeProvider === "operator" || !/^[a-f0-9]{32}$/u.test(accountId) ||
    !imageNamePattern.test(imageName) || !instances.has(instance)) return undefined;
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
    !validateCloudflareContainerConnection(connection, accountId).ok ||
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
  return { profileId, imageDigest: target.imageDigest, imageName, instance } as const;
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
  if (invocation.phase === "source_sync" || invocation.phase === "compatibility_check")
    return currentSourceRun(options, invocation, row, run, now);
  return currentAppRun(options, invocation, row, run);
}

async function currentSourceRun(
  options: CustomerRunnerRunAuthority, input: ConnectionRunnerInvocation,
  row: PhysicalRunRow, run: Record<string, unknown>, now: number,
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
  if (capsule) return row.installation_id === (input.phase === "compatibility_check" ? input.capsuleId : null) &&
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
