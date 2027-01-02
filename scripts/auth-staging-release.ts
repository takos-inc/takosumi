import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { sameGitRemote } from "./lib/platform-release-source.ts";
import { AUTH_STAGING_HOSTED_CLIENT, AUTH_STAGING_COMPATIBILITY_DATE, AUTH_STAGING_CONTROL_SECRETS, AUTH_STAGING_HOST, AUTH_STAGING_ISSUER, AUTH_STAGING_PLACEMENT, AUTH_STAGING_RETRY_CRON, AUTH_STAGING_WORKER, assertAuthStagingVariables, assertAuthStagingUpstreams } from "../deploy/accounts-cloudflare/src/staging-target.ts";
import { CloudflareD1RestTransport } from "../deploy/cloudflare/d1-rest-transport.ts";
import { ensureAccountsD1WorkerSchema } from "../deploy/accounts-cloudflare/src/d1-schema-gate.ts";
import { verifyD1OpenTofuLedgerSchemaPredeployed } from "../core/adapters/storage/control-d1/store.ts";
import { assertControlD1MaintenanceInactive } from "../core/adapters/storage/control-d1/maintenance.ts";
import { upstreamOAuthOptionsFromEnvironment } from "../accounts/service/src/upstream-config.ts";
import { OWNER_OPERATION_ENTRYPOINT } from "../accounts/service/src/owner-operation-contract.ts";
import { APP_OWNERSHIP_MUTATIONS_ENV, parseAppOwnershipMutationsFrozen } from "../accounts/service/src/app-ownership-mutations-freeze.ts";
import { authStagingOwnerTargetBindingDigest, createAuthStagingOwnerGraphReader, parseAuthStagingOwnerGraphExpectation } from "./auth-staging-owner-graph.ts";
import {
  AUTH_STAGING_BOOTSTRAP_ENTRY,
  AUTH_STAGING_WORKER_ENTRY,
  buildAuthStagingWorker,
  assertAuthStagingWorkerOutput,
} from "./lib/auth-staging-worker-build.ts";

const ROOT = resolve(import.meta.dir, "..");
const SHA = /^sha256:[a-f0-9]{64}$/u;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const ID = /^[a-f0-9]{32}$/u;
const ACCESS_CLIENT_ID = "TAKOSUMI_AUTH_STAGING_ACCESS_CLIENT_ID";
const ACCESS_CLIENT_SECRET = "TAKOSUMI_AUTH_STAGING_ACCESS_CLIENT_SECRET";
const BASE_SECRETS = ["TAKOSUMI_ACCOUNTS_ES256_PRIVATE_JWK", "TAKOSUMI_ACCOUNTS_OIDC_PAIRWISE_SUBJECT_SECRET", "TAKOSUMI_ACCOUNT_SESSION_HASH_SALT", AUTH_STAGING_HOSTED_CLIENT.clientSecretEnv, ...AUTH_STAGING_CONTROL_SECRETS];

/** Secrets whose replacement silently changes every RP subject, session or
 * signature. A served issuer's authority change must keep all of them. */
const IDENTITY_CONTINUITY_SECRETS = ["TAKOSUMI_ACCOUNTS_ES256_PRIVATE_JWK", "TAKOSUMI_ACCOUNTS_OIDC_PAIRWISE_SUBJECT_SECRET", "TAKOSUMI_ACCOUNTS_SUBJECT_SECRET", "TAKOSUMI_ACCOUNT_SESSION_HASH_SALT"] as const;
const IDENTITY_CONTINUITY_BINDING = "TAKOSUMI_AUTH_IDENTITY_CONTINUITY_DIGEST";

function identityContinuityDigest(secrets: Readonly<Record<string, string>>): string {
  return digest(JSON.stringify(IDENTITY_CONTINUITY_SECRETS.map((name) => [name, digest(secrets[name] ?? "")])));
}

const SIGNING_KEY_SECRET = "TAKOSUMI_ACCOUNTS_ES256_PRIVATE_JWK";
const SESSION_SALT_SECRET = "TAKOSUMI_ACCOUNT_SESSION_HASH_SALT";
const KEY_ID_VAR = "TAKOSUMI_ACCOUNTS_ES256_KEY_ID";
const PREVIOUS_JWKS_VAR = "TAKOSUMI_ACCOUNTS_ES256_PREVIOUS_PUBLIC_JWKS";
/** Deriving every RP `sub` and upstream account link, these never rotate in place. */
const SUBJECT_IDENTITY_SECRETS: readonly string[] = ["TAKOSUMI_ACCOUNTS_OIDC_PAIRWISE_SUBJECT_SECRET", "TAKOSUMI_ACCOUNTS_SUBJECT_SECRET"];

/** The only identity secrets an explicit, reviewed rotation may replace on a
 * served issuer. A new signing key keeps every subject; a new session salt
 * keeps every subject but ends every issuer session. */
export const AUTH_STAGING_ROTATABLE_IDENTITY = { "session-salt": SESSION_SALT_SECRET, "signing-key": SIGNING_KEY_SECRET } as const;
export type AuthStagingIdentityRotationScope = keyof typeof AUTH_STAGING_ROTATABLE_IDENTITY;

/** The issuer's ES256 key signs only ID tokens, which live 300 seconds for the
 * shared-account clients; the issuer never verifies its own tokens. A previous
 * public key stays in JWKS at least this long after the rotation is served, so
 * an ID token signed just before activation still verifies at its RP. */
export const AUTH_STAGING_SIGNING_KEY_MIN_OVERLAP_MS = 15 * 60 * 1000;

export type AuthStagingIdentityRotation = Readonly<{
  kind: "takosumi.auth-staging-identity-rotation@v1";
  rotate: readonly AuthStagingIdentityRotationScope[];
  fromContinuityDigest: string;
  toContinuityDigest: string;
  signingKey: Readonly<{ fromKid: string; toKid: string; publishedKids: readonly string[]; minimumOverlapSeconds: number }> | null;
  sessions: "all-invalidated" | "preserved";
  statement: readonly string[];
  confirmation: string;
}>;

export type AuthStagingIdentityRotationInput = Readonly<{
  rotate: readonly AuthStagingIdentityRotationScope[];
  /** The bundle the served issuer was released with. */
  previousSecrets: Readonly<Record<string, string>>;
  previousSecretsSha256: string;
  confirmation: string;
  acknowledgeSessionInvalidation: boolean;
}>;

/** `--rotate-identity` value: a comma list of `signing-key` and `session-salt`. */
export function parseAuthStagingIdentityRotation(value: string): readonly AuthStagingIdentityRotationScope[] {
  const parts = value.split(",");
  if (parts.some((part) => /pairwise|subject/iu.test(part))) throw new Error("auth_staging_identity_rotation_subject_refused");
  if (new Set(parts).size !== parts.length || parts.some((part) => !Object.hasOwn(AUTH_STAGING_ROTATABLE_IDENTITY, part))) throw new Error("auth_staging_identity_rotation_invalid");
  return (parts as AuthStagingIdentityRotationScope[]).sort();
}

/**
 * Local half of a reviewed identity rotation: proves that, between the served
 * bundle and the new one, exactly the named identity secrets changed and every
 * other secret is byte-identical, that a new signing key is published beside
 * the previous public key, and states the consequences. The confirmation names
 * the served and the new continuity digests. Nothing here reads a provider.
 */
export async function createAuthStagingIdentityRotation(target: AuthStagingTarget, secrets: Readonly<Record<string, string>>, previousSecrets: Readonly<Record<string, string>>, scopes: readonly AuthStagingIdentityRotationScope[]): Promise<AuthStagingIdentityRotation> {
  const rotate = parseAuthStagingIdentityRotation(scopes.join(","));
  validateSecrets(secrets, target);
  validateSecrets(previousSecrets, target);
  await validateSigningSecrets(secrets, target);
  const rotated = new Set<string>(rotate.map((scope) => AUTH_STAGING_ROTATABLE_IDENTITY[scope]));
  for (const name of target.requiredSecrets) {
    const unchanged = secrets[name] === previousSecrets[name];
    if (rotated.has(name)) {
      if (unchanged) throw new Error("auth_staging_identity_rotation_unchanged");
    } else if (!unchanged) {
      if (SUBJECT_IDENTITY_SECRETS.includes(name)) throw new Error("auth_staging_identity_rotation_subject_refused");
      throw new Error((IDENTITY_CONTINUITY_SECRETS as readonly string[]).includes(name) ? "auth_staging_identity_rotation_scope_exceeded" : "auth_staging_identity_rotation_non_identity_changed");
    }
  }
  let signingKey: AuthStagingIdentityRotation["signingKey"] = null;
  if (rotate.includes("signing-key")) {
    const next = signingKeyPoint(secrets), previous = signingKeyPoint(previousSecrets);
    if (next.x === previous.x && next.y === previous.y) throw new Error("auth_staging_identity_rotation_unchanged");
    const toKid = target.vars[KEY_ID_VAR]!;
    const published = previousPublicKeys(target.vars[PREVIOUS_JWKS_VAR]);
    const overlap = published.filter((key) => key.x === previous.x && key.y === previous.y);
    if (overlap.length !== 1 || overlap[0]!.kid === toKid || published.some((key) => key.x === next.x && key.y === next.y)) throw new Error("auth_staging_identity_rotation_overlap_missing");
    signingKey = { fromKid: String(overlap[0]!.kid), toKid, publishedKids: [toKid, ...published.map((key) => String(key.kid))], minimumOverlapSeconds: AUTH_STAGING_SIGNING_KEY_MIN_OVERLAP_MS / 1000 };
  }
  const sessions = rotate.includes("session-salt") ? "all-invalidated" : "preserved";
  const fromContinuityDigest = identityContinuityDigest(previousSecrets), toContinuityDigest = identityContinuityDigest(secrets);
  const statement = [
    ...(signingKey ? [`Signing key ${signingKey.toKid} replaces ${signingKey.fromKid}. Only ${signingKey.toKid} signs from activation; public JWKS keeps ${signingKey.fromKid} for verification only, until --retire-previous-key ${signingKey.fromKid} runs at least ${signingKey.minimumOverlapSeconds / 60} minutes after activation.`] : []),
    sessions === "all-invalidated"
      ? "The new session hash salt invalidates every issuer account session: every user must sign in again. RP refresh grants, access tokens and personal access tokens are not keyed by the salt and stay valid until they expire or are revoked."
      : "Issuer account sessions are preserved.",
    "Pairwise and subject secrets, every other secret, variable, registration and resource, the source commit and the artifact stay exactly as served.",
  ];
  return { kind: "takosumi.auth-staging-identity-rotation@v1", rotate, fromContinuityDigest, toContinuityDigest, signingKey, sessions, statement,
    confirmation: `rotate-identity:${rotate.join(",")}:${fromContinuityDigest}:${toContinuityDigest}` };
}

function stageConfigDigest(bindings: readonly NativeBinding[], vars: Readonly<Record<string, string>>, requiredSecrets: readonly string[], jwksSha256: string): string {
  return digest(JSON.stringify({ bindings, vars, requiredSecrets: requiredSecrets.slice().sort(), jwksSha256, compatibility_date: AUTH_STAGING_COMPATIBILITY_DATE, compatibility_flags: ["nodejs_compat"], handlers: ["fetch", "scheduled"], retryCron: AUTH_STAGING_RETRY_CRON, placement: AUTH_STAGING_PLACEMENT }));
}

function stageAuthorityDigest(configDigest: string, secretsSha256: string): string {
  return digest(JSON.stringify({ kind: "takosumi.auth-staging-authority@v1", configDigest, secretsSha256 }));
}

export type AuthStagingTarget = Readonly<{
  kind: "takosumi.auth-staging-target@v1";
  environment: "staging";
  worker: typeof AUTH_STAGING_WORKER;
  issuer: typeof AUTH_STAGING_ISSUER;
  accountId: string;
  zoneId: string;
  repository: string;
  sourceCommit: string;
  /** After the first switch the issuer itself can be the canonical D1 owner. */
  canonicalStageWorker?: typeof AUTH_STAGING_WORKER;
  canonicalStageConfigSha256: string;
  canonicalStageVersionId: string;
  jwksSha256: string;
  secretsSha256: string;
  requiredSecrets: readonly string[];
  vars: Readonly<Record<string, string>>;
}>;

type NativeBinding = Readonly<Record<string, unknown> & { name: string; type: string }>;
export type AuthStagingPlan = Readonly<{
  kind: "takosumi.auth-staging-plan@v1";
  sourceCommit: string;
  targetDigest: string;
  configDigest: string;
  artifactDigest: string;
  authorityDigest: string;
  confirmation: string;
  bindings: readonly NativeBinding[];
  requiredSecrets: readonly string[];
}>;

