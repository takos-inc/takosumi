import {
  TAKOSUMI_ACCOUNTS_PASSKEY_AUTHENTICATE_COMPLETE_PATH,
  TAKOSUMI_ACCOUNTS_PASSKEY_AUTHENTICATE_OPTIONS_PATH,
} from "@takosjp/takosumi-accounts-contract";
import { apiFetch } from "../account/lib/http.ts";

interface AuthenticationOptions {
  readonly challenge: string;
  readonly rpId: string;
  readonly allowCredentials: readonly {
    readonly type: "public-key";
    readonly id: string;
    readonly transports?: readonly AuthenticatorTransport[];
  }[];
  readonly timeout?: number;
  readonly userVerification?: UserVerificationRequirement;
}

export interface PasskeySignInResult {
  readonly subject: string;
}

export class PasskeyUnavailableError extends Error {}
export class PasskeyCancelledError extends Error {}

export function passkeyBrowserAvailable(): boolean {
  return (
    typeof window !== "undefined" &&
    window.isSecureContext !== false &&
    typeof PublicKeyCredential !== "undefined" &&
    typeof navigator !== "undefined" &&
    typeof navigator.credentials?.get === "function"
  );
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  if (!value || !/^[A-Za-z0-9_-]+$/u.test(value) || value.length % 4 === 1) {
    throw new PasskeyUnavailableError("Invalid passkey options");
  }
  const base64 = value.replace(/-/gu, "+").replace(/_/gu, "/");
  const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function toBase64Url(value: ArrayBuffer): string {
  let binary = "";
  for (const byte of new Uint8Array(value)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/gu, "").replace(/\+/gu, "-").replace(/\//gu, "_");
}

export function serializePasskeyAssertion(credential: PublicKeyCredential) {
  const response = credential.response as AuthenticatorAssertionResponse;
  if (!response.authenticatorData?.byteLength || !response.signature?.byteLength || !response.clientDataJSON?.byteLength || !response.userHandle?.byteLength) {
    throw new PasskeyUnavailableError("This passkey cannot identify an account");
  }
  return {
    credentialId: toBase64Url(credential.rawId),
    authenticatorData: toBase64Url(response.authenticatorData),
    clientDataJSON: toBase64Url(response.clientDataJSON),
    signature: toBase64Url(response.signature),
    userHandle: toBase64Url(response.userHandle),
  };
}

export async function signInWithPasskey(signal?: AbortSignal): Promise<PasskeySignInResult> {
  if (!passkeyBrowserAvailable()) throw new PasskeyUnavailableError("WebAuthn unavailable");

  const options = await apiFetch<AuthenticationOptions>(
    TAKOSUMI_ACCOUNTS_PASSKEY_AUTHENTICATE_OPTIONS_PATH,
    { method: "POST", body: { discoverable: true }, auth: false, signal, redirect: "error" },
  );
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: fromBase64Url(options.challenge),
    rpId: options.rpId,
    allowCredentials: options.allowCredentials.map((descriptor) => ({
      type: descriptor.type,
      id: fromBase64Url(descriptor.id),
      transports: descriptor.transports ? [...descriptor.transports] : undefined,
    })),
    timeout: options.timeout,
    userVerification: options.userVerification,
  };
  let credential: Credential | null;
  try {
    credential = await navigator.credentials.get({ publicKey, signal });
  } catch (error) {
    if (error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "AbortError")) {
      throw new PasskeyCancelledError("Passkey request cancelled");
    }
    throw error;
  }
  if (!credential || credential.type !== "public-key") {
    throw new PasskeyCancelledError("No passkey selected");
  }

  return await apiFetch<PasskeySignInResult>(
    TAKOSUMI_ACCOUNTS_PASSKEY_AUTHENTICATE_COMPLETE_PATH,
    {
      method: "POST",
      body: {
        discoverable: true,
        expectedChallenge: options.challenge,
        ...serializePasskeyAssertion(credential as PublicKeyCredential),
      },
      auth: false,
      signal,
      redirect: "error",
    },
  );
}
