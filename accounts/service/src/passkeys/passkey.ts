import { constantTimeEqualsBytes } from "takosumi-contract/internal/crypto";

export interface PasskeyRelyingParty {
  id: string;
  name: string;
}

export interface PasskeyUser {
  id: string | Uint8Array;
  name: string;
  displayName: string;
}

export interface PasskeyCredentialDescriptor {
  id: string;
  type: "public-key";
}

export interface PasskeyRegistrationOptionsInput {
  rp: PasskeyRelyingParty;
  user: PasskeyUser;
  challenge?: string | Uint8Array;
  timeout?: number;
  discoverable?: boolean;
}

export interface PasskeyAuthenticationOptionsInput {
  rpId: string;
  allowCredentials?: readonly PasskeyCredentialDescriptor[];
  challenge?: string | Uint8Array;
  timeout?: number;
  requireUserVerification?: boolean;
}

export interface PasskeyAssertionVerificationInput {
  expectedChallenge: string;
  expectedOrigin: string;
  rpId: string;
  publicKeyJwk: JsonWebKey;
  authenticatorData: Uint8Array;
  clientDataJSON: Uint8Array;
  signature: Uint8Array;
  requireUserVerification?: boolean;
}

export interface PasskeyAssertionVerificationResult {
  verified: true;
  signCount: number;
}

export interface PasskeyRegistrationClientDataInput {
  expectedChallenge: string;
  expectedOrigin: string;
  clientDataJSON: Uint8Array;
}

export interface PasskeyAttestationStatementInput {
  /**
   * Optional CBOR-encoded `attestationObject` from the client. When the
   * server policy is `attestation: "none"`, the client may omit this and
   * we trust the public key JWK passed alongside. When present we
   * minimally verify that the embedded `fmt` is `"none"` so a non-`none`
   * statement (`packed`/`tpm`/etc.) cannot be silently accepted without a
   * real chain verifier.
   *
   * SUPPORTED POLICY: `attestation: "none"`. Direct/enterprise attestation
   * (verifying the attStmt chain against the AAGUID-keyed FIDO metadata
   * service) is intentionally NOT implemented; it is out of scope until an
   * authenticator allow/deny-list requirement is prioritized. Until then any
   * non-`none` statement is rejected as a defensive default rather than
   * trusted, so this is not a "coming soon" gap — it is the current policy.
   */
  attestationObject?: Uint8Array;
  /**
   * Server's currently-configured attestation policy. Defaults to
   * `"none"` because `createPasskeyRegistrationOptions` only requests
   * `attestation: "none"` today.
   */
  expectedFormat?: "none";
  /**
   * When provided, the embedded registration `authData` is parsed and we
   * assert SHA-256(rpId) === rpIdHash and that the user-present (UP) flag is
   * set. Without this the registration path never confirmed the credential
   * was created for this relying party (the assertion path checks it later,
   * so a mismatched rpId would simply be dead, but verifying at registration
   * time is the WebAuthn-correct behavior). Required when the policy ships a
   * concrete `attestationObject`.
   */
  rpId?: string;
}

const textEncoder = new TextEncoder();

export function createPasskeyRegistrationOptions(
  input: PasskeyRegistrationOptionsInput,
): PublicKeyCredentialCreationOptionsJSON {
  return {
    challenge: passkeyChallenge(input.challenge),
    rp: input.rp,
    user: {
      id:
        typeof input.user.id === "string"
          ? input.user.id
          : base64UrlEncodeBytes(input.user.id),
      name: input.user.name,
      displayName: input.user.displayName,
    },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    timeout: input.timeout ?? 60_000,
    attestation: "none",
    authenticatorSelection: {
      residentKey: input.discoverable ? "required" : "preferred",
      userVerification: input.discoverable ? "required" : "preferred",
    },
  };
}

