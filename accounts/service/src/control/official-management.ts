/** Optional Hosted management admission after canonical resource and Workspace authority. */
import { errorJson, readJsonObject, RequestBodyReadError } from "../http-helpers.ts";
import type { ControlPlaneOperations } from "../control-operations.ts";
import type { AccountsStore } from "../store.ts";
import { requireResourceAccess } from "./app-authorization.ts";
import { personalResourceNamespace } from "./personal-resources.ts";
import type { ControlSession } from "./shared.ts";

export type OfficialManagementAuthorization = (session: ControlSession, workspaceId: string) => Promise<boolean>;

function exempt(method: string, parts: readonly string[]): boolean {
  const [root, id, detail] = parts;
  // A personal preference never creates an attempt or grants spending authority.
  if (method === "PUT" && (
    (parts.length === 2 && root === "install-plans" && id === "runner-preference") ||
    (parts.length === 4 && root === "workspaces" && detail === "install-plans" && parts[3] === "runner-preference")
  )) return true;
  // Signup, Workspace choice, discovery, billing and data recovery remain usable.
  if (method === "GET" && (
    (root === "install-plans" && parts.length === 2 && id === "runner-preference") ||
    (root === "dashboard" && (["bootstrap", "overview"].includes(id ?? "") ||
      (id === "notifications" && detail === "acknowledge" && parts.length === 3))) ||
    (root === "views" && id === "workspaces.v1") ||
    (root === "workspaces" && (parts.length === 1 ||
      (parts.length === 3 && ["billing", "usage", "backups", "current-state-versions", "installed-apps", "capsules", "runs", "activity", "interface-materialization-failures"].includes(detail ?? "")))) ||
    (parts.length === 1 && ["apps", "usage", "credential-recipes", "provider-connections", "sources", "connections", "capsule-configs", "install-plans", "activity", "ui-surfaces", "ownership-transfers"].includes(root ?? "")) ||
    (root === "sources" && parts.length >= 2 && (parts.length === 2 || (detail === "snapshots" && (parts.length === 3 || (parts.length === 5 && parts[4] === "install-modules"))))) ||
    (root === "compatibility-reports" && parts.length === 2) ||
    (root === "capsule-configs" && parts.length === 2) ||
    (root === "capsules" && parts.length === 3 && ["outputs", "state-versions", "backups", "runs", "activity", "usage-summary", "current-resource-inventory", "interface-materialization-failures"].includes(detail ?? "")) ||
    (root === "runs" && parts.length >= 2 && (parts.length === 2 || ["logs", "events", "cost", "stream"].includes(detail ?? ""))) ||
    (root === "state-versions" && parts.length === 2) ||
    (root === "run-groups" && parts.length === 2)
  )) return true;
  if (method === "POST" && root === "workspaces" && parts.length === 1) return true;
  if (method === "POST" && root === "dashboard" && id === "notifications" && detail === "acknowledge" && parts.length === 3) return true;
  // Authentication may start or poll while unpaid. The approved poll branch
  // checks its subject-bound state and paid Workspace immediately before mint.
  if (method === "POST" && root === "connections" && id === "takoform-v1" &&
    detail === "login" && parts.length === 4 && ["start", "poll"].includes(parts[3] ?? "")) return true;
  if (method === "POST" && root === "connections" && id === "oauth" &&
    parts.length === 4 && parts[3] === "start") return true;
  // Stopping work and cancellation stay possible during suspension.
  if (method === "POST" && root === "runs" && parts.length === 3 && detail === "cancel") return true;
  if (method === "POST" && root === "capsules" && parts.length === 3 && detail === "uninstall") return true;
  if (method === "POST" && root === "capsules" && parts.length === 3 && ["destroy-plan", "backups", "abandon", "force-remove"].includes(detail ?? "")) return true;
  if (method === "POST" && root === "workspaces" && parts.length === 3 && detail === "backups") return true;
  if (method === "POST" && root === "state-versions" && parts.length === 3 && ["rollback-plan", "rollback-plan-if-current", "rollback-plan-if-current-review"].includes(detail ?? "")) return true;
  if (method === "DELETE" && root === "capsules" && parts.length === 2) return true;
  if (method === "DELETE" && root === "workspaces" && parts.length === 2) return true;
  return false;
}

