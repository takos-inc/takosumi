import {
  ControlApiError,
  getStateVersion,
  isMissingControlRoute,
  listStateVersions,
  type PublicStateVersion,
  type Run,
} from "./control-api.ts";

export interface AppliedRunStateVersionKey {
  readonly runId: string;
  readonly capsuleId: string;
  readonly workspaceId?: string;
  readonly environment?: string;
  readonly stateVersionId?: string;
}

export interface AppliedRunStateVersionReaders {
  readonly getStateVersion: typeof getStateVersion;
  readonly listStateVersions: (
    capsuleId: string,
    options?: { readonly signal?: AbortSignal; readonly isCurrent?: () => boolean; readonly reuseRecentSharedAuthProbe?: boolean },
  ) => Promise<readonly PublicStateVersion[]>;
}

const defaultReaders: AppliedRunStateVersionReaders = { getStateVersion, listStateVersions };

/** A receipt is useful only when it names this successful Apply and its Plan. */
export function committedStateVersionIdForApply(run: Run | undefined): string | undefined {
  const evidence = run?.executionEvidence;
  if (run?.type !== "apply" || run.status !== "succeeded" || !run.planRunId ||
    evidence?.action !== "apply" || evidence.outcome !== "committed" ||
    evidence.runId !== run.id || evidence.planRunId !== run.planRunId) return undefined;
  const id = evidence.commit?.stateVersionId;
  return typeof id === "string" && id.trim().length > 0 ? id : undefined;
}

function versionMatches(version: PublicStateVersion, key: AppliedRunStateVersionKey): boolean {
  return (key.stateVersionId === undefined || version.id === key.stateVersionId) &&
    version.createdByRunId === key.runId && version.capsuleId === key.capsuleId &&
    (key.workspaceId === undefined || version.workspaceId === key.workspaceId) &&
    (key.environment === undefined || version.environment === key.environment) &&
    Number.isSafeInteger(version.generation) && version.generation > 0;
}

/**
 * Prefer the exact immutable receipt. An absent record can lag a terminal Run;
 * only an absent *route* falls back to the paged legacy history endpoint.
 */
export async function readAppliedRunStateVersion(
  key: AppliedRunStateVersionKey,
  readers: AppliedRunStateVersionReaders = defaultReaders,
  options: { readonly signal?: AbortSignal; readonly isCurrent?: () => boolean; readonly reuseRecentSharedAuthProbe?: boolean } = {},
): Promise<PublicStateVersion | undefined> {
  if (key.stateVersionId) {
    try {
      const version = await readers.getStateVersion(key.stateVersionId, options);
      if (!versionMatches(version, key)) {
        throw new ControlApiError(502, "invalid_state_version_response", "State version did not match this Apply.");
      }
      return version;
    } catch (error) {
      if (!isMissingControlRoute(error)) {
        if (error instanceof ControlApiError && error.status === 404 && error.code === "not_found") return undefined;
        throw error;
      }
    }
  }
  const versions = await readers.listStateVersions(key.capsuleId, options);
  const version = versions.find((row) => row.createdByRunId === key.runId);
  if (version && !versionMatches(version, key)) {
    throw new ControlApiError(502, "invalid_state_version_response", "State version did not match this Apply.");
  }
  return version;
}
