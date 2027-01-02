import { expect, test } from "bun:test";
import { createAccountsHandler } from "../../../../accounts/service/src/mod.ts";
import { ACCOUNT_SESSION_COOKIE_NAME } from "../../../../accounts/service/src/account-session.ts";
import { hostedIssuerSessionId } from "../../../../accounts/service/src/hosted-oidc-profile.ts";
import { InMemoryAccountsStore } from "../../../../accounts/service/src/store.ts";
import type { PasskeyChallengeAdmissionInput, PasskeyChallengeSweepInput } from "../../../../accounts/service/src/passkeys/passkey-challenge-policy.ts";
import { legacyPasskeyChallengeKey, passkeyChallengeKey } from "../../../../accounts/service/src/passkeys/passkey-challenge-store.ts";

const issuer = "https://passkey.example.test";
const passkeys = { rpId: "passkey.example.test", rpName: "Fixture", origin: issuer };
const subject = "tsub_fixture";
const path = "/api/v1/auth/passkeys/authenticate";
function request(suffix: string, body: unknown, session?: string) {
  return new Request(issuer + path + suffix, { method: "POST",
    headers: { origin: issuer, "content-type": "application/json",
      ...(session ? { authorization: `Bearer ${session}` } : {}) },
    body: JSON.stringify(body) });
}

class ObservedStore extends InMemoryAccountsStore {
  admissions: string[] = [];
  sweeps = 0;
  override admitPasskeyChallenge(input: PasskeyChallengeAdmissionInput) {
    this.admissions.push(input.key);
    return super.admitPasskeyChallenge(input);
  }
  override prunePasskeyChallenges(input: PasskeyChallengeSweepInput) {
    this.sweeps++;
    return super.prunePasskeyChallenges(input);
  }
}

test("invalid passkey options inputs do not reach challenge admission or cleanup", async () => {
  const store = new ObservedStore();
  const handler = createAccountsHandler({ issuer, passkeys, store });
  for (const value of [null, "other", `tsub_${"x".repeat(252)}`, `tsub_${"é".repeat(126)}`]) {
    expect((await handler(request("/options", { subject: value }))).status).toBe(400);
  }
  expect((await handler(request("/options", { subject }, "s".repeat(513)))).status).toBe(400);
  expect(store.admissions).toHaveLength(0);
  expect(store.sweeps).toBe(0);
});

test("passkey options accept the exact byte bound and persist only a fixed-size key", async () => {
  const store = new ObservedStore();
  const handler = createAccountsHandler({ issuer, passkeys, store });
  const response = await handler(request("/options", { subject: `tsub_${"x".repeat(251)}` }));
  expect(response.status).toBe(200);
  expect(store.admissions).toHaveLength(1);
  expect(store.admissions[0]).toHaveLength(75);
  expect(store.admissions[0]).not.toContain("tsub_");
  expect(await response.json()).toMatchObject({ allowCredentials: [] });
});

test("passkey capability absence fails at composition without disabling ordinary Accounts", () => {
  const store = new InMemoryAccountsStore();
  Object.defineProperty(store, "admitPasskeyChallenge", { value: undefined });
  expect(() => createAccountsHandler({ issuer, passkeys, store })).toThrow("bounded challenge");
  expect(() => createAccountsHandler({ issuer, store })).not.toThrow();
});

test("passkey hashed keys bind tuple boundaries and context", async () => {
  const common = { intent: "authenticate" as const, challenge: "A".repeat(43) };
  const a = { ...common, subject: "tsub_a:b", sessionId: "c" };
  const b = { ...common, subject: "tsub_a", sessionId: "b:c" };
  expect(legacyPasskeyChallengeKey(a)).toBe(legacyPasskeyChallengeKey(b));
  expect(await passkeyChallengeKey(a)).not.toBe(await passkeyChallengeKey(b));
  expect(await passkeyChallengeKey(a)).not.toBe(await passkeyChallengeKey({ ...a, intent: "register" }));
});

const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
  .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

async function signedBody(challenge: string, flags = 0x05) {
  // Synthetic local key/custody; real verification runs, not a real device/SSO.
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const client = new TextEncoder().encode(JSON.stringify({ type: "webauthn.get", challenge, origin: issuer }));
  const auth = new Uint8Array(37);
  auth.set(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(passkeys.rpId))));
  auth[32] = flags;
  new DataView(auth.buffer).setUint32(33, 1);
  const signed = new Uint8Array(69);
  signed.set(auth);
  signed.set(new Uint8Array(await crypto.subtle.digest("SHA-256", client)), 37);
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, signed));
  return { publicKeyJwk: await crypto.subtle.exportKey("jwk", pair.publicKey),
    body: { credentialId: "fixture-credential", expectedChallenge: challenge,
      authenticatorData: encode(auth), clientDataJSON: encode(client), signature: encode(signature) } };
}

