import { D1AccountsStore } from "../../../accounts/service/src/d1-store.ts";
import { ensureAccountsD1WorkerSchema, ensureAccountsD1WorkerV5IssuerSchema } from "./d1-schema-gate.ts";
import { accountMatchesLoginAllowlist } from "../../../accounts/service/src/login-email-allowlist.ts";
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

async function openAuthority(env: CloudflareWorkerEnv) {
  assertAuthTargetVariables(env);
  if (!env.TAKOSUMI_ACCOUNTS_DB || typeof env.TAKOSUMI_ACCOUNT_SESSION_HASH_SALT !== "string") return undefined;
  const target = resolveAuthTarget(env);
  const schema = await ensureAccountsD1WorkerSchema(env.TAKOSUMI_ACCOUNTS_DB);
  if (Number(schema.headVersion) !== 5) return undefined;
  const store = new D1AccountsStore(env.TAKOSUMI_ACCOUNTS_DB, {
    schemaMode: "predeployed", sessionHashSalt: env.TAKOSUMI_ACCOUNT_SESSION_HASH_SALT,
  });
  return { store, issuer: target.issuer, clientId: target.hostedClient.clientId };
}

/** Request-time status reads batch the read-only v5 schema evidence. */
async function openLiveIssuerAuthority(env: CloudflareWorkerEnv) {
  assertAuthTargetVariables(env);
  if (!env.TAKOSUMI_ACCOUNTS_DB || typeof env.TAKOSUMI_ACCOUNT_SESSION_HASH_SALT !== "string") return undefined;
  const target = resolveAuthTarget(env);
  await ensureAccountsD1WorkerV5IssuerSchema(env.TAKOSUMI_ACCOUNTS_DB);
  const store = new D1AccountsStore(env.TAKOSUMI_ACCOUNTS_DB, {
    schemaMode: "predeployed", sessionHashSalt: env.TAKOSUMI_ACCOUNT_SESSION_HASH_SALT,
  });
  return { store, issuer: target.issuer, clientId: target.hostedClient.clientId };
}

// Logout must work even after an invitation or grant has been withdrawn.
async function loadGrant(env: CloudflareWorkerEnv, input: HostedFederatedGrantRef) {
  const authority = await openAuthority(env);
  if (!authority) return undefined;
  const grant = await authority.store.findHostedOidcGrant(input.sid);
  if (grant && (grant.subject !== input.subject || grant.clientId !== authority.clientId ||
      grant.issuer !== authority.issuer)) return undefined;
  return { ...authority, grant };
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
    await ensureAccountsD1WorkerV5IssuerSchema(env.TAKOSUMI_ACCOUNTS_DB);
    const store = new D1AccountsStore(env.TAKOSUMI_ACCOUNTS_DB, {
      schemaMode: "predeployed", sessionHashSalt: env.TAKOSUMI_ACCOUNT_SESSION_HASH_SALT,
    });
    const subject = input.subject as `tsub_${string}`;
    const account = await store.findCurrentCanonicalAccount(subject);
    return !!account && accountMatchesLoginAllowlist(account, allowlist);
  } catch {
    return false;
  }
}

/** Read-only and fail closed on missing authority or transient errors. */
export async function isHostedGrantCurrent(env: CloudflareWorkerEnv, input: HostedFederatedGrantRef): Promise<boolean> {
  if (!validRef(input)) return false;
  try {
    const context = await openLiveIssuerAuthority(env);
    if (!context) return false;
    const snapshot = await context.store.findLinkedHostedGrantAuthority({
      sid: input.sid, subject: input.subject as `tsub_${string}`, clientId: context.clientId,
    });
    if (!snapshot) return false;
    const { grant, account, authenticationGeneration } = snapshot;
    // Issue and post-signing checks each take a new snapshot. No grant or
    // invitation decision is reused between RPCs.
    return grant.issuer === context.issuer && grant.revokedAt === undefined &&
      Number.isSafeInteger(grant.authTime) && grant.authTime >= 0 &&
      Number.isSafeInteger(grant.absoluteExpiresAt) && grant.absoluteExpiresAt > Date.now() &&
      grant.scope.split(/\s+/u).includes("openid") &&
      (grant.identityGeneration ?? 0) === authenticationGeneration &&
      accountMatchesLoginAllowlist(account, parseLoginEmailAllowlist(env, context.issuer));
  } catch {
    return false;
  }
}

/**
 * Signing out of Takosumi signs this browser out: it ends the issuer session
 * behind the Platform's grant, with every product and installed app that the
 * session approved. Other browsers of the account stay signed in.
 */
export async function revokeHostedGrantForSession(env: CloudflareWorkerEnv, input: HostedFederatedGrantRef): Promise<boolean> {
  if (!validRef(input)) return false;
  try {
    const context = await loadGrant(env, input);
    if (!context) return false;
    if (!context.grant) return true;
    const { store, grant } = context;
    await store.revokeHostedOidcSessionGrants(grant.issuerSessionId, Date.now());
    // An invitation failure does not prove the requested logout was saved.
    const current = await loadGrant(env, input);
    return current !== undefined && (!current.grant || current.grant.revokedAt !== undefined) &&
      await store.isHostedOidcSessionRevoked(grant.issuerSessionId);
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