export function parseAuthStagingTarget(value: unknown): AuthStagingTarget {
  if (!record(value) || ![
    "accountId,canonicalStageConfigSha256,canonicalStageVersionId,environment,issuer,jwksSha256,kind,repository,requiredSecrets,secretsSha256,sourceCommit,vars,worker,zoneId",
    "accountId,canonicalStageConfigSha256,canonicalStageVersionId,canonicalStageWorker,environment,issuer,jwksSha256,kind,repository,requiredSecrets,secretsSha256,sourceCommit,vars,worker,zoneId",
  ].includes(Object.keys(value).sort().join(",")) ||
      value.kind !== "takosumi.auth-staging-target@v1" || value.environment !== "staging" ||
      value.worker !== AUTH_STAGING_WORKER || value.issuer !== AUTH_STAGING_ISSUER ||
      (value.canonicalStageWorker !== undefined && value.canonicalStageWorker !== AUTH_STAGING_WORKER) ||
      typeof value.accountId !== "string" || !ID.test(value.accountId) ||
      typeof value.zoneId !== "string" || !ID.test(value.zoneId) ||
      typeof value.sourceCommit !== "string" || !/^[a-f0-9]{40}$/u.test(value.sourceCommit) ||
      typeof value.repository !== "string" || !sameGitRemote(value.repository, "https://github.com/takos-inc/takosumi") ||
      typeof value.canonicalStageVersionId !== "string" || !UUID.test(value.canonicalStageVersionId) ||
      typeof value.canonicalStageConfigSha256 !== "string" || !SHA.test(value.canonicalStageConfigSha256) ||
      typeof value.secretsSha256 !== "string" || !SHA.test(value.secretsSha256) ||
      typeof value.jwksSha256 !== "string" || !SHA.test(value.jwksSha256) ||
      !record(value.vars) || !Array.isArray(value.requiredSecrets)) throw new Error("auth_staging_target_invalid");
  const vars: Record<string, string> = {};
  for (const [name, text] of Object.entries(value.vars)) {
    if (typeof text !== "string" || text.length > 32_768 ||
        !/^(?:TAKOSUMI_ACCOUNTS_[A-Z0-9_]+|TAKOSUMI_ENVIRONMENT|TAKOSUMI_AUTH_WORKER_NAME|TAKOSUMI_CONTROL_D1_SCHEMA_MODE|TAKOSUMI_REQUEST_PHASE_DIAGNOSTICS|TAKOSUMI_APP_OWNERSHIP_MUTATIONS)$/u.test(name) ||
        (name === "TAKOSUMI_REQUEST_PHASE_DIAGNOSTICS" && text !== "true" && text !== "false") ||
        (name === APP_OWNERSHIP_MUTATIONS_ENV && !canonicalAppOwnershipMutationsSwitch(text)) ||
        /(?:SECRET|PRIVATE_JWK|TOKEN)$/u.test(name)) throw new Error("auth_staging_vars_invalid");
    vars[name] = text;
    if (text.startsWith("[") || text.startsWith("{")) {
      try { rejectInlineSecrets(JSON.parse(text)); }
      catch { throw new Error("auth_staging_vars_invalid"); }
    }
  }
  assertAuthStagingVariables(vars);
  const requiredSecrets = value.requiredSecrets;
  const descriptorSecrets = [...BASE_SECRETS, ...assertAuthStagingUpstreams(vars.TAKOSUMI_ACCOUNTS_UPSTREAM_PROVIDERS)];
  if (requiredSecrets.some((name) => typeof name !== "string" || !descriptorSecrets.includes(name)) ||
      new Set(requiredSecrets).size !== requiredSecrets.length ||
      descriptorSecrets.some((name) => !requiredSecrets.includes(name))) throw new Error("auth_staging_secrets_invalid");
  return {
    kind: "takosumi.auth-staging-target@v1", environment: "staging", worker: AUTH_STAGING_WORKER, issuer: AUTH_STAGING_ISSUER,
    accountId: value.accountId, zoneId: value.zoneId, repository: value.repository, sourceCommit: value.sourceCommit,
    ...(value.canonicalStageWorker ? { canonicalStageWorker: AUTH_STAGING_WORKER } : {}),
    canonicalStageConfigSha256: value.canonicalStageConfigSha256, canonicalStageVersionId: value.canonicalStageVersionId,
    secretsSha256: value.secretsSha256, jwksSha256: value.jwksSha256,
    vars, requiredSecrets: requiredSecrets.map((name: unknown) => { if (typeof name !== "string") throw new Error("auth_staging_secrets_invalid"); return name; }),
  };
}

/** The issuer binds the Control D1, so the ownership backfill's freeze proof
 * (scripts/app-ownership-target-cloudflare-d1.ts) reads this Worker's
 * `TAKOSUMI_APP_OWNERSHIP_MUTATIONS` back with the runtime parser. Only a
 * value that parser accepts, spelled canonically (`frozen` | `enabled`), may
 * be released; unset or empty is the runtime's `enabled` default and is left
 * out of the target instead. */
function canonicalAppOwnershipMutationsSwitch(text: string): boolean {
  if (text === "" || text !== text.trim().toLowerCase()) return false;
  try { parseAppOwnershipMutationsFrozen(text); return true; }
  catch { return false; }
}

/** Derive the issuer's existing D1 identities from the qualified staging platform. */
// After the external issuer cutover, Platform still owns the canonical two
// D1 identities. Accept only the reviewed staging relying party, never a mixed
// issuer, client, or public origin from another environment.
const stageRpIdentity = {
  TAKOSUMI_ACCOUNTS_ISSUER: AUTH_STAGING_ISSUER,
  TAKOSUMI_SHARED_AUTH_ISSUER: AUTH_STAGING_ISSUER,
  TAKOSUMI_SHARED_AUTH_ORIGIN: "https://app-staging.takosumi.com",
  TAKOSUMI_SHARED_AUTH_PROFILE: "shared-account",
  TAKOSUMI_SHARED_AUTH_CLIENT_ID: AUTH_STAGING_HOSTED_CLIENT.clientId,
} as const;

function isExternalStageRp(vars: Record<string, unknown>): boolean {
  return Object.entries(stageRpIdentity).every(([name, value]) => vars[name] === value);
}

export function authStagingResourceBindings(canonicalConfig: string, target: AuthStagingTarget): readonly NativeBinding[] {
  if (digest(canonicalConfig) !== target.canonicalStageConfigSha256) throw new Error("auth_staging_canonical_config_digest_mismatch");
  let config: unknown;
  try { config = Bun.TOML.parse(canonicalConfig); }
  catch { throw new Error("auth_staging_canonical_config_invalid"); }
  const canonicalWorker = target.canonicalStageWorker ?? "takosumi-staging";
  const canonicalIssuer = target.canonicalStageWorker ? AUTH_STAGING_ISSUER : "https://app-staging.takosumi.com";
  if (!record(config) || config.name !== canonicalWorker || !record(config.vars) ||
      config.vars.TAKOSUMI_ENVIRONMENT !== "staging" ||
      (config.vars.TAKOSUMI_ACCOUNTS_ISSUER !== canonicalIssuer &&
        (target.canonicalStageWorker !== undefined || !isExternalStageRp(config.vars))) ||
      config.vars.TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE !== "predeployed" ||
      config.vars.TAKOSUMI_CONTROL_D1_SCHEMA_MODE !== "predeployed") throw new Error("auth_staging_canonical_config_invalid");
  if (target.canonicalStageWorker && ["r2_buckets", "durable_objects", "kv_namespaces", "queues", "containers", "services", "assets"].some((name) => config[name] !== undefined)) throw new Error("auth_staging_canonical_config_invalid");
  const bindings: NativeBinding[] = [];
  for (const name of ["TAKOSUMI_ACCOUNTS_DB", "TAKOSUMI_CONTROL_DB"]) {
    const resource = exactNamed(config.d1_databases, "binding", name);
    if (typeof resource.database_id !== "string" || !UUID.test(resource.database_id)) throw new Error("auth_staging_database_invalid");
    bindings.push({ name, type: "d1", id: resource.database_id });
  }
  if (bindings[0]?.id === bindings[1]?.id) throw new Error("auth_staging_database_alias_invalid");
  return bindings;
}

export function createAuthStagingPlan(target: AuthStagingTarget, canonicalConfig: string, artifact: Uint8Array): AuthStagingPlan {
  const bindings = authStagingResourceBindings(canonicalConfig, target);
  const configDigest = stageConfigDigest(bindings, target.vars, target.requiredSecrets, target.jwksSha256);
  const authorityDigest = stageAuthorityDigest(configDigest, target.secretsSha256);
  const body = { kind: "takosumi.auth-staging-plan@v1" as const, sourceCommit: target.sourceCommit, targetDigest: digest(JSON.stringify(target)), configDigest, artifactDigest: digest(artifact), authorityDigest, bindings, requiredSecrets: target.requiredSecrets };
  return { ...body, confirmation: digest(JSON.stringify(body)) };
}

export type AuthStagingProvider = Readonly<{
  request(method: "GET" | "POST" | "PUT" | "PATCH", path: string, body?: BodyInit): Promise<unknown>;
}>;
export type AuthStagingReleaseRuntime = Readonly<{
  provider: AuthStagingProvider;
  verifySchema(target: AuthStagingTarget, bindings: readonly NativeBinding[]): Promise<void>;
  publicReadback(version: string, plan: AuthStagingPlan): Promise<void>;
  bootstrap(target: AuthStagingTarget): Promise<void>;
}>;

/** Read-only topology/metadata and actual schema checks after versions exist.
 * Owning release source/build/upload custody remains a separate, unavailable
 * prerequisite. This does not activate a binding or supply owner readiness. */
export async function inspectAuthStagingOwnerReleaseTopology(input: {
  readonly target: AuthStagingTarget;
  readonly plan: AuthStagingPlan;
  readonly expectation: unknown;
}, runtime: AuthStagingReleaseRuntime) {
  const target = parseAuthStagingTarget(input.target), expected = parseAuthStagingOwnerGraphExpectation(input.expectation);
  assertPlanClosure(input.plan, target);
  const targetBindingDigest = authStagingOwnerTargetBindingDigest(expected);
  if (expected.issuer.worker !== target.worker || expected.issuer.sourceCommit !== target.sourceCommit ||
    expected.issuer.sourceCommitBinding !== "TAKOSUMI_AUTH_SOURCE_COMMIT" ||
    target.vars.TAKOSUMI_ACCOUNTS_OWNER_CLIENT_ID !== expected.ownerClientId ||
    target.vars.TAKOSUMI_ACCOUNTS_OWNER_TARGET_BINDING_DIGEST !== targetBindingDigest ||
    !input.plan.bindings.some((binding) => binding.type === "d1" && binding.name === "TAKOSUMI_ACCOUNTS_DB" && binding.id === expected.issuer.accountsDatabaseId) ||
    !input.plan.bindings.some((binding) => binding.type === "d1" && binding.name === "TAKOSUMI_CONTROL_DB" && binding.id === expected.issuer.controlDatabaseId)) {
    throw new Error("auth_staging_owner_release_target_mismatch");
  }
  assertAuthStagingVersion(await runtime.provider.request("GET", `/workers/scripts/${target.worker}/versions/${expected.issuer.versionId}`), input.plan, target);
  await assertTopology(runtime.provider, target, true);
  const qualification = await createAuthStagingOwnerGraphReader(runtime.provider).qualify(expected);
  await runtime.verifySchema(target, input.plan.bindings);
  return qualification;
}

/** The exact handler surface the provider reports for `entry-worker.ts`: the
 * default export's members and each named WorkerEntrypoint's methods. Any
 * additional or missing entrypoint or method is a different artifact. */
export const AUTH_STAGING_DEFAULT_HANDLERS = ["fetch", "scheduled"] as const;
export const AUTH_STAGING_NAMED_HANDLERS: Readonly<Record<string, readonly string[]>> = {
  AccountsFinancialProof: ["fetch", "loadFinancialIdentityProof", "prove", "verifyCurrentFinancialIdentityProof"],
  [OWNER_OPERATION_ENTRYPOINT]: ["readOwnerOperation"],
  CapsuleOwnerSubject: ["ownerSubject"],
  AccountsFederatedAssertion: ["isHostedGrantCurrent", "issueForHostedSession", "revokeHostedGrantForSession"],
  AccountsFederatedGrantStatus: ["isHostedGrantCurrent", "isStagingAccountAllowed"],
};

function sameNames(value: unknown, expected: readonly string[]): boolean {
  return Array.isArray(value) && value.every((name) => typeof name === "string") &&
    JSON.stringify([...value].sort()) === JSON.stringify([...expected].sort());
}

export function exactHandlerSurface(script: Record<string, unknown>): boolean {
  const named = script.named_handlers;
  if (!sameNames(script.handlers, AUTH_STAGING_DEFAULT_HANDLERS) || !Array.isArray(named) ||
      named.length !== Object.keys(AUTH_STAGING_NAMED_HANDLERS).length) return false;
  return Object.entries(AUTH_STAGING_NAMED_HANDLERS).every(([name, handlers]) => {
    const matches = named.filter((entry) => record(entry) && entry.name === name);
    return matches.length === 1 && sameNames(matches[0]!.handlers, handlers);
  });
}

/** Metadata-only readback. Never accept extra authority or a second physical store. */
export function assertAuthStagingVersion(value: unknown, plan: AuthStagingPlan, target: AuthStagingTarget): void {
  if (!record(value) || !record(value.resources) || !Array.isArray(value.resources.bindings) || !record(value.resources.script) ||
      !record(value.resources.script_runtime) || value.resources.script_runtime.compatibility_date !== AUTH_STAGING_COMPATIBILITY_DATE ||
      JSON.stringify(value.resources.script_runtime.compatibility_flags) !== JSON.stringify(["nodejs_compat"])) throw new Error("auth_staging_version_invalid");
  if (!exactHandlerSurface(value.resources.script)) throw new Error("auth_staging_entrypoint_invalid");
  if (target.vars.TAKOSUMI_ACCOUNTS_OWNER_TARGET_BINDING_DIGEST !== undefined &&
      (!record(value.resources.script_runtime.exports) ||
       !record(value.resources.script_runtime.exports[OWNER_OPERATION_ENTRYPOINT]) ||
       value.resources.script_runtime.exports[OWNER_OPERATION_ENTRYPOINT].type !== "worker")) throw new Error("auth_staging_owner_entrypoint_invalid");
  const actual = value.resources.bindings;
  const expected = [...plan.bindings, ...Object.entries(target.vars).map(([name, text]) => ({ name, type: "plain_text", text })),
    { name: "TAKOSUMI_AUTH_ARTIFACT_DIGEST", type: "plain_text", text: plan.artifactDigest },
    { name: "TAKOSUMI_AUTH_AUTHORITY_DIGEST", type: "plain_text", text: plan.authorityDigest },
    { name: "TAKOSUMI_AUTH_SOURCE_COMMIT", type: "plain_text", text: target.sourceCommit },
    { name: IDENTITY_CONTINUITY_BINDING, type: "plain_text" },
    { name: "TAKOSUMI_VERSION_METADATA", type: "version_metadata" },
    ...target.requiredSecrets.map((name) => ({ name, type: "secret_text" }))];
  if (actual.length !== expected.length) throw new Error("auth_staging_binding_set_invalid");
  const continuity = exactNamed(actual, "name", IDENTITY_CONTINUITY_BINDING).text;
  if (typeof continuity !== "string" || !SHA.test(continuity)) throw new Error("auth_staging_binding_identity_mismatch");
  for (const binding of expected) {
    const current = exactNamed(actual, "name", binding.name);
    if (current.type !== binding.type || Object.entries(binding).some(([name, field]) => current[name] !== field)) throw new Error("auth_staging_binding_identity_mismatch");
  }
}

