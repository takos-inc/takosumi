/**
 * How workspaces and apps are named in the UI.
 *
 * A workspace is shown by the name its people gave it. The public API handle
 * is a stable identifier the dashboard generates (`workspace-<time>-<random>`),
 * so it never stands in for a name: a generated handle is never shown, and a
 * chosen handle appears only to tell two workspaces with the same name apart.
 */
import type { Workspace, WorkspaceType } from "./control-api.ts";
import { formatDate, t } from "../i18n/index.ts";

/** What a new workspace is for; offered as the entrance, not the mechanism. */
export type WorkspacePurpose = "environment" | "team";

const GENERATED_HANDLE = /^workspace-[a-z0-9]{1,6}-[a-z0-9]{1,8}$/u;

/** True for handles this dashboard generated rather than a person chose. */
export function isGeneratedWorkspaceHandle(handle: string): boolean {
  return GENERATED_HANDLE.test(handle);
}

/** A workspace's name; never its generated handle. */
export function workspaceName(
  workspace: Pick<Workspace, "displayName" | "handle">,
): string {
  const name = workspace.displayName?.trim();
  if (name && !(name === workspace.handle && isGeneratedWorkspaceHandle(name))) {
    return name;
  }
  return isGeneratedWorkspaceHandle(workspace.handle)
    ? t("workspace.unnamed")
    : workspace.handle;
}

// A generated deployment name is deliberately opaque. Do not expose it as
// a substitute for a missing app title, even when two installs look alike.
const GENERATED_APP_NAME = /^app-(?:[0-9a-f]{12}[48][0-9a-f]{3}[89ab][0-9a-f]{15}|[0-9a-f]{8}-[0-9a-f]{4}-[48][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/iu;

export function readableAppTitle(value: string | undefined, id: string) {
  const title = typeof value === "string" ? value.trim() : undefined;
  return title && title !== id && !GENERATED_APP_NAME.test(title) ? title : undefined;
}
