import type { RunnerProfile } from "@takosumi/internal/deploy-control-api";
import { DEFAULT_OPENTOFU_RUNNER_PROFILE_ID, executionEvidenceAuthoritiesEqual } from "../../core/domains/deploy-control/runner_profiles.ts";
import type { RunnerHostComposition } from "./bindings.ts";

type Catalog = {
  readonly runnerProfiles?: readonly RunnerProfile[];
  readonly defaultRunnerProfileId?: string;
  readonly connectionRunners?: RunnerHostComposition["connectionRunners"];
};

/** Structural admission only. Core requires the live D1 binding's independent
 * image and launch checks before accepting the executor identity. */
export function registeredCustomerOverride(
  profile: RunnerProfile,
  release: NonNullable<RunnerProfile["executionEvidenceAuthority"]>,
  catalog: Catalog,
): boolean {
  const authority = profile.executionEvidenceAuthority;
  const registration = catalog.connectionRunners?.find(item => item.target.executorId === profile.executorId);
  if (!registration || !authority || profile.id === DEFAULT_OPENTOFU_RUNNER_PROFILE_ID ||
      profile.id === catalog.defaultRunnerProfileId ||
      !catalog.runnerProfiles?.some(item => item.id === profile.id && item.executorId === profile.executorId)) return false;
  const { target, host } = registration;
  return (target.computeProvider === undefined || target.computeProvider === "customer") &&
    typeof host.imagePolicy?.verify === "function" && typeof host.launchVerifier?.verify === "function" &&
    host.launchVerifier.profileId === profile.id && host.launchVerifier.imageDigest === target.imageDigest &&
    target.imageDigest === authority.executorArtifact.digest &&
    executionEvidenceAuthoritiesEqual(authority, {
      ...release, executorArtifact: { ...release.executorArtifact, digest: authority.executorArtifact.digest },
    });
}

// A rotated or revoked connection no longer resolves to the enrolled
// profile. Keep unrelated profiles available without seeding a stale pin.
export function resolvedRunnerProfiles(
  catalog: Catalog & Pick<RunnerHostComposition, "executionEvidenceAuthority">,
  executors: RunnerHostComposition["executors"],
): readonly RunnerProfile[] | undefined {
  return catalog.runnerProfiles?.filter(profile =>
    executors?.has(profile.executorId) || !catalog.executionEvidenceAuthority ||
    !registeredCustomerOverride(profile, catalog.executionEvidenceAuthority, catalog)
  );
}