export async function executeAuthStagingRelease(input: {
  action: "bootstrap" | "authority" | "code" | "topology";
  target: AuthStagingTarget;
  plan: AuthStagingPlan;
  artifact: Uint8Array;
  secrets: Readonly<Record<string, string>>;
  confirmation: string;
  reviewer?: string;
  /** Reviewed replacement of the served signing key and/or session salt. */
  identityRotation?: AuthStagingIdentityRotationInput;
  /** Kids of previous public keys to drop from a served JWKS after the overlap. */
  retirePreviousKeys?: readonly string[];
}, runtime: AuthStagingReleaseRuntime): Promise<Readonly<Record<string, unknown>>> {
  const { target, plan, action, identityRotation, retirePreviousKeys } = input;
  // Revalidate the closed target and bytes before any provider request.
  parseAuthStagingTarget(target);
  assertPlanClosure(plan, target);
  if (digest(input.artifact) !== plan.artifactDigest || input.confirmation !== plan.confirmation ||
      plan.targetDigest !== digest(JSON.stringify(target))) throw new Error("auth_staging_confirmation_mismatch");
  if (action !== "code" && (!input.reviewer || !/^[^\r\n]{3,128}$/u.test(input.reviewer))) throw new Error("auth_staging_independent_review_required");
  if ((identityRotation || retirePreviousKeys) && (action !== "authority" || (identityRotation && retirePreviousKeys))) throw new Error("auth_staging_identity_rotation_action_invalid");
  if (action === "code" || action === "authority") {
    validateSecrets(input.secrets, target);
    await validateSigningSecrets(input.secrets, target);
    try { upstreamOAuthOptionsFromEnvironment({ ...target.vars, ...input.secrets }); }
    catch { throw new Error("auth_staging_upstream_configuration_invalid"); }
  }
  let rotation: AuthStagingIdentityRotation | undefined;
  if (identityRotation) {
    if (!SHA.test(identityRotation.previousSecretsSha256)) throw new Error("auth_staging_identity_rotation_secrets_required");
    rotation = await createAuthStagingIdentityRotation(target, input.secrets, identityRotation.previousSecrets, identityRotation.rotate);
    const invalidates = rotation.sessions === "all-invalidated";
    if (invalidates && !identityRotation.acknowledgeSessionInvalidation) throw new Error("auth_staging_session_invalidation_unacknowledged");
    if (!invalidates && identityRotation.acknowledgeSessionInvalidation) throw new Error("auth_staging_session_invalidation_not_rotated");
    if (identityRotation.confirmation !== rotation.confirmation) throw new Error("auth_staging_identity_rotation_confirmation_mismatch");
  }
  if (retirePreviousKeys) assertRetirementRequest(retirePreviousKeys, target);
  const script = `/workers/scripts/${AUTH_STAGING_WORKER}`;
  const settings = await runtime.provider.request("GET", `${script}/script-settings`);
  let touched = false;
  const releaseTag = `auth-stage-${randomUUID()}`;
  let uploadedVersion: string | undefined;
  let predecessor: string | undefined;
  try {
    if (action === "bootstrap") {
      if (settings !== null) throw new Error("auth_staging_bootstrap_existing_worker");
      touched = true;
      await runtime.bootstrap(target);
      await assertTopology(runtime.provider, target, false);
      return { status: "inert-slot-created", worker: AUTH_STAGING_WORKER, issuerActive: false };
    }
    if (settings === null) throw new Error("auth_staging_bootstrap_required");
    const canonicalNamespaces = await assertCanonicalBindings(runtime.provider, target, plan);
    await runtime.verifySchema(target, plan.bindings);
    const deployments = await runtime.provider.request("GET", `${script}/deployments`);
    predecessor = servingVersion(deployments);
    if (action === "topology") {
      const version = await runtime.provider.request("GET", `${script}/versions/${predecessor}`);
      assertAuthStagingVersion(version, plan, target);
      assertCanonicalNamespaces(version, canonicalNamespaces);
      const retryPrepared = await assertTopology(runtime.provider, target, false, true);
      touched = true;
      if (!retryPrepared) {
        await runtime.provider.request("PUT", `${script}/schedules`, JSON.stringify([{cron:AUTH_STAGING_RETRY_CRON}]));
        if (!await assertTopology(runtime.provider, target, false, true)) throw new Error("auth_staging_schedule_readback_mismatch");
      }
      await runtime.provider.request("PUT", "/workers/domains", JSON.stringify({ hostname: AUTH_STAGING_HOST, service: AUTH_STAGING_WORKER, zone_id: target.zoneId, enabled: true, previews_enabled: false }));
      await assertTopology(runtime.provider, target, true);
      await runtime.publicReadback(predecessor, plan);
      return { status: "ready", sourceCommit: target.sourceCommit, version: predecessor, artifactDigest: plan.artifactDigest, authorityDigest: plan.authorityDigest };
    }
    // A reviewed authority change may also replace the authority of an issuer
    // that is already served; its domain and retry schedule stay attached and
    // the new Version is read back publicly before the change is reported.
    const active = action === "code" || (action === "authority" && await topologyActive(runtime.provider));
    // A route-less slot serves no identity; it takes new secrets without rotation.
    if ((rotation || retirePreviousKeys) && !active) throw new Error("auth_staging_identity_rotation_requires_served_issuer");
    await assertTopology(runtime.provider, target, active);
    validateSecrets(input.secrets, target);
    let retiredKids: readonly string[] | undefined;
    if (action === "authority" && active) {
      const served = await runtime.provider.request("GET", `${script}/versions/${predecessor}`);
      if (rotation && identityRotation) assertIdentityRotation(served, plan, target, rotation, identityRotation);
      else if (retirePreviousKeys) retiredKids = assertPreviousKeyRetirement(served, deployments, plan, target, input.secrets, retirePreviousKeys);
      else {
        assertIdentityContinuity(served, input.secrets, target);
        assertJwksContinuity(served, target);
      }
    }
    if (action === "code") {
      const before = await runtime.provider.request("GET", `${script}/versions/${predecessor}`);
      // Source/artifact may differ; all authority, stores, registrations and private
      // secret custody must be the same as the reviewed predecessor.
      assertCodeAuthority(before, plan, target);
    }
    const metadata = uploadMetadata(target, plan, input.secrets, releaseTag);
    const form = new FormData();
    form.set("metadata", JSON.stringify(metadata));
    form.set("auth.mjs", new Blob([new Uint8Array(input.artifact)], { type: "application/javascript+module" }), "auth.mjs");
    touched = true;
    const upload = await runtime.provider.request("POST", `${script}/versions`, form);
    if (!record(upload) || typeof upload.id !== "string" || !UUID.test(upload.id)) throw new Error("auth_staging_upload_identity_invalid");
    uploadedVersion = upload.id;
    const version = await runtime.provider.request("GET", `${script}/versions/${uploadedVersion}`);
    assertAuthStagingVersion(version, plan, target);
    // The Version records this bundle's identity; later releases are compared with it.
    if (plainText(predecessorBindings(version), IDENTITY_CONTINUITY_BINDING) !== identityContinuityDigest(input.secrets)) throw new Error("auth_staging_binding_identity_mismatch");
    assertCanonicalNamespaces(version, canonicalNamespaces);
    const placementTarget = uploadedPlacementTarget(version);
    // Lost upload/activation acknowledgements are never retried. Current serving
    // predecessor is rechecked before the one explicit activation.
    if (servingVersion(await runtime.provider.request("GET", `${script}/deployments`)) !== predecessor) throw new Error("auth_staging_concurrent_deployment");
    await runtime.provider.request("POST", `${script}/deployments`, JSON.stringify({ strategy: "percentage", versions: [{ version_id: uploadedVersion, percentage: 100 }] }));
    if (servingVersion(await runtime.provider.request("GET", `${script}/deployments`)) !== uploadedVersion) throw new Error("auth_staging_activation_readback_mismatch");
    assertAuthStagingPlacement(await runtime.provider.request("GET", `${script}/settings`), placementTarget);
    await assertTopology(runtime.provider, target, active);
    if (active) await runtime.publicReadback(uploadedVersion, plan);
    const result = { status: action === "code" ? "ready" : active ? "authority-ready-served" : "authority-ready-route-disabled", sourceCommit: target.sourceCommit, artifactDigest: plan.artifactDigest, authorityDigest: plan.authorityDigest, releaseTag, predecessor, version: uploadedVersion, reversal: "explicit owner code restore to recorded predecessor while schema compatible; no database rollback" };
    if (rotation) {
      return { ...result, status: "identity-rotated-served", reversal: "restoring the predecessor re-serves the replaced identity; after an exposure repair forward with another reviewed rotation",
        identityRotation: { rotate: rotation.rotate, fromContinuityDigest: rotation.fromContinuityDigest, toContinuityDigest: rotation.toContinuityDigest, sessions: rotation.sessions,
          signingKey: rotation.signingKey && { ...rotation.signingKey, retireNotBefore: new Date(Date.now() + AUTH_STAGING_SIGNING_KEY_MIN_OVERLAP_MS).toISOString() } } };
    }
    if (retiredKids) return { ...result, status: "previous-key-retired-served", retiredKids };
    return result;
  } catch (error) {
    if (!touched) throw error;
    const reason = error instanceof Error && /^auth_staging_[a-z0-9_]+$/u.test(error.message) ? error.message : "dependency_failed";
    throw new AuthStagingIncompleteError({ action, predecessor, uploadedVersion, releaseTag, reason });
  }
}

export class AuthStagingIncompleteError extends Error {
  constructor(readonly recovery: { action: string; predecessor?: string; uploadedVersion?: string; releaseTag?: string; reason?: string }) {
    super("auth_staging_mutation_incomplete_read_provider_history_no_retry");
  }
}

function uploadMetadata(target: AuthStagingTarget, plan: AuthStagingPlan, secrets: Readonly<Record<string, string>>, releaseTag: string) {
  return {
    main_module: "auth.mjs", compatibility_date: AUTH_STAGING_COMPATIBILITY_DATE, compatibility_flags: ["nodejs_compat"],
    annotations: { "workers/commit_sha": target.sourceCommit, "workers/tag": releaseTag },
    bindings: [...plan.bindings, ...Object.entries(target.vars).map(([name, text]) => ({ name, type: "plain_text", text })),
      { name: "TAKOSUMI_AUTH_ARTIFACT_DIGEST", type: "plain_text", text: plan.artifactDigest },
      { name: "TAKOSUMI_AUTH_AUTHORITY_DIGEST", type: "plain_text", text: plan.authorityDigest },
      { name: "TAKOSUMI_AUTH_SOURCE_COMMIT", type: "plain_text", text: target.sourceCommit },
      { name: IDENTITY_CONTINUITY_BINDING, type: "plain_text", text: identityContinuityDigest(secrets) },
      { name: "TAKOSUMI_VERSION_METADATA", type: "version_metadata" },
      ...Object.entries(secrets).map(([name, text]) => ({ name, type: "secret_text", text }))],
    observability: { enabled: true, head_sampling_rate: 1 },
    placement: AUTH_STAGING_PLACEMENT,
  };
}

const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).sort().join() === [...keys].sort().join();

/** An uploaded Version must name exactly the configured region before activation.
 * Cloudflare has returned both a numeric target ID and a region-only target;
 * serving settings must independently agree with the observed representation.
 */
export function uploadedPlacementTarget(version: unknown): number | string {
  const script = record(version) && record(version.resources) && record(version.resources.script) ? version.resources.script : undefined;
  const placement = script?.placement;
  const entry = record(placement) && Array.isArray(placement.target) && placement.target.length === 1 ? placement.target[0] : undefined;
  if (record(placement) && exactKeys(placement, ["mode", "target"]) && placement.mode === AUTH_STAGING_PLACEMENT.mode &&
      record(entry) && entry.type === "region" && entry.region === AUTH_STAGING_PLACEMENT.region) {
    if (exactKeys(entry, ["region", "type"])) return entry.region;
    if (exactKeys(entry, ["id", "region", "type"]) && typeof entry.id === "number" && Number.isSafeInteger(entry.id) && entry.id > 0) return entry.id;
  }
  throw new Error("auth_staging_placement_invalid");
}

