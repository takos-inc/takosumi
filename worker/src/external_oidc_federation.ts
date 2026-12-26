import { AUTH_PRODUCTION_ISSUER, AUTH_STAGING_ISSUER } from "../../deploy/accounts-cloudflare/src/auth-target.ts";
import type { HostedFederatedAssertionPort } from "../../deploy/accounts-cloudflare/src/accounts-federated-assertion.ts";
import type { SharedAuthIdentity } from "./shared_auth_rpc.ts";

/** Adapt only an authenticated, sealed RP session to the issuer's private RPC.
 * It cannot mint arbitrary claims or sign with a key copied into Platform. */
export function federatedAssertionForExternalOidcSession(input: {
  readonly identity: SharedAuthIdentity;
  readonly environment: string | undefined;
  readonly issuer: string | undefined;
  readonly port: HostedFederatedAssertionPort | undefined;
}): ((claims: Record<string, unknown>) => Promise<string>) | undefined {
  const { identity, environment, issuer, port } = input;
  const target = environment === "staging"
    ? { issuer: AUTH_STAGING_ISSUER, audience: "https://api-staging.takoserver.com" }
    : environment === "production"
      ? { issuer: AUTH_PRODUCTION_ISSUER, audience: "https://api.takoserver.com" }
      : undefined;
  if (!target || issuer !== target.issuer || identity.kind !== "authenticated" ||
      !/^tsub_[A-Za-z0-9_-]{1,123}$/u.test(identity.accountId) ||
      !identity.sid || !/^hsid_[A-Za-z0-9_-]{43}$/u.test(identity.sid) ||
      !port || typeof port.issueForHostedSession !== "function") return undefined;
  const subject = identity.accountId, sid = identity.sid;
  return async (claims) => {
    if (claims.iss !== target.issuer || claims.aud !== target.audience || claims.sub !== subject || claims.sid !== sid) return "";
    return await port.issueForHostedSession({ subject, sid, audience: target.audience }) ?? "";
  };
}
