import { D1AccountsStore } from "../../../accounts/service/src/d1-store.ts";
import { ensureAccountsD1WorkerSchema } from "./d1-schema-gate.ts";
import { federatedAssertionIssuerFromEnv, type CloudflareWorkerEnv } from "./handler.ts";
import { AUTH_PRODUCTION_ISSUER, AUTH_STAGING_ISSUER, assertAuthTargetVariables, resolveAuthTarget } from "./auth-target.ts";

export const ACCOUNTS_FEDERATED_ASSERTION_ENTRYPOINT = "AccountsFederatedAssertion";
export const TAKOSUMI_FEDERATED_ASSERTION_BINDING = "TAKOSUMI_FEDERATED_ASSERTION_ISSUER";

export interface HostedFederatedAssertionInput {
  readonly subject: string;
  /** Verified, sealed external-OIDC RP session's hosted grant ID. */
  readonly sid: string;
  readonly audience: string;
}

export interface HostedFederatedAssertionPort {
  issueForHostedSession(input: HostedFederatedAssertionInput): Promise<string | undefined>;
}

function audienceForIssuer(issuer: string): string | undefined {
  if (issuer === AUTH_STAGING_ISSUER) return "https://api-staging.takoserver.com";
  if (issuer === AUTH_PRODUCTION_ISSUER) return "https://api.takoserver.com";
  return undefined;
}

/** The caller cannot select claims, key, issuer, client, TTL or an audience
 * other than this deployment's Host. Only the private entrypoint calls this. */
export async function issueHostedFederatedAssertion(env: CloudflareWorkerEnv, input: HostedFederatedAssertionInput): Promise<string | undefined> {
    try {
      assertAuthTargetVariables(env);
      const target = resolveAuthTarget(env);
      const audience = audienceForIssuer(target.issuer);
      if (!input || typeof input !== "object" || Array.isArray(input) ||
          Object.keys(input).sort().join(",") !== "audience,sid,subject" ||
          input.audience !== audience ||
          !/^tsub_[A-Za-z0-9_-]{1,123}$/u.test(input.subject) ||
          !/^hsid_[A-Za-z0-9_-]{43}$/u.test(input.sid) ||
          !env.TAKOSUMI_ACCOUNTS_DB ||
          typeof env.TAKOSUMI_ACCOUNT_SESSION_HASH_SALT !== "string") return undefined;
      const signer = federatedAssertionIssuerFromEnv(env);
      if (!signer) return undefined;
      const schema = await ensureAccountsD1WorkerSchema(env.TAKOSUMI_ACCOUNTS_DB);
      if (Number(schema.headVersion) !== 5) return undefined;
      const store = new D1AccountsStore(env.TAKOSUMI_ACCOUNTS_DB, {
        schemaMode: "predeployed", sessionHashSalt: env.TAKOSUMI_ACCOUNT_SESSION_HASH_SALT,
      });
      const grant = await store.findHostedOidcGrant(input.sid);
      if (!grant || grant.subject !== input.subject || grant.clientId !== target.hostedClient.clientId ||
          grant.issuer !== target.issuer || grant.revokedAt !== undefined || grant.absoluteExpiresAt <= Date.now() ||
          !grant.scope.split(/\s+/u).includes("openid")) return undefined;
      const current = async () => {
        const snapshot = await store.findHostedGrantAuthority({ sid: input.sid, subject: input.subject as `tsub_${string}`,
          issuerSessionId: grant.issuerSessionId, clientId: target.hostedClient.clientId });
        return snapshot?.grant.sid === grant.sid && snapshot.grant.subject === input.subject &&
          snapshot.grant.issuer === target.issuer && snapshot.grant.clientId === target.hostedClient.clientId &&
          snapshot.grant.issuerSessionId === grant.issuerSessionId &&
          snapshot.grant.authTime === grant.authTime &&
          snapshot.grant.scope.split(/\s+/u).includes("openid") &&
          snapshot.grant.revokedAt === undefined && snapshot.grant.absoluteExpiresAt > Date.now() &&
          (snapshot.grant.identityGeneration ?? 0) === snapshot.authenticationGeneration &&
          !(await store.isAccountAuthenticationFenced(input.subject as `tsub_${string}`));
      };
      if (!await current()) return undefined;
      const iat = Math.floor(Date.now() / 1000);
      const assertion = await signer({ iss: target.issuer, aud: audience, sub: input.subject,
        jti: crypto.randomUUID(), iat, exp: iat + 60 });
      // Revocation or an identity merge during signing cannot publish a new
      // assertion from an earlier authority snapshot.
      return await current() ? assertion : undefined;
    } catch {
      return undefined;
    }
}
