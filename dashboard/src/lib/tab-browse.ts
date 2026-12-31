import { createContext, createMemo, useContext } from "solid-js";
import { useBeforeLeave, type Location } from "@solidjs/router";
import type { InstallRepositories } from "./install-activity.ts";
import type { VerifiedInstallActivity } from "./install-activity-feed.ts";
import type { StoreCatalogCache } from "../views/store/StoreBrowser.tsx";
import type { InstallInputReturn } from "../views/new/install-input-return.ts";
import { currentWorkspaceId } from "./workspace-state.ts";

export interface ActivityVisit {
  readonly key: string;
  readonly homeTop?: number;
  readonly activity: VerifiedInstallActivity;
  readonly label: string;
  readonly iconUrl?: string;
  readonly isCurrent: () => boolean;
}

export function matchingActivityVisit(visit: ActivityVisit | undefined, from: Pick<Location, "pathname" | "search" | "state">) {
  const state = from.state as { activityVisit?: unknown } | null;
  if (visit && visit.key === state?.activityVisit &&
    visit.activity.href === from.pathname + from.search && visit.isCurrent()) return visit;
}

export const HOME_RETURN_FOCUS = "takosumiHomeReturnFocus";

export interface HomeAppVisit {
  readonly key: string;
  readonly capsuleId: string;
  readonly query: string;
  readonly top: number;
  readonly pages: number;
  readonly isCurrent: () => boolean;
}

export function matchingHomeApp(visit: HomeAppVisit | undefined, state: unknown, capsuleId?: string) {
  if (!visit || !state || typeof state !== "object" || !(HOME_RETURN_FOCUS in state)) return;
  if (state[HOME_RETURN_FOCUS] === visit.key && (capsuleId === undefined || capsuleId === visit.capsuleId) &&
    visit.isCurrent()) return visit;
}

export const HOME_RECOVERY_RETURN_FOCUS = "takosumiHomeRecoveryReturnFocus";

export interface HomeRecoveryVisit {
  readonly key: string;
  readonly href: string;
  readonly top: number;
  readonly isCurrent: () => boolean;
}

/** History holds only the random key. Recovery data is always read again. */
export function matchingHomeRecovery(visit: HomeRecoveryVisit | undefined, state: unknown) {
  if (!visit || !state || typeof state !== "object" || !(HOME_RECOVERY_RETURN_FOCUS in state)) return;
  if (state[HOME_RECOVERY_RETURN_FOCUS] === visit.key && visit.isCurrent()) return visit;
}

interface BrowseState {
  readonly installRepositories: InstallRepositories;
  homeApp?: HomeAppVisit;
  homeRecovery?: HomeRecoveryVisit;
  takeInstallInputs?: () => InstallInputReturn | undefined;
  activity?: ActivityVisit;
  homeQuery?: string;
  catalogue?: StoreCatalogCache;
}

// Only navigation intent goes to history. Search terms, the public catalogue
// and the last clicked activity live in the authenticated shell.
export function browseTabState(href: string, from: { pathname: string; search: string }) {
  // Home reached from setup or progress must show the new app, even if an
  // earlier search would have hidden it.
  if (href === "/" && from.pathname === "/new" && from.search) return;
  if (href === "/" || href === "/new") return { browseTab: true } as const;
}
export const TabBrowseContext = createContext<ReturnType<typeof createTabBrowse>>();

export function createTabBrowse() {
  // AuthGuard remounts the shell when the subject or account changes.
  const scope = createMemo<{ workspaceId: string; state: BrowseState }>(() => ({
    workspaceId: currentWorkspaceId(),
    state: { installRepositories: new Map() },
  }));
  let historyStep = false;
  let traversal = false;
  let homeReturn: ActivityVisit | undefined;
  useBeforeLeave(event => {
    // An existing receipt opened from a filtered list is a round trip.
    // A newly submitted installation must still return to an unfiltered Home.
    const visit = matchingActivityVisit(scope().state.activity, event.from);
    homeReturn = visit?.homeTop !== undefined && (event.to === "/" || typeof event.to === "number") ? visit : undefined;
    historyStep = typeof event.to === "number";
    traversal = historyStep && (!(event.from.pathname === "/new" && event.from.search) || !!visit);
  });
  return (navigation: unknown) => ({
    memory: scope().state,
    historyStep,
    homeReturn: homeReturn === scope().state.activity && homeReturn?.isCurrent() ? homeReturn : undefined,
    returning: traversal || Boolean(navigation && typeof navigation === "object" &&
      "browseTab" in navigation && navigation.browseTab === true),
  });
}

export function useTabBrowse(navigation: unknown) {
  return useContext(TabBrowseContext)?.(navigation);
}
