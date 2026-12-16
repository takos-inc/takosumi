/**
 * Core lightweight friendly-error mapper for the dashboard shell and simple
 * read/account/billing views.
 *
 * Handles generic HTTP/network/session/permission/offline/dynamic-import
 * failures using ONLY keys present in the `home` i18n slice (`error.generic`,
 * `errorBoundary.routeOffline`, `errorBoundary.routeInterrupted`,
 * `common.fetchFailedGeneric`, `common.fetchFailed`).
 *
 * Detailed control-plane quota, uninstall-recovery, and run-error mappings
 * live in `error-copy.ts` alongside the lazy `errors` i18n slice.
 */
import { ControlApiError } from "./control-api-error.ts";
import { ApiError } from "./account-api-error.ts";
import type { MessageKey } from "../i18n/index.ts";

/** The dashboard translator exported by `i18n/index.ts`. */
export type FriendlyErrorTranslate = (
  key: MessageKey,
  params?: Record<string, string | number>,
) => string;

export interface FriendlyError {
  /** Localized, always-safe-to-render headline. */
  readonly message: string;
  /**
   * Raw error text for an optional folded disclosure. Omitted when the raw
   * text is empty or adds nothing to a user (a bare status line / generic API
   * bucket phrase).
   */
  readonly detail?: string;
}

const MAX_DETAIL_LENGTH = 240;

interface RawError {
  readonly status?: number;
  readonly message: string;
  readonly httpStatusFallback: boolean;
  readonly opaque?: boolean;
}

function normalize(message: string): string {
  return message.replace(/\s+/gu, " ").trim();
}

