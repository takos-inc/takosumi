import type { ListOpenGitInstallPlansResponse } from "takosumi-contract";
import { appOwnershipAvailable, BASE, legacyWorkspaceFor404 } from "./control-api-core.ts";
import { controlFetch, type RequestOpts } from "./control-transport.ts";

/** Optional public IDs on the same collection that accepts this install.
 * Reading settings must never bootstrap a Workspace or fetch internal profiles. */
export async function listInstallRunnerProfileIds(
  workspaceId: string | undefined,
  scope: Pick<RequestOpts, "isCurrent" | "signal"> = {},
): Promise<readonly string[]> {
  const personal = await appOwnershipAvailable(scope.signal);
  const legacyId = personal ? undefined : await legacyWorkspaceFor404(workspaceId, scope);
  if (!personal && !legacyId) return [];
  const prefix = legacyId ? `${BASE}/workspaces/${encodeURIComponent(legacyId)}` : BASE;
  const body = await controlFetch<Partial<ListOpenGitInstallPlansResponse>>(
    `${prefix}/install-plans?open=1&runnerProfiles=1`, { ...scope, cache: "no-store" },
  );
  const ids = body.runnerProfileIds;
  if (!Array.isArray(ids)) return [];
  return [...new Set(ids.filter((id): id is string =>
    typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(id)
  ))];
}
