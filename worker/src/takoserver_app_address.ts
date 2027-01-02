/**
 * Asks Takoserver whether an address belongs to an app of this app's owner.
 *
 * The account issuer signs tokens whose audience is such an address, so an app
 * must never get a grant for an address of somebody else. The owner is the one
 * that the ownership ledger records. Nothing here comes from the app, its
 * outputs or a browser.
 */
import type { AppOwnershipStore } from "../../core/domains/app-ownership/store.ts";
import type { InterfaceOAuth2ResourceAuthorizer } from "../../core/domains/interfaces/mod.ts";

/** The private entrypoint of Takoserver Control that Takosumi Web is bound to. */
export interface TakoserverAppAddress {
  /**
   * True only while a live app of this account holds the address. Null, a
   * thrown error and a Control without this method are not answers.
   */
  holdsAppAddress(input: {
    readonly v: 1;
    readonly subject: string;
    readonly address: string;
  }): Promise<boolean | null>;
}

const ACCOUNT_SUBJECT = /^tsub_[A-Za-z0-9_-]{1,123}$/u;
const ANSWER_MS = 3_000;

export function takoserverAppAddressAuthorizer(
  takoserver: TakoserverAppAddress,
  ownership: Pick<AppOwnershipStore, "getOwnership">,
  answerMs = ANSWER_MS,
): InterfaceOAuth2ResourceAuthorizer {
  return async ({ ownerRef, resource }) => {
    if (ownerRef.kind !== "Capsule") return false;
    const subject = (await ownership.getOwnership(ownerRef.id))?.ownerAccountId;
    if (!subject || !ACCOUNT_SUBJECT.test(subject)) return false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answer: unknown = await Promise.race([
      // A Control that lacks the method throws here or rejects.
      (async () =>
        await takoserver.holdsAppAddress({ v: 1, subject, address: resource }))(),
      new Promise((resolve) => {
        timer = setTimeout(resolve, answerMs);
      }),
    ])
      .catch(() => undefined)
      .finally(() => clearTimeout(timer));
    if (typeof answer !== "boolean") throw new Error("Takoserver did not answer");
    return answer;
  };
}
