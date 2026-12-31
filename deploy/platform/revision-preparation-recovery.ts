/** Private closure of one abandoned, read-only revision compatibility Run. */
import type { D1Database } from "../../worker/src/bindings.ts";
import type { CapsuleCompatibilityReport } from "../../contract/capsules.ts";
import type { Run } from "../../contract/runs.ts";
import type { StoredGitInstallPlan } from "../../core/domains/install-plans/store.ts";
import { CloudflareD1OpenTofuControlStore } from "../../worker/src/d1_opentofu_store.ts";
import { D1GitInstallPlanStore } from "../../core/domains/install-plans/d1_store.ts";
import { D1AppOwnershipStore } from "../../core/domains/app-ownership/store.ts";
import { revisionCompatibilityEvidence } from "../../core/domains/install-plans/revision-evidence.ts";
import { RUN_HEARTBEAT_STALE_MS } from "../../core/domains/deploy-control/run_lifecycle.ts";
import { stableJsonDigest } from "../../core/adapters/source/digest.ts";

const DIGEST = /^[a-f0-9]{64}$/u;
const LEASE = /^[A-Za-z0-9_-]{16,128}$/u;
const RESULT_UNAVAILABLE = "compatibility_result_unavailable";

/** The caller verified this terminal evidence through the private owner API. */
export interface RevisionCompatibilityTerminalReceipt {
  readonly revisionId: string;
  readonly runIdSha256: string;
  readonly actorSha256: string;
  readonly appIdSha256: string;
  readonly terminal: true;
  readonly taskSubmitted: true;
  readonly billableProcessingMs: number;
}

export interface RecoverExpiredRevisionCompatibilityInput {
  readonly db: D1Database;
  readonly revisionId: string;
  readonly runId: string;
  readonly reportId: string;
  /** Accounts actor, which may differ from the Host principal. */
  readonly actor: string;
  readonly capsuleId: string;
  readonly workspaceId: string;
  readonly sourceSnapshotId: string;
  readonly requestDigest: string;
  readonly expectedGeneration: number;
  /** Operator observation, bounded against this worker's clock. */
  readonly nowMs: number;
  readonly receipt: RevisionCompatibilityTerminalReceipt;
}

type RevisionPlan = StoredGitInstallPlan & {
  readonly operation: "revision";
  readonly revision: NonNullable<StoredGitInstallPlan["revision"]>;
  readonly sourceId: string;
  readonly capsuleId: string;
  readonly installConfigId: string;
  readonly installModulePath: string;
};
type RawRun = { type: string; status: string; space_id: string; source_id: string | null;
  installation_id: string | null; lease_token: string | null; heartbeat_at: number | null };
type RawPlan = { generation: number; reconcile_lease_token: string | null;
  reconcile_lease_expires_at: string | null };

function refuse(): never {
  throw new Error("Revision compatibility recovery evidence is unavailable or changed");
}