/** After activation the serving script settings must name exactly that target. */
export function assertAuthStagingPlacement(value: unknown, target: number | string): void {
  const placement = record(value) ? value.placement : undefined;
  if (record(placement) && placement.mode === AUTH_STAGING_PLACEMENT.mode) {
    if (typeof target === "string" && target === AUTH_STAGING_PLACEMENT.region &&
        exactKeys(placement, ["mode", "region"]) && placement.region === target) return;
    if (typeof target === "number" && exactKeys(placement, ["mode", "target"]) &&
        Array.isArray(placement.target) && placement.target.length === 1 && placement.target[0] === target) return;
  }
  throw new Error("auth_staging_placement_invalid");
}

function assertPlanClosure(plan: AuthStagingPlan, target: AuthStagingTarget): void {
  const configDigest = stageConfigDigest(plan.bindings, target.vars, target.requiredSecrets, target.jwksSha256);
  const authorityDigest = stageAuthorityDigest(configDigest, target.secretsSha256);
  const body = { kind: "takosumi.auth-staging-plan@v1", sourceCommit: target.sourceCommit, targetDigest: digest(JSON.stringify(target)), configDigest, artifactDigest: plan.artifactDigest, authorityDigest, bindings: plan.bindings, requiredSecrets: target.requiredSecrets };
  if (plan.kind !== body.kind || plan.sourceCommit !== target.sourceCommit ||
      plan.configDigest !== configDigest || plan.authorityDigest !== authorityDigest ||
      plan.targetDigest !== body.targetDigest || !SHA.test(plan.artifactDigest) ||
      JSON.stringify(plan.requiredSecrets) !== JSON.stringify(target.requiredSecrets) ||
      plan.confirmation !== digest(JSON.stringify(body))) throw new Error("auth_staging_plan_closure_invalid");
}

function assertCodeAuthority(value: unknown, plan: AuthStagingPlan, target: AuthStagingTarget): void {
  if (!record(value) || !record(value.resources) || !Array.isArray(value.resources.bindings)) throw new Error("auth_staging_code_authority_invalid");
  const bindings = value.resources.bindings;
  const authority = exactNamed(bindings, "name", "TAKOSUMI_AUTH_AUTHORITY_DIGEST");
  if (authority.type !== "plain_text" || authority.text !== plan.authorityDigest) throw new Error("auth_staging_code_authority_drift");
  const artifact = exactNamed(bindings, "name", "TAKOSUMI_AUTH_ARTIFACT_DIGEST");
  const source = exactNamed(bindings, "name", "TAKOSUMI_AUTH_SOURCE_COMMIT");
  if (typeof artifact.text !== "string" || !SHA.test(artifact.text) || typeof source.text !== "string" || !/^[a-f0-9]{40}$/u.test(source.text)) throw new Error("auth_staging_code_predecessor_invalid");
  assertAuthStagingVersion(value, { ...plan, artifactDigest: artifact.text }, { ...target, sourceCommit: source.text });
}

async function assertCanonicalBindings(provider: AuthStagingProvider, target: AuthStagingTarget, plan: Pick<AuthStagingPlan, "bindings">, externalRp = false): Promise<Readonly<Record<string, string>>> {
  const canonicalWorker = target.canonicalStageWorker ?? "takosumi-staging";
  const value = await provider.request("GET", `/workers/scripts/${canonicalWorker}/versions/${target.canonicalStageVersionId}`);
  if (servingVersion(await provider.request("GET", `/workers/scripts/${canonicalWorker}/deployments`)) !== target.canonicalStageVersionId) throw new Error("auth_staging_canonical_version_not_current");
  // The Workers versions API returns `resources.bindings` as the binding array itself.
  if (!record(value) || !record(value.resources) || !Array.isArray(value.resources.bindings)) throw new Error("auth_staging_canonical_version_invalid");
  if (externalRp) {
    for (const [name, expected] of Object.entries(stageRpIdentity)) {
      const actual = exactNamed(value.resources.bindings, "name", name);
      if (actual.type !== "plain_text" || actual.text !== expected) throw new Error("auth_staging_canonical_rp_mismatch");
    }
  }
  const namespaces: Record<string, string> = {};
  for (const binding of plan.bindings) {
    const actual = exactNamed(value.resources.bindings, "name", binding.name);
    if (actual.type !== binding.type || (binding.type === "d1" && actual.id !== binding.id) ||
        (binding.type === "r2_bucket" && actual.bucket_name !== binding.bucket_name) ||
        (binding.type === "durable_object_namespace" && (actual.class_name !== binding.class_name || typeof actual.namespace_id !== "string" || actual.namespace_id.length === 0))) throw new Error("auth_staging_canonical_binding_mismatch");
    if (binding.type === "durable_object_namespace") namespaces[binding.name] = String(actual.namespace_id);
  }
  return namespaces;
}

function assertCanonicalNamespaces(value: unknown, namespaces: Readonly<Record<string, string>>): void {
  if (!record(value) || !record(value.resources) || !Array.isArray(value.resources.bindings)) throw new Error("auth_staging_namespace_readback_invalid");
  for (const [name, namespaceId] of Object.entries(namespaces)) {
    if (exactNamed(value.resources.bindings, "name", name).namespace_id !== namespaceId) throw new Error("auth_staging_namespace_readback_mismatch");
  }
}

async function assertTopology(provider: AuthStagingProvider, target: AuthStagingTarget, active: boolean, allowPreparedRetry = false): Promise<boolean> {
  const script = `/workers/scripts/${AUTH_STAGING_WORKER}`;
  const subdomain = await provider.request("GET", `${script}/subdomain`);
  const scheduleResponse = await provider.request("GET", `${script}/schedules`);
  const schedules = record(scheduleResponse) ? scheduleResponse.schedules : undefined;
  const retryPrepared = Array.isArray(schedules) && schedules.length === 1 && record(schedules[0]) && schedules[0].cron === AUTH_STAGING_RETRY_CRON;
  const domains = await provider.request("GET", `/workers/domains?service=${AUTH_STAGING_WORKER}&environment=production`);
  const routes = await provider.request("GET", `/zones/${target.zoneId}/workers/routes`);
  if (!record(subdomain) || subdomain.enabled !== false || subdomain.previews_enabled !== false ||
      !Array.isArray(schedules) || (active ? !retryPrepared : schedules.length !== 0 && !(allowPreparedRetry && retryPrepared)) || !Array.isArray(domains) || !Array.isArray(routes) ||
      routes.some((route) => record(route) && route.script === AUTH_STAGING_WORKER)) throw new Error("auth_staging_topology_invalid");
  if (!active && domains.length !== 0) throw new Error("auth_staging_topology_already_active");
  if (active && (domains.length !== 1 || !record(domains[0]) || domains[0].hostname !== AUTH_STAGING_HOST || domains[0].service !== AUTH_STAGING_WORKER || domains[0].zone_id !== target.zoneId || domains[0].enabled !== true || domains[0].previews_enabled !== false)) throw new Error("auth_staging_domain_readback_mismatch");
  // Refuse reassignment, including an existing domain owned by another Worker.
  if (!active) {
    const owners = await provider.request("GET", `/workers/domains?hostname=${AUTH_STAGING_HOST}`);
    if (!Array.isArray(owners) || owners.length !== 0) throw new Error("auth_staging_domain_already_owned");
  }
  return retryPrepared;
}

/** A served issuer keeps its signing key, subjects and session salt. A
 * predecessor that predates the continuity digest can only be replaced with an
 * unchanged signing key id; its other identity secrets are an explicit review
 * obligation of that one change. */
function assertIdentityContinuity(predecessor: unknown, secrets: Readonly<Record<string, string>>, target: AuthStagingTarget): void {
  if (!record(predecessor) || !record(predecessor.resources) || !Array.isArray(predecessor.resources.bindings)) throw new Error("auth_staging_identity_continuity_unverifiable");
  const bindings = predecessor.resources.bindings;
  const recorded = bindings.find((binding) => record(binding) && binding.name === IDENTITY_CONTINUITY_BINDING);
  if (recorded !== undefined) {
    if (!record(recorded) || recorded.type !== "plain_text" || recorded.text !== identityContinuityDigest(secrets)) throw new Error("auth_staging_identity_continuity_changed");
    return;
  }
  const keyId = bindings.find((binding) => record(binding) && binding.name === "TAKOSUMI_ACCOUNTS_ES256_KEY_ID");
  if (!record(keyId) || keyId.type !== "plain_text" || keyId.text !== target.vars.TAKOSUMI_ACCOUNTS_ES256_KEY_ID) throw new Error("auth_staging_identity_continuity_changed");
}

/** A served issuer's public key set changes only through a reviewed rotation
 * or retirement, never as a side effect of another authority change. */
function assertJwksContinuity(predecessor: unknown, target: AuthStagingTarget): void {
  const bindings = predecessorBindings(predecessor);
  if (plainText(bindings, KEY_ID_VAR) !== target.vars[KEY_ID_VAR] ||
      plainText(bindings, PREVIOUS_JWKS_VAR) !== target.vars[PREVIOUS_JWKS_VAR]) throw new Error("auth_staging_jwks_continuity_changed");
}

/** Provider half of a reviewed rotation: the served Version must record the
 * reviewed `from` digest, serve the key the new JWKS keeps as previous, and
 * differ from this release only by the rotated identity fields. */
function assertIdentityRotation(predecessor: unknown, plan: AuthStagingPlan, target: AuthStagingTarget, rotation: AuthStagingIdentityRotation, input: AuthStagingIdentityRotationInput): void {
  const bindings = predecessorBindings(predecessor);
  const recorded = plainText(bindings, IDENTITY_CONTINUITY_BINDING);
  // A predecessor from before the digest first takes an ordinary authority release.
  if (recorded === undefined) throw new Error("auth_staging_identity_rotation_predecessor_unrecorded");
  if (recorded !== rotation.fromContinuityDigest) throw new Error("auth_staging_identity_rotation_predecessor_mismatch");
  const servedKeyId = plainText(bindings, KEY_ID_VAR), servedPrevious = plainText(bindings, PREVIOUS_JWKS_VAR);
  if (servedKeyId === undefined) throw new Error("auth_staging_identity_rotation_predecessor_mismatch");
  if (rotation.signingKey) {
    if (servedKeyId !== rotation.signingKey.fromKid) throw new Error("auth_staging_identity_rotation_predecessor_mismatch");
    // Every key the new JWKS keeps as previous is already served; none is introduced.
    const served = servedPublicJwks(input.previousSecrets, servedKeyId, servedPrevious);
    if (previousPublicKeys(target.vars[PREVIOUS_JWKS_VAR]).some((key) => !served.some((current) => sameJwk(current, key)))) throw new Error("auth_staging_identity_rotation_overlap_missing");
  } else if (servedKeyId !== target.vars[KEY_ID_VAR] || servedPrevious !== target.vars[PREVIOUS_JWKS_VAR]) throw new Error("auth_staging_jwks_continuity_changed");
  assertServedIdentityOnlyChange(predecessor, plan, target, { keyId: servedKeyId, previous: servedPrevious, signingSecrets: input.previousSecrets, secretsSha256: input.previousSecretsSha256 });
}

function assertRetirementRequest(kids: readonly string[], target: AuthStagingTarget): void {
  const published = [target.vars[KEY_ID_VAR], ...previousPublicKeys(target.vars[PREVIOUS_JWKS_VAR]).map((key) => key.kid)];
  if (kids.length === 0 || new Set(kids).size !== kids.length ||
      kids.some((kid) => !/^[A-Za-z0-9._-]{3,128}$/u.test(kid) || published.includes(kid))) throw new Error("auth_staging_previous_key_retirement_invalid");
}

/** Drops previous public keys from a served JWKS once the overlap has passed.
 * The signing key, every secret and every other field stay as served. */
function assertPreviousKeyRetirement(predecessor: unknown, deployments: unknown, plan: AuthStagingPlan, target: AuthStagingTarget, secrets: Readonly<Record<string, string>>, retire: readonly string[]): readonly string[] {
  assertIdentityContinuity(predecessor, secrets, target);
  const bindings = predecessorBindings(predecessor);
  const servedKeyId = plainText(bindings, KEY_ID_VAR), servedPrevious = plainText(bindings, PREVIOUS_JWKS_VAR);
  if (servedKeyId === undefined || servedKeyId !== target.vars[KEY_ID_VAR]) throw new Error("auth_staging_jwks_continuity_changed");
  const served = previousPublicKeys(servedPrevious);
  if (served.length === 0) throw new Error("auth_staging_previous_key_absent");
  const kept = previousPublicKeys(target.vars[PREVIOUS_JWKS_VAR]);
  if (kept.some((key) => !served.some((current) => sameJwk(current, key)))) throw new Error("auth_staging_previous_key_retirement_invalid");
  const retired = served.map((key) => String(key.kid)).filter((kid) => !kept.some((key) => key.kid === kid)).sort();
  if (retired.length === 0 || JSON.stringify(retired) !== JSON.stringify([...retire].sort())) throw new Error("auth_staging_previous_key_retirement_mismatch");
  // The newest deployment is no earlier than the one that published the key.
  if (Date.now() - servingSince(deployments) < AUTH_STAGING_SIGNING_KEY_MIN_OVERLAP_MS) throw new Error("auth_staging_previous_key_overlap_active");
  assertServedIdentityOnlyChange(predecessor, plan, target, { keyId: servedKeyId, previous: servedPrevious, signingSecrets: secrets, secretsSha256: target.secretsSha256 });
  return retired;
}

/**
 * Identity-only proof against the served Version: the same source commit and
 * artifact, and its recorded authority digest recomputes from this target and
 * plan with only the served key id, previous public keys, JWKS digest and
 * secret bundle digest substituted. Every other variable, registration,
 * resource, required secret name, placement and schedule is therefore exactly
 * as served, and the served bundle is exactly the one supplied.
 */
