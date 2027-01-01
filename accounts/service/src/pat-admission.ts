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
  if (store.isAccountAuthenticationFenced) {
    const fenced = await store.isAccountAuthenticationFenced(record.subject);
    assertActive?.();
    if (fenced !== false) return undefined;
  }
  const account = store.findCanonicalAccount
    ? await store.findCanonicalAccount(record.subject)
    : await store.findAccount(record.subject);
  assertActive?.();
  return account?.subject === record.subject && account.disabledAt === undefined && active()
    ? record
    : undefined;
}
