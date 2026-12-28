import { D1AccountsStore } from "../../../accounts/service/src/d1-store.ts";
import type { HostedOidcGrantRecord } from "../../../accounts/service/src/identity-state.ts";
import { ensureAccountsD1WorkerSchema } from "./d1-schema-gate.ts";
import { accountMatchesLoginAllowlist, type LoginEmailAllowlist } from "../../../accounts/service/src/login-email-allowlist.ts";
import { federatedAssertionIssuerFromEnv, parseLoginEmailAllowlist, type CloudflareWorkerEnv } from "./handler.ts";
import { AUTH_PRODUCTION_ISSUER, AUTH_STAGING_ISSUER, assertAuthTargetVariables, resolveAuthTarget } from "./auth-target.ts";

export const ACCOUNTS_FEDERATED_ASSERTION_ENTRYPOINT = "AccountsFederatedAssertion";
export const ACCOUNTS_FEDERATED_GRANT_STATUS_ENTRYPOINT = "AccountsFederatedGrantStatus";
export const TAKOSUMI_FEDERATED_ASSERTION_BINDING = "TAKOSUMI_FEDERATED_ASSERTION_ISSUER";

export interface HostedFederatedGrantRef {
  readonly subject: string;
  readonly sid: string;
}
export interface HostedFederatedAssertionInput extends HostedFederatedGrantRef {
  readonly audience: string;
}
export interface HostedFederatedGrantStatusPort {
  isHostedGrantCurrent(input: HostedFederatedGrantRef): Promise<boolean>;
  isStagingAccountAllowed(input: { readonly subject: string }): Promise<boolean>;
}
export interface HostedFederatedAssertionPort extends Pick<HostedFederatedGrantStatusPort, "isHostedGrantCurrent"> {
  issueForHostedSession(input: HostedFederatedAssertionInput): Promise<string | undefined>;
  revokeHostedGrantForSession(input: HostedFederatedGrantRef): Promise<boolean>;
}

function audienceForIssuer(issuer: string): string | undefined {
  if (issuer === AUTH_STAGING_ISSUER) return "https://api-staging.takoserver.com";
  if (issuer === AUTH_PRODUCTION_ISSUER) return "https://api.takoserver.com";
  return undefined;
}

function validRef(input: unknown): input is HostedFederatedGrantRef {
  return !!input && typeof input === "object" && !Array.isArray(input) &&
    Object.keys(input).sort().join(",") === "sid,subject" &&
    /^tsub_[A-Za-z0-9_-]{1,123}$/u.test((input as HostedFederatedGrantRef).subject) &&
    /^hsid_[A-Za-z0-9_-]{43}$/u.test((input as HostedFederatedGrantRef).sid);
}

async function loadGrant(env: CloudflareWorkerEnv, input: HostedFederatedGrantRef): Promise<{
  store: D1AccountsStore;
  grant: HostedOidcGrantRecord | undefined;
  issuer: string;
  clientId: string;
} | undefined> {
  assertAuthTargetVariables(env);
  if (!env.TAKOSUMI_ACCOUNTS_DB || typeof env.TAKOSUMI_ACCOUNT_SESSION_HASH_SALT !== "string") return undefined;
  const target = resolveAuthTarget(env);
  const schema = await ensureAccountsD1WorkerSchema(env.TAKOSUMI_ACCOUNTS_DB);
  if (Number(schema.headVersion) !== 5) return undefined;
  const store = new D1AccountsStore(env.TAKOSUMI_ACCOUNTS_DB, {
    schemaMode: "predeployed", sessionHashSalt: env.TAKOSUMI_ACCOUNT_SESSION_HASH_SALT,
  });
  const grant = await store.findHostedOidcGrant(input.sid);
  if (grant && (grant.subject !== input.subject || grant.clientId !== target.hostedClient.clientId || grant.issuer !== target.issuer)) return undefined;
  return { store, grant, issuer: target.issuer, clientId: target.hostedClient.clientId };
}

async function currentInvitation(store: D1AccountsStore, subject: `tsub_${string}`, allowlist: LoginEmailAllowlist): Promise<boolean> {
  const account = await store.findCanonicalAccount(subject);
  return !!account && account.subject === subject && account.disabledAt === undefined &&
    accountMatchesLoginAllowlist(account, allowlist);
}

/** Private staging services already verified the direct OIDC subject.
 * This check cannot resolve an email, issue a grant, or follow an alias. */
