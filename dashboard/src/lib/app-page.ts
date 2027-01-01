/**
 * Core presentation logic for the installed-app Overview and the Home overview
 * (TASK-0115). The control plane computes the app's state, primary action and
 * problems (`GET /capsules/:id/app`); these helpers only choose the words for
 * them without pulling lazy pane formatters (History, Inventory, Cost,
 * Settings bindings live in `lib/app-page-details.ts`).
 */
import type { Resource } from "solid-js";
import type {
  Capsule,
  CapsuleAppAction,
  CapsuleAppIncompleteSection,
  CapsuleAppProblem,
  CapsuleAppScreen,
  CapsuleAppView,
  Run,
} from "./control-api.ts";
import { isSafeLinkHref } from "takosumi-contract";
import type { MessageKey } from "../i18n/index.ts";
import { effectiveCapsuleStatus } from "./capsules-ui.ts";
import { readableProviderSourceLabel } from "./provider-labels.ts";
import { settledOrUndefined } from "./resource-read.ts";
import { type AppState, appStateRank } from "./app-screens.ts";

/**
 * The loaded value of a supporting read, kept while it refreshes, without
 * registering with the route's Suspense boundary. A failed read is simply
 * `undefined`; every section renders its own loading and failure state.
 */
/** True once a supporting read has loaded without error (also while it refreshes). */
export function isSettled(resource: Resource<unknown>): boolean {
  return (
    (resource.state === "ready" || resource.state === "refreshing") &&
    !resource.error
  );
}

export function settledValue<T>(resource: Resource<T>): T | undefined {
  return settledOrUndefined(resource);
}

// --- app state ---------------------------------------------------------------

export { type AppState, appStateRank };

/**
 * One state per app, derived from the Capsule projection only so Home can
 * show it for every app without per-app reads. The app page itself shows the
 * control plane's own state and problems for the app
 * (`GET /capsules/:id/app`).
 */
export function appState(
  capsule: Pick<
    Capsule,
    | "status"
    | "freshness"
    | "updatedAt"
    | "currentStateVersionId"
    | "currentStateGeneration"
    | "uninstall"
  >,
  options: { readonly now?: number } = {},
): AppState {
  if (
    capsule.status === "uninstalled" ||
    capsule.uninstall?.phase === "destroying"
  ) {
    return capsule.status === "error" ? "needs_attention" : "uninstalling";
  }
  const status = effectiveCapsuleStatus(capsule, options);
  // Applied once a state exists, even where a projection omits its id.
  if (!capsule.currentStateVersionId && !(capsule.currentStateGeneration > 0)) {
    return status === "error" || status === "needs_attention"
      ? "needs_attention"
      : "installing";
  }
  if (status === "error" || status === "needs_attention") {
    return "needs_attention";
  }
  if (status === "disabled") return "stopped";
  if (status === "stale") return "update_available";
  return "ready";
}

// --- versions ------------------------------------------------------------------

const FULL_COMMIT = /^[0-9a-f]{40}$/iu;

/**
 * A version as a person reads it: the tag or branch with the short commit
 * (`v1.2.0 · 0123abc`), or the short commit alone when the ref is itself a
 * commit or `HEAD`. Nothing is hidden: the exact commit stays in the label.
 */
export function versionLabel(
  ref: string | undefined,
  commit: string | undefined,
): string | undefined {
  const trimmedRef = ref?.trim() ?? "";
  const trimmedCommit = commit?.trim() ?? "";
  const shortCommit = trimmedCommit ? trimmedCommit.slice(0, 7) : "";
  if (!trimmedRef || trimmedRef === "HEAD" || FULL_COMMIT.test(trimmedRef)) {
    return shortCommit || (trimmedRef ? trimmedRef.slice(0, 7) : undefined);
  }
  if (trimmedCommit && trimmedRef === trimmedCommit) return shortCommit;
  return shortCommit ? `${trimmedRef} · ${shortCommit}` : trimmedRef;
}

// --- the server-computed app view ---------------------------------------------

/** The newest change did not finish, even though the app itself is installed. */
export function appOperationFailed(app: Pick<CapsuleAppView, "problems">): boolean {
  return app.problems.some((problem) =>
    problem.code === "run_failed" || problem.code === "policy_blocked" || problem.code === "uninstall_failed");
}

