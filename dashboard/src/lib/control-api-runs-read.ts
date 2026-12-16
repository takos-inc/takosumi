/**
 * Control-plane Run read & stream APIs (used by RunView and observation).
 *
 * Kept separate from `control-api-runs-manage.ts` so cold `/runs/:id` visits
 * never pull mutation, pagination, or RunGroup helpers.
 */

import {
  controlFetch,
  throwIfAborted,
  throwIfReadRetired,
  withControlDeadline,
  type ControlReadScope,
  type RecoverableControlReadScope,
  type RequestOpts,
} from "./control-transport.ts";
import {
  BASE,
  clientRejectionOnDeadline,
  ControlApiError,
  isRecord,
  type Run,
  type RunCostInfo,
  type RunLogs,
  type RunType,
} from "./control-api-core.ts";

/** Upper bound the per-app Run listing accepts for one page. */
export const CAPSULE_RUN_PAGE_MAX = 100;

export interface CapsuleRunPage {
  readonly runs: readonly Run[];
  readonly nextCursor?: string;
}

export type ApplyReviewRun = Pick<Run, "id" | "type" | "capsuleId" | "workspaceId">;

/** @internal Shared with `control-api-runs-manage.ts`; not re-exported by barrels. */
export function applyRunTypeForReview(
  plan: ApplyReviewRun,
): "apply" | "destroy_apply" | undefined {
  if (!plan.id || !plan.capsuleId || !plan.workspaceId) return;
  if (plan.type === "plan") return "apply";
  if (plan.type === "destroy_plan") return "destroy_apply";
}

/** @internal Shared with `control-api-runs-manage.ts`; not re-exported by barrels. */
export function buildCapsuleRunsPath(
  capsuleId: string,
  options: {
    readonly limit?: number;
    readonly cursor?: string;
    readonly types?: readonly RunType[];
    readonly planRunId?: string;
  },
): string {
  const params = new URLSearchParams();
  if (options.limit !== undefined) {
    params.set(
      "limit",
      String(Math.min(Math.max(1, Math.floor(options.limit)), CAPSULE_RUN_PAGE_MAX)),
    );
  }
  if (options.cursor) params.set("cursor", options.cursor);
  for (const type of options.types ?? []) params.append("type", type);
  if (options.planRunId !== undefined) params.set("planRunId", options.planRunId);
  const search = params.toString();
  return `${BASE}/capsules/${encodeURIComponent(capsuleId)}/runs${search ? `?${search}` : ""}`;
}

/** @internal Shared with `control-api-runs-manage.ts`; not re-exported by barrels. */
export function parseCapsuleRunPage(
  capsuleId: string,
  body: unknown,
): CapsuleRunPage {
  // A page without its list is unreadable, never an empty history.
  if (
    !isRecord(body) ||
    !Array.isArray(body.runs) ||
    (body.nextCursor !== undefined && typeof body.nextCursor !== "string")
  ) {
    throw new ControlApiError(
      502,
      "invalid_capsule_runs_response",
      "App history read returned an invalid response.",
    );
  }
  const runs = (body.runs as readonly Run[]).filter(
    (run) => isRecord(run) && run.capsuleId === capsuleId,
  );
  return typeof body.nextCursor === "string" && body.nextCursor
    ? { runs, nextCursor: body.nextCursor }
    : { runs };
}

export function matchesReviewedApplyRun(
  plan: ApplyReviewRun,
  candidate: unknown,
): boolean {
  const type = applyRunTypeForReview(plan);
  return (
    type !== undefined &&
    isRecord(candidate) &&
    typeof candidate.id === "string" &&
    candidate.id !== "" &&
    candidate.id !== plan.id &&
    candidate.type === type &&
    candidate.workspaceId === plan.workspaceId &&
    candidate.capsuleId === plan.capsuleId &&
    candidate.planRunId === plan.id
  );
}

/** Read the exact Apply attempts for one review. Older servers may ignore
 * the Plan filter, so check each row and bound the fallback pagination. */
export async function listPlanApplyRuns(
  plan: ApplyReviewRun,
  scope: RecoverableControlReadScope = {},
): Promise<readonly Run[]> {
  const { id, capsuleId } = plan;
  const type = applyRunTypeForReview(plan);
  if (!type || !capsuleId) {
    throw new Error("An app Plan is required to read Apply history.");
  }
  const matches: Run[] = [];
  let cursor: string | undefined;
  for (let pageIndex = 0; pageIndex < 2; pageIndex++) {
    throwIfAborted(scope.signal);
    throwIfReadRetired(scope);
    const path = buildCapsuleRunsPath(capsuleId, {
      limit: CAPSULE_RUN_PAGE_MAX,
      ...(cursor ? { cursor } : {}),
      types: [type],
      planRunId: id,
    });
    const body = await controlFetch<{ runs?: unknown; nextCursor?: unknown }>(
      path,
      {
        signal: scope.signal,
        cache: scope.cache,
        isCurrent: scope.isCurrent,
        identifyReadTransportFailure: scope.identifyReadTransportFailure,
      },
    );
    const page = parseCapsuleRunPage(capsuleId, body);
    throwIfAborted(scope.signal);
    throwIfReadRetired(scope);
    if (page.runs.length > CAPSULE_RUN_PAGE_MAX) break;
    matches.push(...page.runs.filter((run) => matchesReviewedApplyRun(plan, run)));
    if (!page.nextCursor) return matches;
    if (page.nextCursor === cursor) break;
    cursor = page.nextCursor;
  }
  throw new ControlApiError(
    502,
    "incomplete_capsule_runs_response",
    "Apply history could not be read completely.",
  );
}