function assertServedIdentityOnlyChange(predecessor: unknown, plan: AuthStagingPlan, target: AuthStagingTarget,
  served: { keyId: string; previous: string | undefined; signingSecrets: Readonly<Record<string, string>>; secretsSha256: string }): void {
  const bindings = predecessorBindings(predecessor);
  if (plainText(bindings, "TAKOSUMI_AUTH_SOURCE_COMMIT") !== target.sourceCommit ||
      plainText(bindings, "TAKOSUMI_AUTH_ARTIFACT_DIGEST") !== plan.artifactDigest) throw new Error("auth_staging_identity_only_code_changed");
  const authority = plainText(bindings, "TAKOSUMI_AUTH_AUTHORITY_DIGEST");
  const jwksSha256 = publicJwksDigest(servedPublicJwks(served.signingSecrets, served.keyId, served.previous));
  const vars = servedVarCandidates(target.vars, served.keyId, served.previous).find((candidate) =>
    stageAuthorityDigest(stageConfigDigest(plan.bindings, candidate, target.requiredSecrets, jwksSha256), served.secretsSha256) === authority);
  if (!vars || authority === undefined) throw new Error("auth_staging_identity_only_authority_changed");
  try { assertAuthStagingVersion(predecessor, { ...plan, authorityDigest: authority }, { ...target, vars }); }
  catch { throw new Error("auth_staging_identity_only_predecessor_mismatch"); }
}

/** The served variables in each order the reviewed target can encode them:
 * the target's own order, with the served previous public keys at every
 * position when the target dropped or moved them. */
function servedVarCandidates(vars: Readonly<Record<string, string>>, keyId: string, previous: string | undefined): Record<string, string>[] {
  const base = Object.entries(vars).filter(([name]) => name !== PREVIOUS_JWKS_VAR)
    .map(([name, text]): [string, string] => [name, name === KEY_ID_VAR ? keyId : text]);
  if (previous === undefined) return [Object.fromEntries(base)];
  return Array.from({ length: base.length + 1 }, (_, index) => Object.fromEntries([...base.slice(0, index), [PREVIOUS_JWKS_VAR, previous], ...base.slice(index)]));
}

function servedPublicJwks(secrets: Readonly<Record<string, string>>, keyId: string, previous: string | undefined): Record<string, unknown>[] {
  const current = signingKeyPoint(secrets);
  return [{ kty: "EC", crv: "P-256", x: current.x, y: current.y, kid: keyId, use: "sig", alg: "ES256" }, ...previousPublicKeys(previous)];
}

/** The same JWK Set or JWK array shape the issuer reads, public keys only. */
function previousPublicKeys(text: string | undefined): Record<string, unknown>[] {
  try {
    const parsed: unknown = text ? JSON.parse(text) : [];
    const keys: unknown = Array.isArray(parsed) ? parsed : record(parsed) ? parsed.keys : undefined;
    if (!Array.isArray(keys) || keys.some((key) => !record(key) || Object.hasOwn(key, "d") || key.kty !== "EC" || key.crv !== "P-256" ||
        typeof key.kid !== "string" || typeof key.x !== "string" || typeof key.y !== "string")) throw new Error();
    return keys as Record<string, unknown>[];
  } catch { throw new Error("auth_staging_signing_configuration_invalid"); }
}

function signingKeyPoint(secrets: Readonly<Record<string, string>>): { x: string; y: string } {
  try {
    const value: unknown = JSON.parse(secrets[SIGNING_KEY_SECRET]!);
    if (!record(value) || value.kty !== "EC" || value.crv !== "P-256" || typeof value.x !== "string" || typeof value.y !== "string") throw new Error();
    return { x: value.x, y: value.y };
  } catch { throw new Error("auth_staging_signing_configuration_invalid"); }
}

const sameJwk = (left: Record<string, unknown>, right: Record<string, unknown>) =>
  ["kty", "crv", "x", "y", "kid"].every((field) => left[field] === right[field]);

function predecessorBindings(value: unknown): readonly unknown[] {
  if (!record(value) || !record(value.resources) || !Array.isArray(value.resources.bindings)) throw new Error("auth_staging_identity_continuity_unverifiable");
  return value.resources.bindings;
}

function plainText(bindings: readonly unknown[], name: string): string | undefined {
  const matches = bindings.filter((binding) => record(binding) && binding.name === name);
  if (matches.length === 0) return undefined;
  const binding = matches[0];
  if (matches.length !== 1 || !record(binding) || binding.type !== "plain_text" || typeof binding.text !== "string") throw new Error("auth_staging_identity_continuity_unverifiable");
  return binding.text;
}

/** `created_on` of the serving deployment, as the Workers deployments API lists it. */
function servingSince(value: unknown): number {
  const created = record(value) && Array.isArray(value.deployments) && record(value.deployments[0]) ? value.deployments[0].created_on : undefined;
  const at = typeof created === "string" ? Date.parse(created) : Number.NaN;
  if (!Number.isFinite(at) || at > Date.now() + 60_000) throw new Error("auth_staging_previous_key_overlap_unverifiable");
  return at;
}

async function topologyActive(provider: AuthStagingProvider): Promise<boolean> {
  const domains = await provider.request("GET", `/workers/domains?service=${AUTH_STAGING_WORKER}&environment=production`);
  if (!Array.isArray(domains)) throw new Error("auth_staging_topology_invalid");
  return domains.length !== 0;
}

function servingVersion(value: unknown): string {
  if (!record(value) || !Array.isArray(value.deployments) || !record(value.deployments[0]) || !Array.isArray(value.deployments[0].versions)) throw new Error("auth_staging_deployment_invalid");
  const versions = value.deployments[0].versions;
  if (versions.length !== 1 || !record(versions[0]) || versions[0].percentage !== 100 || typeof versions[0].version_id !== "string" || !UUID.test(versions[0].version_id)) throw new Error("auth_staging_deployment_not_exact");
  return versions[0].version_id;
}

function validateSecrets(secrets: Readonly<Record<string, string>>, target: AuthStagingTarget): void {
  if (JSON.stringify(Object.keys(secrets).sort()) !== JSON.stringify(target.requiredSecrets.slice().sort()) ||
      Object.values(secrets).some((text) => typeof text !== "string" || !text.trim() || text.length > 16_384)) throw new Error("auth_staging_secret_bundle_invalid");
  const clientSecret = secrets[AUTH_STAGING_HOSTED_CLIENT.clientSecretEnv]!;
  if (!/^[A-Za-z0-9_-]{43}$/u.test(clientSecret) || Buffer.from(clientSecret, "base64url").length !== 32 || Buffer.from(clientSecret, "base64url").toString("base64url") !== clientSecret) throw new Error("auth_staging_client_secret_invalid");
  for (const name of AUTH_STAGING_CONTROL_SECRETS) {
    if (Object.entries(secrets).some(([other, value]) => other !== name && value === secrets[name])) throw new Error("auth_staging_control_secrets_not_separate");
  }
}

