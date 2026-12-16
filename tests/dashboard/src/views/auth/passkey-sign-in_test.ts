import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PasskeyCancelledError,
  PasskeyUnavailableError,
  passkeyBrowserAvailable,
  serializePasskeyAssertion,
  signInWithPasskey,
} from "../../../../../dashboard/src/views/auth/passkey-sign-in.ts";

const here = dirname(fileURLToPath(import.meta.url));
const viewSource = readFileSync(resolve(here, "../../../../../dashboard/src/views/auth/SignInView.tsx"), "utf8");
const standaloneSource = readFileSync(resolve(here, "../../../../../dashboard/src/views/auth/StandaloneSignInMethods.tsx"), "utf8");
const original = new Map(["window", "navigator", "PublicKeyCredential", "fetch"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));

function setGlobal(key: string, value: unknown) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

afterEach(() => {
  for (const [key, descriptor] of original) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function bytes(...values: number[]): ArrayBuffer {
  return Uint8Array.from(values).buffer;
}

describe("discoverable passkey sign-in", () => {
  test("advertised passkey is an explicit supported-browser action with other methods retained", () => {
    expect(viewSource).toContain("res.providers.some(isEnabledDashboardPasskey)");
    expect(viewSource).toContain('provider.id === "passkey" && provider.enabled');
    expect(standaloneSource).toContain("passkeyBrowserAvailable()");
    expect(standaloneSource).toContain("onClick={() => void startPasskey()}");
    expect(standaloneSource).toMatch(/<PasswordSignIn\s+returnTo=\{returnParam\(\)\}/u);
    expect(standaloneSource).toContain("auth.startUpstreamOAuth(p)");
    expect(standaloneSource).toContain("requiresDocumentNavigation(destination)");
  });

  test("serializes all assertion bytes including the required account handle", () => {
    const credential = {
      rawId: bytes(251, 255),
      response: {
        authenticatorData: bytes(0, 1),
        clientDataJSON: bytes(2, 3),
        signature: bytes(4, 5),
        userHandle: bytes(6, 7),
      },
    } as unknown as PublicKeyCredential;
    expect(serializePasskeyAssertion(credential)).toEqual({
      credentialId: "-_8",
      authenticatorData: "AAE",
      clientDataJSON: "AgM",
      signature: "BAU",
      userHandle: "Bgc",
    });
    const withoutHandle = {
      ...credential,
      response: { ...credential.response, userHandle: null },
    } as unknown as PublicKeyCredential;
    expect(() => serializePasskeyAssertion(withoutHandle)).toThrow(PasskeyUnavailableError);
  });

  test("requests a discoverable challenge only after invocation and submits a WebAuthn assertion", async () => {
    const requests: { path: string; init: RequestInit }[] = [];
    let requestedOptions: PublicKeyCredentialRequestOptions | undefined;
    setGlobal("window", { isSecureContext: true });
    setGlobal("PublicKeyCredential", class {});
    setGlobal("navigator", {
      credentials: {
        get: async ({ publicKey }: CredentialRequestOptions) => {
          requestedOptions = publicKey;
          return {
            type: "public-key",
            rawId: bytes(251, 255),
            response: {
              authenticatorData: bytes(0, 1),
              clientDataJSON: bytes(2, 3),
              signature: bytes(4, 5),
              userHandle: bytes(6, 7),
            },
          };
        },
      },
    });
    setGlobal("fetch", async (path: string, init: RequestInit) => {
      requests.push({ path, init });
      return Response.json(requests.length === 1
        ? { challenge: "AQID", rpId: "example.test", allowCredentials: [], userVerification: "required" }
        : { subject: "subject-1" });
    });

    expect(passkeyBrowserAvailable()).toBe(true);
    expect(requests).toHaveLength(0);
    expect(await signInWithPasskey()).toEqual({ subject: "subject-1" });
    expect(requests.map(({ path }) => path)).toEqual([
      "/api/v1/auth/passkeys/authenticate/options",
      "/api/v1/auth/passkeys/authenticate/complete",
    ]);
    expect(requests.every(({ init }) => init.credentials === "include" && init.method === "POST" && init.redirect === "error")).toBe(true);
    expect(JSON.parse(String(requests[0]!.init.body))).toEqual({ discoverable: true });
    expect(Array.from(new Uint8Array(requestedOptions!.challenge as ArrayBuffer))).toEqual([1, 2, 3]);
    expect(requestedOptions!.userVerification).toBe("required");
    expect(JSON.parse(String(requests[1]!.init.body))).toEqual({
      discoverable: true,
      expectedChallenge: "AQID",
      credentialId: "-_8",
      authenticatorData: "AAE",
      clientDataJSON: "AgM",
      signature: "BAU",
      userHandle: "Bgc",
    });
  });

  test("does not request a challenge in an unsupported browser", async () => {
    let called = false;
    setGlobal("window", { isSecureContext: false });
    setGlobal("PublicKeyCredential", class {});
    setGlobal("navigator", { credentials: { get: async () => null } });
    setGlobal("fetch", async () => { called = true; throw new Error("unexpected fetch"); });
    expect(passkeyBrowserAvailable()).toBe(false);
    await expect(signInWithPasskey()).rejects.toBeInstanceOf(PasskeyUnavailableError);
    expect(called).toBe(false);
  });

  test("a cancelled browser prompt leaves the credential exchange retryable", async () => {
    let challenges = 0;
    let completions = 0;
    let prompts = 0;
    setGlobal("window", { isSecureContext: true });
    setGlobal("PublicKeyCredential", class {});
    setGlobal("navigator", {
      credentials: {
        get: async () => {
          prompts += 1;
          if (prompts === 1) throw new DOMException("cancelled", "NotAllowedError");
          return {
            type: "public-key", rawId: bytes(1),
            response: {
              authenticatorData: bytes(2), clientDataJSON: bytes(3),
              signature: bytes(4), userHandle: bytes(5),
            },
          };
        },
      },
    });
    setGlobal("fetch", async (path: string) => {
      if (path.endsWith("/options")) {
        challenges += 1;
        return Response.json({ challenge: "AQID", rpId: "example.test", allowCredentials: [], userVerification: "required" });
      }
      completions += 1;
      return Response.json({ subject: "subject-1" });
    });
    await expect(signInWithPasskey()).rejects.toBeInstanceOf(PasskeyCancelledError);
    expect(completions).toBe(0);
    expect(await signInWithPasskey()).toEqual({ subject: "subject-1" });
    expect(challenges).toBe(2);
    expect(completions).toBe(1);
  });
});
