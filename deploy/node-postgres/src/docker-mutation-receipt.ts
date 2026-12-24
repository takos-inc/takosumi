import { assertRunExecutionEvidence } from "takosumi-contract/runs";
import type {
  OpenTofuApplyJob, OpenTofuApplyResult, OpenTofuDestroyJob, OpenTofuRunner,
} from "../../../core/domains/deploy-control/mod.ts";
import type { ConnectionRunnerInvocation } from "../../../core/domains/deploy-control/connection_runner.ts";
import {
  readCommittedApplyReceiptCommand, readCommittedApplyReceiptProbeCommand,
} from "../../../core/domains/deploy-control/committed_apply_receipt.ts";
import { readCommittedLocalDestroyProbe, withCommittedLocalApplyRecovery } from "./local-apply-recovery-capability.ts";

// The outer Core still validates provider evidence, settles the Run and moves
// the Capsule pointer. Here we only recover an authenticated transport result.
function matches(job: OpenTofuApplyJob | OpenTofuDestroyJob, input: ConnectionRunnerInvocation, result: OpenTofuApplyResult) {
  const expected = job.executionEvidenceAuthority;
  const commit = job.executionEvidenceCommit;
  const failed = result.providerExecutionFailure;
  if (!expected || !commit?.stateVersionId || !/^sha256:[a-f0-9]{64}$/.test(result.stateDigest ?? "") ||
      (failed && (failed.kind !== "provider_execution_failed" || failed.statePersistence !== "persisted"))) return false;
  const evidence = assertRunExecutionEvidence(result.executionEvidence);
  const committedAt = Date.parse(evidence.committedAt);
  if (job.applyRun.startedAt === undefined || !Number.isFinite(committedAt) ||
      committedAt < job.applyRun.startedAt || committedAt > Date.now()) return false;
  const actual = evidence.commit;
  if (actual.stateVersionId !== commit.stateVersionId || evidence.runId !== input.runId ||
      evidence.receipt.operationId !== input.runId || evidence.planRunId !== input.planRunId ||
      evidence.action !== input.phase || evidence.outcome !== (failed ? "provider_failed_state_persisted" : "committed") ||
      evidence.plan.digest !== job.planRun.planDigest || evidence.plan.artifactDigest !== job.planArtifact.digest ||
      evidence.authority.runnerProfileId !== input.profileId || evidence.authority.executorId !== input.executorId ||
      evidence.authority.runnerArtifact.digest !== input.imageDigest) return false;
  for (const key of ["controllerArtifact", "runnerArtifact", "executorArtifact"] as const) {
    if (!expected[key].immutable || !evidence.authority[key].immutable ||
        evidence.authority[key].digest !== expected[key].digest) return false;
  }
  if (failed) return !("outputId" in actual || "destroyed" in actual);
  return input.phase === "apply"
    ? "outputId" in actual && "outputId" in commit && actual.outputId === commit.outputId
    : "destroyed" in actual && "destroyed" in commit && !result.outputs && !result.rawOutputRef;
}

async function observe(
  runner: OpenTofuRunner, input: ConnectionRunnerInvocation, job: OpenTofuApplyJob | OpenTofuDestroyJob,
): Promise<OpenTofuApplyResult | undefined> {
  const { stateScope } = job;
  const { runId, phase } = input;
  if (!stateScope || stateScope.subject?.kind !== "capsule" || stateScope.subject.id !== input.capsuleId ||
      stateScope.workspaceId !== input.workspaceId || job.applyRun.id !== runId || job.planRun.id !== input.planRunId ||
      job.applyRun.planRunId !== input.planRunId || job.runnerProfile.id !== input.profileId ||
      job.applyRun.operation !== job.planRun.operation || (phase === "destroy") !== (job.applyRun.operation === "destroy") ||
      job.applyRun.workspaceId !== input.workspaceId || job.applyRun.capsuleId !== input.capsuleId ||
      job.applyRun.createdBy !== input.requestedBy || job.applyRun.runnerProfileId !== input.profileId ||
      job.runnerProfile.executorId !== input.executorId || job.lifecycleActions?.length ||
      job.privateRunFileSlots?.length || job.privateRunFiles?.length || job.operatorModule) return;
  if (phase === "destroy") {
    const command = await readCommittedLocalDestroyProbe(runner, { runId, stateScope });
    const probe = command && readCommittedApplyReceiptProbeCommand(command, runId);
    if (!probe?.settlementOnly || probe.runner !== runner || await probe.inspect("destroy") !== "completed") return;
    const observed = await probe.read({ stateScope });
    return observed && matches(job, input, observed.result) ? observed.result : undefined;
  }
  if (phase !== "apply" || !job.rawOutputRef) return;
  const rawOutputRef = job.rawOutputRef;
  let recovered: OpenTofuApplyResult | undefined;
  await withCommittedLocalApplyRecovery(runner, { runId, stateScope }, async (command) => {
    const receipt = readCommittedApplyReceiptCommand(command, runner, runId);
    if (!receipt || !matches(job, input, receipt.result)) return;
    const confirmed = await receipt.confirm(rawOutputRef);
    if (confirmed.stateDigest === receipt.result.stateDigest && matches(job, input, confirmed) &&
        (confirmed.providerExecutionFailure || confirmed.rawOutputRef === rawOutputRef)) recovered = confirmed;
  });
  return recovered;
}

/** The connection adapter calls exactly one of these three methods. No second
 * mutation, credential mint or container start is permitted on a lost reply. */
export function dockerMutationTransport(runner: OpenTofuRunner, input: ConnectionRunnerInvocation): OpenTofuRunner {
  if (input.phase === "plan") return runner;
  if (runner.connectionTarget) throw new Error("A Docker transport cannot be another connection Runner");
  return {
    plan: (job, control) => runner.plan(job, control),
    apply: async (job, control) => {
      try { return await runner.apply(job, control); }
      catch (error) {
        const result = await observe(runner, input, job).catch(() => undefined);
        if (!result) throw error;
        return result;
      }
    },
    ...(runner.destroy ? { destroy: async (job, control) => {
      try { return await runner.destroy!(job, control); }
      catch (error) {
        const result = await observe(runner, input, job).catch(() => undefined);
        if (!result) throw error;
        return result;
      }
    } } : {}),
  };
}
