/** Explicit Manage history read. Never part of Home or Store's default reads. */
import type { ListOpenGitInstallPlansResponse } from "takosumi-contract";
import { BASE, ControlApiError } from "./control-api-core.ts";
import { getGitInstallPlan } from "./control-api-install.ts";
import { controlFetch } from "./control-transport.ts";

export interface UnfinishedOwnerAttempt {
  readonly kind: "attempt";
  readonly id: string;
  readonly name: string;
  readonly state: "failed" | "waiting";
  readonly action: "start_again" | "continue";
}

type HistoryPage = Partial<ListOpenGitInstallPlansResponse> & {
  readonly includeFailed?: boolean;
  readonly nextCursor?: string;
};

const attemptId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

export async function readOwnerUnfinishedAttempts(
  subject: string,
  signal: AbortSignal,
  isCurrent: () => boolean,
): Promise<readonly UnfinishedOwnerAttempt[]> {
  const rows: UnfinishedOwnerAttempt[] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let pageNumber = 0; pageNumber < 100 && isCurrent(); pageNumber += 1) {
    const path = `${BASE}/install-plans?open=1&includeFailed=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const page = await controlFetch<HistoryPage>(path, { signal, isCurrent, cache: "no-store" });
    if (!isCurrent()) return [];
    // Older servers may ignore a new query. Never report their partial open
    // list as a complete answer about failed attempts.
    if (page.includeFailed !== true || !Array.isArray(page.installPlans) ||
      (page.nextCursor !== undefined &&
        (typeof page.nextCursor !== "string" || !page.nextCursor || page.nextCursor.length > 4096)))
      throw new Error("Unfinished install history is unavailable");
    for (const entry of page.installPlans) {
      const plan = entry?.installPlan;
      if (!plan || !attemptId.test(plan.id) || ids.has(plan.id))
        throw new Error("Unfinished install history changed while reading");
      ids.add(plan.id);
      // The opt-in account list has already checked that failed rows have no
      // physical Capsule, even if an ID was reserved before creation. Other
      // Capsule rows belong to the authorized app details list.
      if ((plan.capsuleId && plan.phase !== "failed") ||
        plan.createdBy !== subject || plan.phase === "discarded") continue;
      let current;
      try {
        current = await getGitInstallPlan(plan.id, { signal, isCurrent, omitReviewSummary: true });
      } catch (cause) {
        if (cause instanceof ControlApiError && (cause.status === 403 || cause.status === 404)) continue;
        throw cause;
      }
      if (!isCurrent()) return [];
      const exact = current.installPlan;
      if (exact.id !== plan.id || exact.createdBy !== subject ||
        (exact.capsuleId && exact.phase !== "failed") || exact.phase === "discarded") continue;
      const failed = exact.phase === "failed";
      if (failed && !(current.userAction.kind === "retry" && current.userAction.restart === true)) continue;
      const name = exact.capsule.name.trim();
      if (!name) continue;
      rows.push({ kind: "attempt", id: exact.id, name, state: failed ? "failed" : "waiting",
        action: failed ? "start_again" : "continue" });
    }
    if (!page.nextCursor) return rows;
    if (cursors.has(page.nextCursor)) throw new Error("Unfinished install history cursor repeated");
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  if (!isCurrent()) return [];
  throw new Error("Unfinished install history did not finish");
}