/**
 * The sentence under the app's name, from the control plane's state for the
 * app and what is in progress. The server owns the state; this only chooses
 * the words for it.
 */
export function appStateSentence(app: CapsuleAppView): MessageKey {
  switch (app.state) {
    case "uninstalled":
      return "app.state.sentence.uninstalled";
    case "uninstalling":
      return app.progress.review && !app.progress.run
        ? "app.state.sentence.uninstallReview"
        : "app.state.sentence.uninstallingNow";
    case "uninstall_scheduled":
      return "app.state.sentence.uninstalling";
    case "stopped":
      return "app.state.sentence.stopped";
    case "needs_attention":
      return "app.state.sentence.needsAttention";
    case "installing":
      if (app.progress.review) return "app.state.sentence.installReview";
      if (app.progress.run) return "app.state.sentence.installRunning";
      return app.progress.revisionPreparing
        ? "app.state.sentence.preparing"
        : "app.state.sentence.installing";
    case "updating":
      return app.progress.run && isApplyType(app.progress.run.type)
        ? "app.state.sentence.updating"
        : "app.state.sentence.updatePreparing";
    case "installed":
      if (app.progress.review) {
        return app.progress.review.runType === "destroy_plan"
          ? "app.state.sentence.uninstallReview"
          : "app.state.sentence.changeWaiting";
      }
      if (appOperationFailed(app)) return "app.state.sentence.operationFailed";
      return app.version.updateAvailable || app.version.stale
        ? "app.state.sentence.updateAvailable"
        : "app.state.sentence.ready";
    default:
      // A state a newer server added: say only that the app was read.
      return "app.state.sentence.unknown";
  }
}

/** The label of the one primary action; `undefined` for `open` and `none`. */
export function appPrimaryActionLabel(action: CapsuleAppAction): MessageKey | undefined {
  switch (action) {
    case "view_resources":
      return "app.action.viewResources";
    case "review":
      return "app.action.review";
    case "retry":
      return "app.problem.retry";
    case "retry_screen":
      return "app.problem.screenRetry";
    case "fix_connection":
      return "app.action.fixConnection";
    case "fix_interface_link":
      return "app.action.fixInterfaceLink";
    case "continue_install":
      return "app.problem.continueInstall";
    case "cancel_uninstall":
      return "app.uninstall.cancel";
    case "uninstall_now":
      return "app.uninstall.now";
    case "reinstall":
      return "app.action.reinstall";
    default:
      return undefined;
  }
}

/** One screen the page may open, with the native clients it declares. */
export interface OpenableAppScreen {
  readonly name?: string;
  /** Display metadata retained for the Home icon, never a launch target. */
  readonly icon?: string;
  readonly url: string;
  readonly interfaceId: string;
  /** The server-verified `clients` (lib/open-routing.ts re-checks them). */
  readonly clients?: CapsuleAppScreen["clients"];
}

/**
 * The screens the page may link to: the server already checked each launch
 * URL; the page checks it again like every other link it renders, keeping
 * only absolute http(s) URLs.
 */
