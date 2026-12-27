import type { ProviderConnection } from "takosumi-contract/connections";
import { normalizeCompatibilityReportModulePath } from "takosumi-contract/capsules";
import type { RunnerProfile } from "@takosumi/internal/deploy-control-api";
import type { CapsuleOwnership } from "../app-ownership/store.ts";
import { stableJsonDigest } from "../../shared/runtime/digest.ts";
import { OpenTofuControllerError } from "./errors.ts";
import type {
  OpenTofuRunner, OpenTofuPlanJob, OpenTofuApplyJob, OpenTofuDestroyJob, RunExecutionControl,
  OpenTofuSourceSyncJob, OpenTofuSourceSyncResult, OpenTofuCapsuleSourceFilesJob, OpenTofuCapsuleSourceFile,
} from "./runner_contract.ts";

/** A host-approved execution target. The deployment binding is independent. */
export interface ConnectionRunnerTarget {
  /** Host registration only. Existing customer targets keep their profile identity. */
  readonly computeProvider?: "customer" | "operator";
  readonly connectionId: string;
  readonly ownerAccountId: string;
  readonly workspaceId: string;
  readonly executorId: string;
  readonly imageDigest: string;
}

export interface ConnectionRunnerInvocation extends ConnectionRunnerTarget {
  readonly capsuleId: string;
  readonly planRunId: string;
  readonly sourceId?: string;
  readonly sourceUrl?: string;
  readonly sourceRef?: string;
  readonly sourcePath?: string;
  readonly sourceArchiveRef?: string;
  readonly sourceSnapshotId?: string;
  readonly sourceArchiveDigest?: string;
  readonly modulePath?: string;
  readonly requireProviderMirror?: boolean;
  readonly allowedProviders?: readonly string[];
  readonly installPlanId?: string;
  readonly ownershipEpoch?: number;
  readonly appManagementEpoch?: number;
  readonly requestedBy: string;
  readonly runId: string;
  readonly phase: "plan" | "apply" | "destroy" | "source_sync" | "compatibility_check";
  readonly profileId: string;
  readonly connectionRevision: string;
}

export interface ConnectionRunnerApproval {
  readonly executionApproved: boolean;
  readonly spendingApproved: boolean;
}

export interface ConnectionRunnerHost<
  Approval extends ConnectionRunnerApproval = ConnectionRunnerApproval,
  LaunchControl extends RunExecutionControl = RunExecutionControl,
> {
  /** Operator-pinned registration scope. Physical execution still uses target.workspaceId. */
  readonly registrationScope?: "account";
  /** Reviewed display fallback only. It cannot replace a connection ID or a revision pin. */
  readonly destinationLabel?: string;
  /** Only a host with a source-scoped durable claim may expose this capability. */
  readonly sourceSyncSupported?: true;
  /** Requires an exact durable compatibility Run lease and a source-scoped claim. */
  readonly compatibilityCheckSupported?: true;
  /** The host release format determines which immutable artifact is the OCI image.
   * Direct Docker hosts pin the Runner itself. A relay can pin a separate executor. */
  readonly imageArtifact?: "runnerArtifact" | "executorArtifact";
  /** Private, revision-specific launch permission. Never stored on a deployment credential. */
  readonly launchVerifier?: {
    /** A pre-provisioned host can prove readiness without a registration or a guest. */
    readonly verifyBeforeRegistration?: true;
    readonly profileId: string;
    readonly imageDigest: string;
    verify(): Promise<boolean>;
  };
  /** Durable enrollment activation, checked on discovery and before each dispatch.
   * Unlike image trust this may be absent when the host is first composed. */
  readonly availabilityVerifier?: () => Promise<boolean>;
  /** Trusted operator catalog, never taken from a user request or an image label. */
  readonly imagePolicy?: {
    readonly standardExecutorId: string;
    readonly standardImageDigest: string;
    readonly label: string;
    verify(target: ConnectionRunnerTarget): Promise<{
      readonly imageDigest: string;
      readonly trusted: boolean;
      readonly compatible: boolean;
    }>;
  };
  getConnection(id: string): Promise<ProviderConnection | undefined>;
  getOwnership(id: string): Promise<CapsuleOwnership | undefined>;
  canRunInWorkspace(accountId: string, workspaceId: string): Promise<boolean>;
  /** Check current, explicit approval for this run, target, phase and spend. */
  authorize(input: ConnectionRunnerInvocation, control: RunExecutionControl): Promise<Approval>;
  /**
   * The host must atomically consume the approval against the live run lease,
   * resolve the connection in its vault, start one isolated OCI task and own
   * cleanup. The launch credential must stay outside the job container.
   */
  withIsolatedRunner<T>(
    input: ConnectionRunnerInvocation,
    control: LaunchControl,
    dispatch: (runner: OpenTofuRunner, receipt: {
      readonly runId: string;
      readonly profileId: string;
      readonly imageDigest: string;
      readonly isolation: "single-run";
    }, beforeSend?: () => Promise<void>) => Promise<T>,
    approval: Approval,
  ): Promise<T>;
}

