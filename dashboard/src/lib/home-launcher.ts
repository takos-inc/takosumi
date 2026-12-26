/**
 * Home launcher behavior: which tiles open an app, which wait, and their
 * order. Pure so tests can pin it without rendering the view.
 *
 * Every app the person can use or keep gets a tile; nothing is folded away.
 * A tile opens the app's screen only when an authorized screen exists and the
 * app is not installing, being removed or stopped. Every other tile opens the
 * app page. The tiles that cannot be used yet "wait": they are drawn muted
 * with a status mark and sorted after the usable ones.
 */
import type { CapsuleAppView } from "takosumi-contract";
import { type AppState, appStateRank, removalPending } from "./app-screens.ts";

export type HomeAttention = "removal" | "connection" | "update" | "link" | "screen";

/** The authenticated Home summary already decides these safe attention labels. */
export function homeSummaryAttention(
  summary: { readonly state: string; readonly primaryAction?: string },
): HomeAttention | undefined {
  if (summary.state !== "needs_attention") return;
  switch (summary.primaryAction) {
    case "fix_connection": return "connection";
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
>): HomeAttention | undefined {
  if (view.state !== "needs_attention") return;
  if (removalPending(view)) return "removal";
  if (view.primaryAction === "fix_connection") return "connection";
  if (view.primaryAction === "fix_interface_link") return "link";
  if (view.primaryAction === "retry_screen") return "screen";
  const run = view.latestRun;
  if (view.primaryAction !== "retry" || view.applied !== true || view.status !== "active" ||
    (view.viewerRole !== "owner" && view.viewerRole !== "member") ||
    view.incomplete?.length || run?.type !== "apply" || run.status !== "failed") return;
  const errors = view.problems.filter((problem) => problem.severity === "error");
  const failure = errors[0];
  if (errors.length !== 1 || failure?.code !== "run_failed" ||
    failure.runType !== "apply" || !run.id || failure.runId !== run.id) return;
  const uncertain = ["runner_mutation_indeterminate", "apply_output_projection_failed", "capsule_lifecycle_action_failed"];
  if (uncertain.includes(run.errorCode ?? "") || uncertain.includes(failure.errorCode ?? "")) return;
  return "update";
}

export interface HomeLauncherApp {
  readonly attention?: HomeAttention;
  readonly state: AppState;
  readonly surfaces: readonly unknown[];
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
 * Usable apps first in name order, like a phone home screen; then the waiting
 * ones, what needs the person first (appStateRank), then name.
 */
export function sortHomeApps<T extends HomeLauncherApp>(
  apps: readonly T[],
  nameOf: (app: T) => string,
  locale: string,
): T[] {
  const collator = new Intl.Collator(locale, { sensitivity: "base" });
  return [...apps].sort((a, b) => {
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
