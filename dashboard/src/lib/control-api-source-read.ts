/**
 * Lightweight control-plane read clients for InstallConfig and Source records.
 *
 * Kept separate from `control-api-install.ts` so routes that only read a
 * single InstallConfig or Source never pull `git-revision-plan.ts`,
 * `git-plan-reconcile.ts`, `source-snapshot-wait.ts`, or `control-api-runs.ts`.
 */

import { controlFetch, type RequestOpts } from "./control-transport.ts";
import {
  BASE,
  ControlApiError,
  isRecord,
  type InstallConfig,
  type Source,
} from "./control-api-core.ts";

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSourceResponse(value: unknown): value is Source {
  if (!isRecord(value)) return false;
  return (
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.workspaceId) &&
    isNonEmptyString(value.name) &&
    isNonEmptyString(value.url) &&
    isNonEmptyString(value.defaultRef) &&
    isNonEmptyString(value.defaultPath) &&
    (value.authConnectionId === undefined ||
      isNonEmptyString(value.authConnectionId)) &&
    (value.status === "active" ||
      value.status === "disabled" ||
      value.status === "error") &&
    typeof value.autoSync === "boolean" &&
    isNonEmptyString(value.createdAt) &&
    isNonEmptyString(value.updatedAt)
  );
}

export function decodeSourceEnvelope(body: unknown): Source {
  if (!isRecord(body) || !isSourceResponse(body.source)) {
    throw new ControlApiError(
      502,
      "invalid_source_response",
      "Source returned an invalid response.",
    );
  }
  return body.source;
}

export type GetInstallConfigOptions = {
  readonly signal?: AbortSignal;
  readonly isCurrent?: () => boolean;
  readonly reuseRecentSharedAuthProbe?: boolean;
};

export function getInstallConfig(
  id: string,
  options?: GetInstallConfigOptions,
): Promise<InstallConfig>;
export function getInstallConfig(
  id: string,
  options?: object,
): Promise<InstallConfig>;
export async function getInstallConfig(
  id: string,
  options?: object,
): Promise<InstallConfig> {
  const signal = isRecord(options)
    ? (options.signal as AbortSignal | undefined)
    : undefined;
  const isCurrent =
    isRecord(options) && typeof options.isCurrent === "function"
      ? (options.isCurrent as () => boolean)
      : undefined;
  const body = await controlFetch<{ installConfig: InstallConfig }>(
    `${BASE}/capsule-configs/${encodeURIComponent(id)}`,
    {
      signal,
      isCurrent,
      reuseRecentSharedAuthProbe:
        isRecord(options) && options.reuseRecentSharedAuthProbe === true,
    },
  );
  return body.installConfig;
}

export async function getSource(
  sourceId: string,
  options: Pick<RequestOpts, "isCurrent" | "signal"> = {},
): Promise<Source> {
  const body = await controlFetch<unknown>(
    `${BASE}/sources/${encodeURIComponent(sourceId)}`,
    options,
  );
  return decodeSourceEnvelope(body);
}
