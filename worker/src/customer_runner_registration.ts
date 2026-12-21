import { executionEvidenceAuthorityFromEnv } from "./deploy_control_seam.ts";
import { enrolledRemoteConnection } from "./remote_connection_runner.ts";
import type { CloudflareWorkerEnv, RunnerHostComposition } from "./bindings.ts";
import type { D1RunnerRegistration, proposeD1CustomerRunner } from "./d1_connection_runner.ts";
import {
  assertRunnerProfileCatalog, DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
} from "../../core/domains/deploy-control/runner_profiles.ts";

type ApprovedTarget = Awaited<ReturnType<typeof proposeD1CustomerRunner>>;
type Host = D1RunnerRegistration["host"];
type Registration = {
  readonly approved: ApprovedTarget;
  readonly profile: Omit<D1RunnerRegistration["profile"], "executionEvidenceAuthority">;
  readonly remote: Omit<Parameters<typeof enrolledRemoteConnection>[1], "profileId" | "imageDigest">;
  readonly imagePolicy: NonNullable<Host["imagePolicy"]>;
  readonly canRunInWorkspace: Host["canRunInWorkspace"];
  readonly authorize: Host["authorize"];
};

/** Private Worker entrypoint for both the API and RunOwner. Only consume
 * reviewed pins here. D1 resolution will withhold a rotated connection. */
export function customerRunnerComposition(
  env: CloudflareWorkerEnv, registrations: readonly Registration[],
): RunnerHostComposition {
  const release = executionEvidenceAuthorityFromEnv(env);
  if (!release) throw Error("Customer Runner requires release pins");
  const reserved = new Set([DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID]);
  const profiles = [];
  const connectionRunners = [];
  for (const registration of registrations) {
    const { profileId, target } = registration.approved;
    const { executorId, imageDigest } = target;
    if (reserved.has(executorId) || target.computeProvider !== undefined ||
        !/^sha256:[a-f0-9]{64}$/.test(imageDigest) || !registration.imagePolicy ||
        typeof registration.remote.contextForRun !== "function") throw Error("Invalid customer Runner registration");
    reserved.add(executorId);
    const host = {
      ...enrolledRemoteConnection(env, { ...registration.remote, profileId, imageDigest }),
      imagePolicy: registration.imagePolicy,
      canRunInWorkspace: registration.canRunInWorkspace,
      authorize: registration.authorize,
    };
    connectionRunners.push({ target: Object.freeze({ ...target }), host });
    profiles.push({
      ...registration.profile, id: profileId, executorId,
      executionEvidenceAuthority: {
        ...release, executorArtifact: { digest: imageDigest as `sha256:${string}`, immutable: true as const },
      },
    });
  }
  assertRunnerProfileCatalog(profiles, { rejectUnknownKeys: true });
  return { profiles, connectionRunners };
}
