import { decode, verifyWithJwks } from "hono/jwt";

/** Access protects only the narrow Runner transport entrance. The private
 * owner and execution Workers retain their own Run, lease and cost checks. */
export interface RunnerAccessAudience {
  readonly issuer: string;
  readonly audience: string;
  readonly clientId: string;
}

const TEAM_ISSUER = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/u;
const AUDIENCE = /^[A-Za-z0-9_-]{1,128}$/u;
const CLIENT_ID = /^[A-Za-z0-9._-]{1,256}$/u;
const KID = /^[A-Za-z0-9_-]{1,128}$/u;
const TOKEN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u;
const MAX_TOKEN_BYTES = 16 * 1024;
const MAX_JWKS_BYTES = 32 * 1024;
const MAX_KEYS = 4;
const JWKS_TIMEOUT_MS = 3_000;
const JWKS_CACHE_MS = 5 * 60_000;
const UNKNOWN_KID_RECHECK_MS = 10_000;
type SigningKeys = NonNullable<Parameters<typeof verifyWithJwks>[1]["keys"]>;
let cachedKeys: { readonly issuer: string; readonly fetcher: typeof fetch;
  readonly keys: SigningKeys; readonly until: number } | undefined;
let unknownKidCooldown: { readonly issuer: string; readonly fetcher: typeof fetch;
  readonly until: number } | undefined;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function boundedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (signal.aborted || response.status !== 200 || response.redirected || response.type === "opaqueredirect" ||
    response.headers.has("location") || response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new Error("Access signing keys unavailable");
  }
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > MAX_JWKS_BYTES)) {
    throw new Error("Access signing keys unavailable");
  }
  if (!response.body) throw new Error("Access signing keys unavailable");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      if (signal.aborted) throw new Error("Access signing keys unavailable");
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > MAX_JWKS_BYTES) throw new Error("Access signing keys unavailable");
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  if (signal.aborted) throw new Error("Access signing keys unavailable");
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

function verifiedKeys(value: unknown): SigningKeys {
  if (!record(value) || !Array.isArray(value.keys) ||
    value.keys.length < 1 || value.keys.length > MAX_KEYS) throw new Error("Invalid Access signing keys");
  const seen = new Set<string>();
  return value.keys.map((entry: unknown) => {
    if (!record(entry) || typeof entry.kid !== "string" || !KID.test(entry.kid) ||
      seen.has(entry.kid) || entry.kty !== "RSA" || entry.alg !== "RS256" ||
      entry.use !== "sig" || entry.e !== "AQAB" ||
      typeof entry.n !== "string" || !/^[A-Za-z0-9_-]{342,684}$/u.test(entry.n) ||
      ["d", "p", "q", "dp", "dq", "qi", "oth", "k"].some((name) => name in entry) ||
      (entry.key_ops !== undefined &&
        (!Array.isArray(entry.key_ops) || entry.key_ops.length !== 1 || entry.key_ops[0] !== "verify"))) {
      throw new Error("Invalid Access signing keys");
    }
    seen.add(entry.kid);
    return { kid: entry.kid, kty: "RSA", alg: "RS256", use: "sig", e: "AQAB", n: entry.n };
  });
}

/** One issuer's public keys only. A missed kid prompts one bounded fresh read;
 * failure drops the old keys, while a brief cooldown limits random-kid probes.
 * No in-flight request or failure is cached as a successful verification. */
async function keysFor(issuer: string, kid: string, fetcher: typeof fetch): Promise<SigningKeys | undefined> {
  const now = Date.now();
  const prior = cachedKeys?.issuer === issuer && cachedKeys.fetcher === fetcher && cachedKeys.until > now
    ? cachedKeys : undefined;
  if (prior?.keys.some((key) => key.kid === kid)) return prior.keys;
  if (unknownKidCooldown?.issuer === issuer && unknownKidCooldown.fetcher === fetcher &&
    unknownKidCooldown.until > now) return undefined;
  if (prior) unknownKidCooldown = { issuer, fetcher, until: now + UNKNOWN_KID_RECHECK_MS };
  cachedKeys = undefined;
  const url = `${issuer}/cdn-cgi/access/certs`;
  const signal = AbortSignal.timeout(JWKS_TIMEOUT_MS);
  try {
    const response = await fetcher(url, {
      method: "GET", redirect: "manual", cache: "no-store", signal,
      headers: { accept: "application/json" },
    });
    if (response.url && response.url !== url) return undefined;
    const keys = verifiedKeys(await boundedJson(response, signal));
    if (signal.aborted) return undefined;
    cachedKeys = { issuer, fetcher, keys, until: Date.now() + JWKS_CACHE_MS };
    return keys;
  } catch {
    return undefined;
  }
}

/** Validate Cloudflare's service-token application assertion before forwarding
 * a request. It never accepts a browser cookie, token-selected key URL or
 * origin, and does not itself authorize a Runner operation or route. */
export async function verifyRunnerAccessAssertion(
  request: Request,
  expected: RunnerAccessAudience,
  fetchKeys: typeof fetch = fetch,
): Promise<boolean> {
  try {
    if (!TEAM_ISSUER.test(expected.issuer) || !AUDIENCE.test(expected.audience) ||
      !CLIENT_ID.test(expected.clientId)) return false;
    const token = request.headers.get("cf-access-jwt-assertion");
    if (!token || token.length > MAX_TOKEN_BYTES || !TOKEN.test(token)) return false;
    const untrusted = decode(token);
    const header: unknown = untrusted.header;
    if (!record(header) || header.alg !== "RS256" || header.typ !== "JWT" ||
      typeof header.kid !== "string" || !KID.test(header.kid) ||
      Object.keys(header).some((name) => !["alg", "kid", "typ"].includes(name))) return false;

    // The issuer is operator-pinned, never selected from an unverified JWT.
    const keys = await keysFor(expected.issuer, header.kid, fetchKeys);
    if (!keys) return false;
    if (keys.filter((key) => key.kid === header.kid).length !== 1) return false;
    const claims = await verifyWithJwks(token, {
      keys, allowedAlgorithms: ["RS256"],
      verification: { iss: expected.issuer, aud: expected.audience, typ: "JWT" },
    });
    const now = Math.floor(Date.now() / 1000);
    return claims.type === "app" && claims.sub === "" &&
      claims.common_name === expected.clientId &&
      Array.isArray(claims.aud) && claims.aud.length === 1 && claims.aud[0] === expected.audience &&
      Number.isSafeInteger(claims.iat) && Number.isSafeInteger(claims.exp) &&
      claims.iat! <= now && claims.exp! > now && claims.exp! > claims.iat! &&
      (claims.nbf === undefined || (Number.isSafeInteger(claims.nbf) && claims.nbf <= now));
  } catch {
    return false;
  }
}
