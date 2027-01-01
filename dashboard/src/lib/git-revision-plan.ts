import type { CreateGitRevisionPlanRequest, GitRevisionPlanResponse, Run } from "takosumi-contract";
import { ControlApiError } from "./control-api-error.ts";
import {
  throwIfAborted,
  throwIfReadRetired,
  withControlDeadline,
  type ControlReadScope,
  type RequestOpts,
  type createControlTransport,
} from "./control-transport.ts";
import {
  driveGitPlanReconcile,
  resolveGitPlanPollCadence,
  withGitPlanDeadline,
  type GitPlanPollCadence,
  type ResolvedGitPlanPollCadence,
} from "./git-plan-reconcile.ts";
import { randomUuid } from "./random-uuid.ts";

type Revision = GitRevisionPlanResponse["revisionPlan"];
export type RevisionProgress = (pending: Revision | undefined) => void;

/** A read of this exact coordinator confirmed that preparation is unfinished. */
export class RevisionPlanPreparingError extends ControlApiError {
  constructor(readonly revisionPlanId: string, readonly capsuleId: string) {
    super(409, "revision_plan_preparing", "The update is still being prepared. Read its current status before continuing it.", {
      error: { details: { revisionPlanId, capsuleId } },
    });
    this.name = "RevisionPlanPreparingError";
  }
}

/** A coordinator can remain in planning while its Run is already executing. */
export function queuedRevisionQuery(
  plan: Pick<Revision, "planRunId" | "workspaceId" | "capsuleId"> & { revision: Pick<Revision["revision"], "targetRef"> },
  run: Pick<Run, "id" | "type" | "status" | "workspaceId" | "capsuleId" | "origin">,
): string | undefined {
  if (!plan.planRunId || !plan.workspaceId || !plan.capsuleId ||
    run.id !== plan.planRunId || run.type !== "plan" || run.status !== "queued" ||
    run.workspaceId !== plan.workspaceId || run.capsuleId !== plan.capsuleId ||
    (run.origin && (run.origin.kind !== "revision" || run.origin.ref !== plan.revision.targetRef))) return;
  return new URLSearchParams({ workspaceId: plan.workspaceId, runnerPlanId: run.id }).toString();
}

function observeRevision(
  id: string, capsuleId: string | undefined, ref: string | undefined,
  scope: Pick<RequestOpts, "signal" | "isCurrent">, notify?: RevisionProgress,
) {
  let runId: string | undefined;
  return (response: GitRevisionPlanResponse) => {
    throwIfAborted(scope.signal);
    throwIfReadRetired(scope);
    const plan = response.revisionPlan;
    if (notify) {
      const matches = id && plan.id === id && plan.operation === "revision" &&
        capsuleId && plan.capsuleId === capsuleId && plan.revision?.targetRef &&
        (!ref || plan.revision.targetRef === ref) && plan.phase === "planning" &&
        response.nextAction === "reconcile" && plan.planRunId &&
        (!runId || runId === plan.planRunId) && plan.runnerComputeProvider !== "customer";
      if (matches) runId = plan.planRunId;
      notify(matches ? plan : undefined);
    }
    return response;
  };
}

interface GitRevisionPlanTransport {
  readonly basePath: string;
  readonly controlFetch: ReturnType<typeof createControlTransport>["controlFetch"];
  readonly submitBoundedControlWrite: <T>(label: string, path: string, options: RequestOpts) => Promise<T>;
  readonly retryTransientControlRead: <T>(
    scope: ControlReadScope,
    read: () => Promise<T>,
    cadence: ResolvedGitPlanPollCadence,
  ) => Promise<T>;
}

