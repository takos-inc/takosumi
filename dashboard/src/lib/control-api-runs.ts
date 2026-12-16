/**
 * Control-plane Runs, RunGroups, Logs, Cost, Plan/Apply, and Approval/Cancel APIs.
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
  ControlApiIndeterminateError,
  isAbortError,
  isMutationOutcomeUnknown,
  isRecord,
  query,
  type Run,
  type RunCostInfo,
  type RunGroupWithRuns,
  type RunLogs,
  type RunType,
} from "./control-api-core.ts";

export async function listRuns(
  workspaceId: string,
  limit?: number,
): Promise<readonly Run[]> {
  const body = await controlFetch<{ runs?: readonly Run[] }>(
    `${BASE}/workspaces/${encodeURIComponent(workspaceId)}/runs${query({ limit })}`,
  );
  return body.runs ?? [];
}

/** Upper bound the per-app Run listing accepts for one page. */
export const CAPSULE_RUN_PAGE_MAX = 100;

export interface CapsuleRunPage {
  readonly runs: readonly Run[];
  readonly nextCursor?: string;
}

/** One page of an app's Runs, newest first. */
export async function listCapsuleRuns(
  capsuleId: string,
  options: {
    readonly limit?: number;
    readonly cursor?: string;
    readonly types?: readonly RunType[];
    readonly planRunId?: string;
    readonly signal?: AbortSignal;
    readonly cache?: "no-store";
    readonly isCurrent?: () => boolean;
    readonly reuseRecentSharedAuthProbe?: boolean;
    readonly identifyReadTransportFailure?: boolean;
    readonly withDeadline?: boolean;
    /** A current 403/404 was received on a bounded read. */
    readonly onReadRefusal?: () => void;
  } = {},
): Promise<CapsuleRunPage> {
  const params = new URLSearchParams();
  if (options.limit !== undefined) {
    params.set("limit", String(Math.min(Math.max(1, Math.floor(options.limit)), CAPSULE_RUN_PAGE_MAX)));
  }
  if (options.cursor) params.set("cursor", options.cursor);
  for (const type of options.types ?? []) params.append("type", type);
  if (options.planRunId !== undefined) params.set("planRunId", options.planRunId);
  const search = params.toString();
  const path = `${BASE}/capsules/${encodeURIComponent(capsuleId)}/runs${search ? `?${search}` : ""}`;
  const request = (scope: ControlReadScope, onResponseStatus?: (status: number) => void) =>
    controlFetch<{ runs?: unknown; nextCursor?: unknown }>(path, {
      ...scope,
      ...(options.reuseRecentSharedAuthProbe ? { reuseRecentSharedAuthProbe: true } : {}),
      onResponseStatus,
      identifyReadTransportFailure: options.identifyReadTransportFailure,
    });
  const scope = { signal: options.signal, cache: options.cache, isCurrent: options.isCurrent };
  let refusalStatus: number | undefined;
  const body = options.withDeadline
    ? await withControlDeadline("App history read", scope, (bounded) =>
        request(bounded, (status) => {
          if (status === 403 || status === 404) {
            refusalStatus = status;
            options.onReadRefusal?.();
          }
        })).catch((failure: unknown) => {
        throwIfReadRetired(scope);
        throw clientRejectionOnDeadline(refusalStatus, failure) ?? failure;
      })
    : await request(scope);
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

export type ApplyReviewRun = Pick<Run, "id" | "type" | "capsuleId" | "workspaceId">;

function applyRunTypeForReview(plan: ApplyReviewRun): "apply" | "destroy_apply" | undefined {
  if (!plan.id || !plan.capsuleId || !plan.workspaceId) return;
  if (plan.type === "plan") return "apply";
  if (plan.type === "destroy_plan") return "destroy_apply";
}

export function matchesReviewedApplyRun(plan: ApplyReviewRun, candidate: unknown): boolean {
  const type = applyRunTypeForReview(plan);
  return type !== undefined && isRecord(candidate) &&
    typeof candidate.id === "string" && candidate.id !== "" && candidate.id !== plan.id &&
    candidate.type === type && candidate.workspaceId === plan.workspaceId &&
    candidate.capsuleId === plan.capsuleId && candidate.planRunId === plan.id;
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
    const page = await listCapsuleRuns(capsuleId, {
      ...scope,
      limit: CAPSULE_RUN_PAGE_MAX,
      ...(cursor ? { cursor } : {}),
      types: [type],
      planRunId: id,
    });
    throwIfAborted(scope.signal);
    throwIfReadRetired(scope);
    if (page.runs.length > CAPSULE_RUN_PAGE_MAX) break;
    matches.push(...page.runs.filter((run) => matchesReviewedApplyRun(plan, run)));
    if (!page.nextCursor) return matches;
    if (page.nextCursor === cursor) break;
    cursor = page.nextCursor;
  }
  throw new ControlApiError(502, "incomplete_capsule_runs_response", "Apply history could not be read completely.");
}

