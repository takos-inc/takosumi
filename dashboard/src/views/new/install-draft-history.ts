/** Activity return presentation and in-memory install draft history for lazy `/new` subpages. */
import { createEffect, createSignal, on, onCleanup, onMount } from "solid-js";
import { type Location, useLocation } from "@solidjs/router";
import type { GitInstallPlanResponse } from "takosumi-contract";
import { matchingActivityVisit, useTabBrowse, type ActivityVisit } from "../../lib/tab-browse.ts";
import { currentSessionCheck } from "../account/lib/session.ts";
import { parseInstallPrefillFromInput } from "../../lib/install-link.ts";
import { installReturnPathFromPrefill } from "../../lib/install-return-context.ts";
import { CHOOSE_STORE_CONFIGURATION_PARAM, withInstallAttempt } from "./install-attempt-url.ts";
import { randomUuid } from "../../lib/random-uuid.ts";
import { currentWorkspaceId } from "../../lib/workspace-state.ts";

/** Return navigation is available even while the attempt read is pending. */
export function useActivityVisit(location: Location) {
  const browse = useTabBrowse(location.state);
  return () => matchingActivityVisit(browse?.memory.activity, location);
}

/** Presentation only, after the normal read has matched the exact attempt.
 * Never reconstruct a Store selection, installation inputs or a launch URL. */
export function activityPresentation(
  visit: ActivityVisit | undefined,
  response: GitInstallPlanResponse | undefined,
  principalId: string,
) {
  if (!visit || !response || response.invalidated) return;
  const plan = response.installPlan;
  const row = visit.activity;
  if (plan.mode !== "attempt" || plan.createdBy !== principalId || plan.workspaceId !== row.workspaceId ||
    plan.id !== row.attemptId || plan.capsuleId !== row.capsuleId || plan.source.url !== row.source.url ||
    plan.source.ref !== row.source.ref || plan.source.path !== row.source.path ||
    (plan.installModulePath ?? plan.options.modulePath) !== row.modulePath) return;
  return visit;
}

interface InstallHistoryState {
  readonly takosumiInstallDraft?: string;
  readonly takosumiGitOrigin?: string;
}

const INSTALL_HISTORY_DRAFT_LIMIT = 24;
const installHistoryDrafts = new Map<string, {
  readonly scope: string;
  readonly value: string;
  readonly sessionIsCurrent: () => boolean;
}>();

function browserOwnsInstallHistoryEntry(location: Location): boolean {
  const browser = window.location;
  return `${browser.pathname}${browser.search}${browser.hash}` === `${location.pathname}${location.search}${location.hash}`;
}

export function installHistoryState(location: Location): unknown {
  return browserOwnsInstallHistoryEntry(location) ? window.history.state : location.state;
}

function saveInstallDraft(id: string, scope: string, value: string) {
  installHistoryDrafts.delete(id);
  if (installHistoryDrafts.size === INSTALL_HISTORY_DRAFT_LIMIT) {
    const oldest = installHistoryDrafts.keys().next().value;
    if (oldest) installHistoryDrafts.delete(oldest);
  }
  installHistoryDrafts.set(id, { scope, value, sessionIsCurrent: currentSessionCheck() });
}

type GitDraftOwner = { readonly principalId: string; readonly accountId: string };

export function gitDraftScope(owner: GitDraftOwner): string {
  return JSON.stringify(["git", owner.principalId, owner.accountId, currentWorkspaceId()]);
}

/** Keep the original input distinct from the detail page's editable version. */
export function gitDraftOrigin(location: Location): InstallHistoryState | undefined {
  const id = (installHistoryState(location) as InstallHistoryState | null)?.takosumiInstallDraft;
  return id && installHistoryDrafts.has(id) ? { takosumiGitOrigin: id } : undefined;
}

function originalGitDraft(location: Location, owner: GitDraftOwner) {
  const origin = (installHistoryState(location) as InstallHistoryState | null)?.takosumiGitOrigin;
  const draft = origin ? installHistoryDrafts.get(origin) : undefined;
  return draft?.scope === gitDraftScope(owner) && draft.sessionIsCurrent() ? draft : undefined;
}

/** Presentation only. Copying an earlier entry still requires an exact source match. */
export function cameFromGitForm(location: Location, owner: GitDraftOwner): boolean {
  return Boolean(originalGitDraft(location, owner));
}

export function copyGitDraft(location: Location, owner: GitDraftOwner, git: string | undefined): InstallHistoryState | undefined {
  const draft = originalGitDraft(location, owner);
  if (!git || !draft?.value) return;
  const source = parseInstallPrefillFromInput(draft.value) ?? { git: draft.value };
  const query = new URLSearchParams(withInstallAttempt(location.search, undefined));
  query.delete(CHOOSE_STORE_CONFIGURATION_PARAM);
  // The earlier entry may have been edited to another version of this same repo.
  if (source.git !== git || installReturnPathFromPrefill(source) !== `/new?${query}`) return;
  // Editing this new entry must not change the original one on browser Back.
  const id = randomUuid();
  saveInstallDraft(id, draft.scope, draft.value);
  return { takosumiInstallDraft: id };
}

/** Keep values in this document's memory. History only carries the entry's opaque id. */
export function useInstallHistoryDraft(scope: () => string | undefined, fallback: () => string, retainedValue: (value: string) => string = (value) => value) {
  const location = useLocation<InstallHistoryState>();
  const restore = (owner: string | undefined, state: unknown) => {
    const id = (state as InstallHistoryState | null | undefined)?.takosumiInstallDraft;
    const draft = id ? installHistoryDrafts.get(id) : undefined;
    return draft?.scope === owner && draft?.sessionIsCurrent() ? draft.value : fallback();
  };
  const [value, setValue] = createSignal(restore(scope(), location.state));
  createEffect(on([scope, () => location.state], ([owner, state], previous) => {
    // Native history navigation supplies the incoming state. A same-entry data
    // refresh instead needs the id replaceState wrote after the Router read it.
    const entry = previous && state === previous[1] ? installHistoryState(location) : state;
    setValue(restore(owner, entry));
  }));
  onMount(() => {
    const restorePoppedEntry = () => {
      // The Router may skip an update when adjacent entries have the same URL
      // and its last state never saw the id our browser replaceState wrote.
      if (browserOwnsInstallHistoryEntry(location)) setValue(restore(scope(), window.history.state));
    };
    window.addEventListener("popstate", restorePoppedEntry);
    onCleanup(() => window.removeEventListener("popstate", restorePoppedEntry));
  });

  const edit = (next: string) => {
    setValue(next);
    const owner = scope();
    if (!owner || !browserOwnsInstallHistoryEntry(location)) return;
    const state: unknown = window.history.state;
    if (state !== null && (typeof state !== "object" || Array.isArray(state))) return;
    const previousId = (state as InstallHistoryState | null)?.takosumiInstallDraft;
    const previous = previousId ? installHistoryDrafts.get(previousId) : undefined;
    const id = previousId && previous?.scope === owner && previous.sessionIsCurrent() ? previousId : randomUuid();
    try {
      if (id !== previousId) window.history.replaceState({ ...state, takosumiInstallDraft: id }, "");
    } catch {
      return;
    }
    saveInstallDraft(id, owner, retainedValue(next));
  };
  return [value, edit] as const;
}
