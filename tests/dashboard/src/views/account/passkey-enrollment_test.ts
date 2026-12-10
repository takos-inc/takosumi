import { describe, expect, it } from "bun:test";
import {
  exportP256PublicKeyJwk,
  isPasskeyProviderAdvertised,
  passkeyCreationSupported,
  passkeyRegistrationOptionsForBrowser,
  runPasskeyEnrollmentCeremony,
} from "../../../../../dashboard/src/views/account/lib/passkey-enrollment.ts";

const registrationOptions = {
  challenge: "YWJj",
  rp: { id: "accounts.example.test", name: "Accounts" },
  user: { id: "c3ViamVjdDphYmM", name: "alice@example.test", displayName: "Alice" },
  pubKeyCredParams: [{ type: "public-key", alg: -7 }],
  timeout: 60_000,
  attestation: "none",
  authenticatorSelection: { residentKey: "required", userVerification: "required" },
};

describe("Account passkey enrollment capability", () => {
  it("requires the advertised WebAuthn passkey protocol", () => {
    expect(isPasskeyProviderAdvertised({ providers: [
      { id: "passkey", enabled: true, label: "Passkey", protocol: "webauthn" },
    ] })).toBe(true);
    expect(isPasskeyProviderAdvertised({ providers: [
      { id: "passkey", enabled: false, label: "Passkey", protocol: "webauthn" },
      { id: "other", enabled: true, label: "Other", protocol: "webauthn" },
    ] })).toBe(false);
    expect(isPasskeyProviderAdvertised({ providers: [
      { id: "passkey", enabled: true, label: "Passkey", protocol: "oauth2" },
    ] })).toBe(false);
  });

  it("only treats a secure browser with WebAuthn creation support as capable", () => {
    const supported = {
      isSecureContext: true,
      PublicKeyCredential: class {},
      navigator: { credentials: { create: () => Promise.resolve(null) } },
    } as unknown as typeof globalThis;
    const insecure = { ...supported, isSecureContext: false } as typeof globalThis;
    const noCreation = {
      ...supported,
      navigator: { credentials: {} },
    } as unknown as typeof globalThis;
    expect(passkeyCreationSupported(supported)).toBe(true);
    expect(passkeyCreationSupported(insecure)).toBe(false);
    expect(passkeyCreationSupported(noCreation)).toBe(false);
  });

  it("decodes the server's base64url UTF-8 subject into a resident credential user id", () => {
    const options = passkeyRegistrationOptionsForBrowser(registrationOptions, "subject:abc");
    expect(new TextDecoder().decode(options.challenge)).toBe("abc");
    expect(new TextDecoder().decode(options.user.id)).toBe("subject:abc");
    expect(options.pubKeyCredParams).toEqual([{ type: "public-key", alg: -7 }]);
    expect(options.authenticatorSelection).toEqual({
      residentKey: "required",
      userVerification: "required",
    });
  });

  it("fails closed when discoverable credentials and P-256 are not offered", () => {
    expect(() => passkeyRegistrationOptionsForBrowser({
      challenge: "YWJj",
      rp: { id: "accounts.example.test", name: "Accounts" },
      user: { id: "c3ViamVjdDphYmM", name: "alice@example.test", displayName: "Alice" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: { residentKey: "preferred", userVerification: "preferred" },
    }, "subject:abc")).toThrow();
    expect(() => passkeyRegistrationOptionsForBrowser({
      challenge: "YWJj",
      rp: { id: "accounts.example.test", name: "Accounts" },
      user: { id: "c3ViamVjdDphYmM", name: "alice@example.test", displayName: "Alice" },
      pubKeyCredParams: [{ type: "public-key", alg: -257 }],
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    }, "subject:abc")).toThrow();
  });

  it("does not invoke WebAuthn or complete if options identify a different account", async () => {
    let browserCalls = 0;
    let completeCalls = 0;
    await expect(runPasskeyEnrollmentCeremony(
      { subject: "subject:someone-else" },
      registrationOptions,
      {
        createCredential: async () => { browserCalls += 1; return null; },
        complete: async () => { completeCalls += 1; return { subject: "subject:someone-else" }; },
      },
    )).rejects.toThrow("does not match the current account");
    expect(browserCalls).toBe(0);
    expect(completeCalls).toBe(0);
  });

  it("exports only the P-256 public key returned by the attestation response", async () => {
    let extractable: boolean | undefined;
    const publicKeyOnly = { kind: "imported-public-key" } as unknown as CryptoKey;
    const subtle = {
      importKey: async (_format: KeyFormat, _keyData: BufferSource, _algorithm: AlgorithmIdentifier, canExport: boolean) => {
        extractable = canExport;
        return publicKeyOnly;
      },
      exportKey: async () => ({ kty: "EC", crv: "P-256", x: "x-value", y: "y-value" }),
    } as unknown as SubtleCrypto;
    const jwk = await exportP256PublicKeyJwk(new ArrayBuffer(0), subtle);
    expect(extractable).toBe(true);
    expect(jwk).toEqual({ kty: "EC", crv: "P-256", x: "x-value", y: "y-value" });
  });
});