/** Bound the whole review display read, including pagination and response bodies. */
export function listPlanApplyRunsWithDeadline(
  plan: ApplyReviewRun,
  scope: Pick<RequestOpts, "signal" | "isCurrent"> = {},
): Promise<readonly Run[]> {
  return withControlDeadline("Apply history read", scope, (requestScope) => listPlanApplyRuns(plan, requestScope));
}

/** Create a plan run for a Capsule. Returns the opaque Run envelope. */
export async function planCapsule(
  capsuleId: string,
  options: {
    readonly compatibilityReportId?: string;
    readonly requireInitialState?: true;
    readonly initialRetryKey?: string;
    readonly timeoutMs?: number;
    readonly isCurrent?: () => boolean;
  } = {},
): Promise<unknown> {
  const { initialRetryKey } = options;
  const retry = initialRetryKey !== undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const controller =
    options.timeoutMs && options.timeoutMs > 0
      ? new AbortController()
      : undefined;
  if (controller && options.timeoutMs) {
    timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  }
  try {
    return await controlFetch<unknown>(
      `${BASE}/capsules/${encodeURIComponent(capsuleId)}/${retry ? "retry-initial-plan" : "plan"}`,
      {
        method: "POST",
        signal: controller?.signal,
        isCurrent: options.isCurrent,
        ...(retry ? { headers: { "idempotency-key": initialRetryKey } } : {}),
        body: {
          ...(options.compatibilityReportId ? { compatibilityReportId: options.compatibilityReportId } : {}),
          ...(!retry && options.requireInitialState ? { requireInitialState: true } : {}),
        },
      },
    );
  } catch (error) {
    if (controller?.signal.aborted) {
      throw new ControlApiError(
        0,
        "request_timeout",
        `plan request timed out after ${options.timeoutMs}ms`,
      );
    }
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

export async function destroyPlanCapsule(
  capsuleId: string,
  options: Pick<RequestOpts, "isCurrent"> = {},
): Promise<unknown> {
  return await controlFetch<unknown>(
    `${BASE}/capsules/${encodeURIComponent(capsuleId)}/destroy-plan`,
    { method: "POST", isCurrent: options.isCurrent },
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

export async function getRun(id: string, options: Pick<RequestOpts, "signal" | "cache" | "isCurrent" | "reuseRecentSharedAuthProbe"> = {}): Promise<Run> {
  let refusalStatus: number | undefined;
  try {
    return await withControlDeadline("Run read", options, (scope) =>
      readRun(id, {
        ...scope,
        onResponseStatus: (status) => {
          if (status === 403 || status === 404) refusalStatus = status;
        },
      }, options.reuseRecentSharedAuthProbe));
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

async function postRunDecision(
  id: string,
  action: "approve" | "cancel",
  { beforeDispatch, ...scope }: Pick<RequestOpts, "isCurrent" | "beforeDispatch">,
  matches: (observed: Run | undefined) => observed is Run,
  body?: { readonly reason?: string },
): Promise<Run> {
  const label = action === "approve" ? "Plan approval" : "Run cancellation";
  let dispatched = false;
  let responseStatus: number | undefined;
  try {
    const result = await withControlDeadline(label, scope, (requestScope) => controlFetch<{ run: Run }>(
      `${BASE}/runs/${encodeURIComponent(id)}/${action}`,
      {
        ...requestScope,
        method: "POST",
        body,
        beforeDispatch: () => {
          beforeDispatch?.();
          dispatched = true;
        },
        onResponseStatus: (status) => { responseStatus = status; },
      },
    ));
    throwIfReadRetired(scope);
    if (matches(result?.run)) return result.run;
    throw action === "approve"
      ? new ControlApiError(502, "invalid_plan_approval_response", "The approval response did not match this Plan.")
      : new ControlApiError(502, "invalid_run_cancellation_response", "The cancellation response did not match this Run.");
  } catch (failure) {
    throwIfReadRetired(scope);
    const rejection = clientRejectionOnDeadline(responseStatus, failure);
    if (rejection) throw rejection;
    if (!dispatched || !isMutationOutcomeUnknown(failure)) throw failure;
    // An uncertain POST is settled by a fresh read of the original Run.
    const observed = await getRun(id, { ...scope, cache: "no-store" });
    throwIfReadRetired(scope);
    if (matches(observed)) return observed;
    throw failure;
  }
}

export async function approveRun(
  plan: Run,
  { reason, isCurrent, beforeDispatch }: Pick<RequestOpts, "isCurrent" | "beforeDispatch"> & {
    readonly reason?: string;
  } = {},
): Promise<Run> {
  return await postRunDecision(plan.id, "approve", { isCurrent, beforeDispatch },
    (observed): observed is Run =>
      observed?.id === plan.id && observed.type === plan.type &&
      observed.workspaceId === plan.workspaceId && observed.capsuleId === plan.capsuleId &&
      observed.planDigest === plan.planDigest &&
      observed.baseStateGeneration === plan.baseStateGeneration &&
      observed.status === "succeeded",
    reason ? { reason } : {},
  );
}

export async function getRunLogs(
  id: string,
  options: Pick<RequestOpts, "signal" | "isCurrent" | "reuseRecentSharedAuthProbe"> = {},
): Promise<RunLogs> {
  return await withControlDeadline("Run logs read", options, (scope) =>
    controlFetch<RunLogs>(`${BASE}/runs/${encodeURIComponent(id)}/logs`, {
      ...scope,
      ...(options.reuseRecentSharedAuthProbe ? { reuseRecentSharedAuthProbe: true } : {}),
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
      `${BASE}/runs/${encodeURIComponent(id)}/cost`, { ...scope, reuseRecentSharedAuthProbe: true },
    ),
  );
  return body.cost;
}

/**
 * Applies a reviewed app Plan through the unified Run surface. The backend
 * rebuilds its apply guard and the browser accepts only the linked Apply.
 */
export async function createApplyRun(
  plan: ApplyReviewRun,
  input: Pick<RequestOpts, "isCurrent" | "beforeDispatch" | "keepalive"> & {
    readonly timeoutMs?: number;
  } = {},
): Promise<{ readonly run: Run }> {
  if (!applyRunTypeForReview(plan)) {
    throw new ControlApiError(400, "invalid_apply_plan", "An app Plan is required to create an Apply.");
  }
  const planRunId = plan.id;
  throwIfReadRetired(input);
  const controller = input.timeoutMs && input.timeoutMs > 0 ? new AbortController() : undefined;
  const timeout = controller ? setTimeout(() => controller.abort(), input.timeoutMs) : undefined;
  let dispatched = false;
  try {
    const body = await controlFetch<unknown>(
      `${BASE}/runs/${encodeURIComponent(planRunId)}/apply`,
      {
        method: "POST",
        signal: controller?.signal,
        isCurrent: input.isCurrent,
        ...(input.keepalive && plan.type === "plan" ? { keepalive: true } : {}),
        beforeDispatch: () => {
          input.beforeDispatch?.();
          dispatched = true;
        },
        acceptResponseAfterAbort: true,
        body: {},
      },
    );
    throwIfReadRetired(input);
    if (!isRecord(body) || !matchesReviewedApplyRun(plan, body.run)) {
      throw new ControlApiError(502, "invalid_apply_response", "Apply returned an invalid response.");
    }
    return { run: body.run as Run };
  } catch (error) {
    const cause = controller?.signal.aborted && isAbortError(error)
      ? new ControlApiError(0, "request_timeout", `apply request timed out after ${input.timeoutMs}ms`)
      : error;
    if (!dispatched || (cause instanceof ControlApiError && cause.status > 0 &&
      cause.status < 500 && cause.status !== 408 && cause.code !== "request_timeout")) {
      throw cause;
    }
    // The server may have queued an Apply before its response was lost.
    // Callers now reconcile through read-only Run history.
    throw new ControlApiIndeterminateError(
      "apply",
      "Apply request outcome is indeterminate; reconcile the exact PlanRun before trying again.",
      cause,
    );
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

/** Cancel a queued or waiting-for-approval Run and verify its settled state. */
export async function cancelRun(
  run: Run,
  scope: Pick<RequestOpts, "isCurrent" | "beforeDispatch"> = {},
): Promise<Run> {
  return await postRunDecision(run.id, "cancel", scope, (observed): observed is Run =>
    observed?.id === run.id && observed.type === run.type &&
    observed.workspaceId === run.workspaceId && observed.capsuleId === run.capsuleId &&
    observed.status === "cancelled",
  );
}

export async function getRunGroup(
  id: string,
  options: Pick<RequestOpts, "signal" | "isCurrent" | "reuseRecentSharedAuthProbe"> = {},
): Promise<RunGroupWithRuns> {
  return await withControlDeadline("Run group read", options, (scope) =>
    controlFetch<RunGroupWithRuns>(
      `${BASE}/run-groups/${encodeURIComponent(id)}`,
      {
        ...scope,
        ...(options.reuseRecentSharedAuthProbe ? { reuseRecentSharedAuthProbe: true } : {}),
      },
    ),
  );
}