function unavailable(): never {
  throw new OpenTofuControllerError("failed_precondition", "Runner connection is unavailable.",
    { reason: "runner_connection_unavailable" });
}

const customerPins = new WeakMap<OpenTofuRunner, { profileId: string; executorId: string; imageDigest: string }>();

export function customerExecutorPin(runner: OpenTofuRunner | undefined, profile: RunnerProfile): string | undefined {
  const pin = runner && customerPins.get(runner);
  return pin && pin.profileId === profile.id && pin.executorId === profile.executorId ? pin.imageDigest : undefined;
}

/** Trusted host precomposition; dispatch still resolves the current Connection. */
export function pinDormantCustomerExecutor(
  runner: OpenTofuRunner, profileId: string, executorId: string, imageDigest: string,
): void {
  if (!/^oci-[a-f0-9]{64}$/u.test(profileId) ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(executorId) ||
    !/^sha256:[a-f0-9]{64}$/u.test(imageDigest) || customerPins.has(runner)) unavailable();
  customerPins.set(runner, { profileId, executorId, imageDigest });
}

type ReviewHost = Pick<ConnectionRunnerHost, "getConnection" | "canRunInWorkspace" | "imagePolicy">;

async function reviewTarget(input: ConnectionRunnerTarget, host: ReviewHost,
  now: () => number, permission: "credential" | "customer-enrollment") {
  const { connectionId, ownerAccountId, workspaceId, executorId, imageDigest } = input;
  if (![connectionId, ownerAccountId, workspaceId, executorId].every((id) => id && id === id.trim()) ||
    !/^sha256:[a-f0-9]{64}$/.test(imageDigest)) unavailable();
  const computeProvider = input.computeProvider === undefined ? "customer" : input.computeProvider;
  if (computeProvider !== "customer" && computeProvider !== "operator") unavailable();
  const target = Object.freeze({ connectionId, ownerAccountId, workspaceId, executorId, imageDigest,
    ...(computeProvider === "operator" ? { computeProvider } : {}) });
  const policy = host.imagePolicy;
  if (permission === "customer-enrollment" && (computeProvider !== "customer" || !policy)) unavailable();
  const standard = policy && { ...target, executorId: policy.standardExecutorId, imageDigest: policy.standardImageDigest };
  if (policy && (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(policy.standardExecutorId) ||
      !/^sha256:[a-f0-9]{64}$/.test(policy.standardImageDigest) ||
      (executorId === policy.standardExecutorId) !== (imageDigest === policy.standardImageDigest) ||
      !/^[a-zA-Z0-9][a-zA-Z0-9 ._+-]{0,63}$/.test(policy.label))) unavailable();
  const read = async () => {
    const connection = await host.getConnection(connectionId);
    if (!connection || connection.id !== connectionId || connection.ownerAccountId !== ownerAccountId ||
      connection.kind !== undefined || connection.status !== "verified" ||
      !connection.verifiedAt || !Number.isFinite(Date.parse(connection.verifiedAt)) ||
      (connection.expiresAt !== undefined && !(Date.parse(connection.expiresAt) > now())) ||
      !(connection.scope === "personal" && connection.workspaceId === undefined ||
        connection.scope === "workspace" && connection.workspaceId === workspaceId) ||
      connection.credentialVerification?.kind !== "takosumi.credential-verification@v1" ||
      !connection.credentialVerification.verifierId ||
      !Array.isArray(connection.credentialVerification.capabilities) ||
      (permission === "credential" && !connection.credentialVerification.capabilities.includes("runner.oci.launch")) ||
      !(await host.canRunInWorkspace(ownerAccountId, workspaceId))) unavailable();
    if (policy) {
      const review = await policy.verify(target).catch(() => undefined);
      if (review?.imageDigest !== imageDigest || review.trusted !== true || review.compatible !== true) unavailable();
    }
    return connection;
  };
  const initial = await read();
  // Reusing a friendly profile name must never reroute an existing install.
  const revision = await stableJsonDigest(initial);
  const profileId = "oci-" + (await stableJsonDigest({ ...target, revision })).slice(7);
  return { target, computeProvider, standard, policy, read, revision, profileId };
}