export async function isStagingAccountAllowed(env: CloudflareWorkerEnv, input: { subject: string }): Promise<boolean> {
  try {
    if (env.TAKOSUMI_ENVIRONMENT !== "staging" || env.TAKOSUMI_ACCOUNTS_PLATFORM_ACCESS !== "closed" ||
      !input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).join(",") !== "subject" || typeof input.subject !== "string" ||
      !/^tsub_[A-Za-z0-9_-]{1,123}$/u.test(input.subject)) return false;
    assertAuthTargetVariables(env);
    const target = resolveAuthTarget(env);
    if (target.issuer !== AUTH_STAGING_ISSUER || !env.TAKOSUMI_ACCOUNTS_DB ||
        typeof env.TAKOSUMI_ACCOUNT_SESSION_HASH_SALT !== "string" || !env.TAKOSUMI_ACCOUNT_SESSION_HASH_SALT) return false;
    const allowlist = parseLoginEmailAllowlist(env, target.issuer);
    if (!allowlist || !allowlist.requireVerifiedEmail) return false;
    const schema = await ensureAccountsD1WorkerSchema(env.TAKOSUMI_ACCOUNTS_DB);
    if (Number(schema.headVersion) !== 5) return false;
    const store = new D1AccountsStore(env.TAKOSUMI_ACCOUNTS_DB, {
      schemaMode: "predeployed", sessionHashSalt: env.TAKOSUMI_ACCOUNT_SESSION_HASH_SALT,
    });
    const subject = input.subject as `tsub_${string}`;
    return await currentInvitation(store, subject, allowlist) && !await store.isAccountAuthenticationFenced(subject);
  } catch {
    return false;
  }
}

/** Read-only and fail closed on missing authority or transient errors. */
export async function isHostedGrantCurrent(env: CloudflareWorkerEnv, input: HostedFederatedGrantRef): Promise<boolean> {
  if (!validRef(input)) return false;
  try {
    const context = await loadGrant(env, input);
    const grant = context?.grant;
    if (!grant || grant.revokedAt !== undefined || grant.absoluteExpiresAt <= Date.now() ||
        !grant.scope.split(/\s+/u).includes("openid")) return false;
    // The grant can predate an invitation change. Check the current account
    // on both sides of assertion signing and on every linked-session check.
    const allowlist = parseLoginEmailAllowlist(env, context.issuer);
    if (allowlist && !await currentInvitation(context.store, grant.subject, allowlist)) return false;
    const snapshot = await context.store.findHostedGrantAuthority({ sid: input.sid, subject: input.subject as `tsub_${string}`,
      issuerSessionId: grant.issuerSessionId, clientId: context.clientId });
    return snapshot?.grant.sid === grant.sid && snapshot.grant.subject === input.subject &&
      snapshot.grant.issuer === context.issuer && snapshot.grant.clientId === context.clientId &&
      snapshot.grant.issuerSessionId === grant.issuerSessionId && snapshot.grant.authTime === grant.authTime &&
      snapshot.grant.scope.split(/\s+/u).includes("openid") && snapshot.grant.revokedAt === undefined &&
      snapshot.grant.absoluteExpiresAt > Date.now() &&
      (snapshot.grant.identityGeneration ?? 0) === snapshot.authenticationGeneration &&
      !(await context.store.isAccountAuthenticationFenced(input.subject as `tsub_${string}`));
  } catch {
    return false;
  }
}

/** Restricted Platform RP logout only. No whole-account/client/session revoke. */
export async function revokeHostedGrantForSession(env: CloudflareWorkerEnv, input: HostedFederatedGrantRef): Promise<boolean> {
  if (!validRef(input)) return false;
  try {
    const context = await loadGrant(env, input);
    if (!context) return false;
    if (!context.grant || context.grant.revokedAt !== undefined) return true;
    await context.store.revokeHostedOidcGrant(input.sid, Date.now());
    // An invitation failure does not prove the requested logout was saved.
    const current = await loadGrant(env, input);
    return current !== undefined && (!current.grant || current.grant.revokedAt !== undefined);
  } catch {
    return false;
  }
}

/** Caller cannot select claims, key, issuer, client or TTL. */
export async function issueHostedFederatedAssertion(env: CloudflareWorkerEnv, input: HostedFederatedAssertionInput): Promise<string | undefined> {
  try {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
        Object.keys(input).sort().join(",") !== "audience,sid,subject" ||
        !validRef({ subject: input.subject, sid: input.sid })) return undefined;
    const target = resolveAuthTarget(env);
    const audience = audienceForIssuer(target.issuer);
    const grantRef = { subject: input.subject, sid: input.sid };
    if (input.audience !== audience || !await isHostedGrantCurrent(env, grantRef)) return undefined;
    const signer = federatedAssertionIssuerFromEnv(env);
    if (!signer) return undefined;
    const iat = Math.floor(Date.now() / 1000);
    const assertion = await signer({ iss: target.issuer, aud: audience, sub: input.subject, sid: input.sid,
      jti: crypto.randomUUID(), iat, exp: iat + 60 });
    return await isHostedGrantCurrent(env, grantRef) ? assertion : undefined;
  } catch {
    return undefined;
  }
}
