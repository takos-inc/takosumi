import {
  committedApplyReceiptProbeCommand, readCommittedApplyReceiptProbeCommand,
  type CommittedApplyReceiptProbeCommand,
} from "../../core/domains/deploy-control/committed_apply_receipt.ts";
import type { ConnectionRunnerInvocation, ConnectionRunnerTarget } from "../../core/domains/deploy-control/connection_runner.ts";
import type { OpenTofuRunner, OpenTofuRunnerExecutorRegistry } from "../../core/domains/deploy-control/runner_contract.ts";
import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import type { D1Database } from "./bindings.ts";
import type { D1RunnerRegistration } from "./d1_connection_runner.ts";
import { storedOwnerDatabase } from "./stored-object-owner-resolver.ts";

type Launcher = D1RunnerRegistration["host"]["withIsolatedRunner"];
type Reader = (runId: string) => Promise<CommittedApplyReceiptProbeCommand>;
const readers = new WeakMap<Launcher, Reader>();
const assignments = new WeakMap<OpenTofuRunner, {
  target: ConnectionRunnerTarget; revision: string; profileId: string; reader?: Reader;
}>();

// Only trusted host code can associate a receipt store with a launcher.
// Reconstruct the association on each service startup, never from Run JSON.
export function registerConnectionReader(launcher: Launcher, reader: Reader) {
  readers.set(launcher, reader);
}

export function bindConnectionReader(
  runner: OpenTofuRunner, target: ConnectionRunnerTarget, revision: string, profileId: string, launcher: Launcher,
) {
  assignments.set(runner, { target: { ...target }, revision, profileId, reader: readers.get(launcher) });
}

type Claim = { digest: string; workspace: string; capsule: string; plan: string;
  requester: string; profile: string; phase: string };

// A claimed Run may only settle. Even an absent or unreadable receipt can
// never fall through to ordinary execution, another host or a new approval.
export async function connectionReceiptProbe(
  db: D1Database, executors: OpenTofuRunnerExecutorRegistry, runId: string, workspaceId: string,
): Promise<CommittedApplyReceiptProbeCommand | "hold" | undefined> {
  const query = () => storedOwnerDatabase(db).prepare(`select l.invocation_digest as digest,
    r.space_id as workspace, r.installation_id as capsule, r.type as phase,
    json_extract(r.run_json,'$.planRunId') as plan, json_extract(r.run_json,'$.createdBy') as requester,
    json_extract(r.run_json,'$.runnerProfileId') as profile
    from connection_runner_launches l join runs r on r.id=l.run_id
    where l.run_id=? and r.status='running'`).bind(runId).first<Claim>();
  const row = await query().catch(() => {
    // An ambiguous read is neither permission to execute nor a Run failure.
    console.warn("Connection Runner claim lookup unavailable");
    return "hold" as const;
  });
  if (row === "hold") return row;
  if (!row) return undefined;
  if (workspaceId !== row.workspace || !["apply", "destroy_apply"].includes(row.phase))
    throw new Error("Invalid connection receipt scope");
  const phase = row.phase === "apply" ? "apply" : "destroy";
  for (const runner of executors.values()) {
    const binding = assignments.get(runner);
    if (!binding || binding.profileId !== row.profile) continue;
    const { connectionId, ownerAccountId, executorId, imageDigest, computeProvider } = binding.target;
    const invocation: ConnectionRunnerInvocation = {
      connectionId, ownerAccountId, workspaceId, executorId, imageDigest, runId, phase,
      ...(computeProvider === "operator" ? { computeProvider } : {}),
      capsuleId: row.capsule, planRunId: row.plan, requestedBy: row.requester,
      profileId: row.profile, connectionRevision: binding.revision,
    };
    const digest = await stableJsonDigest(invocation);
    const matches = (current: Claim | null) => current?.digest === digest && current.workspace === workspaceId &&
      current.capsule === row.capsule && current.plan === row.plan && current.requester === row.requester &&
      current.profile === row.profile && current.phase === row.phase;
    let receipt: ReturnType<typeof readCommittedApplyReceiptProbeCommand>;
    return committedApplyReceiptProbeCommand({
      runner, runId, settlementOnly: true,
      async inspect(action) {
        receipt = undefined;
        if (!binding.reader || action !== phase || binding.target.workspaceId !== workspaceId || !matches(row)) return "hold";
        const candidate = readCommittedApplyReceiptProbeCommand(await binding.reader(runId), runId);
        if (await candidate?.inspect(action) !== "completed") return "hold";
        receipt = candidate;
        return "completed";
      },
      async read(allocation) {
        if (!receipt || allocation.stateScope.workspaceId !== workspaceId ||
          allocation.stateScope.subject?.kind !== "capsule" || allocation.stateScope.subject.id !== row.capsule) return;
        const result = await receipt.read(allocation);
        if (result?.admittedExecutionAuthority?.executorArtifact.digest !== imageDigest ||
            !result.admittedExecutionAuthority.executorArtifact.immutable || !matches(await query())) return;
        return result;
      },
    });
  }
  return "hold";
}
