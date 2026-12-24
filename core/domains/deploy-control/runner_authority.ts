import type { RunnerProfile } from "@takosumi/internal/deploy-control-api";
import { customerExecutorPin } from "./connection_runner.ts";
import type { OpenTofuRunner } from "./runner_contract.ts";
import { DEFAULT_OPENTOFU_RUNNER_PROFILE_ID } from "./runner_profiles.ts";

type Authority = NonNullable<RunnerProfile["executionEvidenceAuthority"]>;

// Only a live, independently approved customer binding can specialize the
// release. Never inherit controller or relay identities from a profile.
export function releaseAuthorityForRunner(
  release: Authority,
  profile: RunnerProfile,
  runner: OpenTofuRunner | undefined,
  defaultProfileId: string,
): Authority {
  const executor = profile.executionEvidenceAuthority?.executorArtifact;
  if (profile.id === defaultProfileId || profile.id === DEFAULT_OPENTOFU_RUNNER_PROFILE_ID ||
      profile.lifecycle.state !== "active" || profile.availability.state !== "available" ||
      !executor || executor.immutable !== true || executor.digest !== customerExecutorPin(runner, profile)) {
    return release;
  }
  return { ...release, executorArtifact: { ...release.executorArtifact, digest: executor.digest } };
}
