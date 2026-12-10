import type { TakosumiSubject } from "@takosjp/takosumi-accounts-contract";
import type { ControlPlaneOperations } from "./control-operations.ts";
import { constantTimeEqual } from "./encoding.ts";
import {
  bearerToken,
  errorJson,
  json,
  methodNotAllowed,
  readJsonObject,
  stringValue,
} from "./http-helpers.ts";
import type { AccountsStore } from "./store.ts";

const TAKOSUMI_PRIVACY_OPERATIONS_TOKEN_HEADER =
  "x-takosumi-privacy-operations-token";

const OPERATOR_ACCOUNT_ROUTE_RE =
  /^\/internal\/v1\/operator\/accounts\/([^/]+)\/(suspend|unsuspend)$/u;
const SUBJECT_PATTERN = /^tsub_[A-Za-z0-9_.:-]{1,120}$/u;
const MAX_REASON_LENGTH = 500;
const MAX_WORKSPACES_PER_SUSPEND = 100;
const MAX_RUNS_PER_WORKSPACE_SCAN = 200;

export interface OperatorAccountRoute {
  readonly subject: TakosumiSubject;
  readonly action: "suspend" | "unsuspend";
}

export function matchOperatorAccountRoute(
  pathname: string,
): OperatorAccountRoute | undefined {
  const match = OPERATOR_ACCOUNT_ROUTE_RE.exec(pathname);
  if (!match) return undefined;
  let subject: string;
  try {
    subject = decodeURIComponent(match[1] ?? "");
  } catch {
    return undefined;
  }
  if (!SUBJECT_PATTERN.test(subject)) return undefined;
  const action = match[2] === "unsuspend" ? "unsuspend" : "suspend";
  return { subject: subject as TakosumiSubject, action };
}

function authorizeOperatorRequest(input: {
  readonly request: Request;
  readonly operatorControlToken?: string;
  readonly privacyOperationsToken?: string;
}): Response | undefined {
  const controlToken = input.operatorControlToken?.trim() || undefined;
  const privacyToken = input.privacyOperationsToken?.trim() || undefined;
  if (!controlToken && !privacyToken) {
    return errorJson(
      "feature_unavailable",
      "Operator account operations are not configured.",
      503,
      input.request,
    );
  }
  const bearer = bearerToken(input.request.headers.get("authorization"));
  if (bearer && controlToken && constantTimeEqual(bearer, controlToken)) {
    return undefined;
  }
  const privacyHeader =
    input.request.headers.get(TAKOSUMI_PRIVACY_OPERATIONS_TOKEN_HEADER) ?? "";
  if (
    privacyHeader &&
    privacyToken &&
    constantTimeEqual(privacyHeader, privacyToken)
  ) {
    return undefined;
  }
  return errorJson(
    "unauthorized",
    "operator credentials are required",
    401,
    input.request,
  );
}

async function cancelActiveRunsForSubject(
  operations: ControlPlaneOperations | undefined,
  subject: TakosumiSubject,
): Promise<{
  readonly cancelledRunIds: readonly string[];
  readonly failedRunCancellations: readonly string[];
}> {
  if (!operations) {
    return { cancelledRunIds: [], failedRunCancellations: [] };
  }
  const workspaceIds = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const listed = await operations.workspaces.listWorkspacesForAccountPage(
      subject,
      {
        includeArchived: true,
        order: "created_asc",
        limit: MAX_WORKSPACES_PER_SUSPEND,
        ...(cursor ? { cursor } : {}),
      },
    );
    for (const ws of listed.items) {
      workspaceIds.add(ws.id);
    }
    if (!listed.nextCursor || listed.nextCursor === cursor) break;
    cursor = listed.nextCursor;
  }

  const candidateRunIds = new Set<string>();
  for (const workspaceId of workspaceIds) {
    const workspace = await operations.workspaces
      .getWorkspace(workspaceId)
      .catch(() => undefined);
    const isOwner = workspace?.ownerUserId === subject;
    const runs = await operations.listRuns(workspaceId, {
      limit: MAX_RUNS_PER_WORKSPACE_SCAN,
    });
    for (const run of runs) {
      if (run.status !== "queued" && run.status !== "running") continue;
      if (isOwner || run.createdBy === subject) {
        candidateRunIds.add(run.id);
      }
    }
  }

  const cancelledRunIds: string[] = [];
  const failedRunCancellations: string[] = [];
  for (const runId of candidateRunIds) {
    try {
      await operations.cancelRun(runId);
      cancelledRunIds.push(runId);
    } catch {
      failedRunCancellations.push(runId);
    }
  }
  return {
    cancelledRunIds: cancelledRunIds.sort(),
    failedRunCancellations: failedRunCancellations.sort(),
  };
}

export async function handleOperatorAccountRequest(input: {
  readonly request: Request;
  readonly route: OperatorAccountRoute;
  readonly store: AccountsStore;
  readonly resolveOperations?: () => Promise<ControlPlaneOperations | undefined>;
  readonly operatorControlToken?: string;
  readonly privacyOperationsToken?: string;
  readonly now?: number;
}): Promise<Response> {
  if (input.request.method !== "POST") {
    return methodNotAllowed("POST");
  }
  const denied = authorizeOperatorRequest({
    request: input.request,
    operatorControlToken: input.operatorControlToken,
    privacyOperationsToken: input.privacyOperationsToken,
  });
  if (denied) return denied;
  if (typeof input.store.setAccountSuspension !== "function") {
    return errorJson(
      "feature_unavailable",
      "Account suspension store support is unavailable.",
      503,
      input.request,
    );
  }

  const now = input.now ?? Date.now();
  if (input.route.action === "unsuspend") {
    const result = await input.store.setAccountSuspension({
      subject: input.route.subject,
      now,
    });
    if (!result) {
      return errorJson("not_found", "account not found", 404, input.request);
    }
    return json(
      {
        subject: input.route.subject,
        suspended: false,
      },
      200,
      { "cache-control": "no-store" },
    );
  }

  let reason: string | undefined;
  const contentLength = input.request.headers.get("content-length");
  const hasBody = contentLength !== "0" && input.request.body !== null;
  if (hasBody) {
    const body = await readJsonObject(input.request);
    if (!body) {
      return errorJson(
        "invalid_request",
        "request body must be a JSON object",
        400,
        input.request,
      );
    }
    if (body.reason !== undefined) {
      const parsedReason = stringValue(body.reason)?.trim();
      if (!parsedReason || parsedReason.length > MAX_REASON_LENGTH) {
        return errorJson(
          "invalid_request",
          `reason must be a non-empty string up to ${MAX_REASON_LENGTH} characters`,
          400,
          input.request,
        );
      }
      reason = parsedReason;
    }
  }

  const suspended = await input.store.setAccountSuspension({
    subject: input.route.subject,
    disabledAt: now,
    ...(reason ? { reason } : {}),
    now,
  });
  if (!suspended) {
    return errorJson("not_found", "account not found", 404, input.request);
  }

  const operations = input.resolveOperations
    ? await input.resolveOperations().catch(() => undefined)
    : undefined;
  const runCancellation = await cancelActiveRunsForSubject(
    operations,
    input.route.subject,
  );

  return json(
    {
      subject: input.route.subject,
      suspended: true,
      disabledAt: now,
      ...(reason ? { reason } : {}),
      revokedSessions: suspended.revokedSessions,
      revokedPersonalAccessTokens: suspended.revokedPersonalAccessTokens,
      cancelledRunIds: runCancellation.cancelledRunIds,
      failedRunCancellations: runCancellation.failedRunCancellations,
    },
    200,
    { "cache-control": "no-store" },
  );
}
