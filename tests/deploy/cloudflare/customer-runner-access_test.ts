import { expect, test } from "bun:test";
import {
  verifyRunnerAccessAssertion,
  type RunnerAccessAudience,
} from "../../../deploy/cloudflare/customer-runner-access.ts";

const expected: RunnerAccessAudience = {
  issuer: "https://runner-fixture.cloudflareaccess.com",
  audience: "a".repeat(64),
  clientId: "b".repeat(32) + ".access",
};
const headerName = "Cf-Access-Jwt-Assertion";
const encoder = new TextEncoder();

function encoded(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

async function keyPair(kid: string) {
  const pair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { kid, privateKey: pair.privateKey,
    publicKey: { kid, kty: "RSA", alg: "RS256", use: "sig", e: jwk.e, n: jwk.n } };
}

async function assertion(
  signer: Awaited<ReturnType<typeof keyPair>>,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = { alg: "RS256", kid: signer.kid, typ: "JWT" },
): Promise<string> {
  const body = `${encoded(header)}.${encoded(claims)}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", signer.privateKey, encoder.encode(body));
  return `${body}.${Buffer.from(signature).toString("base64url")}`;
}

function claims() {
  const now = Math.floor(Date.now() / 1000);
  return { type: "app", aud: [expected.audience], iss: expected.issuer,
    common_name: expected.clientId, sub: "", iat: now - 10, nbf: now - 10, exp: now + 120 };
}

function request(token?: string, cookie?: string) {
  return new Request("https://runner.example.test/v1/tasks/inspect", {
    headers: { ...(token ? { [headerName]: token } : {}), ...(cookie ? { cookie } : {}) },
  });
}

test("Access service assertion requires the pinned key URL, RS256 signature and exact service claims", async () => {
  const key = await keyPair("first-key");
  const queried: string[] = [];
  const keys = (async (input: RequestInfo | URL, init?: RequestInit) => {
    queried.push(String(input));
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("manual");
    expect(init?.cache).toBe("no-store");
    return Response.json({ keys: [key.publicKey] });
  }) as typeof fetch;
  const good = await assertion(key, claims());
  expect(await verifyRunnerAccessAssertion(request(good), expected, keys)).toBe(true);
  expect(queried).toEqual([`${expected.issuer}/cdn-cgi/access/certs`]);
  expect(await verifyRunnerAccessAssertion(request(good), expected, keys)).toBe(true);
  expect(queried).toHaveLength(1); // Short-lived public-key cache, no request Promise sharing.
  expect(await verifyRunnerAccessAssertion(request(undefined, `CF_Authorization=${good}`), expected, keys)).toBe(false);
  expect(await verifyRunnerAccessAssertion(request(good + "extra"), expected, keys)).toBe(false);

  for (const changed of [
    { aud: [expected.audience, "other"] }, { aud: "other" },
    { iss: "https://other.cloudflareaccess.com" }, { common_name: "another.access" },
    { sub: "human" }, { type: "org" }, { exp: undefined }, { iat: undefined },
    { exp: Math.floor(Date.now() / 1000) - 1 },
    { nbf: Math.floor(Date.now() / 1000) + 60 },
  ]) {
    expect(await verifyRunnerAccessAssertion(request(await assertion(key, { ...claims(), ...changed })), expected, keys)).toBe(false);
  }
  const signedWithKeyUrl = await assertion(key, claims(), { alg: "RS256", kid: key.kid, typ: "JWT",
    jku: "https://attacker.example.test/keys" });
  expect(await verifyRunnerAccessAssertion(request(signedWithKeyUrl), expected, keys)).toBe(false);
  expect(await verifyRunnerAccessAssertion(request(good), { ...expected,
    issuer: "https://runner-fixture.cloudflareaccess.com.attacker.test" }, keys)).toBe(false);
  expect(queried).toHaveLength(1);
});

test("Access key rotation uses current and previous JWKS keys, throttles missed kid and never falls back after failed refresh", async () => {
  const first = await keyPair("rotation-first");
  const second = await keyPair("rotation-second");
  let calls = 0;
  let unavailable = false;
  const keys = (async () => {
    calls++;
    return unavailable ? new Response(null, { status: 503 })
      : Response.json({ keys: calls === 1 ? [first.publicKey] : [first.publicKey, second.publicKey] });
  }) as typeof fetch;
  const firstToken = await assertion(first, claims());
  const secondToken = await assertion(second, claims());
  expect(await verifyRunnerAccessAssertion(request(firstToken), expected, keys)).toBe(true);
  expect(await verifyRunnerAccessAssertion(request(secondToken), expected, keys)).toBe(true);
  expect(calls).toBe(2);
  const third = await keyPair("unlisted-third");
  expect(await verifyRunnerAccessAssertion(request(await assertion(third, claims())), expected, keys)).toBe(false);
  expect(calls).toBe(2); // Unknown-kid rechecks are bounded after rotation.
  // A different fetcher models the next deployment's isolated issuer cache.
  let failedCalls = 0;
  const failing = (async () => {
    failedCalls++;
    return failedCalls === 1 ? Response.json({ keys: [first.publicKey] })
      : new Response(null, { status: 503 });
  }) as typeof fetch;
  expect(await verifyRunnerAccessAssertion(request(firstToken), expected, failing)).toBe(true);
  expect(await verifyRunnerAccessAssertion(request(secondToken), expected, failing)).toBe(false);
  expect(await verifyRunnerAccessAssertion(request(firstToken), expected, failing)).toBe(false);
  expect(failedCalls).toBe(2);
});

test("Access JWKS rejects redirects, private or duplicate keys, oversized bodies, and malformed configured issuer", async () => {
  const key = await keyPair("jwks-reject");
  const token = await assertion(key, claims());
  const reply = (body: unknown) => (async () => Response.json(body)) as typeof fetch;
  expect(await verifyRunnerAccessAssertion(request(token), expected, reply({ keys: [key.publicKey, key.publicKey] }))).toBe(false);
  expect(await verifyRunnerAccessAssertion(request(token), expected, reply({ keys: [{ ...key.publicKey, d: "private" }] }))).toBe(false);
  expect(await verifyRunnerAccessAssertion(request(token), expected, reply({ keys: Array(5).fill(key.publicKey) }))).toBe(false);
  expect(await verifyRunnerAccessAssertion(request(token), expected,
    (async () => new Response("x".repeat(33_000), { headers: { "content-type": "application/json" } })) as typeof fetch)).toBe(false);
  expect(await verifyRunnerAccessAssertion(request(token), expected,
    (async () => Response.redirect("https://other.example.test/certs")) as typeof fetch)).toBe(false);
  expect(await verifyRunnerAccessAssertion(request(token), expected,
    (async () => Response.json({ keys: [key.publicKey] }, {
      headers: { location: "https://other.example.test/certs" },
    })) as typeof fetch)).toBe(false);
  let fetched = false;
  expect(await verifyRunnerAccessAssertion(request(token), { ...expected,
    issuer: "http://runner-fixture.cloudflareaccess.com" }, (async () => { fetched = true; return Response.json({}); }) as typeof fetch)).toBe(false);
  expect(fetched).toBe(false);
});
