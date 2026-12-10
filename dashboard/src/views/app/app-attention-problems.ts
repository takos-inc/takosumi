import type { CapsuleAppProblem } from "../../lib/control-api.ts";

/** Problems the uninstall card tells, not a card of their own. */
const UNINSTALL_CODES = new Set<CapsuleAppProblem["code"]>([
  "uninstall_scheduled",
  "uninstall_blocked",
  "uninstall_failed",
]);

/** Specific errors that supersede the generic `capsule_error` fallback. */
const SPECIFIC_ERROR_CODES = new Set<CapsuleAppProblem["code"]>([
  "connection_unavailable",
  "run_failed",
  "policy_blocked",
  "install_incomplete",
  "screen_unavailable",
]);

/** What a problem is, stable across polls of the same app view. */
export function problemKey(problem: CapsuleAppProblem): string {
  return [
    problem.code,
    problem.runId ?? "",
    problem.provider ?? "",
    problem.connectionId ?? "",
    problem.screenFailure?.id ?? "",
    problem.requirementKey ?? "",
    problem.consumerCapsuleId ?? "",
  ].join("\u0000");
}

function problemPriority(problem: CapsuleAppProblem): number {
  const severityBase =
    problem.severity === "error" ? 0 : problem.severity === "warning" ? 10 : 20;
  switch (problem.code) {
    case "connection_unavailable":
      return severityBase + 0;
    case "install_incomplete":
      return severityBase + 1;
    case "policy_blocked":
      return severityBase + 2;
    case "run_failed":
      return severityBase + 3;
    case "screen_unavailable":
      return severityBase + 4;
    case "capsule_error":
      return severityBase + 9;
    default:
      return severityBase + 5;
  }
}

/**
 * Deduplicates and prioritizes problems so the UI never stacks redundant
 * warning banners (e.g., broken connection + generic capsule_error).
 */
export function consolidateAttentionProblems(
  problems: readonly CapsuleAppProblem[],
  excludeUninstall: boolean,
  uninstallFailed: CapsuleAppProblem | undefined,
  suppressConnectionForUninstall: boolean,
): readonly CapsuleAppProblem[] {
  const filtered = problems.filter(
    (problem) =>
      !UNINSTALL_CODES.has(problem.code) &&
      problem !== uninstallFailed &&
      !(problem.code === "connection_unavailable" && suppressConnectionForUninstall),
  );
  if (excludeUninstall) return [];
  const hasSpecificError = filtered.some(
    (problem) =>
      problem.severity === "error" && SPECIFIC_ERROR_CODES.has(problem.code),
  );
  let seenConnection = false;
  const deduped = filtered.filter((problem) => {
    if (problem.code === "capsule_error" && hasSpecificError) return false;
    if (problem.code === "connection_unavailable") {
      if (seenConnection) return false;
      seenConnection = true;
    }
    return true;
  });
  return [...deduped].sort((a, b) => problemPriority(a) - problemPriority(b));
}
