/**
 * Home launcher behavior: which tiles open an app, which wait, and their
 * order. Pure so tests can pin it without rendering the view.
 *
 * Search and management include every tile in one list.
 * A tile opens the app's screen only when an authorized screen exists and the
 * app is not installing, being removed or stopped. Every other tile opens the
 * app page. The tiles that cannot be used yet "wait": they are drawn muted
 * with a status mark and sorted after the usable ones.
 */
import { runFailureMayAffectRuntime, type CapsuleAppView } from "takosumi-contract";
import { type AppState, appStateRank, removalPending } from "./app-screens.ts";

/** `update`: the app kept running. `change`: a change stopped halfway; the version before it is still current. */
export type HomeAttention = "removal" | "connection" | "update" | "change" | "link" | "screen" | "sign_in" | "review";

/** The authenticated Home summary already decides these safe attention labels. */
export function homeSummaryAttention(
  summary: {
    readonly state: string;
    readonly primaryAction?: string;
    readonly signInIssue?: "issuer_changed";
    readonly role?: "owner" | "member";
    readonly applied?: boolean;
    readonly removalIssue?: "incomplete";
  },
): HomeAttention | undefined {
  if (summary.state !== "needs_attention") return;
  switch (summary.primaryAction) {
    case "none": return summary.signInIssue === "issuer_changed" ? "sign_in" : undefined;
    case "review": return "review";
    case "fix_connection":
      return summary.role === "owner" && summary.applied === true && summary.removalIssue === "incomplete"
        ? "removal" : "connection";
    case "fix_interface_link": return "link";
    case "retry_screen": return "screen";
    case "cancel_uninstall":
    case "uninstall_now": return "removal";
    default: return;
  }
}

/** A summary alone cannot distinguish a failed update from a failed teardown. */
export function homeAttention(view: Pick<CapsuleAppView,
  "state" | "primaryAction" | "uninstall" | "problems" | "latestRun" | "status" |
  "applied" | "viewerRole" | "incomplete"
> & Partial<Pick<CapsuleAppView, "version">>): HomeAttention | undefined {
  if (view.state !== "needs_attention") return;
  if (removalPending(view)) return "removal";
  if (view.primaryAction === "review") return "review";
  if (view.primaryAction === "fix_connection") return "connection";
  if (view.primaryAction === "fix_interface_link") return "link";
  if (view.primaryAction === "retry_screen") return "screen";
  if (view.primaryAction === "none" &&
    view.problems.find(problem => problem.severity === "error")?.code === "oidc_issuer_mismatch") return "sign_in";
  const run = view.latestRun;
  if (view.primaryAction === "retry" && view.version?.lastChangeFailed && view.version.current &&
    !runFailureMayAffectRuntime(run) && view.problems.every((problem) => problem.severity !== "error" ||
      (problem.code === "run_failed" || problem.code === "capsule_error") &&
      problem.runType !== "destroy_plan" && problem.runType !== "destroy_apply" &&
      !runFailureMayAffectRuntime(problem))) return "change";
  if (view.primaryAction !== "retry" || view.applied !== true || view.status !== "active" ||
    (view.viewerRole !== "owner" && view.viewerRole !== "member") ||
    view.incomplete?.length || run?.type !== "apply" || run.status !== "failed") return;
  const errors = view.problems.filter((problem) => problem.severity === "error");
  const failure = errors[0];
  if (errors.length !== 1 || failure?.code !== "run_failed" ||
    failure.runType !== "apply" || !run.id || failure.runId !== run.id) return;
  if (runFailureMayAffectRuntime(run) || runFailureMayAffectRuntime(failure)) return;
  return "update";
}

export interface HomeLauncherApp {
  readonly attention?: HomeAttention;
  readonly state: AppState;
  readonly surfaces: readonly unknown[];
}

/** Only a complete, authoritative screen read can establish management-only. */
export function homeAppManagementOnly(input: {
  readonly state: AppState;
  readonly primaryAction?: string;
  readonly role?: "owner" | "member";
  readonly registeredScreenCount?: number;
  readonly screenReadComplete: boolean;
}): boolean {
  return input.state === "ready" && input.primaryAction === "view_resources" &&
    input.role === "owner" && input.screenReadComplete &&
    input.registeredScreenCount === 0;
}

/** The tile opens the app's first authorized screen in a new tab. */
export function homeAppOpens(app: HomeLauncherApp): boolean {
  return (
    app.surfaces.length > 0 &&
    app.state !== "installing" &&
    (app.state !== "needs_attention" || app.attention === "update") &&
    app.state !== "uninstalling" &&
    app.state !== "stopped"
  );
}

/**
 * Not usable yet (installing, never applied, failed without a screen, being
 * removed, stopped). An installed app without a screen does not wait: its
 * tile simply opens the app page.
 */
export function homeAppWaiting(app: HomeLauncherApp): boolean {
  return (
    !homeAppOpens(app) &&
    app.state !== "ready" &&
    app.state !== "update_available"
  );
}

/**
 * Lead with launchable apps, followed by installed apps that open their
 * management page. Waiting apps keep their urgency order and remain visible.
 */
export function sortHomeApps<T extends HomeLauncherApp>(
  apps: readonly T[],
  nameOf: (app: T) => string,
  locale: string,
): T[] {
  const collator = new Intl.Collator(locale, { sensitivity: "base" });
  return [...apps].sort((a, b) => {
    const launch = Number(homeAppOpens(b)) - Number(homeAppOpens(a));
    if (launch !== 0) return launch;
    const aWaits = homeAppWaiting(a);
    const waiting = Number(aWaits) - Number(homeAppWaiting(b));
    if (waiting !== 0) return waiting;
    if (aWaits) {
      const rank = appStateRank(a.state) - appStateRank(b.state);
      if (rank !== 0) return rank;
    }
    return collator.compare(nameOf(a), nameOf(b));
  });
}
