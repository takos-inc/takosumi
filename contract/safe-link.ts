/**
 * Pure, dependency-free link safety check (`isSafeLinkHref`).
 *
 * Kept separate from `credential-query.ts`, `app-handoff.ts`, and
 * `interface-display.ts` so public startup/auth routes and UI primitives
 * (`Button`) can import `isSafeLinkHref` from `takosumi-contract` without
 * pulling the credential query denylist, handoff builders, `sources.ts`, or
 * `interface-display.ts` into public chunks.
 */

export { hasCredentialQueryParams } from "./credential-query.ts";

/**
 * Schemes a browser can turn into script or inline content. A `return_uri` is
 * rendered as an anchor href on the run screen, and the authority form of these
 * schemes survives URL parsing: `javascript://x/%0Aalert(1)//` keeps
 * `javascript:` as its protocol, and the connect payload appended after it
 * lands behind the `//` line comment, so the click executes in the dashboard
 * origin. A client scheme (`notesapp://connect`) stays allowed.
 */
export const UNSAFE_LINK_PROTOCOLS: ReadonlySet<string> = /*#__PURE__*/ new Set([
  "javascript:",
  "data:",
  "vbscript:",
  "blob:",
  "file:",
  "about:",
  "filesystem:",
  "view-source:",
]);

/**
 * True when a value is safe to place in an anchor `href`. Fail-closed: an
 * unparseable value, a control byte, or a script-capable scheme is not safe.
 * Site-relative paths stay allowed so ordinary in-app links pass unchanged.
 */
export function isSafeLinkHref(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const raw = value.trim();
  if (!raw || /[\r\n\0]/u.test(raw)) return false;
  if (raw.startsWith("/") && !raw.startsWith("//")) return true;
  try {
    return !UNSAFE_LINK_PROTOCOLS.has(new URL(raw).protocol.toLowerCase());
  } catch {
    // A relative value with no base is not a scheme, so it cannot be one of
    // the script-capable schemes above.
    return !/^[a-z][a-z0-9+.-]*:/i.test(raw);
  }
}
