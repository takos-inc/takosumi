import type { CapsuleAppProblem, CapsuleAppView } from "../../lib/control-api-core.ts";
import { isAppRemovalRun } from "../../lib/app-access.ts";
import {
  appUninstallConnectionNotice,
  appUninstallFailure,
} from "../../lib/capsule-uninstall.ts";
import {
  runApplyRequiresRecovery,
  runRequiresStateCheck,
} from "../../lib/run-errors.ts";
import type { MessageKey } from "../../i18n/index.ts";

type ConnectionCopy = { readonly title: MessageKey; readonly hint: MessageKey; readonly action: MessageKey };
const CONNECTION_COPY: Record<NonNullable<CapsuleAppProblem["connectionStatus"]>, ConnectionCopy> = {
  missing: { title: "app.problem.connectionMissingTitle", hint: "app.problem.connectionMissingHint", action: "app.action.chooseConnection" },
  expired: { title: "app.problem.connectionExpiredTitle", hint: "app.problem.connectionExpiredHint", action: "app.action.fixConnection" },
  revoked: { title: "app.problem.connectionRevokedTitle", hint: "app.problem.connectionRevokedHint", action: "app.action.fixConnection" },
  error: { title: "app.problem.connectionErrorTitle", hint: "app.problem.connectionErrorHint", action: "app.action.fixConnection" },
  pending: { title: "app.problem.connectionPendingTitle", hint: "app.problem.connectionPendingHint", action: "app.action.fixConnection" },
};

/** A summary without connection status never claims that reconnecting is the fix. */
export function connectionRecoveryCopy(status: CapsuleAppProblem["connectionStatus"]): ConnectionCopy {
  return status ? CONNECTION_COPY[status] : {
    title: "app.problem.connection",
    hint: "app.problem.connectionHint",
    action: "app.action.fixConnection",
  };
}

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
  "oidc_issuer_mismatch",
]);

/** Problem codes whose own card offers the `retry` action. */
const RETRY_CARD_CODES = new Set<CapsuleAppProblem["code"]>([
  "policy_blocked",
  "run_failed",
  "capsule_error",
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
 * warning banners (e.g., broken connection + generic capsule_error) while
 * preserving blocking non-uninstall errors (e.g., policy_blocked) and always
 * keeping error-severity connection issues over warning-severity ones.
 */
export function consolidateAttentionProblems(
  problems: readonly CapsuleAppProblem[],
  uninstallFailed: CapsuleAppProblem | undefined,
  suppressConnectionForUninstall: boolean,
): readonly CapsuleAppProblem[] {
  const filtered = problems.filter(
    (problem) =>
      !UNINSTALL_CODES.has(problem.code) &&
      problem !== uninstallFailed &&
      !(problem.code === "connection_unavailable" && suppressConnectionForUninstall),
  );
  // Prioritize BEFORE deduplicating so an `error`-severity required connection
  // is never dropped in favor of a preceding `warning`-severity alias.
  const sorted = [...filtered].sort((a, b) => problemPriority(a) - problemPriority(b));
  const hasSpecificError = sorted.some(
    (problem) =>
      problem.severity === "error" && SPECIFIC_ERROR_CODES.has(problem.code),
  );
  let seenConnection = false;
  return sorted.filter((problem) => {
    if (problem.code === "capsule_error" && hasSpecificError) return false;
    if (problem.code === "connection_unavailable") {
      if (seenConnection) return false;
      seenConnection = true;
    }
    return true;
  });
}

/**
 * True ONLY when a visible card in `AppAttentionSection` renders the server's
 * primary `fix_connection` or `retry` button, so the header never suppresses
 * the sole recovery CTA when the card omits it (for example on a non-scheduled
 * uninstall failure with an unavailable required connection).
 */
export function attentionBannerRendersPrimaryAction(
  view: Pick<CapsuleAppView, "primaryAction" | "problems" | "uninstall" | "latestRun">,
  options: {
    readonly canUninstall?: boolean;
    readonly canFixConnection?: boolean;
  } = {},
): boolean {
  if (view.primaryAction !== "fix_connection" && view.primaryAction !== "retry") {
    return false;
  }
  const uninstallFailed = appUninstallFailure(view);
  const uninstallBlocked = view.problems.some((problem) => problem.code === "uninstall_blocked");
  const showUninstallCard = Boolean(view.uninstall.scheduled || uninstallFailed || uninstallBlocked);
  const uninstallConnectionNotice = showUninstallCard ? appUninstallConnectionNotice(view) : undefined;
  const cards = consolidateAttentionProblems(
    view.problems,
    uninstallFailed,
    Boolean(uninstallConnectionNotice),
  );
  const lead = cards[0];

  if (view.primaryAction === "fix_connection") {
    return lead?.code === "connection_unavailable" && options.canFixConnection !== false;
  }

  // `retry` can be rendered either by the uninstall card (for an uninstall failure)
  // or by the visible lead problem card.
  const uninstallCardRendersRetry =
    showUninstallCard &&
    uninstallFailed !== undefined &&
    options.canUninstall !== false &&
    !runRequiresStateCheck(view.latestRun) &&
    !runRequiresStateCheck(uninstallFailed) &&
    !uninstallConnectionNotice;
  if (uninstallCardRendersRetry) return true;

  return (
    lead !== undefined &&
    RETRY_CARD_CODES.has(lead.code) &&
    !runApplyRequiresRecovery(view.latestRun) &&
    !runApplyRequiresRecovery(lead) &&
    !(options.canUninstall === false && isAppRemovalRun(lead.runType))
  );
}