export async function officialManagementFailure(input: {
  readonly request: Request;
  readonly session: ControlSession;
  readonly operations: ControlPlaneOperations;
  readonly store: AccountsStore;
  readonly authorize: OfficialManagementAuthorization;
}): Promise<Response | undefined> {
  const { request, session, operations, store, authorize } = input;
  const parts = new URL(request.url).pathname.slice("/api/v1/".length).split("/").filter(Boolean);
  const method = request.method.toUpperCase();
  if (exempt(method, parts)) return undefined;
  const [root, rawId] = parts;
  let workspaceId: string | undefined;
  let capsuleId: string | undefined;
  let recoveryRun = false;
  let incomingTransfer = false;
  let cancelledTransfer = false;
  try {
    const id = rawId ? decodeURIComponent(rawId) : undefined;
    if (id && root === "workspaces") workspaceId = (await operations.workspaces.getWorkspace(id)).id === id ? id : undefined;
    else if (id && root === "capsules") {
      const capsule = await operations.capsules.getCapsule(id);
      if (capsule.id === id) { workspaceId = capsule.workspaceId; capsuleId = capsule.id; }
    } else if (id && root === "runs") {
      const run = await operations.getRun(id);
      if (run.id === id) {
        workspaceId = run.workspaceId; capsuleId = run.capsuleId;
        recoveryRun = ["destroy_plan", "restore", "state_recovery"].includes(run.type) && method === "POST" && parts.length === 3 &&
          ["approve", "apply"].includes(parts[2] ?? "");
      }
    } else if (id && root === "sources") {
      const source = (await operations.getSource(id)).source;
      if (source.id === id) { workspaceId = source.workspaceId; capsuleId = source.ownerCapsuleId; }
    } else if (id && root === "state-versions") {
      const version = (await operations.getStateVersion(id)).stateVersion;
      if (version.id === id) { workspaceId = version.workspaceId; capsuleId = version.capsuleId; }
    } else if (id && root === "install-plans") {
      const plan = await operations.gitInstallPlans.get(id);
      if (plan?.id === id) { workspaceId = plan.workspaceId; capsuleId = plan.capsuleId; }
    } else if (id && root === "revision-plans") {
      const plan = await operations.gitInstallPlans.get(id);
      if (plan?.id === id && plan.operation === "revision") { workspaceId = plan.workspaceId; capsuleId = plan.capsuleId; }
    } else if (id && root === "projects") {
      const project = await operations.projects.getProject(id);
      if (project.id === id) workspaceId = project.workspaceId;
    } else if (id && root === "capsule-configs") {
      const config = await operations.capsules.getInstallConfig(id);
      if (config.id === id) workspaceId = config.workspaceId;
    } else if (id && root === "run-groups") {
      const group = await operations.runGroups.getRunGroup(id);
      if (group?.runGroup.id === id) workspaceId = group.runGroup.workspaceId ?? group.runs[0]?.workspaceId;
    } else if (id && root === "ownership-transfers" &&
      ((method === "POST" && parts.length === 3 && parts[2] === "accept") ||
        (method === "DELETE" && parts.length === 2))) {
      const transfer = await operations.appAuthorization?.getTransfer(id);
      if (transfer?.transferId === id && transfer.state === "pending") {
        const capsule = await operations.capsules.getCapsule(transfer.capsuleId);
        if (capsule.id === transfer.capsuleId) {
          workspaceId = capsule.workspaceId;
          capsuleId = capsule.id;
          incomingTransfer = method === "POST";
          cancelledTransfer = method === "DELETE";
          if (incomingTransfer && transfer.toAccountId !== session.subject) {
            return errorJson("forbidden", "The transfer is not addressed to this account.", 403, request);
          }
        }
      }
    } else if (id && root === "compatibility-reports") {
      const report = (await operations.getCompatibilityReport(id)).report;
      if (report.id === id) {
        if (report.capsuleId) {
          const capsule = await operations.capsules.getCapsule(report.capsuleId);
          workspaceId = capsule.workspaceId; capsuleId = capsule.id;
        } else if (report.sourceId) workspaceId = (await operations.getSource(report.sourceId)).source.workspaceId;
      }
    } else if (!id && root === "install-plans" && method === "POST") {
      // The personal namespace is server-owned, never selected by the body.
      workspaceId = (await personalResourceNamespace(operations, store, session))?.id;
    } else if (!id && (root === "sources" || root === "connections") && method === "POST") {
      const body = await readJsonObject(request.clone());
      if (!body) return errorJson("invalid_request", "invalid request", 400, request);
      const selected = body.workspaceId;
      workspaceId = typeof selected === "string" && selected.length > 0 ? selected
        : root === "connections" && selected === undefined
          ? (await personalResourceNamespace(operations, store, session))?.id : undefined;
    } else if (!id && root === "source-ref-resolutions" && method === "POST") {
      // This POST starts a Runner job, so it is paid management, not discovery.
      workspaceId = (await personalResourceNamespace(operations, store, session))?.id;
    } else if (id && root === "connections" && id !== "oauth" && id !== "takoform-v1") {
      const connection = await operations.getConnection(id);
      if (connection.id === id) workspaceId = connection.workspaceId ??
        (await personalResourceNamespace(operations, store, session))?.id;
    }
  } catch (error) {
    if (error instanceof RequestBodyReadError) return errorJson(error.code, error.message, error.status, request);
    return errorJson("management_authorization_unavailable", "Management authorization is unavailable.", 503, request);
  }
  // Unknown account-level writers and new ID routes need deliberate resolution.
  if (!workspaceId) return errorJson("management_authorization_unavailable", "Management authorization is unavailable.", 503, request);
  const local = await requireResourceAccess({
    operations, store,
    // The recipient has a pending transfer, not an app role yet. Its current
    // Workspace membership and the exact transfer recipient jointly authorize
    // acceptance; all other app routes keep the app-owned decision.
    session: incomingTransfer ? { ...session, requiredAccess: "read" } : session,
    workspaceId,
    ...(capsuleId && !incomingTransfer ? { capsuleId } : {}),
    action: "view",
  });
  if (!local.ok) return local.response;
  if (recoveryRun || cancelledTransfer) return undefined;
  try { if (await authorize(session, workspaceId) === true) return undefined; }
  catch { /* The official authorization owner is unavailable. */ }
  return errorJson("management_subscription_required", "An active funded management subscription is required.", 403, request);
}
