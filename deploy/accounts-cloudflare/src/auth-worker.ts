import { createCloudflareWorker, type PrivateAccountsFinancialSourceFacade, type PrivateAccountsFinancialSourceOrigin } from "./handler.ts";
import { FinancialSourceUnavailable } from "../../../accounts/service/src/financial-source.ts";
import { createIdentityMergeRetryService, type IdentityMergeRetryService, type IdentityMergeRetryRuntimeContext } from "../../../accounts/service/src/identity-merge-retry.ts";
import { handleStagingLoginPortal } from "./staging-login-portal.ts";
import { handleStagingSignInMethods } from "./staging-sign-in-methods.ts";
import { handleSignOutPage } from "./sign-out-page.ts";
import { parsePasswordAuthMode } from "../../../accounts/service/src/password-auth-config.ts";
import { createDerivedWorkspaceBillingEnrollment } from "../../../accounts/service/src/workspace-billing-organization.ts";
import { createStagingIdentityPortal } from "./staging-identity-portal.ts";
import {
  AUTH_STAGING_CONTROL_SECRETS,
  AUTH_STAGING_RETRY_CRON,
  assertAuthTargetVariables,
  assertAuthTargetUpstreams,
  resolveAuthTarget,
} from "./auth-target.ts";

import { authStagingOwnerBundle, authStagingControlOperations, type AuthStagingOwnerPorts, type AuthStagingEnv as AuthEnv } from "./auth-owner-bundle.ts";
import { verifyAuthStagingOwnerSchema } from "./auth-owner-bundle.ts";
import { createRequestPhaseDiagnostics } from "../../../accounts/service/src/request-phase-diagnostics.ts";
export type { AuthStagingOwnerPorts } from "./auth-owner-bundle.ts";
type AccountsWorker = ReturnType<typeof createCloudflareWorker<AuthEnv>>;
type ExecutionScope = { waitUntil(promise: Promise<unknown>): void };
export type AuthStagingPrivateProofOwner = Readonly<{
  assertReady(env: AuthEnv): Promise<void>;
  resolve(env: AuthEnv): Promise<PrivateAccountsFinancialSourceFacade>;
}>;
const privateProofOwners = new WeakMap<object, AuthStagingPrivateProofOwner>();
/** Minimal-privilege bindings for takosumi-auth.
 * TAKOSUMI_CONTROL_DB is retained solely for read-only CapsuleOwnerSubject
 * verification, predeployed schema/maintenance checks, and owner-bundle
 * workspace/identity reconciliation hooks. R2_* and execution DO bindings
 * (COORDINATION, RUN_OWNER, RUNNER) are stripped.
 */
const REQUIRED_BINDINGS = [
  "TAKOSUMI_ACCOUNTS_DB",
  "TAKOSUMI_CONTROL_DB",
  "TAKOSUMI_VERSION_METADATA",
] as const;
const SCHEMA_DEADLINE_MS = 5_000;
const BASE_REQUIRED_SECRETS = [
  "TAKOSUMI_ACCOUNTS_ES256_PRIVATE_JWK", "TAKOSUMI_ACCOUNTS_OIDC_PAIRWISE_SUBJECT_SECRET",
  "TAKOSUMI_ACCOUNT_SESSION_HASH_SALT",
  ...AUTH_STAGING_CONTROL_SECRETS,
] as const;

/** Only the account/identity facade; never mount product or internal Core APIs. */
function issuerPath(path: string): boolean {
  return path === "/.well-known/openid-configuration" ||
    path === "/oauth" || path.startsWith("/oauth/") ||
    path === "/api/v1/auth" || path.startsWith("/api/v1/auth/") ||
    path === "/api/v1/account" || path.startsWith("/api/v1/account/");
}

