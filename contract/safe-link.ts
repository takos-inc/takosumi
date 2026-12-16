/**
 * Pure, dependency-free link safety checks (`isSafeLinkHref` and
 * `hasCredentialQueryParams`).
 *
 * Kept separate from `app-handoff.ts` and `interface-display.ts` so UI
 * primitives (`Button`), `open-routing.ts`, `app-launch.ts`, and
 * `control-api-apps-read.ts` can import these checks from `takosumi-contract`
 * without pulling handoff builders, `sources.ts`, or `interface-display.ts`
 * into shared control or route chunks.
 */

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

const CREDENTIAL_QUERY_NAMES: ReadonlySet<string> = /*#__PURE__*/ new Set([
  "accesskey",
  "accesstoken",
  "apikey",
  "auth",
  "authorization",
  "bearertoken",
  "clientsecret",
  "cookie",
  "credential",
  "credentials",
  "credentialvalue",
  "jwt",
  "passwd",
  "password",
  "privatekey",
  "proxyauthorization",
  "refreshtoken",
  "secret",
  "session",
  "sessionid",
  "sessiontoken",
  "sig",
  "signature",
  "signingkey",
  "token",
  "xamzcredential",
  "xamzsecuritytoken",
  "xamzsignature",
  "xgoogcredential",
  "xgoogsignature",
  "xapikey",
]);

/** True when a query string carries a credential-named parameter. */
export function hasCredentialQueryParams(parameters: URLSearchParams): boolean {
  for (const [name, value] of parameters) {
    const normalizedName = name.toLowerCase().replace(/[^a-z0-9]/gu, "");
    if (value.trim() && CREDENTIAL_QUERY_NAMES.has(normalizedName)) return true;
  }
  return false;
}