/** Bound the whole review display read, including pagination and response bodies. */
export function listPlanApplyRunsWithDeadline(
  plan: ApplyReviewRun,
  scope: Pick<RequestOpts, "signal" | "isCurrent"> = {},
): Promise<readonly Run[]> {
  return withControlDeadline("Apply history read", scope, (requestScope) =>
    listPlanApplyRuns(plan, requestScope),
  );
}

async function readRun(
  id: string,
  options: RecoverableControlReadScope & Pick<RequestOpts, "onResponseStatus">,
  reuseRecentSharedAuthProbe = false,
): Promise<Run> {
  const body = await controlFetch<{ run: Run }>(
    `${BASE}/runs/${encodeURIComponent(id)}`,
    {
      signal: options.signal,
      cache: options.cache,
      isCurrent: options.isCurrent,
      onResponseStatus: options.onResponseStatus,
      identifyReadTransportFailure: options.identifyReadTransportFailure,
      reuseRecentSharedAuthProbe,
    },
  );
  return body.run;
}

export async function getRunWithOptions(
  id: string,
  options: RecoverableControlReadScope = {},
): Promise<Run> {
  return await readRun(id, options);
}

export async function getRun(
  id: string,
  options: Pick<
    RequestOpts,
    "signal" | "cache" | "isCurrent" | "reuseRecentSharedAuthProbe"
  > = {},
): Promise<Run> {
  let refusalStatus: number | undefined;
  try {
    return await withControlDeadline("Run read", options, (scope) =>
      readRun(
        id,
        {
          ...scope,
          onResponseStatus: (status) => {
            if (status === 403 || status === 404) refusalStatus = status;
          },
        },
        options.reuseRecentSharedAuthProbe,
      ),
    );
  } catch (failure) {
    const refusal = clientRejectionOnDeadline(refusalStatus, failure);
    if (!refusal) throw failure;
    throwIfReadRetired(options);
    throw refusal;
  }
}

/**
 * Subscribe to a run's status over SSE (`GET /runs/:id/stream`). The server
 * pushes the run on every change and closes at a terminal status, so the run
 * screen updates in real time instead of polling.
 */
export function openRunStream(
  id: string,
  handlers: {
    readonly onRun: (run: Run) => void;
    readonly onOpen?: () => void;
    readonly onError?: () => void;
  },
): () => void {
  if (typeof EventSource === "undefined") {
    handlers.onError?.();
    return () => {};
  }
  const source = new EventSource(
    `${BASE}/runs/${encodeURIComponent(id)}/stream`,
    { withCredentials: true },
  );
  let closed = false;
  let supportsHeartbeat = false;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(idleTimer);
    source.close();
  };
  const expectFrame = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      close();
      handlers.onError?.();
    }, 30_000);
  };
  source.onopen = () => {
    if (closed) return;
    supportsHeartbeat = false;
    expectFrame();
    handlers.onOpen?.();
  };
  source.addEventListener("run-heartbeat", () => {
    if (!closed && supportsHeartbeat) expectFrame();
  });
  source.onmessage = (event) => {
    if (closed) return;
    try {
      const data = JSON.parse(event.data) as { run?: Run; heartbeat?: boolean };
      if (data?.run?.id !== id) return;
      supportsHeartbeat ||= data.heartbeat === true;
      if (supportsHeartbeat) expectFrame();
      else clearTimeout(idleTimer);
      handlers.onRun(data.run);
    } catch {
      /* ignore a malformed frame */
    }
  };
  source.onerror = () => {
    if (closed) return;
    clearTimeout(idleTimer);
    handlers.onError?.();
  };
  return close;
}

export async function getRunLogs(
  id: string,
  options: Pick<
    RequestOpts,
    "signal" | "isCurrent" | "reuseRecentSharedAuthProbe"
  > = {},
): Promise<RunLogs> {
  return await withControlDeadline("Run logs read", options, (scope) =>
    controlFetch<RunLogs>(`${BASE}/runs/${encodeURIComponent(id)}/logs`, {
      ...scope,
      ...(options.reuseRecentSharedAuthProbe
        ? { reuseRecentSharedAuthProbe: true }
        : {}),
    }),
  );
}

/**
 * Reads a plan / destroy_plan Run's public cost projection (`GET
 * /api/v1/runs/:id/cost`).
 */
export async function getRunCostInfo(
  id: string,
  options: ControlReadScope = {},
): Promise<RunCostInfo> {
  const body = await withControlDeadline("Run cost read", options, (scope) =>
    controlFetch<{ cost: RunCostInfo }>(
      `${BASE}/runs/${encodeURIComponent(id)}/cost`,
      { ...scope, reuseRecentSharedAuthProbe: true },
    ),
  );
  return body.cost;
}
