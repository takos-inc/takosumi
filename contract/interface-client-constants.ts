/**
 * Pure, dependency-free constants shared by the native-client declaration
 * parser (`interface-clients.ts`) and browser open-routing consumers
 * (`dashboard/src/lib/open-routing.ts`).
 *
 * Kept free of imports and top-level parser calls so browser bundles that only
 * re-check server-validated client metadata never pull the server-side
 * homoglyph tables or trusted-client parser.
 */

/** Maximum length of a native client's display name. */
export const INTERFACE_CLIENT_NAME_MAX_LENGTH = 64;
/** Maximum length of a link template, before and after filling it. */
export const INTERFACE_CLIENT_LINK_MAX_LENGTH = 2_048;

/**
 * Custom schemes an `open` template may not use. `http`/`https` links belong in
 * `universalLink` / `appLink`; the rest run script, read local data, start
 * system actions (calls, messages, settings, store installs, shortcuts), open
 * an arbitrary web page in a browser app (Chrome, Firefox, Edge, Opera, Brave,
 * DuckDuckGo, Safari and the like), or target Takosumi Mobile itself
 * (`TAKOSUMI_MOBILE_SCHEME` = `"takosumi"`). `intent:` and `android-app:` are
 * built by the dashboard for Android, never declared. This list only removes
 * the worst schemes; trust comes from the trusted native clients, not from it.
 */
export const INTERFACE_CLIENT_BLOCKED_SCHEMES: ReadonlySet<string> = /*#__PURE__*/ new Set([
  "http",
  "https",
  "javascript",
  "vbscript",
  "data",
  "file",
  "filesystem",
  "blob",
  "about",
  "content",
  "intent",
  "android-app",
  "takosumi",
  "tel",
  "callto",
  "sms",
  "smsto",
  "mms",
  "mmsto",
  "mailto",
  "facetime",
  "facetime-audio",
  "facetime-prompt",
  "facetime-audio-prompt",
  "itms",
  "itmss",
  "itms-apps",
  "itms-appss",
  "itms-services",
  "itms-beta",
  "market",
  "app-settings",
  "app-prefs",
  "prefs",
  "shortcuts",
  "x-web-search",
  // Browser apps that open whatever web page the link names.
  "x-safari-http",
  "x-safari-https",
  "googlechrome",
  "googlechromes",
  "googlechrome-x-callback",
  "firefox",
  "firefox-focus",
  "focus",
  "microsoft-edge",
  "microsoft-edge-http",
  "microsoft-edge-https",
  "opera",
  "opera-http",
  "opera-https",
  "touch-http",
  "touch-https",
  "brave",
  "duckduckgo",
  "ddgquicklink",
  "samsunginternet",
  "yandexbrowser-open-url",
  "firefox-klar",
  "onionhttp",
  "onionhttps",
  "ws",
  "wss",
  "ftp",
]);
