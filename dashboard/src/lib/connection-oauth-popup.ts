import { ControlReadTransportError } from "./control-transport.ts";
import {
  listProviderConnections,
  listLegacyProviderConnectionsWithSignal,
  pollTakoformV1DirectLogin,
  startConnectionOAuth,
  startTakoformV1DirectLogin,
  type ConnectionOAuthSetup,
  type ConnectionScopeHints,
  type ProviderConnection,
  type TakoformV1DirectLoginPollResponse,
  type TakoformV1DirectLoginStartResponse,
} from "./control-api-connections.ts";

/**
 * Validates an external Direct Login verification URL strictly (`https:` only,
 * no embedded credentials) before opening a popup or rendering a fallback link.
 */
export function parseHttpsVerificationUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/** Navigate the reserved blank tab without disclosing the dashboard URL.
 * If the tab moved or closed, the verified manual link remains available. */
export function navigateDirectLoginPopup(popup: Window, href: string): void {
  try {
    if (popup.closed || popup.location.href !== "about:blank") return;
    popup.opener = null;
    const link = popup.document.createElement("a");
    link.href = href;
    link.rel = "noopener noreferrer";
    link.referrerPolicy = "no-referrer";
    link.click();
  } catch {
    // The user may have navigated the popup to a different origin.
  }
}

export type ProviderOAuthPopupErrorCode = "cancelled" | "failed" | "timeout";

const OAUTH_POPUP_ERROR_MESSAGES: Readonly<
  Record<ProviderOAuthPopupErrorCode, string>
> = {
  cancelled: "Provider authorization was cancelled",
  failed: "Provider authorization was not completed",
  timeout: "Provider authorization timed out",
};

export class ProviderOAuthPopupError extends Error {
  readonly code: ProviderOAuthPopupErrorCode;

  constructor(code: ProviderOAuthPopupErrorCode, message?: string) {
    super(message ?? OAUTH_POPUP_ERROR_MESSAGES[code]);
    this.name = "ProviderOAuthPopupError";
    this.code = code;
  }
}

export function providerOAuthPopupErrorKey(
  code: ProviderOAuthPopupErrorCode,
  context: "create" | "reconnect",
):
  | "conn.oauth.cancelled"
  | "conn.oauth.timeout"
  | "conn.oauth.retryHint"
  | "conn.oauth.failed" {
  switch (code) {
    case "cancelled":
      return "conn.oauth.cancelled";
    case "timeout":
      return "conn.oauth.timeout";
    case "failed":
      return context === "create" ? "conn.oauth.retryHint" : "conn.oauth.failed";
  }
}

export interface ConnectionOAuthAuthorizationControls {
  /** Stop treating the original popup handle's `.closed` state as cancellation. */
  readonly detachPopupWatch: () => void;
}

export function isTransientPollError(error: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return false;
  if (
    (error instanceof DOMException || error instanceof Error) &&
    error.name === "AbortError"
  ) {
    return false;
  }
  const status =
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof (error as { status?: unknown }).status === "number" &&
    Number.isFinite((error as { status: number }).status)
      ? (error as { status: number }).status
      : undefined;
  if (status !== undefined) {
    if (status === 401 || status === 403 || status === 404) return false;
    return status === 0 || status >= 500;
  }
  if (error instanceof TypeError) return true;
  if (error instanceof ControlReadTransportError) return true;
  if (error instanceof Error && error.name === "ControlReadTransportError") {
    return true;
  }
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return true;
  }
  return false;
}

export const MAX_TRANSIENT_OAUTH_POLL_FAILURES = 5;
const BASE_OAUTH_POLL_INTERVAL_MS = 1_500;
const MAX_OAUTH_POLL_BACKOFF_MS = 12_000;

async function waitUntilOnline(deadline: number, signal: AbortSignal): Promise<void> {
  if (typeof navigator === "undefined" || navigator.onLine !== false) return;
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    throw new ControlReadTransportError("Network is offline.");
  }
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      window.removeEventListener("online", onOnline);
      signal.removeEventListener("abort", onAbort);
    };
    const onOnline = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, remainingMs);
    window.addEventListener("online", onOnline, { once: true });
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    else if (navigator.onLine !== false) onOnline();
  });
}

