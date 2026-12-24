/**
 * Pure, dependency-free credential query-parameter detection
 * (`hasCredentialQueryParams`).
 *
 * Kept separate from `safe-link.ts` so public startup/auth routes that only
 * check `isSafeLinkHref` never bundle the credential-name denylist.
 */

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