function numericStatus(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

/** Internal English fallbacks emitted by commercial-billing client helpers. */
function isBillingFallbackMessage(message: string): boolean {
  return (
    /^billing (?:configuration|summary) is unavailable$/iu.test(message) ||
    /^billing request failed \(\d{3}\)$/iu.test(message) ||
    /^billing (?:credit (?:configuration|balance) is unavailable|service (?:returned (?:invalid|an (?:invalid|unsafe))|did not return))/iu.test(
      message,
    )
  );
}

function extract(err: unknown, depth = 0): RawError {
  if (err instanceof ControlApiError || err instanceof ApiError) {
    return {
      status: err.status,
      message: normalize(err.message),
      httpStatusFallback: err.isHttpStatusFallback === true,
    };
  }
  if (
    typeof DOMException !== "undefined" &&
    err instanceof DOMException &&
    (err.name === "AbortError" || err.name === "TimeoutError")
  ) {
    return {
      status: 0,
      message: normalize(err.message),
      httpStatusFallback: true,
      opaque: true,
    };
  }
  if (err instanceof Error) {
    const withMeta = err as Error & {
      readonly status?: unknown;
      readonly isHttpStatusFallback?: unknown;
      readonly cause?: unknown;
    };
    const status = numericStatus(withMeta.status);
    if (err.name === "CommercialBillingLoadError") {
      // CommercialBillingLoadError wraps phase failures with an untranslated
      // English message ("billing summary is unavailable"). Inspect the cause
      // for status / actionable 4xx copy, and keep everything else opaque so
      // raw English never leaks into non-English UIs.
      if (depth < 2 && withMeta.cause !== undefined && withMeta.cause !== err) {
        const inner = extract(withMeta.cause, depth + 1);
        const resolvedStatus = inner.status ?? status;
        const actionableClientError =
          resolvedStatus !== undefined &&
          resolvedStatus >= 400 &&
          resolvedStatus < 500 &&
          !isOpaque(inner);
        return {
          status: resolvedStatus,
          message: inner.message,
          httpStatusFallback: inner.httpStatusFallback,
          opaque: !actionableClientError,
        };
      }
      return {
        status,
        message: normalize(err.message),
        httpStatusFallback: true,
        opaque: true,
      };
    }
    if (err.name === "CommercialBillingRequestError") {
      const message = normalize(err.message);
      return {
        status,
        message,
        httpStatusFallback:
          withMeta.isHttpStatusFallback === true ||
          isBillingFallbackMessage(message),
      };
    }
    if (err.name === "SharedAuthSessionPreflightError") {
      return {
        status,
        message: normalize(err.message),
        httpStatusFallback: true,
        opaque: true,
      };
    }
    if (
      err.name === "ControlReadTransportError" ||
      err.name === "AbortError" ||
      err.name === "TimeoutError"
    ) {
      return {
        status: 0,
        message: normalize(err.message),
        httpStatusFallback: true,
        opaque: true,
      };
    }
    const message = normalize(err.message);
    return {
      status,
      message,
      httpStatusFallback: isBillingFallbackMessage(message),
    };
  }
  if (typeof err === "string") {
    return { message: normalize(err), httpStatusFallback: false };
  }
  return { message: "", httpStatusFallback: false };
}

/** `"500 Internal Server Error"`, `"404 Not Found"`, `"502 Bad Gateway"`, ... */
function isBareHttpStatusLine(message: string): boolean {
  return /^[1-5]\d{2}\s+[A-Za-z][A-Za-z ]*$/u.test(message);
}

/** Cross-browser fetch/network TypeError phrases (Chrome, Safari/WebKit, Firefox, Node/Bun). */
function isBrowserNetworkErrorMessage(message: string): boolean {
  return (
    /^failed to fetch\.?$/iu.test(message) ||
    /^load failed\.?$/iu.test(message) ||
    /^networkerror when attempting to fetch resource\.?$/iu.test(message) ||
    /^the internet connection appears to be offline\.?$/iu.test(message) ||
    /^fetch failed\.?$/iu.test(message) ||
    /^network request failed\.?$/iu.test(message)
  );
}

/** Generic API bucket phrases that explain nothing to a user on their own. */
function isGenericBucketPhrase(message: string): boolean {
  return (
    isBrowserNetworkErrorMessage(message) ||
    /^(?:internal(?: server)? error|invalid request|bad request|bad gateway|service unavailable|gateway timeout|request timed out|request failed|network error|unknown error|not found|session expired|unauthorized|forbidden)\.?$/iu.test(
      message,
    )
  );
}

function isOpaque(raw: RawError): boolean {
  if (raw.opaque || raw.httpStatusFallback) return true;
  if (raw.message === "") return true;
  // Server-side (5xx) and transport (status 0: network/timeout/abort) failures
  // are never actionable for a user; keep the message generic.
  if (
    typeof raw.status === "number" &&
    (raw.status === 0 || raw.status >= 500)
  ) {
    return true;
  }
  if (isBareHttpStatusLine(raw.message)) return true;
  if (isGenericBucketPhrase(raw.message)) return true;
  return false;
}

function truncate(message: string): string {
  return message.length > MAX_DETAIL_LENGTH
    ? `${message.slice(0, MAX_DETAIL_LENGTH - 3)}...`
    : message;
}

const DYNAMIC_IMPORT_ERROR_PATTERNS = [
  "Failed to fetch dynamically imported module",
  "error loading dynamically imported module",
  "Importing a module script failed",
  "Expected a JavaScript-or-Wasm module script",
  'MIME type of "text/html"',
  "ChunkLoadError",
];

function isDynamicImportErrorMessage(message: string): boolean {
  return (
    DYNAMIC_IMPORT_ERROR_PATTERNS.some((pattern) => message.includes(pattern)) ||
    /\/assets\/[^ \n?]+\.js(?:\?|$)/u.test(message)
  );
}

/**
 * Map any thrown value to safe, localized display copy using only `home`-slice
 * keys.
 */
export function friendlyError(
  err: unknown,
  t: FriendlyErrorTranslate,
): FriendlyError {
  if (err instanceof Error && err.name === "OfflineRouteError") {
    return { message: t("errorBoundary.routeOffline") };
  }
  const raw = extract(err);
  if (
    !(err instanceof ControlApiError) &&
    !(err instanceof ApiError) &&
    isDynamicImportErrorMessage(raw.message)
  ) {
    const offline =
      typeof navigator !== "undefined" && navigator.onLine === false;
    return {
      message: t(
        offline
          ? "errorBoundary.routeOffline"
          : "errorBoundary.routeInterrupted",
      ),
    };
  }
  if (isOpaque(raw)) {
    const detail =
      raw.message &&
      !raw.httpStatusFallback &&
      !isBareHttpStatusLine(raw.message) &&
      !isGenericBucketPhrase(raw.message)
        ? truncate(raw.message)
        : undefined;
    return {
      message: t("error.generic"),
      ...(detail !== undefined ? { detail } : {}),
    };
  }
  return { message: raw.message };
}

/** One-line copy for a failed READ (list/detail fetch) using only `home`-slice keys. */
export function fetchFailedMessage(
  err: unknown,
  t: FriendlyErrorTranslate,
): string {
  const friendly = friendlyError(err, t);
  return friendly.message === t("error.generic")
    ? t("common.fetchFailedGeneric")
    : t("common.fetchFailed", { message: friendly.message });
}
