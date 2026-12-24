import type { TakosumiSubject } from "@takosjp/takosumi-accounts-contract";
import { derivePairwiseSubject } from "../../../accounts/service/src/subject.ts";
import type {
  AccountsStore,
  OidcClientRecord,
} from "../../../accounts/service/src/store.ts";

export type CapsuleOidcAccountsLedger = Pick<
  AccountsStore,
  "findOidcClient" | "findOidcClientForCapsule" | "saveOidcClient"
>;

/** Private issuer lookup. Never send a signing key or a client registration. */
export interface CapsuleOwnerSubjectPort {
  ownerSubject(input: {
    readonly capsuleId: string;
    readonly capsuleName: string;
    readonly clientId: string;
    readonly installingPrincipalId: string;
    readonly issuer: string;
  }): Promise<string>;
}

export interface RegisterCapsulePublicOidcClientInput {
  readonly accounts: CapsuleOidcAccountsLedger;
  readonly capsule: { readonly id: string; readonly name: string };
  readonly installingPrincipalId: TakosumiSubject;
  readonly issuer: string;
  readonly publicOrigin: string;
  readonly callbackPath: string;
  readonly scopes: readonly string[];
  readonly clientId: string;
  readonly activationDigest: string;
  readonly pairwiseSubjectSecret: string;
  readonly reviewedOwnerSubject?: string;
  readonly subjectAuthority?: { readonly issuer: string; readonly port: CapsuleOwnerSubjectPort };
  /**
   * Permitted only for post-Apply output-backed OIDC (`originOutput`) where
   * the Capsule's public origin is determined from committed Apply outputs.
   * Pre-Apply endpoint-backed registrations remain immutable once registered.
   */
  readonly allowRedirectUriUpdate?: boolean;
  readonly clock: () => Date;
}

export type ValidateCapsulePublicOidcClientRegistrationInput = Omit<
  RegisterCapsulePublicOidcClientInput,
  "clock"
>;

export type DeriveCapsulePublicOidcOwnerSubjectInput = Pick<
  RegisterCapsulePublicOidcClientInput,
  "capsule" | "installingPrincipalId" | "clientId" | "pairwiseSubjectSecret" | "subjectAuthority"
>;

export type DeriveCapsulePublicOidcClientIdentityInput = Pick<
  RegisterCapsulePublicOidcClientInput,
  | "capsule"
  | "installingPrincipalId"
  | "publicOrigin"
  | "callbackPath"
  | "clientId"
  | "pairwiseSubjectSecret"
  | "subjectAuthority"
>;

export interface CapsulePublicOidcClientIdentity {
  readonly clientId: string;
  readonly ownerSubject: TakosumiSubject;
  readonly redirectUri: string;
}

export interface CapsulePublicOidcClientRegistrationValidation {
  readonly identity: CapsulePublicOidcClientIdentity;
  readonly existing?: OidcClientRecord;
}

/** Pure deterministic pairwise owner subject shared by Plan, Apply, and output sync. */
export async function deriveCapsulePublicOidcOwnerSubject(
  input: DeriveCapsulePublicOidcOwnerSubjectInput,
): Promise<TakosumiSubject> {
  if (input.subjectAuthority) {
    const { issuer, port } = input.subjectAuthority;
    const subject = await port.ownerSubject({
      issuer,
      capsuleId: input.capsule.id,
      capsuleName: input.capsule.name,
      clientId: input.clientId,
      installingPrincipalId: input.installingPrincipalId,
    });
    if (typeof subject !== "string" || !/^tsub_[A-Za-z0-9_-]{32}$/u.test(subject)) {
      throw new TypeError("Accounts issuer did not verify the Capsule owner");
    }
    return subject as TakosumiSubject;
  }
  return await derivePairwiseSubject({
    secret: input.pairwiseSubjectSecret,
    takosumiSubject: input.installingPrincipalId,
    clientId: `${input.capsule.name}:${input.capsule.id}:${input.clientId}`,
  });
}

/** Pure deterministic identity derivation shared by Plan and Apply. */
export async function deriveCapsulePublicOidcClientIdentity(
  input: DeriveCapsulePublicOidcClientIdentityInput,
): Promise<CapsulePublicOidcClientIdentity> {
  const redirectUrl = new URL(input.callbackPath, `${input.publicOrigin}/`);
  if (redirectUrl.origin !== input.publicOrigin) {
    throw new TypeError("Accounts OIDC redirect URI drifted off public origin");
  }
  const redirectUri = redirectUrl.href;
  const ownerSubject = await deriveCapsulePublicOidcOwnerSubject(input);
  return { clientId: input.clientId, ownerSubject, redirectUri };
}

/**
 * Read-only collision and immutable-metadata validation shared by Plan and
 * Apply. Existing public clients are authority, not rows Apply may silently
 * rewrite after a Plan was reviewed.
 */
