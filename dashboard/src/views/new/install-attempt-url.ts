/** URL-only locators for /new. Keep route matching independent of attempt state. */
const ATTEMPT_PARAM = "installPlan";
const ATTEMPT_ID = /^gip_[a-f0-9]{16}$/u;
export const CHOOSE_STORE_CONFIGURATION_PARAM = "chooseConfiguration";
/** App context and non-secret display preferences outside the Git prefill. */
const CONTEXT_PARAMS = ["tcsBase", "tcsListing", ATTEMPT_PARAM, CHOOSE_STORE_CONFIGURATION_PARAM] as const;

/** The attempt this URL names, when it names exactly one well-formed id. */
export function installAttemptId(search: string): string | undefined {
  const values = new URLSearchParams(search).getAll(ATTEMPT_PARAM);
  return values.length === 1 && ATTEMPT_ID.test(values[0] ?? "")
    ? values[0]
    : undefined;
}

/**
 * The same query with the attempt locator set (or removed). Every other
 * parameter — the app's Git link, its Store listing, an app handoff — stays,
 * so a reload or a discard lands on the same app.
 */
export function withInstallAttempt(
  search: string,
  attemptId: string | undefined,
): string {
  const params = new URLSearchParams(search);
  params.delete(ATTEMPT_PARAM);
  if (attemptId !== undefined) {
    if (!ATTEMPT_ID.test(attemptId)) throw new TypeError("Invalid install attempt id");
    params.set(ATTEMPT_PARAM, attemptId);
  }
  const query = params.toString();
  return query ? `?${query}` : "";
}

export function hasGitInstallEntry(params: URLSearchParams): boolean {
  const entries = params.getAll("entry");
  return entries.length === 1 && entries[0] === "git";
}

/** The query without the locators, as the Git-link parser expects it. */
export function withoutInstallContext(search: string): string {
  const params = new URLSearchParams(search);
  for (const key of CONTEXT_PARAMS) params.delete(key);
  if (hasGitInstallEntry(params)) params.delete("entry");
  const query = params.toString();
  return query ? `?${query}` : "";
}

/** Only a standalone receipt lacks a Store listing or Git entry to go back to. */
export function activityReturn(location: { pathname: string; search: string; state: unknown }) {
  if (location.pathname !== "/new" || !installAttemptId(location.search) ||
      withInstallAttempt(location.search, undefined)) return;
  const state = location.state as { activityOrigin?: unknown } | null;
  return state?.activityOrigin === "store" ? "/new" : "/";
}

/** An old `/new?capsule=<id>` locator: that app's page owns it now. */
export function legacyCapsuleLocator(search: string): string | undefined {
  const values = new URLSearchParams(search).getAll("capsule");
  return values.length === 1 && /^cap_[A-Za-z0-9_-]{1,128}$/u.test(values[0] ?? "")
    ? values[0]
    : undefined;
}
