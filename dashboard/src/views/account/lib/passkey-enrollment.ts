import {
  TAKOSUMI_ACCOUNTS_AUTH_PROVIDERS_PATH,
  TAKOSUMI_ACCOUNTS_PASSKEY_REGISTER_COMPLETE_PATH,
  TAKOSUMI_ACCOUNTS_PASSKEY_REGISTER_OPTIONS_PATH,
  type TakosumiAccountsAuthProvidersResponse,
} from "@takosjp/takosumi-accounts-contract";
import type { MessageKey } from "../../../i18n/index.ts";
import { ApiError, apiFetch } from "./http.ts";

interface RegistrationOptionsJSON {
  readonly challenge?: unknown;
  readonly rp?: unknown;
  readonly user?: unknown;
  readonly pubKeyCredParams?: unknown;
  readonly timeout?: unknown;
  readonly attestation?: unknown;
  readonly authenticatorSelection?: unknown;
}

export interface PasskeyEnrollmentInput {
  readonly subject: string;
}

export interface PasskeyEnrollmentResult {
  readonly subject: string;
}

export function passkeyCreationSupported(scope: typeof globalThis = globalThis): boolean {
  const candidate = scope as typeof globalThis & {
    readonly isSecureContext?: boolean;
    readonly PublicKeyCredential?: unknown;
    readonly navigator?: Navigator;
  };
  return candidate.isSecureContext !== false &&
    typeof candidate.PublicKeyCredential !== "undefined" &&
    typeof candidate.navigator?.credentials?.create === "function";
}

export function isPasskeyProviderAdvertised(
  response: TakosumiAccountsAuthProvidersResponse | undefined,
): boolean {
  return Array.isArray(response?.providers) && response.providers.some((provider) =>
    provider?.id === "passkey" && provider.enabled === true &&
    typeof provider.protocol === "string" &&
    provider.protocol.trim().toLowerCase() === "webauthn"
  );
}

export async function readPasskeyEnrollmentAvailability(
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const response = await apiFetch<TakosumiAccountsAuthProvidersResponse>(
      TAKOSUMI_ACCOUNTS_AUTH_PROVIDERS_PATH,
      { auth: false, signal, redirect: "error" },
    );
    return isPasskeyProviderAdvertised(response);
  } catch (error) {
    // Older account hosts may omit this optional discovery route entirely.
    if (error instanceof ApiError && error.status === 404) return false;
    throw error;
  }
}