async function validateSigningSecrets(secrets: Readonly<Record<string, string>>, target: AuthStagingTarget): Promise<void> {
  try {
    const value: unknown = JSON.parse(secrets.TAKOSUMI_ACCOUNTS_ES256_PRIVATE_JWK!);
    if (!record(value) || value.kty !== "EC" || value.crv !== "P-256" ||
        typeof value.d !== "string" || typeof value.x !== "string" || typeof value.y !== "string") throw new Error();
    const kid = target.vars.TAKOSUMI_ACCOUNTS_ES256_KEY_ID;
    if (!kid || !/^[A-Za-z0-9._-]{3,128}$/u.test(kid)) throw new Error();
    const privateKey = await crypto.subtle.importKey("jwk", value, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    const current = { kty: "EC", crv: "P-256", x: value.x, y: value.y, kid, use: "sig", alg: "ES256" };
    const publicKey = await crypto.subtle.importKey("jwk", current, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const challenge = new TextEncoder().encode("takosumi.auth-staging-signing-config@v1");
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, challenge);
    if (!await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, signature, challenge)) throw new Error();
    const prior = target.vars.TAKOSUMI_ACCOUNTS_ES256_PREVIOUS_PUBLIC_JWKS;
    const parsed: unknown = prior ? JSON.parse(prior) : [];
    const previous = Array.isArray(parsed) ? parsed : record(parsed) ? parsed.keys : undefined;
    if (!Array.isArray(previous)) throw new Error();
    const keys: unknown[] = [current, ...previous];
    const kids = new Set<string>();
    for (const key of keys) {
      if (!record(key) || Object.hasOwn(key, "d") || key.kty !== "EC" || key.crv !== "P-256" ||
          typeof key.kid !== "string" || !key.kid || kids.has(key.kid)) throw new Error();
      await crypto.subtle.importKey("jwk", key, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      kids.add(key.kid);
    }
    if (publicJwksDigest(keys) !== target.jwksSha256) throw new Error();
    for (const name of ["TAKOSUMI_ACCOUNTS_OIDC_PAIRWISE_SUBJECT_SECRET", "TAKOSUMI_ACCOUNT_SESSION_HASH_SALT", "TAKOSUMI_ACCOUNTS_SUBJECT_SECRET", ...AUTH_STAGING_CONTROL_SECRETS]) {
      if (new TextEncoder().encode(secrets[name]).byteLength < 32) throw new Error();
    }
  } catch { throw new Error("auth_staging_signing_configuration_invalid"); }
}

function publicJwksDigest(keys: readonly unknown[]): string {
  const publicKeys = keys.map((key) => {
    if (!record(key) || Object.hasOwn(key, "d")) throw new Error("auth_staging_jwks_invalid");
    return { kty: key.kty, crv: key.crv, x: key.x, y: key.y, kid: key.kid, use: "sig", alg: "ES256" };
  }).sort((left, right) => String(left.kid).localeCompare(String(right.kid)));
  return digest(JSON.stringify({ keys: publicKeys }));
}

function exactNamed(value: unknown, field: string, name: string): Record<string, unknown> {
  if (!Array.isArray(value)) throw new Error("auth_staging_binding_invalid");
  const matches = value.filter((item) => record(item) && item[field] === name);
  if (matches.length !== 1 || !record(matches[0])) throw new Error("auth_staging_binding_invalid");
  return matches[0];
}

function rejectInlineSecrets(value: unknown): void {
  if (Array.isArray(value)) return value.forEach(rejectInlineSecrets);
  if (!record(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (/^(?:clientSecret|secret|privateKey|privateJwk|accessToken)$/iu.test(key)) throw new Error("auth_staging_inline_secret_forbidden");
    rejectInlineSecrets(child);
  }
}

function digest(value: string | Uint8Array): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Stable no-follow custody; no credential-bearing file can live in a Git checkout. */
function privateFile(path: string): Uint8Array {
  if (!isAbsolute(path) || path !== realpathSync(path)) throw new Error("auth_staging_private_file_invalid");
  let ancestor = resolve(path, "..");
  while (ancestor !== resolve(ancestor, "..")) {
    try { lstatSync(join(ancestor, ".git")); throw new Error("auth_staging_private_file_in_repository"); }
    catch (error) { if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error; }
    ancestor = resolve(ancestor, "..");
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || (before.mode & 0o777n) !== 0o600n || before.size > 256_000n) throw new Error("auth_staging_private_file_invalid");
    const bytes = readFileSync(fd);
    const after = fstatSync(fd, { bigint: true });
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw new Error("auth_staging_private_file_changed");
    return bytes;
  } finally { closeSync(fd); }
}

export async function runAuthStagingRelease(surface: string, argv: readonly string[]): Promise<void> {
  const action = argv[0];
  const actions: Record<string, string> = { "takosumi-auth-staging-bootstrap": "bootstrap", "takosumi-auth-staging-authority": "authority", "takosumi-auth-staging-code": "code", "takosumi-auth-staging-topology": "topology" };
  if (surface === "takosumi-auth-staging-authority" && (action === "adopt-plan" || action === "adopt-apply")) {
    await runAuthStagingInheritedRelease(action, argv.slice(1));
    return;
  }
  if (!actions[surface] || (action !== "plan" && action !== "apply")) throw new Error("auth_staging_action_invalid");
  const options: Record<string, string> = {};
  let acknowledgeSessionInvalidation = false;
  for (let index = 1; index < argv.length; index += 2) {
    const flag = argv[index];
    if (flag === "--acknowledge-session-invalidation" && !acknowledgeSessionInvalidation) { acknowledgeSessionInvalidation = true; index -= 1; continue; }
    const value = argv[index + 1];
    if (!flag || !["--target", "--canonical-config", "--secrets", "--confirm", "--reviewer", "--rotate-identity", "--previous-secrets", "--confirm-rotation", "--retire-previous-key"].includes(flag) || value === undefined || Object.hasOwn(options, flag)) throw new Error("auth_staging_arguments_invalid");
    options[flag] = value;
  }
  if (!options["--target"] || !options["--canonical-config"]) throw new Error("auth_staging_arguments_invalid");
  // Identity rotation and key retirement are modes of the reviewed authority surface only.
  const rotate = options["--rotate-identity"] === undefined ? undefined : parseAuthStagingIdentityRotation(options["--rotate-identity"]);
  const retire = options["--retire-previous-key"]?.split(",");
  const rotationOnly = acknowledgeSessionInvalidation || options["--previous-secrets"] !== undefined || options["--confirm-rotation"] !== undefined;
  if ((rotate || retire || rotationOnly) && surface !== "takosumi-auth-staging-authority") throw new Error("auth_staging_identity_rotation_action_invalid");
  if ((rotate && retire) || (rotationOnly && !rotate)) throw new Error("auth_staging_arguments_invalid");
  const targetBytes = privateFile(options["--target"]);
  const canonicalBytes = privateFile(options["--canonical-config"]);
  const target = parseAuthStagingTarget(privateJson(targetBytes));
  await assertSelectedSource(target);
  const entry = surface === "takosumi-auth-staging-bootstrap"
    ? AUTH_STAGING_BOOTSTRAP_ENTRY
    : AUTH_STAGING_WORKER_ENTRY;
  const build = await buildAuthStagingWorker(ROOT, entry);
  assertAuthStagingWorkerOutput(build, "auth_staging_build_failed");
  const artifact = new Uint8Array(await build.outputs[0]!.arrayBuffer());
  await assertSelectedSource(target);
  const plan = createAuthStagingPlan(target, new TextDecoder().decode(canonicalBytes), artifact);
  // A rotation reads the new and the served bundle locally and states its
  // continuity digests; neither plan form reads a provider.
  if (rotate && (!options["--secrets"] || !options["--previous-secrets"])) throw new Error("auth_staging_identity_rotation_secrets_required");
  const previous = rotate ? secretBundle(options["--previous-secrets"]!) : undefined;
  if (retire) assertRetirementRequest(retire, target);
  if (action === "plan") {
    const rotation = rotate && previous ? await createAuthStagingIdentityRotation(target, secretBundle(options["--secrets"]!, target.secretsSha256).secrets, previous.secrets, rotate) : undefined;
    const retirement = retire ? { retire: [...retire].sort(), publishedKids: [target.vars[KEY_ID_VAR], ...previousPublicKeys(target.vars[PREVIOUS_JWKS_VAR]).map((key) => key.kid)] } : undefined;
    process.stdout.write(`${JSON.stringify({ ...plan, ...(rotation ? { identityRotation: rotation } : {}), ...(retirement ? { previousKeyRetirement: retirement } : {}) })}\n`);
    return;
  }
  if (!options["--confirm"]) throw new Error("auth_staging_confirmation_required");
  if (rotate && !options["--confirm-rotation"]) throw new Error("auth_staging_identity_rotation_confirmation_required");
  let secrets: Record<string, string> = {};
  if (actions[surface] === "authority" || actions[surface] === "code") {
    if (!options["--secrets"]) throw new Error("auth_staging_secrets_required");
    secrets = secretBundle(options["--secrets"], target.secretsSha256).secrets;
    validateSecrets(secrets, target);
  }
  const identityRotation: AuthStagingIdentityRotationInput | undefined = rotate && previous
    ? { rotate, previousSecrets: previous.secrets, previousSecretsSha256: previous.sha256, confirmation: options["--confirm-rotation"]!, acknowledgeSessionInvalidation }
    : undefined;
  const publicReadback = createAuthStagingPublicReadback(target.jwksSha256);
  const token = await authToken(target.accountId);
  const provider = nativeProvider(target, token);
  const runtime: AuthStagingReleaseRuntime = {
    provider,
    verifySchema: async (_, bindings) => {
      const boundedFetch: typeof fetch = Object.assign((url: RequestInfo | URL, init?: RequestInit) => fetch(url, { ...init, signal: AbortSignal.timeout(20_000), redirect: "error" }), { preconnect: fetch.preconnect });
      const database = (name: string) => new CloudflareD1RestTransport({ accountId: target.accountId, databaseId: String(exactNamed(bindings, "name", name).id), apiToken: token, fetch: boundedFetch });
      const evidence = await ensureAccountsD1WorkerSchema(database("TAKOSUMI_ACCOUNTS_DB"));
      if (Number(evidence.headVersion) !== 5) throw new Error("auth_staging_accounts_v5_required");
      const control = database("TAKOSUMI_CONTROL_DB");
      await verifyD1OpenTofuLedgerSchemaPredeployed(control);
      await assertControlD1MaintenanceInactive(control);
    },
    bootstrap: async () => {
      const directory = mkdtempSync(join(tmpdir(), "takosumi-auth-staging-bootstrap-"));
      try {
        const config = join(directory, "wrangler.json");
        const sealedEntry = join(directory, "inert.mjs");
        writeFileSync(sealedEntry, artifact, { mode: 0o600 });
        writeFileSync(config, JSON.stringify({ name: AUTH_STAGING_WORKER, account_id: target.accountId, compatibility_date: AUTH_STAGING_COMPATIBILITY_DATE, main: sealedEntry, workers_dev: false, preview_urls: false, routes: [] }), { mode: 0o600 });
        command([join(ROOT, "node_modules/.bin/wrangler"), "deploy", "--no-bundle", "--config", config]);
      } finally { rmSync(directory, { recursive: true, force: true }); }
    },
    publicReadback,
  };
  try {
    const result = await executeAuthStagingRelease({ action: actions[surface] as "bootstrap" | "authority" | "code" | "topology", target, plan, artifact, secrets, confirmation: options["--confirm"], reviewer: options["--reviewer"],
      ...(identityRotation ? { identityRotation } : {}), ...(retire ? { retirePreviousKeys: retire } : {}) }, runtime);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    if (error instanceof AuthStagingIncompleteError) process.stdout.write(`${JSON.stringify({ status: "incomplete", ...error.recovery, next: "Read exact provider version/deployment/domain history; no mutation retried; preserve schema and repair forward." })}\n`);
    throw error;
  }
}

/** One schema writer: guarded delegation to the existing Accounts owner CLI. */
export async function runAuthStagingAccountsSchema(argv: readonly string[]): Promise<number> {
  const mode = argv[0];
  if (!mode || !["plan", "backup-status", "status", "verify", "apply"].includes(mode)) throw new Error("auth_staging_schema_action_invalid");
  const options: Record<string, string> = {};
  const allowed = ["--target", "--canonical-config", "--reviewer", "--rehearsal-digest", "--out", "--backup-evidence-digest", "--confirm-source-digest", "--confirm-catalog-digest", "--confirm-target-digest", "--confirm-configuration-digest"];
  for (let index = 1; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!flag || !allowed.includes(flag) || !value || options[flag]) throw new Error("auth_staging_schema_arguments_invalid");
    options[flag] = value;
  }
  if (!options["--target"] || !options["--canonical-config"]) throw new Error("auth_staging_schema_arguments_invalid");
  const target = parseAuthStagingTarget(privateJson(privateFile(options["--target"])));
  const bindings = authStagingResourceBindings(new TextDecoder().decode(privateFile(options["--canonical-config"])), target);
  await assertSelectedSource(target);
  const args = [mode, "--environment", "staging", "--account-id", target.accountId, "--database-id", String(exactNamed(bindings, "name", "TAKOSUMI_ACCOUNTS_DB").id), "--source-commit", target.sourceCommit];
  if (mode === "apply" && (!options["--reviewer"] || !/^[^\r\n]{3,128}$/u.test(options["--reviewer"]) || !SHA.test(options["--rehearsal-digest"] ?? ""))) throw new Error("auth_staging_schema_independent_review_required");
  for (const [flag, value] of Object.entries(options)) {
    if (!["--target", "--canonical-config", "--reviewer", "--rehearsal-digest"].includes(flag)) args.push(flag, value);
  }
  const { runAccountsMigrateD1 } = await import("../cli/src/cli-accounts-commands.ts");
  // Planning is local. Every credential-bearing read or mutation first proves
  // the ID belongs to the current qualified staging Worker, not just two
  // mutually consistent caller files.
  let apiToken: string | undefined;
  if (mode !== "plan") {
    apiToken = await authToken(target.accountId);
    const provider = nativeProvider(target, apiToken);
    await verifyAuthStagingSchemaTarget(provider, target, bindings);
  }
  return await runAccountsMigrateD1(args, { stdout: (line) => process.stdout.write(`${line}\n`), stderr: (line) => process.stderr.write(`${line}\n`) }, { ...(apiToken ? { apiToken } : {}) });
}

export async function verifyAuthStagingSchemaTarget(provider: AuthStagingProvider, target: AuthStagingTarget, bindings: readonly NativeBinding[]): Promise<void> {
  parseAuthStagingTarget(target);
  await assertCanonicalBindings(provider, target, { bindings });
}

/** The tracked operator template is projected into a private, pathless copy.
 * It is never handed to raw Wrangler; this parser closes its authority before
 * the owner Version API sees any input. */