export function createPasskeyAuthenticationOptions(
  input: PasskeyAuthenticationOptionsInput,
): PublicKeyCredentialRequestOptionsJSON {
  return {
    challenge: passkeyChallenge(input.challenge),
    rpId: input.rpId,
    allowCredentials: input.allowCredentials ?? [],
    timeout: input.timeout ?? 60_000,
    userVerification: input.requireUserVerification ? "required" : "preferred",
  };
}

/**
 * Verify the `clientDataJSON` returned by the authenticator during
 * registration (`navigator.credentials.create`). Mirrors the registration
 * side of `verifyPasskeyAssertion`: confirms `type === "webauthn.create"`,
 * the challenge matches the server-issued challenge, and the origin
 * matches the server-configured origin.
 *
 * Agent 6 item 4: the registration path previously accepted whatever the
 * client posted without parsing clientDataJSON, leaving the door open for
 * a malicious client to swap challenges across users. This helper closes
 * that gap.
 */
export function verifyPasskeyRegistrationClientData(
  input: PasskeyRegistrationClientDataInput,
): void {
  const clientData = parseClientData(input.clientDataJSON);
  if (clientData.type !== "webauthn.create") {
    throw new TypeError(
      "passkey registration clientDataJSON type must be webauthn.create",
    );
  }
  if (clientData.challenge !== input.expectedChallenge) {
    throw new TypeError("passkey registration challenge mismatch");
  }
  if (clientData.origin !== input.expectedOrigin) {
    throw new TypeError("passkey registration origin mismatch");
  }
}

/**
 * Verify the attestation statement's format matches the server-requested
 * attestation policy. With `attestation: "none"` (current policy), the
 * only acceptable `fmt` is `"none"`. Anything else (`packed`, `tpm`,
 * `android-key`, `apple`, ...) implies the client returned a real
 * attestation chain we do not verify, so we reject loudly.
 *
 * SUPPORTED POLICY: `attestation: "none"` only. Direct attestation (parse +
 * verify the attStmt chain against FIDO MDS metadata keyed by the AAGUID in
 * attestedCredentialData) is deliberately not implemented; it would be added
 * only if an authenticator allow/deny-list requirement is prioritized. Any
 * non-`none` statement is rejected as a defensive default, so this is the
 * current policy rather than an unfinished feature.
 *
 * When `rpId` is supplied, the embedded registration `authData` is also
 * checked: SHA-256(rpId) === rpIdHash and the user-present (UP) flag set.
 */
export async function verifyPasskeyAttestationFormat(
  input: PasskeyAttestationStatementInput,
): Promise<void> {
  const expectedFormat = input.expectedFormat ?? "none";
  if (!input.attestationObject) {
    // No statement provided. With expected "none" this is the common
    // path (the registration options request "none" and the browser
    // ships an empty attStmt); accept it.
    return;
  }
  const decoded = decodeAttestationObject(input.attestationObject);
  if (decoded.fmt !== expectedFormat) {
    throw new TypeError(
      `passkey attestation format mismatch: expected ${expectedFormat}, got ${
        describeAttestationFormat(decoded.fmt)
      }`,
    );
  }
  // Verify the registration authData binds to this relying party and that
  // the user was present, mirroring the assertion-time checks. Only done
  // when the caller supplies the rpId (the route always does today).
  if (input.rpId !== undefined) {
    if (!decoded.authData) {
      throw new TypeError(
        "passkey attestationObject is missing authData for rpId verification",
      );
    }
    assertAuthenticatorData(decoded.authData);
    await assertRpIdHash(decoded.authData, input.rpId);
    assertUserPresent(decoded.authData);
  }
}

/**
 * Render a client-supplied attestation `fmt` for an error message. Registered
 * WebAuthn attestation statement formats are short lowercase tokens, so echo
 * the value only when it looks like one; any other value is attacker-chosen
 * text (up to 64 KiB, newlines included) that must not reach a log line, so
 * report just its length.
 */
function describeAttestationFormat(fmt: string): string {
  return /^[a-z0-9-]{1,32}$/u.test(fmt) ? fmt : `<unprintable, ${fmt.length}>`;
}

