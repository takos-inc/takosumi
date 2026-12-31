import {
  EXTERNAL_OIDC_SESSION_COOKIE, EXTERNAL_OIDC_TX_COOKIE,
  clearExternalOidcJwksCache, handleExternalOidcRoute, resolveExternalOidcConfig,
} from "../../../worker/src/external_oidc_rp.ts";

export const syntheticExportOidc = {
  origin: "https://app.takosumi.com",
  issuer: "https://auth.takos.jp",
  clientId: "takosumi-hosted-production-v1",
  clientSecret: "synthetic-client-secret-".repeat(2),
  sessionSecret: "synthetic-export-session-secret-".repeat(2),
  subject: "tsub_export_owner",
  sid: `hsid_${"a".repeat(43)}`,
} as const;

function cookie(response: Response, name: string) {
  return response.headers.getSetCookie().find(value => value.startsWith(name + "="))?.split(";")[0];
}
function encoded(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/** Synthetic signing authority; the mocked fetch accepts only the two local
 * OIDC endpoints and never contacts the named public issuer. */
export async function issueSyntheticExportRpCookie() {
  const { origin, issuer, clientId, clientSecret, sessionSecret, subject, sid } = syntheticExportOidc;
  clearExternalOidcJwksCache();
  const config = resolveExternalOidcConfig({
    TAKOSUMI_ENVIRONMENT: "production", TAKOSUMI_SHARED_AUTH_PROFILE: "shared-account",
    TAKOSUMI_SHARED_AUTH_ORIGIN: origin, TAKOSUMI_SHARED_AUTH_ISSUER: issuer,
    TAKOSUMI_ACCOUNTS_ISSUER: issuer, TAKOSUMI_SHARED_AUTH_CLIENT_ID: clientId,
    TAKOSUMI_SHARED_AUTH_CLIENT_SECRET: clientSecret, TAKOSUMI_SHARED_AUTH_SESSION_SECRET: sessionSecret,
  });
  const now = Date.now();
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "export-kid", use: "sig", alg: "ES256" };
  const login = (await handleExternalOidcRoute(new Request(origin + "/auth/oidc/login"), config, { now: () => now }))!;
  if (login.status !== 302) throw Error("synthetic RP login failed");
  const authorize = new URL(login.headers.get("location")!);
  const transaction = cookie(login, EXTERNAL_OIDC_TX_COOKIE);
  if (!transaction) throw Error("synthetic RP transaction missing");
  const nonce = authorize.searchParams.get("nonce");
  if (!nonce) throw Error("synthetic RP nonce missing");
  const token = async () => {
    const header = encoded({ alg: "ES256", typ: "JWT", kid: "export-kid" });
    const claims = encoded({ iss: issuer, aud: clientId, sub: subject, sid, nonce,
      iat: Math.floor(now / 1000), exp: Math.floor(now / 1000) + 300 });
    const input = `${header}.${claims}`;
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(input));
    return `${input}.${Buffer.from(signature).toString("base64url")}`;
  };
  const fetchImpl: typeof fetch = async input => {
    const url = String(input);
    if (url === issuer + "/oauth/jwks") return Response.json({ keys: [jwk] });
    if (url === issuer + "/oauth/token") return Response.json({ access_token: "synthetic", id_token: await token() });
    throw Error("unexpected synthetic OIDC endpoint");
  };
  const callback = (await handleExternalOidcRoute(new Request(origin + "/auth/oidc/callback?code=synthetic&state=" +
    encodeURIComponent(authorize.searchParams.get("state")!), { headers: { cookie: transaction } }),
  config, { now: () => now, fetchImpl }))!;
  if (callback.status !== 302) throw Error("synthetic RP callback failed");
  const sessionCookie = cookie(callback, EXTERNAL_OIDC_SESSION_COOKIE);
  if (!sessionCookie) throw Error("synthetic RP session missing");
  return { config, now, sessionCookie };
}