export async function validateCapsulePublicOidcClientRegistration(
  input: ValidateCapsulePublicOidcClientRegistrationInput,
): Promise<CapsulePublicOidcClientRegistrationValidation> {
  if (input.subjectAuthority && input.subjectAuthority.issuer !== input.issuer) {
    throw new TypeError("Accounts owner subject issuer changed");
  }
  const identity = await deriveCapsulePublicOidcClientIdentity(input);
  if (input.reviewedOwnerSubject !== undefined && input.reviewedOwnerSubject !== identity.ownerSubject) {
    throw new TypeError("Accounts owner subject changed since review");
  }
  const [existingForCapsule, existingForClient] = await Promise.all([
    input.accounts.findOidcClientForCapsule(input.capsule.id),
    input.accounts.findOidcClient(input.clientId),
  ]);
  if (existingForCapsule && existingForCapsule.clientId !== input.clientId) {
    throw new TypeError("Capsule is already bound to another OIDC client");
  }
  if (existingForClient && existingForClient.capsuleId !== input.capsule.id) {
    throw new TypeError("OIDC client is already bound to another Capsule");
  }
  if (Boolean(existingForCapsule) !== Boolean(existingForClient)) {
    throw new TypeError("current Accounts OIDC client indexes drifted");
  }
  if (
    existingForCapsule &&
    !samePublicClient(existingForCapsule, input, identity)
  ) {
    throw new TypeError(
      "current Accounts OIDC client metadata drift is not allowed",
    );
  }
  if (
    existingForClient &&
    !samePublicClient(existingForClient, input, identity)
  ) {
    throw new TypeError(
      "current Accounts OIDC client metadata drift is not allowed",
    );
  }
  return {
    identity,
    ...(existingForClient ? { existing: existingForClient } : {}),
  };
}

/** Shared idempotent Accounts registration used by both host materializers. */
export async function registerCapsulePublicOidcClient(
  input: RegisterCapsulePublicOidcClientInput,
): Promise<CapsulePublicOidcClientIdentity> {
  const { identity, existing } =
    await validateCapsulePublicOidcClientRegistration(input);
  const now = input.clock().getTime();
  if (!Number.isSafeInteger(now) || now <= 0) {
    throw new TypeError("clock is invalid");
  }
  if (!/^sha256:[0-9a-f]{64}$/u.test(input.activationDigest)) {
    throw new TypeError("OIDC client activation authority is invalid");
  }
  if (existing) {
    const unchanged =
      existing.activationDigest === input.activationDigest &&
      sameStrings(existing.redirectUris, [identity.redirectUri]) &&
      sameStrings(existing.allowedScopes, input.scopes);
    if (unchanged) {
      return identity;
    }
    await input.accounts.saveOidcClient({
      ...existing,
      activationDigest: input.activationDigest,
      ...(input.allowRedirectUriUpdate
        ? {
            redirectUris: [identity.redirectUri],
            allowedScopes: input.scopes,
          }
        : {}),
      updatedAt: Math.max(existing.updatedAt, now),
    });
    return identity;
  }
  const registration: OidcClientRecord = {
    clientId: input.clientId,
    capsuleId: input.capsule.id,
    activationDigest: input.activationDigest,
    namespacePath: "identity.oidc",
    issuerUrl: input.issuer,
    redirectUris: [identity.redirectUri],
    allowedScopes: input.scopes,
    subjectMode: "pairwise",
    tokenEndpointAuthMethod: "none",
    createdAt: now,
    updatedAt: now,
  };
  await input.accounts.saveOidcClient(registration);
  return identity;
}

function samePublicClient(
  current: OidcClientRecord,
  input: ValidateCapsulePublicOidcClientRegistrationInput,
  identity: CapsulePublicOidcClientIdentity,
): boolean {
  return (
    current.clientId === input.clientId &&
    current.capsuleId === input.capsule.id &&
    current.namespacePath === "identity.oidc" &&
    current.issuerUrl === input.issuer &&
    (input.allowRedirectUriUpdate === true ||
      (sameStrings(current.redirectUris, [identity.redirectUri]) &&
        sameStrings(current.allowedScopes, input.scopes))) &&
    current.subjectMode === "pairwise" &&
    current.tokenEndpointAuthMethod === "none" &&
    current.clientSecretHash === undefined
  );
}

function sameStrings(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

export async function derivePublicOidcClientId(
  secret: string,
  parts: readonly string[],
): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const bytes = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, encoder.encode(parts.join("\n"))),
  );
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `tko_${btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "")}`;
}

export const PROFILE_CONTRACT_V1 = "takosumi.runtime-binding-profile/v1";
export const PROFILE_CONTRACT_V2 = "takosumi.runtime-binding-profile/v2";

export type RuntimeBindingProfileContract =
  | typeof PROFILE_CONTRACT_V1
  | typeof PROFILE_CONTRACT_V2;

/**
 * Preimage of the Capsule's public OIDC client id.
 *
 * Exported because the run-scoped provider-input lane delivers the SAME
 * bindings for the same profile and must therefore derive the SAME client: a
 * second preimage would register a second client under one Capsule, which the
 * shared Accounts registration refuses outright.
 */
export function runtimeOidcClientDerivationParts(
  profileContract: RuntimeBindingProfileContract,
  scope: { readonly scopeRef: string; readonly capsuleId: string },
  installConfigId: string,
): readonly string[] {
  return profileContract === PROFILE_CONTRACT_V1
    ? [
        "takosumi-runtime-oidc-client-v1",
        scope.scopeRef,
        scope.capsuleId,
        installConfigId,
      ]
    : [
        "takosumi-runtime-oidc-client-v2",
        scope.scopeRef,
        scope.capsuleId,
      ];
}