export function passkeyEnrollmentErrorKey(error: unknown): MessageKey {
  if (error instanceof Error &&
    ["AbortError", "NotAllowedError", "TimeoutError"].includes(error.name)) {
    return "account.passkey.cancelled";
  }
  if (error instanceof ApiError) {
    if (error.status === 429) return "account.passkey.rateLimited";
    if (error.status === 401 || error.status === 403) return "account.passkey.session";
    if (error.status === 404 || error.status === 503) return "account.passkey.unavailable";
  }
  return "account.passkey.failed";
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("Invalid WebAuthn option");
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function encodeBase64Url(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function passkeyRegistrationOptionsForBrowser(
  input: RegistrationOptionsJSON,
  expectedSubject: string,
): PublicKeyCredentialCreationOptions {
  const rp = input.rp;
  const user = input.user;
  const params = input.pubKeyCredParams;
  if (
    typeof input.challenge !== "string" || !isRecord(rp) ||
    typeof rp.id !== "string" || typeof rp.name !== "string" ||
    !isRecord(user) || typeof user.id !== "string" ||
    typeof user.name !== "string" || typeof user.displayName !== "string" ||
    !Array.isArray(params) || !params.some((param) =>
      isRecord(param) && param.type === "public-key" && param.alg === -7
    )
  ) throw new Error("Invalid WebAuthn options");

  const selection = isRecord(input.authenticatorSelection)
    ? input.authenticatorSelection
    : {};
  if (selection.residentKey !== "required" || selection.userVerification !== "required") {
    throw new Error("Invalid WebAuthn options");
  }

  const userId = decodeBase64Url(user.id);
  let decodedUserId: string;
  try {
    decodedUserId = new TextDecoder("utf-8", { fatal: true }).decode(userId);
  } catch {
    throw new Error("Invalid WebAuthn user id");
  }
  if (decodedUserId !== expectedSubject) {
    throw new Error("WebAuthn user does not match the current account");
  }

  return {
    challenge: decodeBase64Url(input.challenge),
    rp: { id: rp.id, name: rp.name },
    user: {
      id: userId,
      name: user.name,
      displayName: user.displayName,
    },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    timeout: typeof input.timeout === "number" ? input.timeout : 60_000,
    attestation: "none",
    authenticatorSelection: {
      residentKey: "required",
      userVerification: "required",
    },
  };
}

export async function exportP256PublicKeyJwk(
  publicKey: ArrayBuffer,
  subtle: SubtleCrypto = crypto.subtle,
): Promise<JsonWebKey> {
  const imported = await subtle.importKey(
    "spki",
    publicKey,
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["verify"],
  );
  const jwk = await subtle.exportKey("jwk", imported);
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" ||
    typeof jwk.x !== "string" || typeof jwk.y !== "string") {
    throw new Error("This passkey algorithm is not supported");
  }
  return jwk;
}

export interface PasskeyEnrollmentCeremonyDependencies {
  readonly createCredential: (
    options: PublicKeyCredentialCreationOptions,
    signal?: AbortSignal,
  ) => Promise<Credential | null>;
  readonly complete: (
    body: object,
    signal?: AbortSignal,
  ) => Promise<{ readonly subject?: unknown }>;
}

export async function runPasskeyEnrollmentCeremony(
  input: PasskeyEnrollmentInput,
  options: RegistrationOptionsJSON,
  dependencies: PasskeyEnrollmentCeremonyDependencies,
  signal?: AbortSignal,
): Promise<PasskeyEnrollmentResult> {
  const publicKeyOptions = passkeyRegistrationOptionsForBrowser(options, input.subject);
  const credential = await dependencies.createCredential(publicKeyOptions, signal);
  if (!(credential instanceof PublicKeyCredential) ||
    !(credential.response instanceof AuthenticatorAttestationResponse)) {
    throw new Error("Passkey registration was not completed");
  }

  const response = credential.response;
  const publicKey = response.getPublicKey();
  if (!publicKey || response.getPublicKeyAlgorithm() !== -7) {
    throw new Error("This passkey algorithm is not supported");
  }
  const publicKeyJwk = await exportP256PublicKeyJwk(publicKey);
  const complete = await dependencies.complete({
    credentialId: encodeBase64Url(credential.rawId),
    publicKeyJwk,
    challenge: options.challenge,
    clientDataJSON: encodeBase64Url(response.clientDataJSON),
    attestationObject: encodeBase64Url(response.attestationObject),
    signCount: 0,
    transports: typeof response.getTransports === "function" ? response.getTransports() : [],
  }, signal);
  if (complete.subject !== input.subject) {
    throw new Error("Passkey enrollment could not be confirmed");
  }
  return { subject: input.subject };
}

export async function enrollPasskey(
  input: PasskeyEnrollmentInput,
  signal?: AbortSignal,
): Promise<PasskeyEnrollmentResult> {
  if (!passkeyCreationSupported()) throw new Error("Passkeys are unavailable in this browser");
  const options = await apiFetch<RegistrationOptionsJSON>(
    TAKOSUMI_ACCOUNTS_PASSKEY_REGISTER_OPTIONS_PATH,
    { method: "POST", body: { discoverable: true }, signal, redirect: "error" },
  );
  if (!options) throw new Error("Invalid WebAuthn options");
  return runPasskeyEnrollmentCeremony(input, options, {
    createCredential: (publicKey, credentialSignal) =>
      navigator.credentials.create({ publicKey, signal: credentialSignal }),
    complete: (body, completeSignal) => apiFetch<{ readonly subject?: unknown }>(
      TAKOSUMI_ACCOUNTS_PASSKEY_REGISTER_COMPLETE_PATH,
      { method: "POST", body, signal: completeSignal, redirect: "error" },
    ),
  }, signal);
}