/** The install form stays mounted; credentials and draft values never enter storage. */
export async function connectProviderWithPopup(input: {
  readonly helper: ConnectionOAuthSetup;
  readonly workspaceId?: string;
  readonly displayName?: string;
  readonly scopeHints?: ConnectionScopeHints;
  readonly reconnectConnectionId?: string;
  readonly signal: AbortSignal;
  /** Optional popup window; when null/blocked, `onAuthorizationUrl` exposes a fallback link. */
  readonly popup?: Window | null;
  readonly onAuthorizationUrl?: (
    url: string,
    controls: ConnectionOAuthAuthorizationControls,
  ) => void;
}): Promise<ProviderConnection> {
  const isReconnect = Boolean(input.reconnectConnectionId);
  const existingBefore = await listProviderConnections(input.workspaceId, {
    signal: input.signal,
  });
  const beforeIds = new Set(existingBefore.map((row) => row.id));
  const beforeReconnect = isReconnect
    ? existingBefore.find((row) => row.id === input.reconnectConnectionId)
    : undefined;
  const startedAtMs = Date.now();
  input.signal.throwIfAborted();
  const started = await startConnectionOAuth({
    helperId: input.helper.id,
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.scopeHints ? { scopeHints: input.scopeHints } : {}),
    ...(input.reconnectConnectionId
      ? { reconnectConnectionId: input.reconnectConnectionId }
      : {}),
    signal: input.signal,
  });
  input.signal.throwIfAborted();
  const digest = new Uint8Array(
    await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(JSON.stringify(started.state)),
    ),
  );
  const flow = `sha256:${Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  const channel =
    typeof BroadcastChannel === "function"
      ? new BroadcastChannel(`takosumi.oauth.${flow}`)
      : undefined;
  let failed = false;
  let completedId: string | undefined;
  let completedStatus: string | undefined;
  if (channel) {
    channel.onmessage = (event) => {
      if (event.data?.kind === "connection-oauth" && event.data.error === true) {
        failed = true;
      }
      if (
        event.data?.kind === "connection-oauth" &&
        event.data.error === false &&
        typeof event.data.connectionId === "string"
      ) {
        completedId = event.data.connectionId;
        completedStatus = event.data.connectionStatus;
      }
    };
  }
  let authorization: URL;
  try {
    authorization = new URL(started.authorizationUrl);
  } catch {
    channel?.close();
    throw new ProviderOAuthPopupError("failed", "Invalid authorization URL");
  }
  if (authorization.protocol !== "https:") {
    channel?.close();
    throw new ProviderOAuthPopupError("failed", "Invalid authorization URL");
  }
  const authorizationHref = authorization.toString();
  let popupWatchDetached = !input.popup;
  const detachPopupWatch = () => {
    popupWatchDetached = true;
  };
  input.onAuthorizationUrl?.(authorizationHref, { detachPopupWatch });

  // Do not grant the provider an opener navigation capability. Completion is
  // observed through authenticated reads, including when COOP severs the popup
  // or when iOS Safari / mobile browsers block popups or drop BroadcastChannel.
  try {
    if (input.popup && !input.popup.closed) {
      try {
        input.popup.opener = null;
        input.popup.location.replace(authorizationHref);
      } catch {
        // Blocked or cross-origin popup: the fallback link from
        // `onAuthorizationUrl` remains available.
        popupWatchDetached = true;
      }
    } else {
      popupWatchDetached = true;
    }
    const parsedExpiry = started.expiresAt
      ? Date.parse(started.expiresAt)
      : Number.NaN;
    const deadline = Math.min(
      Date.now() + 10 * 60_000,
      Number.isFinite(parsedExpiry) ? parsedExpiry : Infinity,
    );
    let popupObservedOpenOnProvider = false;
    let popupClosedGraceUsed = false;
    let consecutivePollFailures = 0;
    while (Date.now() < deadline) {
      const pollDelayMs = Math.min(
        MAX_OAUTH_POLL_BACKOFF_MS,
        BASE_OAUTH_POLL_INTERVAL_MS * 2 ** consecutivePollFailures,
      );
      const remainingMs = Math.max(0, deadline - Date.now());
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          clearTimeout(timer);
          reject(input.signal.reason);
        };
        const timer = setTimeout(() => {
          input.signal.removeEventListener("abort", abort);
          resolve();
        }, Math.min(pollDelayMs, remainingMs));
        input.signal.addEventListener("abort", abort, { once: true });
        if (input.signal.aborted) abort();
      });
      input.signal.throwIfAborted();
      if (Date.now() >= deadline) break;
      if (failed) throw new ProviderOAuthPopupError("failed");
      if (typeof navigator !== "undefined" && navigator.onLine === false) {
        await waitUntilOnline(deadline, input.signal);
        input.signal.throwIfAborted();
        if (Date.now() >= deadline) break;
        if (failed) throw new ProviderOAuthPopupError("failed");
        if (navigator.onLine === false) continue;
      }
      const popupClosed = Boolean(input.popup && input.popup.closed);
      if (!popupWatchDetached && input.popup && !popupClosed) {
        try {
          const location = new URL(input.popup.location.href);
          if (
            location.origin === window.location.origin &&
            location.pathname === "/connections" &&
            location.searchParams.has("connection_error")
          ) {
            throw new ProviderOAuthPopupError("failed");
          }
          if (
            location.origin !== window.location.origin &&
            (location.protocol === "https:" || location.protocol === "http:")
          ) {
            popupObservedOpenOnProvider = true;
          }
        } catch (error) {
          if (error instanceof ProviderOAuthPopupError) throw error;
          if (!(error instanceof DOMException)) throw error;
          // Cross-origin location access threw while the popup is still open:
          // the provider navigated without COOP severing the window handle.
          popupObservedOpenOnProvider = true;
        }
      }
      let connections: readonly ProviderConnection[];
      try {
        connections = started.legacyWorkspaceId
          ? await listLegacyProviderConnectionsWithSignal(
              started.legacyWorkspaceId,
              input.signal,
            )
          : await listProviderConnections(
              isReconnect ? input.workspaceId : undefined,
              { signal: input.signal },
            );
        consecutivePollFailures = 0;
      } catch (error) {
        if (
          isTransientPollError(error, input.signal) &&
          consecutivePollFailures + 1 < MAX_TRANSIENT_OAUTH_POLL_FAILURES &&
          Date.now() < deadline
        ) {
          consecutivePollFailures += 1;
          continue;
        }
        throw error;
      }
      input.signal.throwIfAborted();

      const matchesScopeAndRecipe = (row: ProviderConnection): boolean =>
        (isReconnect
          ? row.scope !== "operator"
          : started.legacyWorkspaceId
            ? row.workspaceId === started.legacyWorkspaceId &&
              row.scope === "workspace"
            : !row.workspaceId && row.scope !== "operator") &&
        row.credentialRecipe?.id === input.helper.credentialRecipe.id &&
        row.credentialRecipe.authMode === input.helper.credentialRecipe.authMode;

      // 1. Prefer exact BroadcastChannel completion when delivered.
      const matchedByChannel = completedId
        ? connections.find(
            (row) =>
              row.id === completedId &&
              (isReconnect
                ? row.id === input.reconnectConnectionId
                : !beforeIds.has(row.id)) &&
              matchesScopeAndRecipe(row) &&
              (row.status === "verified" ||
                (row.status === "pending" && completedStatus === "pending")),
          )
        : undefined;
      if (matchedByChannel) return matchedByChannel;

      // 2. Server-poll fallback when BroadcastChannel is dropped (e.g. iOS Safari
      //    storage partitioning or fallback tab navigation).
      const matchedByPoll = isReconnect
        ? connections.find((row) => {
            if (row.id !== input.reconnectConnectionId) return false;
            if (!matchesScopeAndRecipe(row)) return false;
            if (!beforeReconnect) return row.status === "verified";
            const updatedChanged =
              row.updatedAt !== undefined &&
              row.updatedAt !== beforeReconnect.updatedAt;
            const expiresChanged =
              row.expiresAt !== undefined &&
              row.expiresAt !== beforeReconnect.expiresAt;
            const recoveredStatus =
              beforeReconnect.status !== "verified" && row.status === "verified";
            return updatedChanged || expiresChanged || recoveredStatus;
          })
        : connections.find((row) => {
            if (beforeIds.has(row.id)) return false;
            if (!matchesScopeAndRecipe(row)) return false;
            if (row.status === "verified") return true;
            if (row.status === "pending" && row.createdAt) {
              const createdMs = Date.parse(row.createdAt);
              return Number.isFinite(createdMs) && createdMs >= startedAtMs - 5_000;
            }
            return false;
          });
      if (matchedByPoll) return matchedByPoll;

      // 3. Only treat `popup.closed` as user cancellation when we observed the
      //    popup open on the provider (no COOP severance) and the visitor has
      //    not switched to the fallback authorization link. Under COOP
      //    (`same-origin`), cross-origin navigation immediately severs the
      //    opener handle and flips `popup.closed` to true while consent is
      //    still in progress; keep polling + listening on BroadcastChannel until
      //    completion, explicit Cancel, or timeout.
      if (!popupWatchDetached && popupClosed) {
        if (!popupObservedOpenOnProvider) {
          popupWatchDetached = true;
        } else if (popupClosedGraceUsed) {
          throw new ProviderOAuthPopupError("cancelled");
        } else {
          popupClosedGraceUsed = true;
        }
      }
    }
    throw new ProviderOAuthPopupError("timeout");
  } finally {
    channel?.close();
  }
}

export const MAX_TRANSIENT_DIRECT_LOGIN_POLL_FAILURES = 5;

/** Each Retry-After applies only to the next poll. Never send one at expiry. */
export function waitForDirectLoginPoll(
  intervalSeconds: number,
  retryAfterSeconds: number | undefined,
  deadline: number,
  signal: AbortSignal,
): Promise<boolean> {
  const remaining = deadline - Date.now();
  if (signal.aborted || !Number.isFinite(remaining) || remaining <= 0) return Promise.resolve(false);
  const seconds = retryAfterSeconds ?? intervalSeconds;
  const delay = Number.isSafeInteger(seconds) ? Math.max(1, seconds) * 1000 : 2000;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve(delay < remaining && Date.now() < deadline);
    }, Math.min(delay, remaining));
    const abort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

export type DirectLoginReconnectErrorCode = "invalid_url" | "denied" | "expired";

export class DirectLoginReconnectError extends Error {
  readonly code: DirectLoginReconnectErrorCode;

  constructor(code: DirectLoginReconnectErrorCode, message?: string) {
    super(message ?? `Direct login reconnect ${code}`);
    this.name = "DirectLoginReconnectError";
    this.code = code;
  }
}

export function directLoginReconnectErrorKey(
  code: DirectLoginReconnectErrorCode,
): "conn.oauth.failed" | "conn.directLogin.denied" | "conn.directLogin.expired" {
  switch (code) {
    case "invalid_url":
      return "conn.oauth.failed";
    case "denied":
      return "conn.directLogin.denied";
    case "expired":
      return "conn.directLogin.expired";
  }
}

export function reconnectErrorKey(
  error: unknown,
):
  | "conn.oauth.cancelled"
  | "conn.oauth.timeout"
  | "conn.oauth.retryHint"
  | "conn.oauth.failed"
  | "conn.directLogin.denied"
  | "conn.directLogin.expired"
  | undefined {
  if (error instanceof ProviderOAuthPopupError) {
    return providerOAuthPopupErrorKey(error.code, "reconnect");
  }
  if (error instanceof DirectLoginReconnectError) {
    return directLoginReconnectErrorKey(error.code);
  }
  return undefined;
}

export interface DirectLoginReconnectConfig {
  readonly presetId?: string;
  readonly endpoint?: string;
}

/**
 * Runs an in-place Takoform v1 Direct Login reconnect: starts the flow with
 * AbortSignal forwarding, validates the external verification URL strictly
 * before navigating the popup or exposing the fallback link, waits between
 * polls with bounded transient retry, and fails closed on timeout/denial.
 */
export async function completeDirectLoginReconnect(input: {
  readonly connection: Pick<ProviderConnection, "id" | "providerSource" | "workspaceId">;
  readonly config: DirectLoginReconnectConfig;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
  readonly popup?: Window | null;
  readonly onStarted?: (
    started: TakoformV1DirectLoginStartResponse,
    verificationUrl: string,
  ) => void;
}): Promise<boolean> {
  const started = await startTakoformV1DirectLogin({
    reconnectConnectionId: input.connection.id,
    provider: input.connection.providerSource,
    ...(input.connection.workspaceId ? { workspaceId: input.connection.workspaceId } : {}),
    ...input.config,
    signal: input.signal,
  });
  if (!input.isCurrent() || input.signal.aborted) {
    return false;
  }
  const safeVerificationUrl = parseHttpsVerificationUrl(started.verificationUrl);
  if (!safeVerificationUrl) {
    throw new DirectLoginReconnectError("invalid_url");
  }
  input.onStarted?.(started, safeVerificationUrl);
  const popup = input.popup;
  if (popup) navigateDirectLoginPopup(popup, safeVerificationUrl);
  const deadline = Math.min(
    Date.now() + 10 * 60_000,
    Date.parse(started.expiresAt) || Date.now() + 10 * 60_000,
  );
  let retryAfterSeconds = started.retryAfterSeconds;
  let approved = false;
  let consecutivePollFailures = 0;
  while (Date.now() < deadline) {
    if (input.signal.aborted || !input.isCurrent()) return false;
    const ready = await waitForDirectLoginPoll(
      started.pollIntervalSeconds, retryAfterSeconds, deadline, input.signal,
    );
    retryAfterSeconds = undefined;
    if (input.signal.aborted || !input.isCurrent()) return false;
    if (!ready) throw new DirectLoginReconnectError("expired");
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      await waitUntilOnline(deadline, input.signal);
      if (input.signal.aborted || !input.isCurrent()) return false;
      if (Date.now() >= deadline) {
        throw new DirectLoginReconnectError("expired");
      }
      if (navigator.onLine === false) continue;
    }
    let polled: TakoformV1DirectLoginPollResponse;
    try {
      polled = await pollTakoformV1DirectLogin(started.state, input.signal);
      consecutivePollFailures = 0;
    } catch (pollError) {
      if (
        isTransientPollError(pollError, input.signal) &&
        consecutivePollFailures + 1 < MAX_TRANSIENT_DIRECT_LOGIN_POLL_FAILURES &&
        Date.now() < deadline
      ) {
        consecutivePollFailures += 1;
        continue;
      }
      throw pollError;
    }
    if (input.signal.aborted || !input.isCurrent()) return false;
    if (polled.status === "pending") {
      retryAfterSeconds = polled.retryAfterSeconds;
      continue;
    }
    if (polled.status === "approved") {
      approved = true;
      break;
    }
    if (polled.status === "denied") {
      throw new DirectLoginReconnectError("denied");
    }
    if (polled.status === "expired") {
      throw new DirectLoginReconnectError("expired");
    }
  }
  if (!approved) {
    throw new DirectLoginReconnectError("expired");
  }
  return true;
}

/**
 * Orchestrates either an OAuth helper reconnect or a Direct Login reconnect
 * in-place for an existing connection. Loaded lazily on reconnect click.
 */
export async function reconnectProviderConnection(input: {
  readonly connection: Pick<ProviderConnection, "id" | "providerSource" | "workspaceId">;
  readonly helper?: ConnectionOAuthSetup;
  readonly directLogin?: DirectLoginReconnectConfig;
  readonly signal: AbortSignal;
  readonly isCurrent: () => boolean;
  readonly popup?: Window | null;
  readonly onOAuthAuthorizationUrl?: (
    authorizationUrl: string,
    controls: ConnectionOAuthAuthorizationControls,
  ) => void;
  readonly onDirectLoginStarted?: (
    started: TakoformV1DirectLoginStartResponse,
    verificationUrl: string,
  ) => void;
}): Promise<boolean> {
  if (input.helper) {
    await connectProviderWithPopup({
      helper: input.helper,
      workspaceId: input.connection.workspaceId,
      reconnectConnectionId: input.connection.id,
      signal: input.signal,
      popup: input.popup,
      onAuthorizationUrl: (authorizationUrl, controls) => {
        if (input.isCurrent() && !input.signal.aborted) {
          input.onOAuthAuthorizationUrl?.(authorizationUrl, controls);
        }
      },
    });
    return input.isCurrent() && !input.signal.aborted;
  }
  if (input.directLogin) {
    return await completeDirectLoginReconnect({
      connection: input.connection,
      config: input.directLogin,
      signal: input.signal,
      isCurrent: input.isCurrent,
      popup: input.popup,
      onStarted: input.onDirectLoginStarted,
    });
  }
  return false;
}