export function parseAuthStagingProjectedConfig(source: string): {
  vars: Readonly<Record<string, string>>;
  bindings: readonly NativeBinding[];
  requiredSecrets: readonly string[];
} {
  if (/^\s*(?:account_id|main)\s*=/mu.test(source) || /\/(?:root|home|Users)\//u.test(source)) throw new Error("auth_staging_projected_config_invalid");
  let value: unknown;
  try { value = Bun.TOML.parse(source); } catch { throw new Error("auth_staging_projected_config_invalid"); }
  if (!record(value) || value.name !== AUTH_STAGING_WORKER || value.compatibility_date !== AUTH_STAGING_COMPATIBILITY_DATE ||
      JSON.stringify(value.compatibility_flags) !== JSON.stringify(["nodejs_compat"]) ||
      value.workers_dev !== false || value.preview_urls !== false ||
      !Array.isArray(value.routes) || value.routes.length !== 1 || !record(value.routes[0]) ||
      value.routes[0].pattern !== AUTH_STAGING_HOST || value.routes[0].custom_domain !== true ||
      !record(value.triggers) || JSON.stringify(value.triggers.crons) !== JSON.stringify([AUTH_STAGING_RETRY_CRON]) ||
      !record(value.placement) || value.placement.mode !== AUTH_STAGING_PLACEMENT.mode || value.placement.region !== AUTH_STAGING_PLACEMENT.region ||
      !record(value.version_metadata) || value.version_metadata.binding !== "TAKOSUMI_VERSION_METADATA" ||
      ["r2_buckets", "durable_objects", "kv_namespaces", "queues", "containers", "services", "assets"].some((name) => value[name] !== undefined)) throw new Error("auth_staging_projected_config_invalid");
  if (!Array.isArray(value.d1_databases) || value.d1_databases.length !== 2) throw new Error("auth_staging_projected_d1_invalid");
  const bindings: NativeBinding[] = [];
  for (const name of ["TAKOSUMI_ACCOUNTS_DB", "TAKOSUMI_CONTROL_DB"]) {
    const resource = exactNamed(value.d1_databases, "binding", name);
    if (typeof resource.database_id !== "string" || !UUID.test(resource.database_id) ||
        typeof resource.database_name !== "string" || !resource.database_name.includes("staging")) throw new Error("auth_staging_projected_d1_invalid");
    bindings.push({ name, type: "d1", id: resource.database_id });
  }
  if (bindings[0]?.id === bindings[1]?.id) throw new Error("auth_staging_database_alias_invalid");
  if (!record(value.vars) || Object.entries(value.vars).some(([name, text]) =>
    !/^(?:TAKOSUMI_ACCOUNTS_[A-Z0-9_]+|TAKOSUMI_ENVIRONMENT|TAKOSUMI_AUTH_WORKER_NAME|TAKOSUMI_CONTROL_D1_SCHEMA_MODE|TAKOSUMI_REQUEST_PHASE_DIAGNOSTICS|TAKOSUMI_APP_OWNERSHIP_MUTATIONS)$/u.test(name) ||
    typeof text !== "string" || text.includes("replace-with-") || /(?:SECRET|PRIVATE_JWK|TOKEN)$/u.test(name))) throw new Error("auth_staging_projected_vars_invalid");
  const vars = value.vars as Record<string, string>;
  if (!vars.TAKOSUMI_ACCOUNTS_ES256_KEY_ID || !/^[A-Za-z0-9._-]{3,128}$/u.test(vars.TAKOSUMI_ACCOUNTS_ES256_KEY_ID)) throw new Error("auth_staging_projected_key_invalid");
  assertAuthStagingVariables(vars);
  const requiredSecrets = [...new Set([...BASE_SECRETS, ...assertAuthStagingUpstreams(vars.TAKOSUMI_ACCOUNTS_UPSTREAM_PROVIDERS)])].sort();
  try { upstreamOAuthOptionsFromEnvironment({ ...vars, ...Object.fromEntries(requiredSecrets.map((name) => [name, "stage-shape-validation-only"])) }); }
  catch { throw new Error("auth_staging_projected_upstreams_invalid"); }
  return { vars, bindings, requiredSecrets };
}

export type AuthStagingInheritedPlan = Readonly<{
  kind: "takosumi.auth-staging-inherited-plan@v1";
  worker: typeof AUTH_STAGING_WORKER;
  issuer: typeof AUTH_STAGING_ISSUER;
  sourceCommit: string;
  canonicalVersion: string;
  predecessor: string;
  predecessorBindingsDigest: string;
  continuityDigest: string;
  configDigest: string;
  artifactDigest: string;
  authorityDigest: string;
  jwksSha256: string;
  bindings: readonly NativeBinding[];
  vars: Readonly<Record<string, string>>;
  requiredSecrets: readonly string[];
  inheritedSecrets: readonly string[];
  replacedSecrets: readonly string[];
  removedBindings: readonly string[];
  confirmation: string;
}>;

export type AuthStagingInheritanceInput = Readonly<{
  accountId: string;
  zoneId: string;
  sourceCommit: string;
  canonicalVersion: string;
  predecessor: string;
  canonicalConfig: string;
  config: string;
  artifact: Uint8Array;
  jwksSha256: string;
  /** Only the Hosted RP secret may be replaced. The four identity keys inherit. */
  newSecrets: Readonly<Record<string, string>>;
}>;

function checkAuthStagingNewSecrets(secrets: Readonly<Record<string, string>>): void {
  const keys = Object.keys(secrets);
  if (keys.some((name) => name !== AUTH_STAGING_HOSTED_CLIENT.clientSecretEnv)) throw new Error("auth_staging_inherit_new_secret_invalid");
  for (const value of Object.values(secrets)) {
    if (!/^[A-Za-z0-9_-]{43}$/u.test(value) || Buffer.from(value, "base64url").length !== 32 || Buffer.from(value, "base64url").toString("base64url") !== value) throw new Error("auth_staging_inherit_new_secret_invalid");
  }
}

/** Read-only closure. Secret values never leave the served immutable Version;
 * the plan commits to its exact binding metadata and the selected replacement
 * digest without exposing either value. */
export async function createAuthStagingInheritedPlan(input: AuthStagingInheritanceInput, runtime: Pick<AuthStagingReleaseRuntime, "provider" | "verifySchema">): Promise<AuthStagingInheritedPlan> {
  if (!ID.test(input.accountId) || !ID.test(input.zoneId) || !UUID.test(input.canonicalVersion) || !UUID.test(input.predecessor) ||
      !/^[a-f0-9]{40}$/u.test(input.sourceCommit) || !SHA.test(input.jwksSha256)) throw new Error("auth_staging_inherit_target_invalid");
  checkAuthStagingNewSecrets(input.newSecrets);
  const projected = parseAuthStagingProjectedConfig(input.config);
  const canonicalTarget = { canonicalStageConfigSha256: digest(input.canonicalConfig), canonicalStageVersionId: input.canonicalVersion, zoneId: input.zoneId } as AuthStagingTarget;
  const canonicalBindings = authStagingResourceBindings(input.canonicalConfig, canonicalTarget);
  if (JSON.stringify(canonicalBindings) !== JSON.stringify(projected.bindings)) throw new Error("auth_staging_inherit_d1_mismatch");
  const config = Bun.TOML.parse(input.canonicalConfig) as { vars: Record<string, unknown> };
  await assertCanonicalBindings(runtime.provider, canonicalTarget, { bindings: canonicalBindings }, isExternalStageRp(config.vars));
  await runtime.verifySchema(canonicalTarget, canonicalBindings);
  const script = `/workers/scripts/${AUTH_STAGING_WORKER}`;
  if (servingVersion(await runtime.provider.request("GET", `${script}/deployments`)) !== input.predecessor) throw new Error("auth_staging_inherit_predecessor_not_serving");
  await assertTopology(runtime.provider, canonicalTarget, true);
  const version = await runtime.provider.request("GET", `${script}/versions/${input.predecessor}`);
  const bindings = predecessorBindings(version);
  const names = bindings.map((binding) => record(binding) ? binding.name : undefined);
  if (names.some((name) => typeof name !== "string") || new Set(names).size !== names.length) throw new Error("auth_staging_inherit_predecessor_invalid");
  const vars: Record<string, string> = { ...projected.vars };
  for (const name of ["TAKOSUMI_ACCOUNTS_DELEGATED_APP_SOURCES", "TAKOSUMI_ACCOUNTS_PASSWORD_AUTH", "TAKOSUMI_ACCOUNTS_WORKSPACE_MUTATIONS_FROZEN", "TAKOSUMI_APP_OWNERSHIP_MUTATIONS", "TAKOSUMI_REQUEST_PHASE_DIAGNOSTICS"]) {
    const prior = bindings.find((binding) => record(binding) && binding.name === name);
    if (!prior) continue;
    if (!record(prior) || prior.type !== "plain_text" || typeof prior.text !== "string" ||
        (vars[name] !== undefined && vars[name] !== prior.text)) throw new Error("auth_staging_inherit_control_drift");
    vars[name] = prior.text;
  }
  assertAuthStagingVariables(vars);
  const text = (name: string) => {
    const binding = exactNamed(bindings, "name", name);
    if (binding.type !== "plain_text" || typeof binding.text !== "string") throw new Error("auth_staging_inherit_predecessor_invalid");
    return binding.text;
  };
  if (text("TAKOSUMI_ENVIRONMENT") !== "staging" || text("TAKOSUMI_AUTH_WORKER_NAME") !== AUTH_STAGING_WORKER ||
      text("TAKOSUMI_ACCOUNTS_ISSUER") !== AUTH_STAGING_ISSUER ||
      text(KEY_ID_VAR) !== vars[KEY_ID_VAR] ||
      plainText(bindings, PREVIOUS_JWKS_VAR) !== vars[PREVIOUS_JWKS_VAR]) throw new Error("auth_staging_inherit_identity_mismatch");
  const continuityDigest = text(IDENTITY_CONTINUITY_BINDING);
  if (!SHA.test(continuityDigest)) throw new Error("auth_staging_inherit_continuity_unrecorded");
  const inheritedSecrets: string[] = [];
  for (const name of projected.requiredSecrets) {
    if (Object.hasOwn(input.newSecrets, name)) continue;
    const binding = exactNamed(bindings, "name", name);
    if (binding.type !== "secret_text") throw new Error("auth_staging_inherit_secret_missing");
    inheritedSecrets.push(name);
  }
  const replacedSecrets = Object.keys(input.newSecrets).sort();
  const retainedNames = new Set([...projected.bindings.map((binding) => binding.name), ...Object.keys(vars),
    ...projected.requiredSecrets, "TAKOSUMI_AUTH_ARTIFACT_DIGEST", "TAKOSUMI_AUTH_AUTHORITY_DIGEST", "TAKOSUMI_AUTH_SOURCE_COMMIT", IDENTITY_CONTINUITY_BINDING, "TAKOSUMI_VERSION_METADATA"]);
  const removedBindings = names.filter((name): name is string => typeof name === "string" && !retainedNames.has(name)).sort();
  const removable = new Set(["R2_ARTIFACTS", "R2_SOURCE", "R2_STATE", "R2_BACKUPS", "COORDINATION", "RUN_OWNER", "RUNNER", "TAKOSUMI_ACCOUNTS_SERVER_STAGE_CLIENT_SECRET"]);
  if (removedBindings.some((name) => !removable.has(name))) throw new Error("auth_staging_inherit_unreviewed_removal");
  const predecessorBindingsDigest = digest(JSON.stringify([...bindings].sort((a, b) => String((a as {name:string}).name).localeCompare(String((b as {name:string}).name)))));
  const configDigest = stageConfigDigest(projected.bindings, vars, projected.requiredSecrets, input.jwksSha256);
  const artifactDigest = digest(input.artifact);
  const authorityDigest = digest(JSON.stringify({ kind: "takosumi.auth-staging-inherited-authority@v1", predecessor: input.predecessor,
    predecessorBindingsDigest, configDigest, continuityDigest, inheritedSecrets, replacedSecrets,
    replacementDigest: digest(JSON.stringify(Object.entries(input.newSecrets).sort())) }));
  const body: Omit<AuthStagingInheritedPlan, "confirmation"> = { kind: "takosumi.auth-staging-inherited-plan@v1", worker: AUTH_STAGING_WORKER, issuer: AUTH_STAGING_ISSUER,
    sourceCommit: input.sourceCommit, canonicalVersion: input.canonicalVersion, predecessor: input.predecessor,
    predecessorBindingsDigest, continuityDigest, configDigest, artifactDigest, authorityDigest, jwksSha256: input.jwksSha256,
    bindings: projected.bindings, vars, requiredSecrets: projected.requiredSecrets,
    inheritedSecrets, replacedSecrets, removedBindings };
  return { ...body, confirmation: digest(JSON.stringify(body)) };
}

export async function executeAuthStagingInheritedRelease(input: AuthStagingInheritanceInput, confirmation: string, reviewer: string,
  runtime: AuthStagingReleaseRuntime): Promise<Readonly<Record<string, unknown>>> {
  if (!/^[^\r\n]{3,128}$/u.test(reviewer)) throw new Error("auth_staging_independent_review_required");
  const plan = await createAuthStagingInheritedPlan(input, runtime);
  if (plan.confirmation !== confirmation) throw new Error("auth_staging_confirmation_mismatch");
  const releaseTag = `auth-stage-inherit-${randomUUID()}`;
  const metadata = {
    main_module: "auth.mjs", compatibility_date: AUTH_STAGING_COMPATIBILITY_DATE, compatibility_flags: ["nodejs_compat"],
    modules: [{ name: "auth.mjs", content_type: "application/javascript+module", content_base64: Buffer.from(input.artifact).toString("base64") }],
    annotations: { "workers/commit_sha": input.sourceCommit, "workers/tag": releaseTag },
    bindings: [...plan.bindings, ...Object.entries(plan.vars).map(([name, text]) => ({ name, type: "plain_text", text })),
      { name: "TAKOSUMI_AUTH_ARTIFACT_DIGEST", type: "plain_text", text: plan.artifactDigest },
      { name: "TAKOSUMI_AUTH_AUTHORITY_DIGEST", type: "plain_text", text: plan.authorityDigest },
      { name: "TAKOSUMI_AUTH_SOURCE_COMMIT", type: "plain_text", text: plan.sourceCommit },
      { name: IDENTITY_CONTINUITY_BINDING, type: "plain_text", text: plan.continuityDigest },
      { name: "TAKOSUMI_VERSION_METADATA", type: "version_metadata" },
      ...plan.inheritedSecrets.map((name) => ({ name, type: "inherit", version_id: plan.predecessor })),
      ...plan.replacedSecrets.map((name) => ({ name, type: "secret_text", text: input.newSecrets[name] }))],
    observability: { enabled: true, head_sampling_rate: 1 }, placement: AUTH_STAGING_PLACEMENT,
  };
  const script = `/workers/scripts/${AUTH_STAGING_WORKER}`;
  let uploadedVersion: string | undefined;
  try {
    // The beta Worker Version API alone accepts a specific immutable source
    // UUID for inherited secret bindings. The legacy script endpoint silently
    // follows latest uploaded Version and is forbidden for this mode.
    const uploaded = await runtime.provider.request("POST", `/workers/workers/${AUTH_STAGING_WORKER}/versions`, JSON.stringify(metadata));
    if (!record(uploaded) || typeof uploaded.id !== "string" || !UUID.test(uploaded.id)) throw new Error("auth_staging_upload_identity_invalid");
    uploadedVersion = uploaded.id;
    const version = await runtime.provider.request("GET", `${script}/versions/${uploadedVersion}`);
    assertAuthStagingVersion(version,
      { bindings: plan.bindings, artifactDigest: plan.artifactDigest, authorityDigest: plan.authorityDigest } as AuthStagingPlan,
      { vars: plan.vars, sourceCommit: plan.sourceCommit, requiredSecrets: plan.requiredSecrets } as AuthStagingTarget);
    if (plainText(predecessorBindings(version), IDENTITY_CONTINUITY_BINDING) !== plan.continuityDigest) throw new Error("auth_staging_inherit_continuity_changed");
    const placementTarget = uploadedPlacementTarget(version);
    if (servingVersion(await runtime.provider.request("GET", `${script}/deployments`)) !== plan.predecessor) throw new Error("auth_staging_concurrent_deployment");
    await runtime.provider.request("POST", `${script}/deployments`, JSON.stringify({ strategy: "percentage", versions: [{ version_id: uploadedVersion, percentage: 100 }] }));
    if (servingVersion(await runtime.provider.request("GET", `${script}/deployments`)) !== uploadedVersion) throw new Error("auth_staging_activation_readback_mismatch");
    assertAuthStagingPlacement(await runtime.provider.request("GET", `${script}/settings`), placementTarget);
    await assertTopology(runtime.provider, { zoneId: input.zoneId } as AuthStagingTarget, true);
    await runtime.publicReadback(uploadedVersion, { artifactDigest: plan.artifactDigest } as AuthStagingPlan);
    return { status: "authority-ready-served", sourceCommit: plan.sourceCommit, artifactDigest: plan.artifactDigest,
      authorityDigest: plan.authorityDigest, predecessor: plan.predecessor, version: uploadedVersion,
      inheritedSecrets: plan.inheritedSecrets, replacedSecrets: plan.replacedSecrets, removedBindings: plan.removedBindings,
      reversal: "restore the recorded predecessor Version only while its schema remains compatible" };
  } catch (error) {
    const reason = error instanceof Error && /^auth_staging_[a-z0-9_]+$/u.test(error.message) ? error.message : "dependency_failed";
    throw new AuthStagingIncompleteError({ action: "inherit-authority", predecessor: plan.predecessor, uploadedVersion, releaseTag, reason });
  }
}

async function runAuthStagingInheritedRelease(action: "adopt-plan" | "adopt-apply", argv: readonly string[]): Promise<void> {
  const options: Record<string, string> = {};
  const allowed = ["--config", "--canonical-config", "--canonical-version", "--predecessor", "--zone-id", "--jwks-sha256", "--new-secrets", "--confirm", "--reviewer"];
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index], value = argv[index + 1];
    if (!flag || !allowed.includes(flag) || !value || options[flag]) throw new Error("auth_staging_inherit_arguments_invalid");
    options[flag] = value;
  }
  for (const name of ["--config", "--canonical-config", "--canonical-version", "--predecessor", "--zone-id", "--jwks-sha256"]) {
    if (!options[name]) throw new Error("auth_staging_inherit_arguments_invalid");
  }
  if (action === "adopt-plan" && (options["--confirm"] || options["--reviewer"])) throw new Error("auth_staging_inherit_arguments_invalid");
  if (action === "adopt-apply" && (!options["--confirm"] || !options["--reviewer"])) throw new Error("auth_staging_inherit_arguments_invalid");
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!accountId || !ID.test(accountId)) throw new Error("auth_staging_account_credential_mismatch");
  const sourceCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  await assertAuthStagingIntegrationSource(sourceCommit);
  const build = await buildAuthStagingWorker(ROOT, AUTH_STAGING_WORKER_ENTRY);
  assertAuthStagingWorkerOutput(build, "auth_staging_build_failed");
  const artifact = new Uint8Array(await build.outputs[0]!.arrayBuffer());
  await assertAuthStagingIntegrationSource(sourceCommit);
  const newSecrets = options["--new-secrets"] ? secretBundle(options["--new-secrets"]).secrets : {};
  const input: AuthStagingInheritanceInput = {
    accountId, zoneId: options["--zone-id"]!, sourceCommit,
    canonicalVersion: options["--canonical-version"]!, predecessor: options["--predecessor"]!,
    canonicalConfig: new TextDecoder().decode(privateFile(options["--canonical-config"]!)),
    config: new TextDecoder().decode(privateFile(options["--config"]!)), artifact,
    jwksSha256: options["--jwks-sha256"]!, newSecrets,
  };
  const token = await authToken(accountId);
  const provider = nativeProvider({ accountId, zoneId: input.zoneId }, token);
  const runtime: AuthStagingReleaseRuntime = {
    provider,
    verifySchema: async (_, bindings) => {
      const boundedFetch: typeof fetch = Object.assign((url: RequestInfo | URL, init?: RequestInit) => fetch(url, { ...init, signal: AbortSignal.timeout(20_000), redirect: "error" }), { preconnect: fetch.preconnect });
      const database = (name: string) => new CloudflareD1RestTransport({ accountId, databaseId: String(exactNamed(bindings, "name", name).id), apiToken: token, fetch: boundedFetch });
      const evidence = await ensureAccountsD1WorkerSchema(database("TAKOSUMI_ACCOUNTS_DB"));
      if (Number(evidence.headVersion) !== 5) throw new Error("auth_staging_accounts_v5_required");
      const control = database("TAKOSUMI_CONTROL_DB");
      await verifyD1OpenTofuLedgerSchemaPredeployed(control);
      await assertControlD1MaintenanceInactive(control);
    },
    bootstrap: async () => { throw new Error("auth_staging_inherit_bootstrap_refused"); },
    publicReadback: createAuthStagingPublicReadback(input.jwksSha256),
  };
  if (action === "adopt-plan") {
    process.stdout.write(`${JSON.stringify(await createAuthStagingInheritedPlan(input, runtime))}\n`);
    return;
  }
  try {
    process.stdout.write(`${JSON.stringify(await executeAuthStagingInheritedRelease(input, options["--confirm"]!, options["--reviewer"]!, runtime))}\n`);
  } catch (error) {
    if (error instanceof AuthStagingIncompleteError) process.stdout.write(`${JSON.stringify({ status: "incomplete", ...error.recovery, next: "Read exact provider version/deployment/domain history; no mutation retried." })}\n`);
    throw error;
  }
}