/**
 * The head of one CBOR data item: its major type and its argument (RFC 8949,
 * section 3). Arguments of eight bytes and indefinite lengths do not occur in
 * an attestationObject. The argument is never negative, and a head that the
 * input does not hold in full is an error.
 */
function readCborHead(
  input: Uint8Array,
  offset: number,
): { majorType: number; argument: number; offset: number } {
  const initial = input[offset];
  if (initial === undefined) throw truncatedAttestation();
  const majorType = initial >> 5;
  const additionalInfo = initial & 0x1f;
  offset += 1;
  if (additionalInfo < 24) return { majorType, argument: additionalInfo, offset };
  const size = { 24: 1, 25: 2, 26: 4 }[additionalInfo];
  if (size === undefined) {
    throw new TypeError("passkey attestationObject CBOR length is not supported");
  }
  if (size > input.byteLength - offset) throw truncatedAttestation();
  let argument = 0;
  for (const byte of input.subarray(offset, offset + size)) {
    argument = argument * 256 + byte;
  }
  return { majorType, argument, offset: offset + size };
}

function truncatedAttestation(): TypeError {
  return new TypeError("passkey attestationObject CBOR is truncated");
}

/** Read a byte string (major type 2) or a text string (major type 3). */
function readCborString(
  input: Uint8Array,
  start: number,
  majorType: 2 | 3,
): { value: Uint8Array; offset: number } {
  const head = readCborHead(input, start);
  if (head.majorType !== majorType) {
    throw new TypeError(
      `passkey attestationObject CBOR item is not a ${majorType === 2 ? "byte" : "text"} string`,
    );
  }
  const end = head.offset + head.argument;
  if (end > input.byteLength) throw truncatedAttestation();
  return { value: input.slice(head.offset, end), offset: end };
}

function readCborText(
  input: Uint8Array,
  start: number,
): { value: string; offset: number } {
  const { value, offset } = readCborString(input, start, 3);
  return { value: new TextDecoder().decode(value), offset };
}

/**
 * Minimal CBOR decoder that extracts named fields from an `attestationObject`
 * byte string. The full attestationObject schema is
 * `{ fmt: tstr, authData: bstr, attStmt: map }`; we extract `fmt` for the
 * format gate and `authData` for the rpIdHash / user-present checks. Throws if
 * the input is not a CBOR map containing the requested fields.
 */
function decodeAttestationObject(attestationObject: Uint8Array): {
  fmt: string;
  authData?: Uint8Array;
} {
  const header = readCborHead(attestationObject, 0);
  if (header.majorType !== 5) {
    throw new TypeError("passkey attestationObject is not a CBOR map");
  }
  let offset = header.offset;
  let fmt: string | undefined;
  let authData: Uint8Array | undefined;
  for (
    let entry = 0;
    entry < header.argument && offset < attestationObject.byteLength;
    entry += 1
  ) {
    const keyResult = readCborText(attestationObject, offset);
    offset = keyResult.offset;
    if (keyResult.value === "fmt") {
      const valueResult = readCborText(attestationObject, offset);
      fmt = valueResult.value;
      offset = valueResult.offset;
    } else if (keyResult.value === "authData") {
      const valueResult = readCborString(attestationObject, offset, 2);
      authData = valueResult.value;
      offset = valueResult.offset;
    } else {
      offset = skipCborItem(attestationObject, offset);
    }
  }
  if (fmt === undefined) {
    throw new TypeError("passkey attestationObject is missing fmt field");
  }
  return { fmt, authData };
}

/**
 * The offset after one item with everything inside it. Each item takes at
 * least one byte, so a count above the bytes that are left ends the walk, and
 * the work never exceeds the size of the input.
 */
