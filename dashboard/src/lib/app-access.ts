/** Temporary legacy ownership adapter; remove with the workspace compat API. */
import { ControlApiError, listAccessibleApps, type AppRole, type CapsuleAppView } from "./control-api-core.ts";
import { getWorkspace, listMembers } from "./control-api-apps-read.ts";
import { throwIfReadRetired, type ControlReadScope } from "./control-transport.ts";
import { runApplyRequiresRecovery, runRequiresStateCheck } from "takosumi-contract";

/** A draft may have reached the cloud even if no state was saved. */
export function appRemovalStateIssue(view: Pick<CapsuleAppView, "latestRun" | "problems">) {
  if (runRequiresStateCheck(view.latestRun)) return view.latestRun.errorCode;
  return view.problems.find(runRequiresStateCheck)?.errorCode;
}

export async function resolveAppRole(input: {
  readonly capsuleId: string;
  readonly accountId?: string;
  readonly principalId?: string;
  readonly workspaceId?: string;
}, scope: ControlReadScope = {}): Promise<AppRole | undefined> {
  const apps = await listAccessibleApps(scope.signal, scope);
  throwIfReadRetired(scope);
  if (apps !== undefined) return apps.find((app) => app.capsuleId === input.capsuleId)?.role;
  if (!input.workspaceId) return undefined;
  const workspace = await getWorkspace(input.workspaceId, scope);
  throwIfReadRetired(scope);
  const identities = new Set([input.accountId, input.principalId].filter(Boolean));
  if (identities.has(workspace.ownerUserId)) return "owner";
  // Legacy viewer/member roles were deliberately not widened by the migration.
  // Only an existing active administrator becomes an app member.
  try {
    const members = await listMembers(input.workspaceId, scope);
    throwIfReadRetired(scope);
    return members.some((member) => identities.has(member.accountId) && member.status === "active" &&
      member.roles.some((role) => role === "owner" || role === "admin")) ? "member" : undefined;
  } catch (error) {
    if (error instanceof ControlApiError && error.status === 404) return undefined;
    throw error;
  }
}

export function isAppRemovalRun(type: string | undefined): boolean {
  return type === "destroy_plan" || type === "destroy_apply";
}

/** A removal retry/review is still an uninstall, even with a generic label. */
export function appPrimaryAllowed(role: AppRole | undefined, app: CapsuleAppView): boolean {
  const problem = app.problems.find((entry) => entry.severity === "error");
  if (app.primaryAction === "retry" &&
    (runApplyRequiresRecovery(app.latestRun) || runApplyRequiresRecovery(problem))) return false;
  if (app.primaryAction === "uninstall_now" && appRemovalStateIssue(app)) return false;
  if (role === "owner") return true;
  if (role === undefined) return ["none", "open", "view_resources", "reinstall"].includes(app.primaryAction);
  if (
    app.primaryAction === "uninstall_now" ||
    app.primaryAction === "cancel_uninstall" ||
    app.primaryAction === "fix_connection"
  ) return false;
  if (app.primaryAction === "retry" && (problem?.code === "uninstall_failed" || isAppRemovalRun(problem?.runType))) return false;
  if (app.primaryAction === "review" && isAppRemovalRun(app.progress.review?.runType ?? problem?.runType)) return false;
  return true;
}