export function createAuthWorker(dependencies: {
  readonly accounts?: AccountsWorker;
  readonly verifySchema?: (env: AuthEnv) => Promise<void>;
  /** Trusted source composition, never configured from browser JSON. Missing
   * real owner readiness refuses merge consent before reservation. */
  readonly ownerPorts?: (env: AuthEnv) => AuthStagingOwnerPorts | undefined;
  readonly retryService?: (env: AuthEnv) => IdentityMergeRetryService;
  /** Private A/C source-method publication only. The actual HTTP Accounts store
   * and canonical Control instances are retained by handler.ts, not supplied
   * by the observer. Existing source receiver/expiry-clock callbacks are
   * captured there; genuine qualification is still an owning responsibility.
   * The observer cannot dispatch before named resolution has completed.
   * No Financial M constructor, command custody or dispatch is installed here. */
  readonly financialSourceOrigin?: Pick<PrivateAccountsFinancialSourceOrigin<AuthEnv>, "inputs" | "observe">;
} = {}) {
  const sourceInputs = dependencies.financialSourceOrigin?.inputs;
  const sourceObserver = dependencies.financialSourceOrigin?.observe;
  const verifySchema = dependencies.verifySchema ?? verifyAuthStagingOwnerSchema;
  const suppliedAccounts = dependencies.accounts;
  // D1 work cannot be forcibly cancelled. Concurrent requests share one
  // read-only verification per env. The runtime drops that work together with
  // the request that began it, so it may never settle: an old one is replaced.
  const schemaAttempts = new WeakMap<AuthEnv, { readonly startedAt: number; readonly verification: Promise<void> }>();
  const phaseDiagnostics = new WeakMap<AuthEnv, ReturnType<typeof createRequestPhaseDiagnostics>>();
  const schemaForRequest = (env: AuthEnv, request: Request, context?: ExecutionScope): Promise<void> => {
    let factory = phaseDiagnostics.get(env);
    if (!factory) {
      factory = createRequestPhaseDiagnostics({ environment: env.TAKOSUMI_ENVIRONMENT, enabled: env.TAKOSUMI_REQUEST_PHASE_DIAGNOSTICS });
      phaseDiagnostics.set(env, factory);
    }
    return factory.forRequest(request).measure("issuer_schema", () => schemaFor(env, context));
  };
  const schemaFor = (env: AuthEnv, context?: ExecutionScope): Promise<void> => {
    let attempt = schemaAttempts.get(env);
    if (!attempt || Date.now() - attempt.startedAt >= SCHEMA_DEADLINE_MS) {
      const started = { startedAt: Date.now(), verification: Promise.resolve().then(() => verifySchema(env)) };
      const settled = () => {
        if (schemaAttempts.get(env) === started) schemaAttempts.delete(env);
      };
      schemaAttempts.set(env, started);
      // Keep the work alive for the requests that join it, also if this one ends.
      const done = started.verification.then(settled, settled);
      context?.waitUntil(done);
      attempt = started;
    }
    // Each caller has its own deadline. A timer of another request ends with it.
    return withReadinessDeadline(attempt.verification);
  };
  const sources = new WeakMap<AuthEnv, AuthStagingOwnerPorts>();
  const ownerBundle = (env: AuthEnv) => {
    let source = sources.get(env);
    if (!source) {
      source = dependencies.ownerPorts?.(env);
      if (source) sources.set(env, source);
    }
    return authStagingOwnerBundle(env, source);
  };
  const ownerPorts = (env: AuthEnv) => ownerBundle(env).ports;
  const controlOperations = (env: AuthEnv) => {
    ownerBundle(env);
    return authStagingControlOperations(env);
  };
  const runtimeContext = (env: AuthEnv): IdentityMergeRetryRuntimeContext | undefined => {
    const metadata = env.TAKOSUMI_VERSION_METADATA;
    const digest = ownerPorts(env).retryAuthorityContextDigest;
    const version = metadata && typeof metadata === "object" && "id" in metadata ? metadata.id : undefined;
    if (typeof version !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/u.test(version) ||
      typeof digest !== "string" || !/^sha256:[a-f0-9]{64}$/u.test(digest)) return undefined;
    return {workerVersion:version,authorityContextDigest:digest};
  };
  const retryServices = new WeakMap<AuthEnv, IdentityMergeRetryService>();
  const retryService = (env: AuthEnv): IdentityMergeRetryService => {
    let service = retryServices.get(env);
    if (!service) {
      const ports = ownerPorts(env);
      service = dependencies.retryService?.(env) ?? createIdentityMergeRetryService({
        runtimeContext:runtimeContext(env),
        store:ownerBundle(env).store,
        reconciler:ports.identityMergeReconciler,assertOwnerReadiness:ports.assertOwnerReadiness,
        stage:{environment:String(env.TAKOSUMI_ENVIRONMENT),issuerOrigin:String(env.TAKOSUMI_ACCOUNTS_ISSUER),hostedSessionPolicy:env.TAKOSUMI_ACCOUNTS_HOSTED_SESSION_POLICY==="true",accountsSchemaHead:5,accountsSchemaMode:String(env.TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE)},
      });
      retryServices.set(env,service);
    }
    return service;
  };
  const accountsByEnvironment = new Map<"staging" | "production", AccountsWorker>();
  const accountsFor = (env: AuthEnv): AccountsWorker => {
    if (suppliedAccounts) return suppliedAccounts;
    const target = resolveAuthTarget(env);
    let instance = accountsByEnvironment.get(target.environment);
    if (!instance) {
      instance = createCloudflareWorker<AuthEnv>({
        controlPlaneOperations: controlOperations,
        hostedAppAuthorizationClientId: target.hostedClient.clientId,
        firstPartyIdentityConsent: target.firstPartyIdentityConsent,
        loginCancellation: {
          clientId: target.hostedClient.clientId,
          redirectUri: target.hostedClient.redirectUris[0],
        },
        // This exact cached operations instance owns the canonical Core Workspace
        // service. ownerBundle(env).store is a different AccountsStore instance and
        // must never stand in for the HTTP handler's actual D1 store.
        privateFinancialSourceOrigin: {
          coreFinancialSource: async (currentEnv) => (await authStagingControlOperations(currentEnv)).workspaces.financialSource,
          ...(sourceInputs ? {inputs: sourceInputs} : {}),
          ...(sourceObserver ? {observe: sourceObserver} : {}),
        },
        identityMergeReconciler:(currentEnv)=>ownerPorts(currentEnv).identityMergeReconciler,
        identityMergeRetry:retryService,
        credentialUnlinkReconciler:(currentEnv)=>ownerPorts(currentEnv).credentialUnlinkReconciler,
        // An explicit owner port wins; otherwise the realm derives the
        // Organization reference under the pinned billing authority.
        workspaceBillingEnrollment:(currentEnv)=>ownerPorts(currentEnv).workspaceBillingEnrollment ?? createDerivedWorkspaceBillingEnrollment(target.workspaceBillingAuthority),
      });
      accountsByEnvironment.set(target.environment, instance);
    }
    return instance;
  };
  const worker = {
    // Explicit in-process named caller only. A supplied mock Accounts worker
    // cannot qualify the actual HTTP D1 store captured by the default worker.
    async resolvePrivateFinancialSource(env: AuthEnv): Promise<PrivateAccountsFinancialSourceFacade> {
      const owner = privateProofOwners.get(worker);
      if (!owner) throw new FinancialSourceUnavailable("source_unavailable");
      return await owner.resolve(env);
    },
    async fetch(request: Request, env: AuthEnv, context?: ExecutionScope): Promise<Response> {
      const target = resolveAuthTarget(env);
      try {
        assertAuthTargetVariables(env);
        if (REQUIRED_BINDINGS.some((name) => env[name] === null || env[name] === undefined) ||
            [...BASE_REQUIRED_SECRETS, ...target.requiredClientSecrets, ...assertAuthTargetUpstreams(env.TAKOSUMI_ACCOUNTS_UPSTREAM_PROVIDERS, target.issuer)].some((name) => typeof env[name] !== "string" || !(env[name] as string).trim())) {
          throw new Error("auth_staging_bindings_unavailable");
        }
      } catch {
        return Response.json({ error: "auth_staging_unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });
      }
      const url = new URL(request.url);
      if (url.origin !== target.issuer ||
          (request.headers.has("host") && request.headers.get("host") !== url.host)) {
        return Response.json({ error: "not_found" }, { status: 404 });
      }
      const accounts = accountsFor(env);
      let response: Response;
      if (url.pathname === "/healthz" || url.pathname === "/") {
        if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed();
        response = Response.json({ service: target.worker, issuer: target.issuer });
      } else if (url.pathname === "/readyz") {
        if (request.method !== "GET" && request.method !== "HEAD") return methodNotAllowed();
        try {
          await schemaFor(env, context);
          response = Response.json({ ok: true, accountsSchemaHead: 5, control: "canonical-predeployed" });
        } catch {
          response = Response.json({ error: "auth_staging_unavailable" }, { status: 503 });
        }
      } else if (/^\/identity-merges\/imrg_[a-f0-9-]{36}\/contexts$/u.test(url.pathname)) {
        try {
          await schemaFor(env, context);
          response = await createStagingIdentityPortal({
            issuer: target.issuer,
            accountsHandler: (portalRequest) => accounts.fetch(portalRequest, env, context),
          })(request) ?? Response.json({ error: "not_found" }, { status: 404 });
        } catch {
          response = Response.json({ error: "auth_staging_unavailable" }, { status: 503 });
        }
      } else if (url.pathname === "/account" && parsePasswordAuthMode(env.TAKOSUMI_ACCOUNTS_PASSWORD_AUTH) !== "disabled") {
        try {
          await schemaForRequest(env, request, context);
          response = await handleStagingSignInMethods(request, (accountRequest) => accounts.fetch(accountRequest, env, context));
        } catch {
          response = Response.json({ error: "auth_staging_unavailable" }, { status: 503 });
        }
      } else if (url.pathname === "/sign-out") {
        // The page itself says when the sign-out could not be confirmed.
        response = await handleSignOutPage({
          request, issuer: target.issuer, clients: target.clients,
          accountsHandler: async (accountRequest) => {
            await schemaForRequest(env, request, context);
            return await accounts.fetch(accountRequest, env, context);
          },
        });
      } else if (url.pathname === "/sign-in" || issuerPath(url.pathname)) {
        try {
          await schemaForRequest(env, request, context);
          response = url.pathname === "/sign-in"
            ? (await handleStagingLoginPortal({request,issuer:target.issuer,accountsHandler:(providerRequest)=>accounts.fetch(providerRequest,env,context)}))!
            : await accounts.fetch(request, env, context);
        } catch {
          response = Response.json({ error: "auth_staging_unavailable" }, { status: 503 });
        }
      } else {
        response = Response.json({ error: "not_found" }, { status: 404 });
      }
      const headers = new Headers(response.headers);
      headers.set("cache-control", "no-store");
      const metadata = env.TAKOSUMI_VERSION_METADATA;
      if (typeof metadata === "object" && metadata !== null && "id" in metadata && typeof metadata.id === "string") {
        headers.set("x-takosumi-worker-version", metadata.id);
      }
      return new Response(request.method === "HEAD" ? null : response.body, { status: response.status, headers });
    },
    async scheduled(event: {cron:string}, env: AuthEnv, execution?: ExecutionScope): Promise<void> {
      // A scheduled event has no browser URL; target and environment guards
      // therefore run independently before any schema/store/owner work.
      if (event.cron !== AUTH_STAGING_RETRY_CRON) return;
      const target = resolveAuthTarget(env);
      try {
        assertAuthTargetVariables(env);
        if (REQUIRED_BINDINGS.some((name)=>env[name]===null||env[name]===undefined) ||
          [...BASE_REQUIRED_SECRETS,...target.requiredClientSecrets,...assertAuthTargetUpstreams(env.TAKOSUMI_ACCOUNTS_UPSTREAM_PROVIDERS,target.issuer)].some((name)=>typeof env[name]!=="string"||!(env[name] as string).trim())) return;
        await schemaFor(env, execution);
        const context = runtimeContext(env);
        // Configuration readback is not an execution heartbeat. Only this
        // guarded, real scheduled closure supplies the trusted invocation.
        const result = await retryService(env).runBatch(context ? {kind:"scheduled",...context} : undefined);
        console.info(JSON.stringify({event:"auth_staging_merge_retry",status:result.status,scanned:result.scanned,activated:result.activated,pending:result.pending,recoveryRequired:result.recoveryRequired,conflicts:result.conflicts,failed:result.failed}));
      } catch {
        console.info(JSON.stringify({event:"auth_staging_merge_retry",status:"unavailable"}));
      }
    },
  };
  if (suppliedAccounts === undefined) {
    privateProofOwners.set(worker, Object.freeze({
      async assertReady(env: AuthEnv): Promise<void> {
        assertAuthTargetVariables(env);
        await schemaFor(env);
      },
      async resolve(env: AuthEnv): Promise<PrivateAccountsFinancialSourceFacade> {
        const resolver = accountsFor(env).resolvePrivateFinancialSource;
        if (!resolver) throw new FinancialSourceUnavailable("source_unavailable");
        return await resolver.call(accountsFor(env), env);
      },
    }));
  }
  return worker;
}

/** Return the owner only for the original object created by this factory. */
export function privateAccountsFinancialProofOwner(worker: object): AuthStagingPrivateProofOwner | undefined {
  return privateProofOwners.get(worker);
}

export const createAuthStagingWorker = createAuthWorker;
export type AuthWorker = ReturnType<typeof createAuthWorker>;
export type AuthStagingWorker = AuthWorker;
export type { AuthStagingPrivateProofOwner as AuthPrivateProofOwner };

async function withReadinessDeadline(operation: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("auth_staging_readiness_timeout")), SCHEMA_DEADLINE_MS);
    })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function methodNotAllowed(): Response {
  return Response.json({ error: "method_not_allowed" }, { status: 405, headers: { allow: "GET, HEAD", "cache-control": "no-store" } });
}
