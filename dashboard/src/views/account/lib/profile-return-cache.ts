import { currentSessionCheck, onSessionStateChange } from "./session.ts";

export interface AccountProfileReturnScope {
  readonly subject: string;
  readonly accountId: string;
  readonly workspaceId?: string;
}

interface AccountProfileReturnValue {
  readonly displayName?: string;
  readonly email?: string;
}

// One memory-only slot for returning between Account sections. Its lifetime is
// shorter than the session's. Never store quota, tokens or access decisions.
interface Entry {
  readonly key: string;
  readonly scope: AccountProfileReturnScope;
  readonly sessionIsCurrent: () => boolean;
  value?: AccountProfileReturnValue | undefined;
  expiresAt: number;
  pending?: Promise<AccountProfileReturnValue | undefined> | undefined;
}

let entry: Entry | undefined;
const PROFILE_RETURN_TTL_MS = 30_000;

export function accountProfileReturnKey(scope: AccountProfileReturnScope): string {
  return JSON.stringify([scope.subject, scope.accountId, scope.workspaceId ?? null]);
}

export function forgetAccountProfileReturn(): void {
  entry = undefined;
}

function current(scope: AccountProfileReturnScope) {
  if (entry && (entry.key !== accountProfileReturnKey(scope) || !entry.sessionIsCurrent())) {
    forgetAccountProfileReturn();
  }
  return entry;
}

export function readAccountProfileReturn(scope: AccountProfileReturnScope) {
  const record = current(scope);
  if (!record) return;
  // An expired display value must not invalidate an in-flight fresh read.
  if (record.expiresAt <= Date.now()) record.value = undefined;
  return record.value;
}

/** Revalidate on every visit, sharing only an identical pending read. */
export function refreshAccountProfileReturn(
  scope: AccountProfileReturnScope,
  read: () => Promise<AccountProfileReturnValue | undefined>,
): Promise<AccountProfileReturnValue | undefined> {
  const record: Entry = current(scope) ?? {
    key: accountProfileReturnKey(scope), scope, sessionIsCurrent: currentSessionCheck(), expiresAt: 0,
  };
  if (record.pending) return record.pending;
  entry = record;
  const valid = () => entry === record && record.sessionIsCurrent();
  record.pending = Promise.resolve()
    .then(() => valid() ? read() : undefined)
    .catch(() => undefined)
    .then(value => {
      if (!valid()) return;
      record.value = value ? { displayName: value.displayName, email: value.email } : undefined;
      record.expiresAt = Date.now() + PROFILE_RETURN_TTL_MS;
      return record.value;
    })
    .finally(() => { record.pending = undefined; });
  return record.pending;
}

onSessionStateChange(state => {
  if (entry && (state.kind !== "authenticated" || !entry.sessionIsCurrent() ||
    entry.scope.subject !== state.session.subject ||
    entry.scope.accountId !== (state.session.primaryAccountId ?? state.session.subject))) {
    forgetAccountProfileReturn();
  }
});

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") forgetAccountProfileReturn();
  });
}
if (typeof window !== "undefined") window.addEventListener("pagehide", forgetAccountProfileReturn);
