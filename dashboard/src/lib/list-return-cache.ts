/**
 * Session-fenced, memory-only SWR display return snapshot for Connections
 * (`/connections`).
 *
 * Strictly mirrors `views/account/lib/profile-return-cache.ts`:
 * - Memory-only (never localStorage / sessionStorage / IndexedDB), 30s TTL.
 * - Scoped by `(subject, accountId, workspaceId)` and `currentSessionCheck()`.
 * - Cleared immediately on session state change, control session reset (401 /
 *   sign-out), `visibilitychange: hidden`, `pagehide`, and any connection
 *   write mutation or explicit local invalidation.
 * - Never stores quota, tokens, secrets, or access decisions.
 */
import {
  currentSessionCheck,
  onSessionStateChange,
  readSession,
  type SessionState,
} from "../views/account/lib/session.ts";
import {
  registerConnectionMutationReset,
  registerControlSessionReset,
} from "./control-session-bridge.ts";
import type { ProviderConnection } from "./control-api.ts";

export const LIST_RETURN_TTL_MS = 30_000;

export interface ListReturnScope {
  readonly subject: string;
  readonly accountId: string;
  readonly workspaceId?: string;
}

export type ConnectionsReturnSnapshot = readonly ProviderConnection[];

interface Entry<T> {
  readonly key: string;
  readonly scope: ListReturnScope;
  readonly sessionIsCurrent: () => boolean;
  readonly value: T;
  readonly expiresAt: number;
}

function isValidScope(scope: ListReturnScope | undefined): scope is ListReturnScope {
  return Boolean(scope && scope.subject.trim() && scope.accountId.trim());
}

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

export function listReturnScopeKey(scope: ListReturnScope): string {
  return JSON.stringify([scope.subject, scope.accountId, scope.workspaceId ?? null]);
}

export function currentListReturnScope(workspaceId?: string): ListReturnScope | undefined {
  const session = readSession();
  if (!session?.subject) return undefined;
  return {
    subject: session.subject,
    accountId: session.primaryAccountId ?? session.subject,
    ...(workspaceId ? { workspaceId } : {}),
  };
}

function createListReturnSlot<T>() {
  let entry: Entry<T> | undefined;

  const forget = (): void => {
    entry = undefined;
  };

  const read = (scope: ListReturnScope | undefined): T | undefined => {
    if (!isValidScope(scope) || isDocumentHidden()) {
      forget();
      return undefined;
    }
    if (!entry) return undefined;
    if (
      entry.key !== listReturnScopeKey(scope) ||
      !entry.sessionIsCurrent() ||
      entry.expiresAt <= Date.now()
    ) {
      forget();
      return undefined;
    }
    return entry.value;
  };

  const remember = (
    scope: ListReturnScope | undefined,
    value: T,
    sessionIsCurrent: () => boolean = currentSessionCheck(),
  ): void => {
    if (!isValidScope(scope) || !sessionIsCurrent() || isDocumentHidden()) {
      forget();
      return;
    }
    entry = {
      key: listReturnScopeKey(scope),
      scope,
      sessionIsCurrent,
      value,
      expiresAt: Date.now() + LIST_RETURN_TTL_MS,
    };
  };

  const handleSessionState = (state: SessionState): void => {
    if (
      entry &&
      (state.kind !== "authenticated" ||
        !entry.sessionIsCurrent() ||
        entry.scope.subject !== state.session.subject ||
        entry.scope.accountId !== (state.session.primaryAccountId ?? state.session.subject))
    ) {
      forget();
    }
  };

  return { read, remember, forget, handleSessionState };
}

const connectionsSlot = createListReturnSlot<ConnectionsReturnSnapshot>();

export const readConnectionsReturn = connectionsSlot.read;
export const rememberConnectionsReturn = connectionsSlot.remember;
export const forgetConnectionsReturn = connectionsSlot.forget;

export function forgetAllListReturns(): void {
  connectionsSlot.forget();
}

onSessionStateChange((state) => {
  connectionsSlot.handleSessionState(state);
});

registerControlSessionReset(forgetAllListReturns);
registerConnectionMutationReset(forgetConnectionsReturn);

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") forgetAllListReturns();
  });
}
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", forgetAllListReturns);
}
