import type { Workspace } from "../../../lib/control-api-core.ts";

/** Choose only a Workspace returned for this account; never trust browser persistence alone. */
export function runnerSettingsWorkspaceId(
  workspaces: readonly Pick<Workspace, "id" | "type" | "ownerUserId" | "archivedAt">[],
  explicitId: string,
  currentId: string,
  subject: string,
): string {
  const available = workspaces.filter((workspace) => !workspace.archivedAt &&
    typeof workspace.id === "string" && workspace.id.length > 0);
  const contains = (id: string) => available.some((workspace) => workspace.id === id);
  // A removed explicit choice must stop, not silently switch the registration scope.
  if (explicitId) return contains(explicitId) ? explicitId : "";
  if (currentId && contains(currentId)) return currentId;
  if (available.length === 1) return available[0]!.id;
  const personal = available.filter((workspace) => workspace.type === "personal" &&
    workspace.ownerUserId === subject);
  return personal.length === 1 ? personal[0]!.id : "";
}
