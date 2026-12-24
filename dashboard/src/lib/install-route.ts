/**
 * Lazy-loaded target resolver for the `/install` entry route.
 *
 * Kept out of the main startup chunk so visitors on `/`, `/sign-in`, `/new`,
 * `/connections`, and `/account` do not download handoff or install-link
 * parsers on cold boot.
 */
import { installHandoffTarget } from "./app-handoff.ts";
import { installStoreFragment, parseInstallPrefill } from "./install-link.ts";

export function resolveInstallEntryTarget(location: {
  readonly search: string;
  readonly hash: string;
}): string {
  const params = new URLSearchParams(location.search);
  const handoff = params.get("handoff");
  if (handoff !== null) {
    // Protocol-handler path (`web+takosumi:install?…` → `/install?handoff=<…>`).
    // Build a fresh query from the decoded, whitelisted scheme fields so outer
    // parameters cannot turn a handoff into an automatic install.
    return installHandoffTarget(handoff);
  }
  // A standalone Store can identify its listing without changing how this
  // external Git link chooses a version or a source credential.
  const store = installStoreFragment(location.hash);
  if (store && params.has("git") && parseInstallPrefill(location.search)) {
    params.set("entry", "git");
    params.set("tcsBase", store.base);
    params.set("tcsListing", store.listingId);
    return `/new?${params}`;
  }
  return `/new${location.search}`;
}