function skipCborItem(input: Uint8Array, start: number): number {
  let offset = start;
  for (let items = 1; items > 0; items -= 1) {
    const head = readCborHead(input, offset);
    offset = head.offset;
    if (head.majorType === 2 || head.majorType === 3) offset += head.argument;
    else if (head.majorType === 4) items += head.argument;
    else if (head.majorType === 5) items += head.argument * 2;
    else if (head.majorType === 6) items += 1;
    if (items - 1 > input.byteLength - offset) throw truncatedAttestation();
  }
  return offset;
}

export async function verifyPasskeyAssertion(
  input: PasskeyAssertionVerificationInput,
): Promise<PasskeyAssertionVerificationResult> {
  const clientData = parseClientData(input.clientDataJSON);
  if (clientData.type !== "webauthn.get") {
    throw new TypeError(
      "passkey assertion clientDataJSON type must be webauthn.get",
    );
  }
  if (clientData.challenge !== input.expectedChallenge) {
    throw new TypeError("passkey assertion challenge mismatch");
  }
  if (clientData.origin !== input.expectedOrigin) {
    throw new TypeError("passkey assertion origin mismatch");
  }
  assertAuthenticatorData(input.authenticatorData);
  await assertRpIdHash(input.authenticatorData, input.rpId);
  assertUserPresent(input.authenticatorData);
  if (input.requireUserVerification && (input.authenticatorData[32]! & 0x04) === 0) {
    throw new TypeError("passkey assertion requires user verification");
  }

  const signedData = concatBytes(
    input.authenticatorData,
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        webCryptoBytes(input.clientDataJSON),
      ),
    ),
  );
  const publicKey = await crypto.subtle.importKey(
    "jwk",
    input.publicKeyJwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  const verified = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    publicKey,
    es256SignatureForWebCrypto(input.signature),
    signedData,
  );
  if (!verified) {
    throw new TypeError("passkey assertion signature verification failed");
  }

  return {
    verified: true,
    signCount: authenticatorSignCount(input.authenticatorData),
  };
}

function passkeyChallenge(value?: string | Uint8Array): string {
  if (typeof value === "string") return value;
  if (value) return base64UrlEncodeBytes(value);
  const challenge = new Uint8Array(32);
  crypto.getRandomValues(challenge);
  return base64UrlEncodeBytes(challenge);
}

function parseClientData(clientDataJSON: Uint8Array): Record<string, unknown> {
  const decoded = new TextDecoder().decode(clientDataJSON);
  const parsed: unknown = JSON.parse(decoded);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new TypeError("passkey clientDataJSON is not a JSON object");
  }
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.type !== "string" ||
    typeof record.challenge !== "string" ||
    typeof record.origin !== "string"
  ) {
    throw new TypeError("passkey clientDataJSON is missing required fields");
  }
  return record;
}

function assertAuthenticatorData(authenticatorData: Uint8Array): void {
  if (authenticatorData.byteLength < 37) {
    throw new TypeError("passkey authenticatorData must be at least 37 bytes");
  }
}

async function assertRpIdHash(
  authenticatorData: Uint8Array,
  rpId: string,
): Promise<void> {
  const expected = new Uint8Array(
    await crypto.subtle.digest("SHA-256", textEncoder.encode(rpId)),
  );
  const actual = authenticatorData.slice(0, 32);
  if (!constantTimeEqualsBytes(actual, expected)) {
    throw new TypeError("passkey assertion rpId hash mismatch");
  }
}

function assertUserPresent(authenticatorData: Uint8Array): void {
  const flags = authenticatorData[32];
  if ((flags & 0x01) !== 0x01) {
    throw new TypeError("passkey assertion user-present flag is missing");
  }
}

function authenticatorSignCount(authenticatorData: Uint8Array): number {
  return (
    authenticatorData[33] * 2 ** 24 +
    authenticatorData[34] * 2 ** 16 +
    authenticatorData[35] * 2 ** 8 +
    authenticatorData[36]
  );
}

function concatBytes(
  first: Uint8Array,
  second: Uint8Array,
): Uint8Array<ArrayBuffer> {
  const output = new Uint8Array(first.byteLength + second.byteLength);
  output.set(first, 0);
  output.set(second, first.byteLength);
  return output;
}

