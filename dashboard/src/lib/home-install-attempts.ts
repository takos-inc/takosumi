/** Explicit Manage history read. Never part of Home or Store's default reads. */
import type { GitInstallPlanResponse, ListOpenGitInstallPlansResponse } from "takosumi-contract";
import { BASE, ControlApiError } from "./control-api-core.ts";
import { getGitInstallPlan } from "./control-api-install.ts";
import { installActivityTitle } from "./install-activity-title.ts";
import { installAttemptId } from "../views/new/install-attempt-url.ts";
import { controlFetch, ControlReadTransportError } from "./control-transport.ts";
import { currentWorkspaceId } from "./workspace-state.ts";

export interface UnfinishedOwnerAttempt {
  readonly kind: "attempt";
  readonly id: string;
  readonly name: string;
  readonly state: "failed" | "waiting" | "expired" | "management_changed";
  readonly action: "start_again" | "continue";
}

export interface UnfinishedOwnerAttemptRead {
  readonly attempts: readonly UnfinishedOwnerAttempt[];
  readonly incomplete: boolean;
}

export interface CheckedAttemptRecoveries<T> {
  readonly items: readonly T[];
  readonly incomplete: boolean;
}

export type AttemptDetailRead<T> =
  | { readonly kind: "checked"; readonly value?: T }
  | { readonly kind: "transient" };

type HistoryPage = Partial<ListOpenGitInstallPlansResponse> & {
  readonly includeFailed?: boolean;
  readonly nextCursor?: string;
};

const attemptId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/** Check a small group at a time. Preserve the API order regardless of
 * response order and never publish results from a superseded account view. */
export async function checkedRecoveries<T, R>(
  items: readonly T[], current: () => boolean, read: (item: T) => Promise<R | undefined>,
): Promise<R[]> {
  const confirmed: R[] = [];
  const parallelism = 4;
  for (let at = 0; at < items.length; at += parallelism) {
    if (!current()) return [];
    const group = await Promise.all(items.slice(at, at + parallelism).map(read));
    if (!current()) return [];
    for (const row of group) if (row !== undefined) confirmed.push(row);
  }
  return confirmed;
}

/** Keep verified attempt rows when one independent detail read has a transient failure. */
export async function checkedAttemptRecoveries<T, R>(
  items: readonly T[], current: () => boolean, read: (item: T) => Promise<AttemptDetailRead<R>>,
): Promise<CheckedAttemptRecoveries<R>> {
  const confirmed: R[] = [];
  let incomplete = false;
  const parallelism = 4;
  for (let at = 0; at < items.length; at += parallelism) {
    if (!current()) return { items: [], incomplete: false };
    const group = await Promise.all(items.slice(at, at + parallelism).map(read));
    if (!current()) return { items: [], incomplete: false };
    for (const result of group) {
      if (result.kind === "transient") incomplete = true;
      else if (result.value !== undefined) confirmed.push(result.value);
    }
  }
  return { items: confirmed, incomplete };
}

function transientAttemptDetailReadFailure(failure: unknown): boolean {
  if (failure instanceof ControlApiError) {
    return failure.status === 0 || failure.status === 408 || failure.status === 429 ||
      (failure.status >= 500 && failure.status <= 599);
  }
  return failure instanceof ControlReadTransportError || failure instanceof TypeError;
}

function isGitInstallPlanResponse(value: unknown): value is GitInstallPlanResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const response = value as Record<string, unknown>;
  const plan = response.installPlan;
  const action = response.userAction;
  if (!plan || typeof plan !== "object" || Array.isArray(plan) ||
    !action || typeof action !== "object" || Array.isArray(action)) return false;
  const planRecord = plan as Record<string, unknown>;
  const actionKind = (action as Record<string, unknown>).kind;
  return typeof planRecord.id === "string" && attemptId.test(planRecord.id) &&
    ["syncing_source", "compiling_install", "analyzing_compatibility", "awaiting_input",
      "creating_capsule", "planning", "reviewable", "failed", "discarded"].includes(String(planRecord.phase)) &&
    ["wait", "choose_module", "provide_inputs", "review_run", "retry", "none"].includes(String(actionKind));
}

/** Only the current install coordinator can reopen a /new?installPlan link.
 * Invalidated attempts are discoverable only for their explicit restart/discard
 * view; a fresh exact read decides whether they remain actionable. */
