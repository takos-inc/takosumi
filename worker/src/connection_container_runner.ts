import { registerConnectionReader } from "./connection_recovery.ts";
import { normalizeCompatibilityReportModulePath } from "takosumi-contract/capsules";
import type { ConnectionRunnerInvocation } from "../../core/domains/deploy-control/connection_runner.ts";
import type { OpenTofuApplyJob, OpenTofuDestroyJob, OpenTofuPlanJob, OpenTofuRunner, OpenTofuSourceSyncJob, OpenTofuCapsuleSourceFilesJob } from "../../core/domains/deploy-control/runner_contract.ts";
import { executionEvidenceAuthoritiesEqual } from "../../core/domains/deploy-control/runner_profiles.ts";
import type { CloudflareWorkerEnv } from "./bindings.ts";
import { CloudflareContainerOpenTofuRunner } from "./container_runner.ts";
import { connectionRunRelay, type ContainerHostContext } from "./connection_run_relay.ts";
import type { LaunchApproval } from "../../core/domains/deploy-control/connection_launch.ts";
import type { D1LaunchControl, D1RunnerRegistration } from "./d1_connection_runner.ts";
import { STORED_RUN_LEASE_HEADER } from "./stored-service-owner-context.ts";

export type ContainerReceipt = Readonly<{
  runId: string;
  profileId: string;
  imageDigest: string;
  isolation: "single-run";
}>;

/** The trusted host allocates a fresh task and owns recovery on lost replies.
 * Its private client supplies just an HTTP channel to the guest. */
export interface ContainerDriver {
  withTask<T>(
    invocation: ConnectionRunnerInvocation, control: D1LaunchControl, approval: LaunchApproval,
    use: (receipt: ContainerReceipt, transport: { fetch(request: Request): Promise<Response> }) => Promise<T>,
  ): Promise<T>;
  contextForRun(runId: string): Promise<ContainerHostContext>;
}

export function connectionContainerLauncher(
  env: CloudflareWorkerEnv, driver: ContainerDriver,
): D1RunnerRegistration["host"]["withIsolatedRunner"] {
  const launch: D1RunnerRegistration["host"]["withIsolatedRunner"] = async (invocation, control, dispatch, approval) => {
    const context = await driver.contextForRun(invocation.runId);
    await control.checkClaim();
    // A lost retirement acknowledgement must not turn a completed mutation
    // into a failed Run. Only retain the relay's own successful return value.
    let confirmed: { result: Awaited<ReturnType<typeof dispatch>> } | undefined;
    try {
      return await driver.withTask(invocation, control, approval, async (receipt, transport) => {
        const executor = connectionContainerRunner(env, context, invocation, control, transport);
        const result = await dispatch(executor, receipt);
        if (invocation.phase !== "plan") confirmed = { result };
        return result;
      });
    } catch (error) {
      if (!confirmed) throw error;
      console.warn("Connection Runner retirement requires reconciliation", { runId: invocation.runId });
      return confirmed.result;
    }
  };
  registerConnectionReader(launch, async runId => {
    const context = await driver.contextForRun(runId);
    const { relay } = connectionRunRelay(context, env, { async fetch() { return refuse(); } });
    const reader = new CloudflareContainerOpenTofuRunner({
      ...env, RUNNER: {
        idFromName: name => name === runId ? name : refuse(),
        get: id => id === runId ? relay : refuse(),
      },
    });
    return reader.committedApplyReceiptProbe(runId);
  });
  return launch;
}

function refuse(): never {
  throw new Error("Connection Runner dispatch unavailable");
}

/** Operator-side adapter for a single task already started by the approved
 * launcher. Only the transport crosses into the container. The caller keeps
 * one durable context per Run and remains responsible for task retirement. */