for (const legacy of [false, true]) {
  test(`${legacy ? "legacy" : "v2"} passkey ceremony completes through actual verification once`, async () => {
    const store = new InMemoryAccountsStore();
    const at = Date.now();
    store.saveAccount({ subject, createdAt: at, updatedAt: at });
    const handler = createAccountsHandler({ issuer, passkeys, store });
    let challenge: string;
    if (legacy) {
      challenge = "L".repeat(43);
      store.savePasskeyChallenge(legacyPasskeyChallengeKey({ subject, sessionId: null,
        intent: "authenticate", challenge }), challenge, at + 60_000);
    } else {
      const options = await handler(request("/options", { subject }));
      expect(options.status).toBe(200);
      challenge = ((await options.json()) as { challenge: string }).challenge;
    }
    const signed = await signedBody(challenge);
    store.savePasskeyCredential({ credentialId: "fixture-credential", subject,
      publicKeyJwk: signed.publicKeyJwk, signCount: 0, createdAt: at, updatedAt: at });
    const completed = await handler(request("/complete", signed.body));
    expect(completed.status).toBe(200);
    expect(completed.headers.get("set-cookie")).toBeTruthy();
    expect(store.findPasskeyCredential("fixture-credential")?.signCount).toBe(1);
    const replay = await handler(request("/complete", signed.body));
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ error: { code: "unknown_challenge" } });
  });
}

test("legacy challenge from another session cannot authenticate or erase its original binding", async () => {
  const store = new InMemoryAccountsStore();
  const at = Date.now();
  const challenge = "S".repeat(43);
  const key = legacyPasskeyChallengeKey({ subject, sessionId: "another-session",
    intent: "authenticate", challenge });
  store.savePasskeyChallenge(key, challenge, at + 60_000);
  store.saveAccount({ subject, createdAt: at, updatedAt: at });
  const signed = await signedBody(challenge);
  store.savePasskeyCredential({ credentialId: "fixture-credential", subject,
    publicKeyJwk: signed.publicKeyJwk, signCount: 0, createdAt: at, updatedAt: at });
  const handler = createAccountsHandler({ issuer, passkeys, store });
  const response = await handler(request("/complete", signed.body));
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: "unknown_challenge" } });
  expect(store.consumePasskeyChallenge(key, at)).toBe(challenge);
});

test("discoverable sign-in selects the registered account without a supplied subject", async () => {
  const store = new InMemoryAccountsStore();
  const at = Date.now();
  store.saveAccount({ subject, createdAt: at, updatedAt: at });
  const handler = createAccountsHandler({ issuer, passkeys, store });

  expect((await handler(request("/options", { discoverable: true, subject }))).status).toBe(400);
  const options = await handler(request("/options", { discoverable: true }));
  expect(options.status).toBe(200);
  const { challenge, ...parameters } = await options.json() as PublicKeyCredentialRequestOptionsJSON;
  expect(parameters).toMatchObject({ allowCredentials: [], userVerification: "required" });
  const signed = await signedBody(challenge);
  store.savePasskeyCredential({ credentialId: signed.body.credentialId, subject,
    publicKeyJwk: signed.publicKeyJwk, signCount: 0, createdAt: at, updatedAt: at });
  const discoverable = { ...signed.body, discoverable: true, userHandle: encode(new TextEncoder().encode(subject)) };

  const oldMode = await handler(request("/complete", signed.body));
  expect(oldMode.status).toBe(400);
  const wrongSession = await handler(request("/complete", discoverable, "sess_other"));
  expect(wrongSession.status).toBe(400);
  const missingHandle = await handler(request("/complete", { ...discoverable, userHandle: null }));
  expect(missingHandle.status).toBe(400);
  const wrongHandle = await handler(request("/complete", {
    ...discoverable, userHandle: encode(new TextEncoder().encode("tsub_other")),
  }));
  expect(wrongHandle.status).toBe(401);
  expect(wrongHandle.headers.get("set-cookie")).toBeNull();
  expect(store.findPasskeyCredential(signed.body.credentialId)?.signCount).toBe(0);

  const completed = await handler(request("/complete", discoverable));
  expect(completed.status).toBe(200);
  expect(completed.headers.get("set-cookie")).toContain("HttpOnly");
  expect(await completed.json()).toMatchObject({ subject });
  const replay = await handler(request("/complete", discoverable));
  expect(replay.status).toBe(400);
  expect(replay.headers.get("set-cookie")).toBeNull();
});

test("discoverable sign-in requires signed user verification", async () => {
  const store = new InMemoryAccountsStore();
  const at = Date.now();
  store.saveAccount({ subject, createdAt: at, updatedAt: at });
  const handler = createAccountsHandler({ issuer, passkeys, store });
  const options = await handler(request("/options", { discoverable: true }));
  const { challenge } = await options.json() as PublicKeyCredentialRequestOptionsJSON;
  const signed = await signedBody(challenge, 0x01);
  store.savePasskeyCredential({ credentialId: signed.body.credentialId, subject,
    publicKeyJwk: signed.publicKeyJwk, signCount: 0, createdAt: at, updatedAt: at });

  const completed = await handler(request("/complete", {
    ...signed.body, discoverable: true, userHandle: encode(new TextEncoder().encode(subject)),
  }));
  expect(completed.status).toBe(401);
  expect(completed.headers.get("set-cookie")).toBeNull();
  expect(store.findPasskeyCredential(signed.body.credentialId)?.signCount).toBe(0);
});

