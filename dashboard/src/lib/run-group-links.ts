import type { Run } from "./control-api.ts";

/** A member link carries only its originating group, never a return URL. */
export function runGroupMemberHref(runId: string, groupId: string): string {
  const query = new URLSearchParams({ from: "run-group", group: groupId });
  return `/runs/${encodeURIComponent(runId)}?${query}`;
}

/** Accept the return hint only when the authorized Run names that exact group. */
export function runGroupReturnHref(
  run: Pick<Run, "runGroupId"> | undefined,
  search: string,
): string | undefined {
  const groupId = run?.runGroupId;
  if (!groupId || groupId.length > 256) return undefined;
  const params = new URLSearchParams(search);
  const origins = params.getAll("from");
  const groups = params.getAll("group");
  if (origins.length !== 1 || origins[0] !== "run-group" ||
    groups.length !== 1 || groups[0] !== groupId) return undefined;
  return `/run-groups/${encodeURIComponent(groupId)}`;
}