/** Owns the Capsule revision coordinator while sharing the Dashboard's session transport. */
export function createGitRevisionPlanClient({
  basePath,
  controlFetch,
  submitBoundedControlWrite,
  retryTransientControlRead,
}: GitRevisionPlanTransport) {
  async function readStoredRevisionPlan(
    revisionPlanId: string,
    options: Pick<RequestOpts, "signal" | "isCurrent">,
    cadence: ResolvedGitPlanPollCadence,
  ): Promise<GitRevisionPlanResponse> {
    const path = `${basePath}/revision-plans/${encodeURIComponent(revisionPlanId)}`;
    return await withControlDeadline("Update attempt read", { ...options, cache: "no-store" }, (scope) =>
      retryTransientControlRead(scope, async () => {
        const stored = await controlFetch<GitRevisionPlanResponse>(path, scope);
        if (stored?.revisionPlan) return stored;
        throw new ControlApiError(502, "invalid_revision_read_response", "The stored update attempt could not be read.");
      }, cadence));
  }

  /** Starts the durable Capsule-local Git revision coordinator. */
  async function createGitRevisionPlan(
    capsuleId: string,
    request: CreateGitRevisionPlanRequest,
    idempotencyKey: string = randomUuid(),
    options: Pick<RequestOpts, "signal" | "isCurrent"> = {},
  ): Promise<GitRevisionPlanResponse> {
    throwIfAborted(options.signal);
    throwIfReadRetired(options);
    return await controlFetch<GitRevisionPlanResponse>(
      `${basePath}/capsules/${encodeURIComponent(capsuleId)}/revision-plans`,
      {
        method: "POST",
        headers: { "idempotency-key": idempotencyKey },
        body: request,
        carriesExecutionApproval: Boolean(request.operatorRevisionReview || request.customerExecutionConsent),
        signal: options.signal, isCurrent: options.isCurrent,
      },
    );
  }

  /** Advances exactly one durable Capsule-local revision coordinator phase. */
  async function reconcileGitRevisionPlan(
    revisionPlanId: string,
    options: Pick<RequestOpts, "signal" | "isCurrent"> = {},
  ): Promise<GitRevisionPlanResponse> {
    return await submitBoundedControlWrite<GitRevisionPlanResponse>(
      "Update progress",
      `${basePath}/revision-plans/${encodeURIComponent(revisionPlanId)}/reconcile`,
      { ...options, method: "POST" },
    );
  }

  /** Once a coordinator has an owner, this browser is an observer for the
   * rest of this action. Losing the owner acknowledgement cannot authorize
   * another command. An explicit continuation is a separate interaction. */
  function revisionStep(
    id: string, scope: Pick<RequestOpts, "signal" | "isCurrent">,
    cadence: ResolvedGitPlanPollCadence, capsuleId?: string, targetRef?: string,
  ) {
    let observing = false;
    return async (previous: GitRevisionPlanResponse): Promise<GitRevisionPlanResponse> => {
      if (previous.backgroundPreparation !== undefined) observing = true;
      if (!observing) {
        try {
          return await reconcileGitRevisionPlanForReview(id, scope, cadence, capsuleId, targetRef);
        } catch (failure) {
          // A started check goes on without this page. Keep following it
          // through a lost connection; the deadline still bounds the wait.
          if (!previous.compatibilityCheckStarted || scope.signal?.aborted ||
            !(failure instanceof TypeError || (failure instanceof ControlApiError &&
              (failure.status === 0 || failure.status >= 500)))) throw failure;
          throwIfReadRetired(scope);
          return previous;
        }
      }
      const current = await readStoredRevisionPlan(id, scope, cadence);
      throwIfAborted(scope.signal);
      throwIfReadRetired(scope);
      const plan = current.revisionPlan;
      const expectedApp = capsuleId ?? previous.revisionPlan.capsuleId;
      const expectedRef = targetRef ?? previous.revisionPlan.revision?.targetRef;
      if (!expectedApp || !expectedRef || plan.id !== id || plan.operation !== "revision" ||
        plan.capsuleId !== expectedApp || plan.revision?.targetRef !== expectedRef) {
        throw new ControlApiError(409, "revision_identity_changed", "The update attempt changed.");
      }
      if (current.nextAction === "review_run" && plan.phase === "reviewable" && plan.planRunId) return current;
      if (current.nextAction === "none" && plan.phase === "failed") return current;
      if (current.nextAction !== "reconcile" || plan.phase === "reviewable" ||
        plan.phase === "failed" || plan.phase === "discarded")
        throw new ControlApiError(502, "invalid_revision_read_response", "Unexpected update response.");
      if (current.backgroundPreparation !== "active") throw new RevisionPlanPreparingError(id, expectedApp);
      return current;
    };
  }

  /** A lost acknowledgement or concurrent reconciler can leave a settled Plan. */
  async function reconcileGitRevisionPlanForReview(
    revisionPlanId: string,
    options: Pick<RequestOpts, "signal" | "isCurrent">,
    cadence: ResolvedGitPlanPollCadence,
    capsuleId?: string,
    targetRef?: string,
  ): Promise<GitRevisionPlanResponse> {
    try {
      const response = await reconcileGitRevisionPlan(revisionPlanId, options);
      if (response?.revisionPlan) return response;
      throw new ControlApiError(0, "request_indeterminate", "The update progress response could not be read.");
    } catch (failure) {
      const needsReadback = failure instanceof ControlApiError
        ? failure.status === 0 || failure.status >= 500 ||
          (failure.status === 409 &&
            (failure.code === "reconcile_in_progress" || failure.code === "reconcile_conflict"))
        : failure instanceof TypeError;
      if (!needsReadback) throw failure;
      throwIfAborted(options.signal);
      throwIfReadRetired(options);

      // A GET is enough if this exact coordinator already settled. Pending
      // preparation still requires explicit continuation after the failure.
      const response = await readStoredRevisionPlan(revisionPlanId, options, cadence);
      throwIfAborted(options.signal);
      throwIfReadRetired(options);
      const plan = response?.revisionPlan;
      if (plan?.id !== revisionPlanId || plan.operation !== "revision" ||
        (capsuleId !== undefined && plan.capsuleId !== capsuleId) ||
        (targetRef !== undefined && plan.revision?.targetRef !== targetRef)) throw failure;
      if (response.nextAction === "review_run" && plan.phase === "reviewable" &&
        typeof plan.planRunId === "string" && plan.planRunId.length > 0) return response;
      if (response.nextAction === "none" && plan.phase === "failed") return response;
      if (response.nextAction === "reconcile" && response.compatibilityCheckStarted) return response;
      if (capsuleId && response.nextAction === "reconcile" &&
        plan.phase !== "reviewable" && plan.phase !== "failed" && plan.phase !== "discarded" &&
        typeof plan.revision?.targetRef === "string" && plan.revision.targetRef.length > 0) {
        throw new RevisionPlanPreparingError(revisionPlanId, capsuleId);
      }
      throw failure;
    }
  }

  /**
   * Drives a revision coordinator through explicit reconciliation until its
   * Plan Run is reviewable. Approval and apply stay on the ordinary Run
   * surface; an uncertain create response is allowed to propagate so a caller
   * can retry this exact request with the same idempotency key.
   */
  async function createReviewableGitRevisionPlan(
    capsuleId: string,
    request: CreateGitRevisionPlanRequest,
    options: {
      readonly maxReconciles?: number;
      readonly idempotencyKey?: string;
      readonly isCurrent?: () => boolean;
      /** Bounds the entire coordinator wait; defaults to two minutes. */
      readonly timeoutMs?: number;
      /** Reconcile cadence; see {@link GitPlanPollCadence}. */
      readonly pollCadence?: GitPlanPollCadence;
      readonly onProgress?: RevisionProgress;
      /** Observe this request's acknowledged coordinator before reconciliation. */
      readonly onCreated?: (response: GitRevisionPlanResponse) => void;
      /** Observe the coordinator's final response before a failed result is raised. */
      readonly onSettled?: (response: GitRevisionPlanResponse) => void;
    } = {},
  ): Promise<GitRevisionPlanResponse> {
    const cadence = resolveGitPlanPollCadence(options.pollCadence);
    let acceptedId: string | undefined;
    try {
      return await withGitPlanDeadline("revision", options.timeoutMs, async (signal, keepWaiting) => {
        const requestScope = { signal, isCurrent: options.isCurrent };
        const first = await createGitRevisionPlan(
          capsuleId,
          request.operatorRevisionReview ? { ...request, prepareInBackground: true } : request,
          options.idempotencyKey,
          requestScope,
        );
        throwIfAborted(signal);
        throwIfReadRetired(requestScope);
        if (first.revisionPlan.operation === "revision" && first.revisionPlan.capsuleId === capsuleId &&
          first.revisionPlan.revision?.targetRef === request.ref) acceptedId = first.revisionPlan.id;
        options.onCreated?.(first);
        const observe = observeRevision(first.revisionPlan.id, capsuleId, request.ref, requestScope, options.onProgress);
        observe(first);
        const step = revisionStep(first.revisionPlan.id, requestScope, cadence, capsuleId, request.ref);
        const response = await driveGitPlanReconcile<GitRevisionPlanResponse>({
          kind: "revision",
          maxReconciles: options.maxReconciles ?? 120,
          checkAbort: () => throwIfAborted(signal),
          cadence,
          initial: first,
          keepWaiting,
          reconcile: (previous) => step(previous).then(observe),
        });
        throwIfReadRetired(requestScope);
        options.onSettled?.(response);
        return requireReviewableRevisionPlan(response);
      });
    } catch (failure) {
      if (!(failure instanceof ControlApiError) || failure.code !== "revision_plan_reconcile_timeout" || !acceptedId) {
        throw failure;
      }
      // The browser stopped waiting; only a fresh GET may classify the
      // accepted coordinator. Never resubmit a command after this deadline.
      const stored = await readStoredRevisionPlan(acceptedId, { isCurrent: options.isCurrent }, cadence);
      throwIfReadRetired({ isCurrent: options.isCurrent });
      const plan = stored.revisionPlan;
      if (plan.id !== acceptedId || plan.capsuleId !== capsuleId || plan.operation !== "revision" ||
        plan.revision?.targetRef !== request.ref) throw failure;
      if (stored.nextAction === "review_run" && plan.phase === "reviewable" && plan.planRunId) {
        options.onSettled?.(stored);
        return requireReviewableRevisionPlan(stored);
      }
      if (stored.nextAction === "none" && plan.phase === "failed") {
        options.onSettled?.(stored);
        return requireReviewableRevisionPlan(stored);
      }
      if (stored.nextAction === "reconcile" && plan.phase !== "reviewable" && plan.phase !== "failed" &&
        plan.phase !== "discarded") throw new RevisionPlanPreparingError(acceptedId, capsuleId);
      throw failure;
    }
  }

  /**
   * Continues an existing revision coordinator through its own reconciliation
   * until it asks for a review. Resolves to its last response; the caller reads
   * `revisionPlan.planRunId`.
   */
  async function advanceGitRevisionPlan(
    revisionPlanId: string,
    options: {
      readonly timeoutMs?: number;
      readonly pollCadence?: GitPlanPollCadence;
      readonly onProgress?: RevisionProgress;
      readonly isCurrent?: () => boolean;
      readonly expectedCapsuleId?: string;
    } = {},
  ): Promise<GitRevisionPlanResponse> {
    const cadence = resolveGitPlanPollCadence(options.pollCadence);
    return await withGitPlanDeadline("revision", options.timeoutMs, async (signal, keepWaiting) => {
      const requestScope = { signal, isCurrent: options.isCurrent };
      const observe = observeRevision(revisionPlanId, options.expectedCapsuleId, undefined, requestScope, options.onProgress);
      const reconcile = () => reconcileGitRevisionPlanForReview(revisionPlanId, requestScope, cadence, options.expectedCapsuleId).then(observe);
      const first = await reconcile();
      const step = revisionStep(revisionPlanId, requestScope, cadence, options.expectedCapsuleId,
        first.revisionPlan.revision?.targetRef);
      throwIfAborted(signal);
      throwIfReadRetired(requestScope);
      const response = await driveGitPlanReconcile<GitRevisionPlanResponse>({
        kind: "revision",
        maxReconciles: 120,
        checkAbort: () => throwIfAborted(signal),
        cadence,
        initial: first,
        keepWaiting,
        reconcile: (previous) => step(previous).then(observe),
      });
      throwIfReadRetired(requestScope);
      return response;
    });
  }

  /** Read only: whether this app's version change has a check under way. */
  async function revisionCheckStarted(
    revisionPlanId: string, capsuleId: string, options: Pick<RequestOpts, "isCurrent"> = {},
  ): Promise<boolean> {
    const stored = await readStoredRevisionPlan(revisionPlanId, options, resolveGitPlanPollCadence(undefined));
    return stored.compatibilityCheckStarted === true && stored.nextAction === "reconcile" &&
      stored.backgroundPreparation === undefined &&
      stored.revisionPlan.id === revisionPlanId && stored.revisionPlan.capsuleId === capsuleId;
  }

  return {
    revisionCheckStarted,
    createGitRevisionPlan,
    reconcileGitRevisionPlan,
    createReviewableGitRevisionPlan,
    advanceGitRevisionPlan,
  };
}

/**
 * The settled revision as a reviewable Plan Run, or its own diagnostic as a
 * `ControlApiError` (e.g. `revision_already_current` when there is nothing to
 * update).
 */
export function requireReviewableRevisionPlan(
  response: GitRevisionPlanResponse,
): GitRevisionPlanResponse & {
  readonly revisionPlan: { readonly planRunId: string };
} {
  const planRunId = response.revisionPlan.planRunId;
  if (response.nextAction !== "review_run" || !planRunId) {
    throw new ControlApiError(
      409,
      response.revisionPlan.diagnostic?.code ?? "revision_plan_failed",
      response.revisionPlan.diagnostic?.message ??
        "The revision plan did not produce a reviewable Run.",
      response,
    );
  }
  return { ...response, revisionPlan: { ...response.revisionPlan, planRunId } };
}

/** Whether a version check found that the app already runs that version. */
export function isRevisionAlreadyCurrent(error: unknown): boolean {
  return error instanceof ControlApiError && error.code === "revision_already_current";
}
