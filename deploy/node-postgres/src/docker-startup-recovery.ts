import type { ApplyRun, DispatchStateScope } from "@takosumi/internal/deploy-control-api";
import type { SqlClient } from "../../../core/adapters/storage/sql.ts";
import type { ConnectionRunnerTarget, OpenTofuRunner } from "../../../core/domains/deploy-control/mod.ts";
import {
  committedApplyReceiptCommand, committedApplyReceiptProbeCommand,
  readCommittedApplyReceiptCommand, readCommittedApplyReceiptProbeCommand,
  type CommittedApplyReceiptCommand, type CommittedApplyReceiptProbeCommand,
} from "../../../core/domains/deploy-control/committed_apply_receipt.ts";
import { stableJsonDigest } from "../../../core/shared/runtime/digest.ts";
import { recoverDockerRunner } from "./docker-connection-runner.ts";
import { readCommittedLocalDestroyProbe, withCommittedLocalApplyRecovery } from "./local-apply-recovery-capability.ts";

export interface DockerReceiptRecovery {
  /** Local adapter over the same authenticated State store as the dispatch. */
  readonly reader: OpenTofuRunner;
  readonly command?: Parameters<typeof recoverDockerRunner>[2];
}
type ReceiptOnly = { committedApplyReceipt: CommittedApplyReceiptCommand } |
  { committedApplyReceiptProbe: CommittedApplyReceiptProbeCommand };

/** Bind a local receipt to the registered executor only after matching the
 * original durable launch. The ordinary Core consumer owns all settlement. */
export function dockerStartupRecovery(
  client: SqlClient, target: ConnectionRunnerTarget,
  binding: { runner: OpenTofuRunner; profileId: string; connectionRevision: string },
  recovery: DockerReceiptRecovery,
) {
  const { reader, command } = recovery;
  const { connectionId, ownerAccountId, workspaceId, executorId, imageDigest } = target;
  return async (runner: OpenTofuRunner, run: ApplyRun, stateScope: DispatchStateScope,
    consume: (receipt: ReceiptOnly) => Promise<void>) => {
    if (runner !== binding.runner || reader === runner || run.runnerProfileId !== binding.profileId ||
        run.workspaceId !== workspaceId || !run.createdBy || !run.capsuleId ||
        stateScope.workspaceId !== workspaceId || stateScope.subject?.kind !== "capsule" ||
        stateScope.subject.id !== run.capsuleId) return;
    const phase = run.operation === "destroy" ? "destroy" : "apply";
    const digest = await stableJsonDigest({
      connectionId, ownerAccountId, workspaceId, executorId, imageDigest, phase,
      ...(target.computeProvider === "operator" ? { computeProvider: "operator" } : {}),
      runId: run.id, planRunId: run.planRunId, capsuleId: run.capsuleId, requestedBy: run.createdBy,
      profileId: binding.profileId, connectionRevision: binding.connectionRevision,
    });
    const { rows } = await client.query<{ docker_attempt: string }>(
      `select docker_attempt from takosumi_connection_runner_launches
       where run_id=$1 and invocation_digest=$2 and docker_image=$3
         and docker_state in ('dispatched','retiring','removed')`, [run.id, digest, imageDigest]);
    const attempt = rows[0]?.docker_attempt;
    if (!attempt) return;
    const input = { runId: run.id, stateScope, localOnly: true as const };
    let stateDigest: string | undefined;
    if (phase === "destroy") {
      const sealed = await readCommittedLocalDestroyProbe(reader, input);
      const probe = sealed && readCommittedApplyReceiptProbeCommand(sealed, run.id);
      if (!probe?.settlementOnly || probe.runner !== reader) return;
      await consume({ committedApplyReceiptProbe: committedApplyReceiptProbeCommand({
        runner, runId: run.id, settlementOnly: true, inspect: probe.inspect,
        read: async (allocation) => {
          const observed = await probe.read(allocation);
          stateDigest = observed?.result.stateDigest;
          return observed;
        },
      }) });
    } else {
      await withCommittedLocalApplyRecovery(reader, input, async (sealed) => {
        const receipt = readCommittedApplyReceiptCommand(sealed, reader, run.id);
        if (!receipt) return;
        stateDigest = receipt.result.stateDigest;
        await consume({ committedApplyReceipt: committedApplyReceiptCommand({ ...receipt, runner }) });
      });
    }
    if (!stateDigest || !/^sha256:[a-f0-9]{64}$/.test(stateDigest)) return;
    // A successful callback alone is not proof of settlement. Require the
    // terminal lease release and the exact State pointer written by Core.
    const settled = await client.query(
      `update takosumi_connection_runner_launches l set docker_state='retiring'
       from takosumi_runs r join takosumi_state_versions s on s.id=r.run_json->>'stateVersionId'
       where l.run_id=$1 and l.docker_attempt=$2 and l.invocation_digest=$3 and l.docker_image=$4
         and l.docker_state in ('dispatched','retiring') and r.id=l.run_id and r.lease_token is null
         and r.status in ('succeeded','failed') and r.run_json->>'status'=r.status
         and r.run_json->>'planRunId'=$5 and r.run_json->>'runnerProfileId'=$6
         and r.run_json#>>'{executionEvidence,runId}'=r.id
         and r.run_json#>>'{executionEvidence,commit,stateVersionId}'=s.id
         and s.space_id=$7 and s.installation_id=$8 and s.environment=$9 and s.generation=$10
         and s.snapshot_json->>'createdByRunId'=r.id and s.snapshot_json->>'stateRef'=$11
         and s.snapshot_json->>'digest'=$12 returning l.run_id`,
      [run.id, attempt, digest, imageDigest, run.planRunId, binding.profileId, workspaceId,
        run.capsuleId, stateScope.environment, stateScope.generation, stateScope.stateRef, stateDigest]);
    if (settled.rows.length === 1) await recoverDockerRunner(client, run.id, command);
  };
}
