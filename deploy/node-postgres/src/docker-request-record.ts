import type { SqlClient } from "../../../core/adapters/storage/sql.ts";
import type { ConnectionRunnerInvocation } from "../../../core/domains/deploy-control/connection_runner.ts";
import { stableJsonDigest } from "../../../core/shared/runtime/digest.ts";
import type { RunnerRequestObservation, RunnerRequestObserver } from "./runner-request-clock.ts";

function closed(event: RunnerRequestObservation, input: ConnectionRunnerInvocation) {
  return event?.runId === input.runId && event.action === input.phase && event.outcome === "response" &&
    Number.isSafeInteger(event.startedAt) && event.startedAt > 0 &&
    typeof event.elapsedNs === "string" && /^[1-9][0-9]{0,17}$/.test(event.elapsedNs);
}

// Capture only the single request made by this dispatch. An unrelated,
// duplicate or interrupted observation leaves the execution unmeasured.
export function dockerRequestRecorder(input: ConnectionRunnerInvocation) {
  // Docker's request clock and historical receipt query are Plan/Apply/Destroy
  // only. Source and compatibility checks need their own durable scoped claim.
  if (input.phase === "source_sync" || input.phase === "compatibility_check")
    throw new Error("Docker source request is not admitted");
  const action = input.phase;
  let accepting = true;
  let count = 0;
  let event: RunnerRequestObservation | undefined;
  const observe: RunnerRequestObserver = (value) => {
    if (!accepting || count !== 1 || !closed(value, input)) return;
    event = {
      runId: input.runId, action, outcome: "response",
      startedAt: value.startedAt, elapsedNs: value.elapsedNs,
    };
  };
  return {
    begin() { count++; return observe; },
    finish(startedAt: number, dispatchMs: number) {
      accepting = false;
      if (count !== 1 || !event || event.startedAt < startedAt - 1 ||
          Number(event.elapsedNs) / 1e6 > dispatchMs ||
          event.startedAt + Number(event.elapsedNs) / 1e6 > startedAt + dispatchMs + 2) return null;
      return event;
    },
  };
}

// Integrity check for accidental record drift, not authentication. Only the
// operator may write this table. No approval or lease token is persisted.
export async function sealDockerRequest(
  attempt: string, invocationDigest: string, approvalDigest: string, observation: RunnerRequestObservation,
) {
  const seal = await stableJsonDigest(["docker-request-v1", attempt, invocationDigest, approvalDigest, observation]);
  return { observation, seal };
}

// The caller reconstructs the expected assignment from its trusted records.
// The launch row alone cannot authorize a charge. Require a terminal Run,
// released lease, matching Plan and unchanged funding before returning time.
export async function readDockerRequest(client: SqlClient, input: ConnectionRunnerInvocation) {
  if (input.phase === "source_sync" || input.phase === "compatibility_check") return null;
  const action = input.phase;
  const digest = await stableJsonDigest(input);
  const result = await client.query<{
    docker_attempt: string;
    approval_digest: string;
    docker_request: Awaited<ReturnType<typeof sealDockerRequest>>;
  }>(
    `select l.docker_attempt, l.approval_digest, l.docker_request
     from takosumi_connection_runner_launches l
     join takosumi_runs r on r.id=l.run_id
     join takosumi_runs p on p.id=$4 and p.space_id=r.space_id and p.installation_id=r.installation_id
     where l.run_id=$1 and l.invocation_digest=$2 and l.docker_image=$3
       and l.docker_state='removed' and l.docker_request is not null
       and r.space_id=$5 and r.installation_id=$6 and r.lease_token is null
       and r.status='succeeded' and r.run_json->>'status'=r.status
       and r.run_json->>'id'=r.id and r.run_json->>'runnerProfileId'=$7
       and r.run_json->>'workspaceId'=r.space_id and r.run_json->>'capsuleId'=r.installation_id
       and r.run_json->>'createdBy'=$8
       and p.status='succeeded' and p.run_json->>'status'=p.status and p.lease_token is null
       and p.run_json->>'id'=p.id and p.run_json->>'runnerProfileId'=$7
       and p.run_json#>>'{runnerAssignment,runnerProfileId}'=$7
       and p.run_json#>>'{runnerAssignment,executorId}'=$9
       and p.run_json#>'{runnerAssignment,connectionBacked}'='true'::jsonb
       and p.run_json#>'{runnerAssignment,selfManaged}'=to_jsonb($10::boolean)
       and p.kind in ('plan','destroy_plan','drift_check')
       and (($11='plan' and r.id=p.id) or (r.run_json->>'planRunId'=p.id and p.run_json->>'appliedApplyRunId'=r.id
         and p.run_json->>'operation'=r.run_json->>'operation'
         and (($11='apply' and r.kind='apply') or ($11='destroy' and r.kind='destroy_apply'))))`,
    [input.runId, digest, input.imageDigest, input.planRunId, input.workspaceId, input.capsuleId,
      input.profileId, input.requestedBy, input.executorId, input.computeProvider !== "operator", input.phase],
  );
  const row = result.rows[0];
  if (!row || !closed(row.docker_request?.observation, input)) return null;
  const expected = await sealDockerRequest(row.docker_attempt, digest, row.approval_digest, row.docker_request.observation);
  if (expected.seal !== row.docker_request.seal) return null;
  const { startedAt, elapsedNs } = row.docker_request.observation;
  return { attempt: row.docker_attempt, invocationDigest: digest, observation: {
    runId: input.runId, action, outcome: "response" as const, startedAt, elapsedNs,
  }};
}