// This is a proposal for independent approval. Never return a runner, access
// to a stored credential, or a way to refresh the pin during service startup.
export async function proposeCustomerRunner(input: ConnectionRunnerTarget, host: ReviewHost) {
  const { profileId, target } = await reviewTarget(input, host, Date.now, "customer-enrollment");
  return Object.freeze({ profileId, target });
}

export async function createConnectionRunner<Approval extends ConnectionRunnerApproval = ConnectionRunnerApproval>(
  input: ConnectionRunnerTarget,
  host: ConnectionRunnerHost<Approval>,
  now: () => number = Date.now,
) {
  const imageArtifact = host.imageArtifact ?? "runnerArtifact";
  if (imageArtifact !== "runnerArtifact" && imageArtifact !== "executorArtifact") unavailable();
  const verifier = host.launchVerifier;
  if (verifier && imageArtifact !== "executorArtifact") unavailable();
  const { target, computeProvider, standard, policy, read, revision, profileId } =
    await reviewTarget(input, host, now, verifier ? "customer-enrollment" : "credential");
  const { ownerAccountId, workspaceId, executorId, imageDigest } = target;
  if (verifier && (verifier.profileId !== profileId || verifier.imageDigest !== imageDigest)) unavailable();
  const current = async (profile: RunnerProfile) => {
    if (profile.id !== profileId || profile.executorId !== executorId ||
      profile.lifecycle.state !== "active" || profile.availability.state !== "available" ||
      profile.executionEvidenceAuthority?.[imageArtifact]?.digest !== imageDigest ||
      profile.executionEvidenceAuthority[imageArtifact].immutable !== true ||
      profile.secretExposurePolicy?.providerCredentials !== "runner-only" ||
      profile.secretExposurePolicy.tenantWorkerOperatorSecrets !== "forbidden") unavailable();
    const connection = await read();
    if (await stableJsonDigest(connection) !== revision) unavailable();
    if (host.availabilityVerifier && await host.availabilityVerifier().catch(() => false) !== true) unavailable();
    if (verifier && await verifier.verify().catch(() => false) !== true) unavailable();
    return connection;
  };
  async function run<T>(
    phase: ConnectionRunnerInvocation["phase"],
    job: OpenTofuPlanJob | OpenTofuApplyJob | OpenTofuDestroyJob,
    control: RunExecutionControl | undefined,
    send: (executor: OpenTofuRunner) => Promise<T>,
  ): Promise<T> {
    const plan = job.planRun;
    const runId = "applyRun" in job ? job.applyRun.id : plan.id;
    const requestedBy = "applyRun" in job ? job.applyRun.createdBy : plan.createdBy;
    if (!requestedBy?.trim() || (phase === "destroy" && plan.operation !== "destroy") ||
      (phase === "apply" && plan.operation === "destroy") || !plan.capsuleId || plan.workspaceId !== workspaceId || plan.runnerProfileId !== profileId ||
      plan.runnerAssignment?.runnerProfileId !== profileId || plan.runnerAssignment.executorId !== executorId ||
      plan.runnerAssignment.selfManaged !== (computeProvider === "customer") || !plan.runnerAssignment.connectionBacked || !control?.runLease?.leaseToken ||
      control.runLease.runId !== runId || ("applyRun" in job &&
        (job.applyRun.operation !== plan.operation || job.applyRun.planRunId !== plan.id || job.applyRun.workspaceId !== workspaceId ||
          job.applyRun.capsuleId !== plan.capsuleId || job.applyRun.runnerProfileId !== profileId))) unavailable();
    const invocation = Object.freeze({ ...target, capsuleId: plan.capsuleId, runId, phase,
      planRunId: plan.id, requestedBy, profileId, connectionRevision: revision });
    const check = async () => {
      control.signal?.throwIfAborted();
      await current(job.runnerProfile);
      const owner = await host.getOwnership(invocation.capsuleId);
      if (owner?.capsuleId !== invocation.capsuleId || owner.ownerAccountId !== ownerAccountId ||
        owner.managementState !== "active" || owner.ownershipEpoch !== plan.ownershipEpoch ||
        owner.managementEpoch !== plan.appManagementEpoch ||
        (control.deadlineAt !== undefined && now() >= control.deadlineAt)) unavailable();
      control.signal?.throwIfAborted();
    };
    await check();
    const approval = Object.freeze({ ...await host.authorize(invocation, control) });
    if (approval.executionApproved !== true || approval.spendingApproved !== true) unavailable();
    await check();
    let dispatched = false;
    return host.withIsolatedRunner(invocation, control, async (executor, receipt, beforeSend) => {
      if (dispatched || executor === runner || receipt?.runId !== runId || receipt.profileId !== profileId ||
        receipt.imageDigest !== imageDigest || receipt.isolation !== "single-run") unavailable();
      dispatched = true;
      await check();
      if (beforeSend) await beforeSend();
      control.signal?.throwIfAborted();
      if (control.deadlineAt !== undefined && now() >= control.deadlineAt) unavailable();
      return send(executor);
    }, approval);
  }
  async function sourceSync(
    job: OpenTofuSourceSyncJob,
    control: RunExecutionControl | undefined,
  ): Promise<OpenTofuSourceSyncResult> {
    const profile = job.runnerProfile;
    const actor = job.actorAccountId;
    const capsuleId = job.ownerCapsuleId;
    if (computeProvider !== "customer" || !profile || !actor || actor !== ownerAccountId || !capsuleId ||
      job.workspaceId !== workspaceId || job.runnerProfileId !== profileId ||
      profile.id !== profileId || profile.executorId !== executorId ||
      !job.runId || !job.sourceId || !control?.runLease?.leaseToken ||
      control.runLease.runId !== job.runId ||
      (job.ownershipEpoch === undefined) !== (job.appManagementEpoch === undefined) ||
      (job.ownershipEpoch !== undefined &&
        (!Number.isSafeInteger(job.ownershipEpoch) || !Number.isSafeInteger(job.appManagementEpoch)))) unavailable();
    const invocation: ConnectionRunnerInvocation = Object.freeze({
      ...target,
      capsuleId,
      planRunId: job.runId,
      sourceId: job.sourceId,
      sourceUrl: job.source.url,
      sourceRef: job.source.ref,
      sourcePath: job.source.path,
      sourceArchiveRef: job.archiveRef,
      runId: job.runId,
      phase: "source_sync",
      requestedBy: actor,
      profileId,
      connectionRevision: revision,
      ...(job.ownershipEpoch !== undefined ? { ownershipEpoch: job.ownershipEpoch } : {}),
      ...(job.appManagementEpoch !== undefined ? { appManagementEpoch: job.appManagementEpoch } : {}),
    });
    const check = async () => {
      control.signal?.throwIfAborted();
      await current(profile);
      const owner = await host.getOwnership(capsuleId);
      if (owner) {
        if (owner.capsuleId !== capsuleId || owner.ownerAccountId !== ownerAccountId ||
          owner.managementState !== "active" ||
          owner.ownershipEpoch !== job.ownershipEpoch ||
          owner.managementEpoch !== job.appManagementEpoch) unavailable();
      } else if (job.ownershipEpoch !== undefined || job.appManagementEpoch !== undefined) unavailable();
      if (control.deadlineAt !== undefined && now() >= control.deadlineAt) unavailable();
      control.signal?.throwIfAborted();
    };
    await check();
    const approval = Object.freeze({ ...await host.authorize(invocation, control) });
    if (approval.executionApproved !== true || approval.spendingApproved !== true) unavailable();
    await check();
    let dispatched = false;
    return host.withIsolatedRunner(invocation, control, async (executor, receipt, beforeSend) => {
      if (dispatched || executor === runner || receipt?.runId !== job.runId ||
        receipt.profileId !== profileId || receipt.imageDigest !== imageDigest ||
        receipt.isolation !== "single-run" || !executor.sourceSync) unavailable();
      dispatched = true;
      await check();
      if (beforeSend) await beforeSend();
      await check();
      return executor.sourceSync(job, control);
    }, approval);
  }
  async function readCapsuleSourceFiles(
    job: OpenTofuCapsuleSourceFilesJob,
    control: RunExecutionControl | undefined,
  ): Promise<readonly OpenTofuCapsuleSourceFile[]> {
    const profile = job.runnerProfile;
    const actor = job.actorAccountId;
    const capsuleId = job.ownerCapsuleId;
    const snapshot = job.sourceSnapshot;
    if (computeProvider !== "customer" || !profile || !actor || actor !== ownerAccountId ||
      !capsuleId || !job.sourceId || !job.sourceArchiveRef ||
      job.workspaceId !== workspaceId || job.runnerProfileId !== profileId ||
      profile.id !== profileId || profile.executorId !== executorId ||
      snapshot.workspaceId !== workspaceId || snapshot.sourceId !== job.sourceId ||
      snapshot.archiveRef !== job.sourceArchiveRef || !snapshot.archiveDigest ||
      !job.runId || !control?.runLease?.leaseToken || control.runLease.runId !== job.runId ||
      (job.ownershipEpoch === undefined) !== (job.appManagementEpoch === undefined) ||
      (job.ownershipEpoch === undefined && !job.installPlanId) ||
      (job.ownershipEpoch !== undefined &&
        (!Number.isSafeInteger(job.ownershipEpoch) || job.ownershipEpoch < 1 ||
          !Number.isSafeInteger(job.appManagementEpoch) || job.appManagementEpoch! < 0))) unavailable();
    const invocation: ConnectionRunnerInvocation = Object.freeze({
      ...target, capsuleId, planRunId: job.runId, runId: job.runId,
      sourceId: job.sourceId, sourceSnapshotId: snapshot.id,
      sourceArchiveRef: snapshot.archiveRef, sourceArchiveDigest: snapshot.archiveDigest,
      modulePath: normalizeCompatibilityReportModulePath(job.modulePath),
      requireProviderMirror: job.requireProviderMirror === true,
      ...(job.allowedProviders !== undefined
        ? { allowedProviders: [...new Set(job.allowedProviders)].sort() } : {}),
      ...(job.installPlanId ? { installPlanId: job.installPlanId } : {}),
      ...(job.ownershipEpoch !== undefined ? { ownershipEpoch: job.ownershipEpoch } : {}),
      ...(job.appManagementEpoch !== undefined ? { appManagementEpoch: job.appManagementEpoch } : {}),
      phase: "compatibility_check", requestedBy: actor, profileId, connectionRevision: revision,
    });
    const check = async () => {
      control.signal?.throwIfAborted();
      await current(profile);
      const owner = await host.getOwnership(capsuleId);
      if (job.ownershipEpoch !== undefined) {
        if (owner?.capsuleId !== capsuleId || owner.ownerAccountId !== ownerAccountId ||
          owner.managementState !== "active" || owner.ownershipEpoch !== job.ownershipEpoch ||
          owner.managementEpoch !== job.appManagementEpoch) unavailable();
      } else if (owner) unavailable();
      if (control.deadlineAt !== undefined && now() >= control.deadlineAt) unavailable();
      control.signal?.throwIfAborted();
    };
    await check();
    const approval = Object.freeze({ ...await host.authorize(invocation, control) });
    if (approval.executionApproved !== true || approval.spendingApproved !== true) unavailable();
    await check();
    let dispatched = false;
    return host.withIsolatedRunner(invocation, control, async (executor, receipt, beforeSend) => {
      if (dispatched || executor === runner || receipt?.runId !== job.runId ||
        receipt.profileId !== profileId || receipt.imageDigest !== imageDigest ||
        receipt.isolation !== "single-run" || !executor.readCapsuleSourceFiles) unavailable();
      dispatched = true;
      await check();
      if (beforeSend) await beforeSend();
      await check();
      return executor.readCapsuleSourceFiles(job, control);
    }, approval);
  }
  const connectionImage = policy && standard ? Object.freeze({
    standardProfileId: "oci-" + (await stableJsonDigest({ ...standard, revision })).slice(7),
    digest: imageDigest, label: policy.label,
  }) : undefined;
  const runner: OpenTofuRunner = Object.freeze({
    ...(connectionImage ? { connectionImage } : {}),
    customerOwnerAccountId: ownerAccountId,
    computeProvider,
    connectionTarget: async (profile: RunnerProfile, workspace?: string) => {
      if (workspace !== undefined && workspace !== workspaceId) unavailable();
      const connection = await current(profile);
      if (workspace === undefined && connection.scope !== "personal") unavailable();
      return connection.displayName?.trim() || host.destinationLabel?.trim() || connection.providerSource;
    },
    plan: (job, control) => run("plan", job, control, (executor) => executor.plan(job, control)),
    apply: (job, control) => run("apply", job, control, (executor) => executor.apply(job, control)),
    destroy: (job, control) => run("destroy", job, control, (executor) =>
      executor.destroy ? executor.destroy(job, control) : unavailable()),
    ...(host.sourceSyncSupported === true ? { sourceSync } : {}),
    ...(host.compatibilityCheckSupported === true ? { readCapsuleSourceFiles } : {}),
  } satisfies OpenTofuRunner);
  if (verifier) customerPins.set(runner, { profileId, executorId, imageDigest });
  return { profileId, runner, connectionRevision: revision };
}