test("passkey sign-in keeps the account bound to the assertion across store reads", async () => {
  class ChangedSubjectStore extends InMemoryAccountsStore {
    reads = 0;
    override findPasskeyCredential(credentialId: string) {
      const record = super.findPasskeyCredential(credentialId);
      return record && ++this.reads === 2 ? { ...record, subject: "tsub_changed" as const } : record;
    }
  }
  const store = new ChangedSubjectStore();
  const at = Date.now();
  store.saveAccount({ subject, createdAt: at, updatedAt: at });
  store.saveAccount({ subject: "tsub_changed", createdAt: at, updatedAt: at });
  const handler = createAccountsHandler({ issuer, passkeys, store });
  const options = await handler(request("/options", { discoverable: true }));
  const { challenge } = await options.json() as PublicKeyCredentialRequestOptionsJSON;
  const signed = await signedBody(challenge);
  store.savePasskeyCredential({ credentialId: signed.body.credentialId, subject,
    publicKeyJwk: signed.publicKeyJwk, signCount: 0, createdAt: at, updatedAt: at });

  const completed = await handler(request("/complete", {
    ...signed.body, discoverable: true, userHandle: encode(new TextEncoder().encode(subject)),
  }));
  expect(completed.status).toBe(401);
  expect(completed.headers.get("set-cookie")).toBeNull();
  expect(store.findPasskeyCredential(signed.body.credentialId)).toMatchObject({ subject, signCount: 0 });
});

test("discoverable registration uses the signed-in account's WebAuthn user handle", async () => {
  const store = new InMemoryAccountsStore();
  const at = Date.now();
  store.saveAccount({ subject, createdAt: at, updatedAt: at });
  store.saveAccountSession({ sessionId: "sess_fixture", subject, createdAt: at, expiresAt: at + 60_000 });
  const handler = createAccountsHandler({ issuer, passkeys, store });
  const options = (body: Record<string, unknown>, cookie?: string) => handler(new Request(
    `${issuer}/api/v1/auth/passkeys/register/options`, {
      method: "POST",
      headers: { origin: issuer, "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    },
  ));
  const cookie = `${ACCOUNT_SESSION_COOKIE_NAME}=sess_fixture`;
  expect((await options({ discoverable: true })).status).toBe(401);
  const legacy = await options({}, cookie);
  expect(await legacy.json()).toMatchObject({ user: { id: subject } });
  const modern = await options({ discoverable: true, subject: "tsub_unrelated" }, cookie);
  expect(modern.status).toBe(200);
  expect(await modern.json()).toMatchObject({
    user: { id: encode(new TextEncoder().encode(subject)) },
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
});

test("a passkey of an account that may not sign in still ends the earlier person's session", async () => {
  for (const [refusal, disabled, allowlist] of [
    ["account_suspended", true, undefined],
    ["login_not_allowed", false, { emails: ["first@example.test"] }],
  ] as const) {
    const store = new InMemoryAccountsStore();
    const at = Date.now();
    const common = { emailVerified: true, createdAt: at, updatedAt: at };
    store.saveAccount({ ...common, subject: "tsub_first", email: "first@example.test" });
    store.saveAccount({
      ...common, subject, email: "second@example.test", ...(disabled ? { disabledAt: at } : {}),
    });
    store.saveAccountSession({ sessionId: "sess_first", subject: "tsub_first", createdAt: at, expiresAt: at + 60_000 });
    const handler = createAccountsHandler({
      issuer, passkeys, store, ...(allowlist ? { loginEmailAllowlist: allowlist } : {}),
    });
    const send = (suffix: string, body: unknown) => handler(new Request(issuer + path + suffix, {
      method: "POST",
      headers: {
        origin: issuer, "content-type": "application/json", cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=sess_first`,
      },
      body: JSON.stringify(body),
    }));
    const { challenge } = await (await send("/options", { discoverable: true })).json() as PublicKeyCredentialRequestOptionsJSON;
    const signed = await signedBody(challenge);
    store.savePasskeyCredential({ credentialId: signed.body.credentialId, subject,
      publicKeyJwk: signed.publicKeyJwk, signCount: 0, createdAt: at, updatedAt: at });
    const refused = await send("/complete", {
      ...signed.body, discoverable: true, userHandle: encode(new TextEncoder().encode(subject)),
    });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain(refusal);
    expect(store.findAccountSession("sess_first")).toBeUndefined();
    expect(await store.isHostedOidcSessionRevoked(await hostedIssuerSessionId("sess_first"))).toBe(true);
  }
});
