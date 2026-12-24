import { dockerStartupRecovery, type DockerReceiptRecovery } from "./docker-startup-recovery.ts";
import { claimConnectionLaunch, type LaunchApproval } from "./connection-launch.ts";
import type { SqlClient } from "../../../core/adapters/storage/sql.ts";
import type { RunnerProfile } from "@takosumi/internal/deploy-control-api";
import {
  createConnectionRunner, DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID, OpenTofuControllerError,
  type ConnectionRunnerHost, type ConnectionRunnerTarget, type OpenTofuRunnerExecutorRegistry,
} from "../../../core/domains/deploy-control/mod.ts";

/** Operator code supplies the launcher. Connection and app records always come from the service. */
export interface ConnectionRunnerRegistration {
  readonly target: ConnectionRunnerTarget;
  readonly dockerRecovery?: DockerReceiptRecovery;
  readonly profile: Omit<RunnerProfile, "id" | "executorId">;
  readonly host: Omit<ConnectionRunnerHost<LaunchApproval>, "getConnection" | "getOwnership">;
}

export async function composeConnectionRunners(
  registrations: readonly ConnectionRunnerRegistration[],
  profiles: readonly RunnerProfile[],
  executors: OpenTofuRunnerExecutorRegistry | undefined,
  records: { readonly sqlClient: SqlClient } & Pick<ConnectionRunnerHost, "getConnection" | "getOwnership">,
) {
  const runnerProfiles = profiles.map((profile) => ({ ...profile }));
  const runnerExecutors = new Map(executors);
  const reserved = new Set([DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID, ...runnerExecutors.keys(),
    ...runnerProfiles.map((profile) => profile.executorId)]);
  const unavailable: string[] = [];
  const dockerRecoveries = new Map<string, ReturnType<typeof dockerStartupRecovery>>();
  for (const { target, profile, host, dockerRecovery } of registrations) {
    const { executorId } = target;
    const artifact = profile.executionEvidenceAuthority?.runnerArtifact;
    if (reserved.has(executorId) || !artifact?.immutable || artifact.digest !== target.imageDigest ||
        !/^sha256:[a-f0-9]{64}$/.test(target.imageDigest) ||
        [executorId, target.connectionId, target.workspaceId, target.ownerAccountId].some((id) => !id || id !== id.trim())) {
      throw new TypeError("Invalid or conflicting connection Runner registration");
    }
    reserved.add(executorId);
    let binding;
    try {
      binding = await createConnectionRunner<LaunchApproval>(target, {
        ...(host.imagePolicy ? { imagePolicy: host.imagePolicy } : {}),
        getConnection: (id) => records.getConnection(id),
        getOwnership: (id) => records.getOwnership(id),
        canRunInWorkspace: (account, workspace) => host.canRunInWorkspace(account, workspace),
        authorize: (invocation, control) => host.authorize(invocation, control),
        withIsolatedRunner: async (invocation, control, dispatch, approval) => {
          await claimConnectionLaunch(records.sqlClient, invocation, control, approval);
          return host.withIsolatedRunner(invocation, control, dispatch, approval);
        },
      });
    } catch (error) {
      // One withdrawn customer connection must not prevent other accounts from starting.
      if (!(error instanceof OpenTofuControllerError) ||
          (error.details as { reason?: string } | null)?.reason !== "runner_connection_unavailable") throw error;
      unavailable.push(executorId);
      continue;
    }
    runnerProfiles.push({ ...profile, id: binding.profileId, executorId });
    runnerExecutors.set(executorId, binding.runner);
    if (dockerRecovery) {
      dockerRecoveries.set(binding.profileId, dockerStartupRecovery(records.sqlClient, target, binding, dockerRecovery));
    }
  }
  return { runnerProfiles, runnerExecutors, unavailable, dockerRecoveries };
}
