import {
  DEPLOY_CONTROL_ERROR_HTTP_STATUS_BY_CODE,
  type DeployControlErrorCode,
} from "@takosumi/internal/deploy-control-api";
import { WorkspaceManagementAdmissionConflictError } from "../../../../core/domains/workspaces/management_admission.ts";
import { RunQuotaExceededError } from "../../../../core/domains/deploy-control/errors.ts";
import { errorJson, isRecord, RequestBodyReadError } from "../http-helpers.ts";
import { redactedErrorText } from "../redacted-log.ts";

/**
 * Renders an `OpenTofuControllerError` (carrying a `.code`) to the contract's
 * code->HTTP-status mapping. Bounded body validation keeps its explicit 400/413
 * status; Workspace admission loss is a precondition failure. Other errors
 * collapse to 500.
 */
export function controllerErrorResponse(error: unknown): Response {
  if (error instanceof RequestBodyReadError) {
    return errorJson(error.code, error.message, error.status);
  }
  if (error instanceof RunQuotaExceededError) {
    return errorJson(
      error.quotaCode,
      error.message,
      429,
      undefined,
      error.retryAfterSeconds !== undefined
        ? { "retry-after": String(error.retryAfterSeconds) }
        : {},
      error.details,
    );
  }
  if (error instanceof WorkspaceManagementAdmissionConflictError) {
    return errorJson(
      "failed_precondition",
      "Workspace is not accepting this management operation.",
      409,
      undefined,
      {},
      { reason: "workspace_management_admission_conflict" },
    );
  }
  const code = controllerErrorCode(error);
  if (code) {
    const publicError = publicControllerError(error);
    return errorJson(
      code,
      publicError.message,
      DEPLOY_CONTROL_ERROR_HTTP_STATUS_BY_CODE[code],
      undefined,
      {},
      publicError.details,
    );
  }
  // A non-controller error is a real defect: the public body stays an opaque
  // internal_error, and both the structured operator log and the response carry
  // the same generated requestId for correlation.
  const requestId = `req_${crypto.randomUUID().replaceAll("-", "")}`;
  console.error(
    "control.internal_error",
    JSON.stringify({ requestId, error: redactedErrorText(error) }),
  );
  return errorJson("internal_error", "internal error", 500, requestId);
}

function publicControllerError(error: unknown): {
  readonly message: string;
  readonly details?: unknown;
} {
  const message = error instanceof Error ? error.message : String(error);
  const details = isRecord(error) ? error.details : undefined;
  return {
    message,
    ...(details !== undefined ? { details } : {}),
  };
}

export function controllerErrorCode(
  error: unknown,
): DeployControlErrorCode | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" &&
    code in DEPLOY_CONTROL_ERROR_HTTP_STATUS_BY_CODE
    ? (code as DeployControlErrorCode)
    : undefined;
}

export function controlPlaneUnavailable(): Response {
  return errorJson(
    "feature_unavailable",
    "The control plane is temporarily unavailable.",
    503,
  );
}