async function assertSelectedSource(target: AuthStagingTarget): Promise<void> {
  const { inspectAccountsD1SourceCheckout } = await import("../cli/src/cli-accounts-commands.ts");
  const source = await inspectAccountsD1SourceCheckout({ sourceRoot: ROOT });
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.attributesFile=/dev/null", "-C", ROOT, ...args], {
    cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", LANG: "C" },
  }).trim();
  if (source.commit !== target.sourceCommit || source.status || !sameGitRemote(git("remote", "get-url", "origin"), target.repository)) throw new Error("auth_staging_source_mismatch");
  try { git("merge-base", "--is-ancestor", target.sourceCommit, "origin/main"); }
  catch { throw new Error("auth_staging_source_not_merged"); }
}

/** Staging-only immutable branch pin. The production and legacy migration
 * release paths keep their merged-main ancestry requirement. */
async function assertAuthStagingIntegrationSource(sourceCommit: string): Promise<void> {
  const { inspectAccountsD1SourceCheckout } = await import("../cli/src/cli-accounts-commands.ts");
  const source = await inspectAccountsD1SourceCheckout({ sourceRoot: ROOT });
  if (source.commit !== sourceCommit || source.status) throw new Error("auth_staging_source_mismatch");
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.attributesFile=/dev/null", "-C", ROOT, ...args], {
    cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20_000,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", LANG: "C" },
  }).trim();
  if (!sameGitRemote(git("remote", "get-url", "origin"), "https://github.com/takos-inc/takosumi")) throw new Error("auth_staging_source_mismatch");
  const branch = git("symbolic-ref", "--quiet", "HEAD");
  if (!/^refs\/heads\/(?:main|feature\/task0150-[A-Za-z0-9._/-]+)$/u.test(branch)) throw new Error("auth_staging_source_ref_invalid");
  let remote: string;
  try { remote = git("ls-remote", "--exit-code", "origin", branch); }
  catch { throw new Error("auth_staging_source_ref_unavailable"); }
  if (remote !== `${sourceCommit}\t${branch}`) throw new Error("auth_staging_source_ref_mismatch");
}

/** A private secret bundle: values are never printed; only its digest leaves. */
function secretBundle(path: string, pinnedSha256?: string): { secrets: Record<string, string>; sha256: string } {
  const bytes = privateFile(path);
  const sha256 = digest(bytes);
  if (pinnedSha256 !== undefined && sha256 !== pinnedSha256) throw new Error("auth_staging_secret_custody_mismatch");
  const value = privateJson(bytes);
  if (!record(value) || Object.values(value).some((text) => typeof text !== "string")) throw new Error("auth_staging_secret_bundle_invalid");
  return { secrets: Object.fromEntries(Object.entries(value).map(([name, text]) => [name, String(text)])), sha256 };
}

function privateJson(bytes: Uint8Array): unknown {
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new Error("auth_staging_private_json_invalid"); }
}

function command(argv: readonly string[]): string {
  const env: NodeJS.ProcessEnv = { ...process.env, WRANGLER_SEND_METRICS: "false", WRANGLER_WRITE_LOGS: "false" };
  delete env[ACCESS_CLIENT_ID];
  delete env[ACCESS_CLIENT_SECRET];
  try {
    return execFileSync(argv[0]!, argv.slice(1), { cwd: ROOT, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
  } catch { throw new Error("auth_staging_owner_command_failed"); }
}

async function authToken(accountId: string): Promise<string> {
  if (process.env.CLOUDFLARE_ACCOUNT_ID !== accountId) throw new Error("auth_staging_account_credential_mismatch");
  try {
    const value: unknown = JSON.parse(command([join(ROOT, "node_modules/.bin/wrangler"), "auth", "token", "--json"]));
    if (!record(value) || (value.type !== "api_token" && value.type !== "oauth") || typeof value.token !== "string" || !value.token || value.token.length > 4096) throw new Error();
    return value.token;
  } catch { throw new Error("auth_staging_provider_credential_unavailable"); }
}

function nativeProvider(target: Pick<AuthStagingTarget, "accountId" | "zoneId">, token: string): AuthStagingProvider {
  return {
    async request(method, path, body) {
      const zonePath = `/zones/${target.zoneId}/workers/routes`;
      const prefix = path === zonePath ? "" : `/accounts/${target.accountId}`;
      const url = `https://api.cloudflare.com/client/v4${prefix}${path}`;
      let status: number | undefined;
      try {
        const response = await fetch(url, { method, redirect: "error", signal: AbortSignal.timeout(20_000), headers: { authorization: `Bearer ${token}`, ...(body && !(body instanceof FormData) ? { "content-type": "application/json" } : {}) }, body });
        status = response.status;
        if (status === 404 && method === "GET" && path === `/workers/scripts/${AUTH_STAGING_WORKER}/script-settings`) return null;
        const value = await boundedJson(response);
        if (!response.ok || !record(value) || value.success !== true || !Object.hasOwn(value, "result")) throw new Error();
        return value.result;
      } catch { throw new Error(`auth_staging_provider_request_failed${status === undefined ? "" : `:${status}`}`); }
    },
  };
}

export function createAuthStagingPublicReadback(
  jwksSha256: string,
  fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch,
  variables: Readonly<Record<string, string | undefined>> = process.env,
  wait: (ms: number) => Promise<unknown> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): AuthStagingReleaseRuntime["publicReadback"] {
  const headers = new Headers({ "cache-control": "no-cache" });
  const id = variables[ACCESS_CLIENT_ID];
  const secret = variables[ACCESS_CLIENT_SECRET];
  if (id !== undefined || secret !== undefined) {
    const headerValue = /^[\x21-\x7e]+$/u;
    if (!id || !secret || !headerValue.test(id) || !headerValue.test(secret)) {
      throw new Error("auth_staging_access_credentials_invalid");
    }
    headers.set("CF-Access-Client-Id", id);
    headers.set("CF-Access-Client-Secret", secret);
  }
  return async (version, plan) => {
    // A new Version takes a few seconds to reach every edge. Reads only.
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await verifyPublicAuthStaging(version, plan, jwksSha256, fetcher, headers);
      } catch (error) {
        if (attempt === 12) throw error;
        await wait(5_000);
      }
    }
  };
}

async function verifyPublicAuthStaging(
  version: string,
  plan: AuthStagingPlan,
  jwksSha256: string,
  fetcher: (url: string, init: RequestInit) => Promise<Response>,
  headers: Headers,
): Promise<void> {
  for (const path of ["/healthz", "/readyz", "/.well-known/openid-configuration", "/oauth/jwks"]) {
    const response = await fetcher(`${AUTH_STAGING_ISSUER}${path}`, { redirect: "error", signal: AbortSignal.timeout(10_000), headers });
    const cookies = response.headers.getSetCookie();
    // Older Access configurations can issue their own cookie with a service token.
    // The probes use the token on every request and never send a cookie back.
    const accessCookieOnly = headers.has("CF-Access-Client-Id") && cookies.length === 1 && cookies[0]!.startsWith("CF_Authorization=");
    if (!response.ok || response.headers.get("x-takosumi-worker-version") !== version || (cookies.length > 0 && !accessCookieOnly)) {
      await response.body?.cancel().catch(() => {});
      throw new Error("auth_staging_public_readback_failed");
    }
    const value = await boundedJson(response);
    if (!record(value)) throw new Error("auth_staging_public_readback_failed");
    if (path === "/readyz" && (value.ok !== true || value.accountsSchemaHead !== 5)) throw new Error("auth_staging_readiness_failed");
    if (path === "/.well-known/openid-configuration" && (value.issuer !== AUTH_STAGING_ISSUER || value.authorization_endpoint !== `${AUTH_STAGING_ISSUER}/oauth/authorize` || value.token_endpoint !== `${AUTH_STAGING_ISSUER}/oauth/token` || value.jwks_uri !== `${AUTH_STAGING_ISSUER}/oauth/jwks`)) throw new Error("auth_staging_discovery_failed");
    if (path === "/oauth/jwks" && (!Array.isArray(value.keys) || value.keys.length === 0 || value.keys.some((key) => !record(key) || key.kty !== "EC" || key.crv !== "P-256" || Object.hasOwn(key, "d")))) throw new Error("auth_staging_jwks_failed");
    if (path === "/oauth/jwks" && publicJwksDigest(value.keys as readonly unknown[]) !== jwksSha256) throw new Error("auth_staging_jwks_identity_mismatch");
  }
  // Artifact/config identity is attested by immutable provider metadata above;
  // public discovery is a reachability check, not an authenticated RP E2E.
  if (!SHA.test(plan.artifactDigest)) throw new Error("auth_staging_artifact_invalid");
}

async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("auth_staging_response_empty");
  let size = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > 2 * 1024 * 1024) throw new Error("auth_staging_response_too_large");
      chunks.push(chunk.value);
    }
  } catch (error) { await reader.cancel().catch(() => {}); throw error; }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new Error("auth_staging_response_invalid"); }
}

/** The shared issuer checks the Control ledger on every cold start. A green
 * readyz on the old schema says nothing about accepting the new head. */
export function assertStagingIssuerReader(
  version: unknown, databaseId: string, expectedArtifact: string,
): void {
  const bindings = predecessorBindings(version);
  const db = exactNamed(bindings, "name", "TAKOSUMI_CONTROL_DB");
  if (!UUID.test(databaseId) || db.type !== "d1" || db.id !== databaseId ||
      !SHA.test(expectedArtifact) || plainText(bindings, "TAKOSUMI_AUTH_ARTIFACT_DIGEST") !== expectedArtifact ||
      plainText(bindings, "TAKOSUMI_ACCOUNTS_ISSUER") !== AUTH_STAGING_ISSUER ||
      plainText(bindings, "TAKOSUMI_CONTROL_D1_SCHEMA_MODE") !== "predeployed") {
    throw new Error("auth_staging_control_reader_mismatch");
  }
}

export async function verifySharedStagingIssuerReader(
  env: Readonly<Record<string, string | undefined>>,
): Promise<void> {
  const accountId = env.TAKOSUMI_CONTROL_D1_STAGING_CLOUDFLARE_ACCOUNT_ID;
  const databaseId = env.TAKOSUMI_CONTROL_D1_STAGING_DATABASE_ID;
  const token = env.TAKOSUMI_CONTROL_D1_STAGING_CLOUDFLARE_API_TOKEN;
  if (!accountId || !ID.test(accountId) || !databaseId || !UUID.test(databaseId) || !token)
    throw new Error("auth_staging_control_reader_inputs_missing");
  const build = await buildAuthStagingWorker(ROOT, AUTH_STAGING_WORKER_ENTRY);
  assertAuthStagingWorkerOutput(build, "auth_staging_build_failed");
  const artifact = digest(new Uint8Array(await build.outputs[0]!.arrayBuffer()));
  const api = nativeProvider({accountId, zoneId: ""}, token);
  const script = "/workers/scripts/" + AUTH_STAGING_WORKER;
  const current = async () => servingVersion(await api.request("GET", script + "/deployments"));
  const id = await current();
  assertStagingIssuerReader(await api.request("GET", script + "/versions/" + id), databaseId, artifact);
  if (await current() !== id) throw new Error("auth_staging_concurrent_deployment");
}