export function openableScreens(
  screens: readonly CapsuleAppScreen[],
): readonly OpenableAppScreen[] {
  return screens
    .filter((screen) => /^https?:\/\//iu.test(screen.url) && isSafeLinkHref(screen.url))
    .map((screen) => ({
      ...(screen.title ? { name: screen.title } : {}),
      ...(screen.icon ? { icon: screen.icon.kind === "image" ? screen.icon.url : screen.icon.glyph } : {}),
      url: screen.url,
      interfaceId: screen.interfaceId,
      ...(screen.clients ? { clients: screen.clients } : {}),
    }));
}

/** The first problem that decides the primary action (an error, in order). */
export function primaryProblem(app: CapsuleAppView): CapsuleAppProblem | undefined {
  return app.problems.find((problem) => problem.severity === "error");
}

/**
 * The ref an installed app follows, for updating it or choosing another
 * version: the ref the server looked for a newer version on (after a failed
 * update, the one of that update), else the current version or the Capsule's
 * adopted revision. Never the Source's default ref — without a known ref an
 * installed app has nothing to update.
 */
export function appInstalledRef(
  app: Pick<CapsuleAppView, "version"> | undefined,
  capsule: Pick<Capsule, "adoptedSourceRevision"> | undefined,
): string | undefined {
  const ref = app?.version.latest?.ref ?? app?.version.current?.ref ?? capsule?.adoptedSourceRevision?.ref;
  return ref?.trim() ? ref.trim() : undefined;
}

/**
 * Another change is under way or waiting for its review, so a new version
 * change would race it to a duplicate Plan. (The server also refuses a second
 * revision while one is still being prepared.) A revision whose preparation
 * stalled does not block: it is continued or replaced.
 */
export function appVersionChangeBusy(
  app: Pick<CapsuleAppView, "state" | "progress">,
): boolean {
  return app.state === "updating" || app.progress.revisionPreparing ||
    app.progress.run !== undefined || app.progress.review !== undefined;
}

/** What the page does for the server's primary action. */
export type AppPrimaryStep =
  | { readonly kind: "open" }
  | { readonly kind: "reinstall" }
  | { readonly kind: "show_created" }
  | { readonly kind: "review"; readonly runId: string; readonly runType: Run["type"] }
  | { readonly kind: "retry"; readonly problem?: CapsuleAppProblem }
  | { readonly kind: "retry_screen"; readonly problem?: CapsuleAppProblem }
  | { readonly kind: "fix_connection" }
  | { readonly kind: "fix_interface_link" }
  | { readonly kind: "continue_install" }
  | { readonly kind: "cancel_uninstall" }
  | { readonly kind: "uninstall_now" }
  | { readonly kind: "none" };

/**
 * Maps the server's primary action onto the in-page flow that carries it
 * out. `review` opens the plan waiting in `progress.review`, else the run the
 * first problem names; without either there is nothing to open.
 */
export function appPrimaryStep(app: CapsuleAppView): AppPrimaryStep {
  const problem = primaryProblem(app);
  switch (app.primaryAction) {
    case "open":
      return { kind: "open" };
    case "reinstall":
      return { kind: "reinstall" };
    case "view_resources":
      return { kind: "show_created" };
    case "review": {
      const waiting = app.progress.review;
      if (waiting) return { kind: "review", runId: waiting.runId, runType: waiting.runType };
      if (problem?.runId && problem.runType) {
        return { kind: "review", runId: problem.runId, runType: problem.runType };
      }
      return { kind: "none" };
    }
    case "retry":
      return problem ? { kind: "retry", problem } : { kind: "retry" };
    case "retry_screen":
      return problem ? { kind: "retry_screen", problem } : { kind: "retry_screen" };
    case "fix_connection":
      return { kind: "fix_connection" };
    case "fix_interface_link":
      return { kind: "fix_interface_link" };
    case "continue_install":
      return { kind: "continue_install" };
    case "cancel_uninstall":
      return { kind: "cancel_uninstall" };
    case "uninstall_now":
      return { kind: "uninstall_now" };
    default:
      return { kind: "none" };
  }
}

/** This action merely opens the existing Plan. The Run read still enforces
 * the current State guard and any destructive-change approval. */
export function pendingRecoveryReview(app: CapsuleAppView): boolean {
  const review = app.progress.review;
  const latest = app.latestRun;
  return app.applied && app.status === "error" && app.state === "needs_attention" &&
    app.primaryAction === "review" && !app.uninstall.scheduled &&
    !app.progress.revisionPreparing && !app.progress.run &&
    review?.runType === "plan" && latest?.id === review.runId && latest.type === "plan" &&
    (latest.status === "waiting_approval" || latest.status === "succeeded");
}

/** True when the control plane could not read the named part of the view. */
export function appViewIncomplete(
  app: CapsuleAppView | undefined,
  part: CapsuleAppIncompleteSection,
): boolean {
  return app?.incomplete?.includes(part) === true;
}

function isApplyType(type: Run["type"]): boolean {
  return type === "apply" || type === "destroy_apply";
}

// --- provider connections ------------------------------------------------------------

/** Display name for a provider source: `registry…/cloudflare/cloudflare` → `Cloudflare`. */
export function providerName(provider: string): string {
  return readableProviderSourceLabel(provider);
}