async function sha256(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

function exactPlan(
  input: RecoverExpiredRevisionCompatibilityInput,
  plan: StoredGitInstallPlan | undefined,
): asserts plan is RevisionPlan {
  if (!plan || plan.operation !== "revision" || !plan.revision ||
    plan.id !== input.revisionId || plan.workspaceId !== input.workspaceId ||
    plan.capsuleId !== input.capsuleId || plan.actorSubject !== input.actor ||
    plan.createdBy !== input.actor || plan.phase !== "analyzing_compatibility" ||
    plan.generation !== input.expectedGeneration || plan.completedAt !== undefined ||
    plan.sourceSnapshotId !== input.sourceSnapshotId ||
    plan.compatibilityRequestDigest !== input.requestDigest ||
    plan.compatibilityCheckRunId !== input.runId ||
    plan.compatibilityReportId !== input.reportId ||
    !plan.sourceId || !plan.installConfigId || !plan.installModulePath ||
    plan.revision.base.installConfigId !== plan.installConfigId) refuse();
}

/** Never re-dispatches the Runner or changes the plan, Capsule, State or billing. */
export async function recoverExpiredRevisionCompatibility(
  input: RecoverExpiredRevisionCompatibilityInput,
): Promise<{ readonly status: "committed"; readonly runId: string; readonly reportId: string }> {
  if (!/^grp_[a-f0-9]{16}$/u.test(input.revisionId) ||
    !/^ccr_[a-f0-9]{16}$/u.test(input.runId) ||
    !/^caprep_[a-f0-9]{16}$/u.test(input.reportId) ||
    !input.actor || !input.capsuleId || !input.workspaceId || !input.sourceSnapshotId ||
    !/^sha256:[a-f0-9]{64}$/u.test(input.requestDigest) ||
    !Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration < 1 ||
    !Number.isSafeInteger(input.nowMs) || Math.abs(Date.now() - input.nowMs) > 30_000 ||
    input.receipt.revisionId !== input.revisionId ||
    !DIGEST.test(input.receipt.runIdSha256) ||
    !DIGEST.test(input.receipt.actorSha256) ||
    !DIGEST.test(input.receipt.appIdSha256) ||
    input.receipt.actorSha256 !== await sha256(input.actor) ||
    input.receipt.terminal !== true || input.receipt.taskSubmitted !== true ||
    !Number.isSafeInteger(input.receipt.billableProcessingMs) ||
    input.receipt.billableProcessingMs < 0 ||
    input.receipt.runIdSha256 !== await sha256(input.runId) ||
    input.receipt.appIdSha256 !== await sha256(input.capsuleId)) refuse();

  const plans = new D1GitInstallPlanStore(input.db);
  const control = new CloudflareD1OpenTofuControlStore(input.db, { schemaMode: "predeployed" });
  const ownerships = new D1AppOwnershipStore(input.db, control);
  const plan = await plans.get(input.revisionId);
  exactPlan(input, plan);
  const rawPlan = await input.db.prepare(
    "select generation, reconcile_lease_token, reconcile_lease_expires_at from git_install_plans where id = ?",
  ).bind(input.revisionId).first<RawPlan>();
  if (!rawPlan || rawPlan.generation !== plan.generation ||
    (rawPlan.reconcile_lease_token === null) !== (rawPlan.reconcile_lease_expires_at === null) ||
    (rawPlan.reconcile_lease_expires_at !== null &&
      !(Date.parse(rawPlan.reconcile_lease_expires_at) <= input.nowMs))) refuse();

  const [snapshot, capsule, run, existingReport, ownership, config, executionEpoch] = await Promise.all([
    control.getSourceSnapshot(input.sourceSnapshotId),
    control.getCapsule(input.capsuleId),
    control.getCompatibilityCheckRun(input.runId),
    control.getCapsuleCompatibilityReport(input.reportId),
    ownerships.getOwnership(input.capsuleId),
    control.getInstallConfig(plan.installConfigId),
    control.getCapsuleExecutionAuthorityEpoch(input.capsuleId),
  ]);
  if (!snapshot || !capsule || !run || existingReport || !ownership || !config ||
    snapshot.sourceId !== plan.sourceId || snapshot.workspaceId !== input.workspaceId ||
    capsule.workspaceId !== input.workspaceId || capsule.sourceId !== plan.sourceId ||
    capsule.installConfigId !== plan.installConfigId ||
    capsule.currentStateGeneration !== plan.revision.base.capsuleStateGeneration ||
    capsule.currentStateVersionId !== plan.revision.base.capsuleStateVersionId ||
    capsule.status === "destroyed" ||
    plan.runnerComputeProvider !== "operator" ||
    plan.operatorRevisionApproval?.capsuleId !== input.capsuleId ||
    !plan.operatorRevisionApproval.runnerProfileId ||
    config.runnerId !== plan.operatorRevisionApproval.runnerProfileId ||
    await stableJsonDigest(config) !== plan.revision.base.installConfigDigest ||
    executionEpoch === undefined || executionEpoch !== plan.capsuleExecutionAuthorityEpoch ||
    ownership.ownerAccountId !== input.actor || ownership.managementState !== "active" ||
    !Number.isSafeInteger(ownership.ownershipEpoch) || ownership.ownershipEpoch < 0 ||
    !Number.isSafeInteger(ownership.managementEpoch) || ownership.managementEpoch < 0) refuse();
  const expected = await revisionCompatibilityEvidence(plan, snapshot);
  if (expected.requestDigest !== input.requestDigest ||
    expected.runId !== input.runId || expected.reportId !== input.reportId ||
    run.type !== "compatibility_check" || run.status !== "running" ||
    run.workspaceId !== input.workspaceId || run.sourceId !== plan.sourceId ||
    run.capsuleId !== input.capsuleId || run.sourceSnapshotId !== input.sourceSnapshotId ||
    run.createdBy !== expected.createdBy || run.actorAccountId !== input.actor ||
    run.ownerCapsuleId !== input.capsuleId || !run.runnerProfileId ||
    run.runnerProfileId !== plan.operatorRevisionApproval.runnerProfileId ||
    run.ownershipEpoch !== ownership.ownershipEpoch ||
    run.appManagementEpoch !== ownership.managementEpoch ||
    run.modulePath !== plan.installModulePath ||
    run.compatibilityReportId !== undefined || run.finishedAt !== undefined ||
    run.errorCode !== undefined) refuse();

  // The public Run omits its lease. Read it only into this invocation; the
  // existing D1 batch sentinel rechecks it with the Run/report transition.
  const rawRun = await input.db.prepare(
    "select type, status, space_id, source_id, installation_id, lease_token, heartbeat_at from runs where id = ?",
  ).bind(input.runId).first<RawRun>();
  if (!rawRun || rawRun.type !== "compatibility_check" || rawRun.status !== "running" ||
    rawRun.space_id !== input.workspaceId || rawRun.source_id !== plan.sourceId ||
    rawRun.installation_id !== input.capsuleId ||
    !rawRun.lease_token || !LEASE.test(rawRun.lease_token) ||
    !Number.isSafeInteger(rawRun.heartbeat_at) || rawRun.heartbeat_at! <= 0 ||
    input.nowMs - rawRun.heartbeat_at! <= RUN_HEARTBEAT_STALE_MS ||
    (run.heartbeatAt !== undefined && run.heartbeatAt !== rawRun.heartbeat_at)) refuse();

  exactPlan(input, await plans.get(input.revisionId));
  const finalPlan = await input.db.prepare(
    "select generation, reconcile_lease_token, reconcile_lease_expires_at from git_install_plans where id = ?",
  ).bind(input.revisionId).first<RawPlan>();
  if (!finalPlan || finalPlan.generation !== rawPlan.generation ||
    finalPlan.reconcile_lease_token !== rawPlan.reconcile_lease_token ||
    finalPlan.reconcile_lease_expires_at !== rawPlan.reconcile_lease_expires_at) refuse();
  const finishedAt = new Date(input.nowMs).toISOString();
  const report: CapsuleCompatibilityReport = {
    id: input.reportId, sourceId: plan.sourceId, capsuleId: input.capsuleId,
    sourceSnapshotId: input.sourceSnapshotId, modulePath: plan.installModulePath,
    level: "unsupported",
    findings: [{ severity: "error", compatibilityImpact: "unsupported",
      code: RESULT_UNAVAILABLE,
      message: "The original compatibility result was unavailable after its execution ended. No compatibility approval was inferred.",
      path: plan.installModulePath }],
    providerPackages: [], rootProviderRequirements: [], resources: [],
    dataSources: [], provisioners: [], rootModuleVariables: [],
    rootModuleVariableDeclarations: [], rootModuleOutputs: [], createdAt: finishedAt,
  };
  const terminalRun: Run = { ...run, status: "failed", errorCode: RESULT_UNAVAILABLE,
    compatibilityReportId: report.id, finishedAt };
  const result = await control.commitCompatibilityCheckRun({
    expectedRunningRun: run, terminalRun, report, leaseToken: rawRun.lease_token,
  });
  if (result.status !== "committed") refuse();
  return { status: "committed", runId: input.runId, reportId: input.reportId };
}
