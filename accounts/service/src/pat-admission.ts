import type { AccountsStore } from "./store-contract.ts";
import {
  personalAccessTokenIsActive,
  type PersonalAccessTokenRecord,
} from "./pat-record-policy.ts";

/**
 * The one check that lets a stored personal access token act. Every route and
 * every deferred job that accepts a token passes the record it looked up
 * through here; a record alone grants nothing.
 *
 * The token must be active, and its account must be one that can sign in now:
 * present, not suspended, not held by an unfinished account merge and not
 * merged into another account. The merge hold is read before the canonical
 * account, so a merge that completes between the two reads is seen as an
 * account that no longer exists on its own.
 *
 * A failed read throws. It is never a reason to accept or to call the token
 * invalid.
 */
export async function admitPersonalAccessToken(input: {
  readonly store: AccountsStore;
  readonly record: PersonalAccessTokenRecord | undefined;
  /** Fixed evaluation time. By default expiry is checked again after the reads. */
  readonly now?: number;
  readonly assertActive?: () => void;
}): Promise<PersonalAccessTokenRecord | undefined> {
  const { store, record, assertActive } = input;
  const active = () =>
    record !== undefined && personalAccessTokenIsActive(record, input.now ?? Date.now());
  if (!record || !active()) return undefined;
  return await accountAdmitsCredentials({
    store, subject: record.subject, ...(assertActive ? { assertActive } : {}),
  }) && active()
    ? record
    : undefined;
}

/** The account half of the check above, for any credential that names one. */
export async function accountAdmitsCredentials(input: {
  readonly store: AccountsStore;
  readonly subject: PersonalAccessTokenRecord["subject"];
  readonly assertActive?: () => void;
}): Promise<boolean> {
  const { store, subject, assertActive } = input;
  if (store.isAccountAuthenticationFenced) {
    const fenced = await store.isAccountAuthenticationFenced(subject);
    assertActive?.();
    if (fenced !== false) return false;
  }
  const account = store.findCanonicalAccount
    ? await store.findCanonicalAccount(subject)
    : await store.findAccount(subject);
  assertActive?.();
  return account?.subject === subject && account.disabledAt === undefined;
}
