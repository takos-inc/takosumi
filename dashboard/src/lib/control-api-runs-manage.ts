/**
 * Control-plane Run mutation, history pagination, and RunGroup APIs.
 */

import {
  controlFetch,
  throwIfReadRetired,
  withControlDeadline,
  type ControlReadScope,
  type RequestOpts,
} from "./control-transport.ts";
import {
  BASE,
  clientRejectionOnDeadline,
  ControlApiError,
  ControlApiIndeterminateError,
  isAbortError,
  isRecord,
  query,
  type Run,
  type RunGroupWithRuns,
  type RunType,
} from "./control-api-core.ts";
import { isMutationOutcomeUnknown } from "./control-api-write.ts";
import {
  applyRunTypeForReview,
  buildCapsuleRunsPath,
  getRun,
  matchesReviewedApplyRun,
  parseCapsuleRunPage,
  type ApplyReviewRun,
  type CapsuleRunPage,
} from "./control-api-runs-read.ts";

export async function listRuns(
  workspaceId: string,
  limit?: number,
): Promise<readonly Run[]> {
  const body = await controlFetch<{ runs?: readonly Run[] }>(
    `${BASE}/workspaces/${encodeURIComponent(workspaceId)}/runs${query({ limit })}`,
  );
  return body.runs ?? [];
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
  const path = buildCapsuleRunsPath(capsuleId, options);
  const request = (
    scope: ControlReadScope,
    onResponseStatus?: (status: number) => void,
  ) =>
    controlFetch<{ runs?: unknown; nextCursor?: unknown }>(path, {
      ...scope,
      ...(options.reuseRecentSharedAuthProbe
        ? { reuseRecentSharedAuthProbe: true }
        : {}),
      onResponseStatus,
      identifyReadTransportFailure: options.identifyReadTransportFailure,
    });
  const scope = {
    signal: options.signal,
    cache: options.cache,
    isCurrent: options.isCurrent,
  };
  let refusalStatus: number | undefined;
  const body = options.withDeadline
    ? await withControlDeadline("App history read", scope, (bounded) =>
        request(bounded, (status) => {
          if (status === 403 || status === 404) {
            refusalStatus = status;
            options.onReadRefusal?.();
          }
        }),
      ).catch((failure: unknown) => {
        throwIfReadRetired(scope);
        throw clientRejectionOnDeadline(refusalStatus, failure) ?? failure;
      })
    : await request(scope);
  return parseCapsuleRunPage(capsuleId, body);
}

/** Create a plan run for a Capsule. Returns the opaque Run envelope. */
export async function planCapsule(
  capsuleId: string,
  options: {
    readonly compatibilityReportId?: string;
    readonly requireInitialState?: true;
    readonly initialRetryKey?: string;
    readonly approvalHeader?: string;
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
        ...(retry || options.approvalHeader ? { headers: {
          ...(retry ? { "idempotency-key": initialRetryKey } : {}),
          ...(options.approvalHeader ? { "X-Takosumi-Execution-Approval": options.approvalHeader } : {}),
        } } : {}),
        body: {
          ...(options.compatibilityReportId
            ? { compatibilityReportId: options.compatibilityReportId }
            : {}),
          ...(!retry && options.requireInitialState
            ? { requireInitialState: true }
            : {}),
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
  options: Pick<RequestOpts, "isCurrent" | "headers"> = {},
): Promise<unknown> {
  return await controlFetch<unknown>(
    `${BASE}/capsules/${encodeURIComponent(capsuleId)}/destroy-plan`,
    { method: "POST", isCurrent: options.isCurrent, headers: options.headers },
  );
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
    const result = await withControlDeadline(label, scope, (requestScope) =>
      controlFetch<{ run: Run }>(
        `${BASE}/runs/${encodeURIComponent(id)}/${action}`,
        {
          ...requestScope,
          method: "POST",
          body,
          beforeDispatch: () => {
            beforeDispatch?.();
            dispatched = true;
          },
          onResponseStatus: (status) => {
            responseStatus = status;
          },
        },
      ),
    );
    throwIfReadRetired(scope);
    if (matches(result?.run)) return result.run;
    throw action === "approve"
      ? new ControlApiError(
          502,
          "invalid_plan_approval_response",
          "The approval response did not match this Plan.",
        )
      : new ControlApiError(
          502,
          "invalid_run_cancellation_response",
          "The cancellation response did not match this Run.",
        );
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
  {
    reason,
    isCurrent,
    beforeDispatch,
  }: Pick<RequestOpts, "isCurrent" | "beforeDispatch"> & {
    readonly reason?: string;
  } = {},
): Promise<Run> {
  return await postRunDecision(
    plan.id,
    "approve",
    { isCurrent, beforeDispatch },
    (observed): observed is Run =>
      observed?.id === plan.id &&
      observed.type === plan.type &&
      observed.workspaceId === plan.workspaceId &&
      observed.capsuleId === plan.capsuleId &&
      observed.planDigest === plan.planDigest &&
      observed.baseStateGeneration === plan.baseStateGeneration &&
      observed.status === "succeeded",
    reason ? { reason } : {},
  );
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
    throw new ControlApiError(
      400,
      "invalid_apply_plan",
      "An app Plan is required to create an Apply.",
    );
  }
  const planRunId = plan.id;
  throwIfReadRetired(input);
  const controller =
    input.timeoutMs && input.timeoutMs > 0 ? new AbortController() : undefined;
  const timeout = controller
    ? setTimeout(() => controller.abort(), input.timeoutMs)
    : undefined;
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
      throw new ControlApiError(
        502,
        "invalid_apply_response",
        "Apply returned an invalid response.",
      );
    }
    return { run: body.run as Run };
  } catch (error) {
    const cause =
      controller?.signal.aborted && isAbortError(error)
        ? new ControlApiError(
            0,
            "request_timeout",
            `apply request timed out after ${input.timeoutMs}ms`,
          )
        : error;
    if (
      !dispatched ||
      (cause instanceof ControlApiError &&
        cause.status > 0 &&
        cause.status < 500 &&
        cause.status !== 408 &&
        cause.code !== "request_timeout")
    ) {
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
  return await postRunDecision(
    run.id,
    "cancel",
    scope,
    (observed): observed is Run =>
      observed?.id === run.id &&
      observed.type === run.type &&
      observed.workspaceId === run.workspaceId &&
      observed.capsuleId === run.capsuleId &&
      observed.status === "cancelled",
  );
}

export async function getRunGroup(
  id: string,
  options: Pick<
    RequestOpts,
    "signal" | "isCurrent" | "reuseRecentSharedAuthProbe"
  > = {},
): Promise<RunGroupWithRuns> {
  return await withControlDeadline("Run group read", options, (scope) =>
    controlFetch<RunGroupWithRuns>(
      `${BASE}/run-groups/${encodeURIComponent(id)}`,
      {
        ...scope,
        ...(options.reuseRecentSharedAuthProbe
          ? { reuseRecentSharedAuthProbe: true }
          : {}),
      },
    ),
  );
}