function canReopen(entry: GitInstallPlanResponse, subject: string, workspaceId: string): boolean {
  const plan = entry.installPlan;
  if (plan.mode !== "attempt" || plan.operation === "revision" || plan.createdBy !== subject ||
    installAttemptId("?installPlan=" + plan.id) !== plan.id || plan.phase === "discarded" ||
    (workspaceId && plan.workspaceId !== workspaceId)) return false;
  if (entry.invalidated) return (entry.invalidated === "install_attempt_expired" ||
    entry.invalidated === "workspace_management_changed") &&
    entry.userAction.kind === "retry" && entry.userAction.restart === true;
  return (!plan.capsuleId || plan.phase === "failed");
}

export async function readOwnerUnfinishedAttempts(
  subject: string,
  signal: AbortSignal,
  isCurrent: () => boolean,
): Promise<UnfinishedOwnerAttemptRead> {
  const workspaceId = currentWorkspaceId();
  const stillCurrent = () => isCurrent() && currentWorkspaceId() === workspaceId;
  const rows: UnfinishedOwnerAttempt[] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let incomplete = false;
  let cursor: string | undefined;
  for (let pageNumber = 0; pageNumber < 100 && stillCurrent(); pageNumber += 1) {
    const path = `${BASE}/install-plans?open=1&includeFailed=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const page = await controlFetch<HistoryPage>(path, { signal, isCurrent: stillCurrent, cache: "no-store" });
    if (!stillCurrent()) return { attempts: [], incomplete: false };
    // Older servers may ignore a new query. Never report their partial open
    // list as a complete answer about failed attempts.
    if (page.includeFailed !== true || !Array.isArray(page.installPlans) ||
      (page.nextCursor !== undefined &&
        (typeof page.nextCursor !== "string" || !page.nextCursor || page.nextCursor.length > 4096)))
      throw new Error("Unfinished install history is unavailable");
    const candidates: GitInstallPlanResponse[] = [];
    for (const entry of page.installPlans) {
      const plan = entry?.installPlan;
      if (!plan || typeof plan.id !== "string" || !attemptId.test(plan.id) || ids.has(plan.id))
        throw new Error("Unfinished install history changed while reading");
      ids.add(plan.id);
      if (canReopen(entry, subject, workspaceId)) candidates.push(entry);
    }
    const confirmed = await checkedAttemptRecoveries(candidates, stillCurrent, async (entry): Promise<AttemptDetailRead<UnfinishedOwnerAttempt>> => {
      const plan = entry.installPlan;
      let current;
      try {
        current = await getGitInstallPlan(plan.id, { signal, isCurrent: stillCurrent, omitReviewSummary: true });
      } catch (cause) {
        if (!stillCurrent()) throw cause;
        if (cause instanceof ControlApiError && (cause.status === 403 || cause.status === 404)) {
          return { kind: "checked" };
        }
        if (transientAttemptDetailReadFailure(cause)) return { kind: "transient" };
        throw cause;
      }
      if (!stillCurrent()) return { kind: "checked" };
      if (!isGitInstallPlanResponse(current) || current.installPlan.id !== plan.id) {
        throw new Error("Unfinished install detail response changed while reading");
      }
      if (!canReopen(current, subject, workspaceId)) return { kind: "checked" };
      if (current.invalidated) {
        return { kind: "checked", value: { kind: "attempt", id: plan.id, name: installActivityTitle(current.installPlan),
          state: current.invalidated === "install_attempt_expired" ? "expired" : "management_changed",
          action: "start_again" } };
      }
      const exact = current.installPlan;
      const failed = exact.phase === "failed";
      if (failed && !(current.userAction.kind === "retry" && current.userAction.restart === true)) return { kind: "checked" };
      if (current.userAction.kind === "none" || current.userAction.kind === "review_run") return { kind: "checked" };
      return { kind: "checked", value: { kind: "attempt", id: exact.id, name: installActivityTitle(exact), state: failed ? "failed" : "waiting",
        action: failed ? "start_again" : "continue" } };
    });
    if (!stillCurrent()) return { attempts: [], incomplete: false };
    rows.push(...confirmed.items);
    incomplete ||= confirmed.incomplete;
    if (!page.nextCursor) return { attempts: rows, incomplete };
    if (cursors.has(page.nextCursor)) throw new Error("Unfinished install history cursor repeated");
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  if (!stillCurrent()) return { attempts: [], incomplete: false };
  throw new Error("Unfinished install history did not finish");
}