export function connectionContainerRunner(
  env: CloudflareWorkerEnv,
  context: ContainerHostContext,
  invocation: ConnectionRunnerInvocation,
  control: D1LaunchControl,
  transport: { fetch(request: Request): Promise<Response> },
): OpenTofuRunner {
  const { runId, planRunId, phase, workspaceId, capsuleId, profileId, imageDigest, executorId } = invocation;
  if (!control.runLease?.leaseToken || control.runLease.runId !== runId ||
      (phase === "plan" || phase === "source_sync" || phase === "compatibility_check") !== (planRunId === runId)) refuse();
  const lease = Object.freeze({ ...control.runLease });
  const signal = control.signal;
  const deadline = control.deadlineAt;
  const check = () => {
    if (!Number.isSafeInteger(control.approvalExpiresAt) || Date.now() >= control.approvalExpiresAt) refuse();
    signal?.throwIfAborted();
    if (deadline !== undefined && Date.now() >= deadline) refuse();
  };
  let used = false;
  let sent = false;
  let guestId: string;
  // The selected connection already owns this isolated task. The default
  // Host must neither provision a second one nor change the guest's Run ID.
  // Both layers below use the same private transport and exact Run claim.
  const relayEnv: CloudflareWorkerEnv = {
    ...env,
    TAKOSUMI_TAKOFORM_RUNNER_MODE: undefined,
    TAKOSUMI_EXECUTION_HOST: undefined,
    ...(invocation.computeProvider === "operator" ? {} : {
      TAKOSUMI_RUNNER_REQUEST_OBSERVATIONS: "0",
    }),
  };
  const { relay, planRef } = connectionRunRelay(context, relayEnv, {
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.headers.has(STORED_RUN_LEASE_HEADER)) refuse();
      // The relay restores a reviewed Plan under its original ID. The lease
      // and durable mutation record still belong to the current Apply Run.
      const root = "/runs/" + encodeURIComponent(guestId);
      if (path !== "/healthz" && path !== root && !path.startsWith(root + "/")) refuse();
      if (path === root && request.method === "POST") {
        if (sent) refuse();
        sent = true;
      }
      // The original lease may expire during cold start or an R2 download.
      // Acknowledged mutations can still return State after cancellation.
      if (request.method !== "GET") {
        check();
        await control.checkClaim();
        check();
      }
      return transport.fetch(request);
    },
  });
  const runner = new CloudflareContainerOpenTofuRunner({
    ...relayEnv,
    TAKOSUMI_RUNNER_CAPACITY_RETRY_ATTEMPTS: "1",
    RUNNER: {
      idFromName: name => name === runId ? name : refuse(),
      get: id => id === runId ? relay : refuse(),
    },
  });
  const admitted = { runLease: lease, signal, deadlineAt: deadline };
  async function accept(action: typeof phase, job: OpenTofuPlanJob | OpenTofuApplyJob | OpenTofuDestroyJob) {
    check();
    const { planRun, runnerProfile, stateScope } = job;
    const evidence = runnerProfile.executionEvidenceAuthority;
    if (used || phase !== action || planRun.id !== planRunId || planRun.runnerProfileId !== profileId ||
        planRun.capsuleId !== capsuleId || planRun.workspaceId !== workspaceId ||
        runnerProfile.id !== profileId || runnerProfile.executorId !== executorId ||
        evidence?.executorArtifact.digest !== imageDigest || !evidence.executorArtifact.immutable ||
        stateScope?.subject?.kind !== "capsule" || stateScope.subject.id !== capsuleId ||
        stateScope.workspaceId !== workspaceId) refuse();
    used = true;
    guestId = job.privateRunFiles?.length ? runId : planRunId;
    const ref = planRef(planRunId, job);
    if ("applyRun" in job && (job.applyRun.id !== runId || job.applyRun.planRunId !== planRunId ||
        job.planArtifact.kind !== "object-storage" || job.planArtifact.ref !== ref ||
        job.planArtifact.digest !== planRun.planDigest ||
        !job.executionEvidenceAuthority || !executionEvidenceAuthoritiesEqual(job.executionEvidenceAuthority, evidence))) refuse();
    // Apply can restore the Plan before the usual health probe. Wait only
    // on health, never replay an artifact upload or a job to start a task.
    const end = Math.min(Date.now() + 30_000, control.approvalExpiresAt, deadline ?? Infinity);
    const timeout = AbortSignal.timeout(Math.max(0, Math.floor(end - Date.now())));
    const ready = signal ? AbortSignal.any([signal, timeout]) : timeout;
    while (true) {
      ready.throwIfAborted();
      const response = await transport.fetch(new Request("https://opentofu-runner.internal/healthz",
        { signal: ready })).catch(() => undefined);
      await response?.body?.cancel().catch(() => {});
      ready.throwIfAborted();
      if (response?.ok) break;
      if (response && response.status < 500) refuse();
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    check();
    await control.checkClaim();
    check();
    return ref;
  }
  return {
    async readCapsuleSourceFiles(job: OpenTofuCapsuleSourceFilesJob) {
      check();
      const profile = job.runnerProfile;
      if (used || phase !== "compatibility_check" || !profile ||
        job.runId !== runId || job.workspaceId !== workspaceId ||
        job.sourceId !== invocation.sourceId || job.ownerCapsuleId !== capsuleId ||
        job.actorAccountId !== invocation.requestedBy ||
        job.runnerProfileId !== profileId || profile.id !== profileId ||
        profile.executorId !== executorId ||
        profile.executionEvidenceAuthority?.executorArtifact.digest !== imageDigest ||
        !profile.executionEvidenceAuthority.executorArtifact.immutable ||
        job.sourceSnapshot.id !== invocation.sourceSnapshotId ||
        job.sourceSnapshot.sourceId !== invocation.sourceId ||
        job.sourceSnapshot.workspaceId !== workspaceId ||
        job.sourceSnapshot.archiveRef !== invocation.sourceArchiveRef ||
        job.sourceSnapshot.archiveDigest !== invocation.sourceArchiveDigest ||
        normalizeCompatibilityReportModulePath(job.modulePath) !== invocation.modulePath ||
        (job.requireProviderMirror === true) !== invocation.requireProviderMirror ||
        JSON.stringify(job.allowedProviders === undefined ? undefined : [...new Set(job.allowedProviders)].sort()) !==
          JSON.stringify(invocation.allowedProviders) ||
        job.installPlanId !== invocation.installPlanId ||
        job.ownershipEpoch !== invocation.ownershipEpoch ||
        job.appManagementEpoch !== invocation.appManagementEpoch ||
        planRunId !== runId) refuse();
      used = true;
      guestId = runId;
      const end = Math.min(Date.now() + 30_000, control.approvalExpiresAt, deadline ?? Infinity);
      const timeout = AbortSignal.timeout(Math.max(0, Math.floor(end - Date.now())));
      const ready = signal ? AbortSignal.any([signal, timeout]) : timeout;
      while (true) {
        ready.throwIfAborted();
        const response = await transport.fetch(new Request("https://opentofu-runner.internal/healthz",
          { signal: ready })).catch(() => undefined);
        await response?.body?.cancel().catch(() => {});
        ready.throwIfAborted();
        if (response?.ok) break;
        if (response && response.status < 500) refuse();
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      check();
      await control.checkClaim();
      check();
      if (!runner.readCapsuleSourceFiles) refuse();
      return runner.readCapsuleSourceFiles(job, admitted);
    },
    async sourceSync(job: OpenTofuSourceSyncJob) {
      check();
      if (used || phase !== "source_sync" || !job.runnerProfile ||
        job.runId !== runId || job.sourceId !== invocation.sourceId ||
        job.source.url !== invocation.sourceUrl ||
        job.source.ref !== invocation.sourceRef ||
        job.source.path !== invocation.sourcePath ||
        job.archiveRef !== invocation.sourceArchiveRef ||
        job.workspaceId !== workspaceId || job.ownerCapsuleId !== capsuleId ||
        job.actorAccountId !== invocation.requestedBy ||
        job.runnerProfileId !== profileId || job.runnerProfile.id !== profileId ||
        job.runnerProfile.executorId !== executorId ||
        job.runnerProfile.executionEvidenceAuthority?.executorArtifact.digest !== imageDigest ||
        !job.runnerProfile.executionEvidenceAuthority.executorArtifact.immutable ||
        job.ownershipEpoch !== invocation.ownershipEpoch ||
        job.appManagementEpoch !== invocation.appManagementEpoch ||
        planRunId !== runId) refuse();
      used = true;
      guestId = runId;
      const end = Math.min(Date.now() + 30_000, control.approvalExpiresAt, deadline ?? Infinity);
      const timeout = AbortSignal.timeout(Math.max(0, Math.floor(end - Date.now())));
      const ready = signal ? AbortSignal.any([signal, timeout]) : timeout;
      while (true) {
        ready.throwIfAborted();
        const response = await transport.fetch(new Request("https://opentofu-runner.internal/healthz",
          { signal: ready })).catch(() => undefined);
        await response?.body?.cancel().catch(() => {});
        ready.throwIfAborted();
        if (response?.ok) break;
        if (response && response.status < 500) refuse();
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      check();
      await control.checkClaim();
      check();
      if (!runner.sourceSync) refuse();
      return runner.sourceSync(job, admitted);
    },
    async plan(job) {
      const expected = await accept("plan", job);
      const result = await runner.plan(job, admitted);
      if (result.planArtifact.kind !== "object-storage" || result.planArtifact.ref !== expected) refuse();
      return result;
    },
    async apply(job) {
      await accept("apply", job);
      return runner.apply(job, admitted);
    },
    async destroy(job) {
      await accept("destroy", job);
      return runner.destroy(job, admitted);
    },
  };
}