function webCryptoBytes(value: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(value.byteLength);
  copy.set(value);
  return copy;
}

function es256SignatureForWebCrypto(
  signature: Uint8Array,
): Uint8Array<ArrayBuffer> {
  if (signature.byteLength === 64) return webCryptoBytes(signature);
  return derToP1363Es256Signature(signature);
}

function derToP1363Es256Signature(
  signature: Uint8Array,
): Uint8Array<ArrayBuffer> {
  let offset = 0;
  if (signature[offset] !== 0x30) {
    throw new TypeError("passkey assertion signature format is unsupported");
  }
  offset += 1;
  const sequenceLength = readDerLength(signature, offset);
  offset = sequenceLength.offset;
  if (offset + sequenceLength.length !== signature.byteLength) {
    throw new TypeError("passkey assertion signature DER sequence is invalid");
  }

  const r = readDerInteger(signature, offset);
  const s = readDerInteger(signature, r.offset);
  if (s.offset !== signature.byteLength) {
    throw new TypeError("passkey assertion signature DER sequence is invalid");
  }

  const output = new Uint8Array(64);
  output.set(padEs256Integer(r.value), 0);
  output.set(padEs256Integer(s.value), 32);
  return output;
}

function readDerLength(
  input: Uint8Array,
  offset: number,
): { length: number; offset: number } {
  const first = input[offset];
  if (first === undefined) {
    throw new TypeError("passkey assertion signature DER length is invalid");
  }
  offset += 1;
  if ((first & 0x80) === 0) return { length: first, offset };

  const lengthBytes = first & 0x7f;
  if (lengthBytes === 0 || lengthBytes > 2) {
    throw new TypeError(
      "passkey assertion signature DER length is unsupported",
    );
  }
  if (offset + lengthBytes > input.byteLength) {
    throw new TypeError("passkey assertion signature DER length is invalid");
  }

  let length = 0;
  for (let index = 0; index < lengthBytes; index += 1) {
    length = length * 256 + input[offset + index];
  }
  return { length, offset: offset + lengthBytes };
}

function readDerInteger(
  input: Uint8Array,
  offset: number,
): { value: Uint8Array; offset: number } {
  if (input[offset] !== 0x02) {
    throw new TypeError("passkey assertion signature DER integer is invalid");
  }
  offset += 1;
  const length = readDerLength(input, offset);
  offset = length.offset;
  if (length.length === 0 || offset + length.length > input.byteLength) {
    throw new TypeError("passkey assertion signature DER integer is invalid");
  }
  return {
    value: input.slice(offset, offset + length.length),
    offset: offset + length.length,
  };
}

function padEs256Integer(value: Uint8Array): Uint8Array<ArrayBuffer> {
  let start = 0;
  while (start < value.byteLength - 1 && value[start] === 0) {
    start += 1;
  }
  const trimmed = value.slice(start);
  if (trimmed.byteLength > 32) {
    throw new TypeError("passkey assertion signature DER integer is too large");
  }

  const output = new Uint8Array(32);
  output.set(trimmed, 32 - trimmed.byteLength);
  return output;
}

function base64UrlEncodeBytes(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export interface PublicKeyCredentialCreationOptionsJSON {
  challenge: string;
  rp: PasskeyRelyingParty;
  user: {
    id: string;
    name: string;
    displayName: string;
  };
  pubKeyCredParams: readonly [{ type: "public-key"; alg: -7 }];
  timeout: number;
  attestation: "none";
  authenticatorSelection: {
    residentKey: "preferred" | "required";
    userVerification: "preferred" | "required";
  };
}

export interface PublicKeyCredentialRequestOptionsJSON {
  challenge: string;
  rpId: string;
  allowCredentials: readonly PasskeyCredentialDescriptor[];
  timeout: number;
  userVerification: "preferred" | "required";
}
