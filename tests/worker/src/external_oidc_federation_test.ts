import { expect, test } from "bun:test";
import { federatedAssertionForExternalOidcSession } from "../../../worker/src/external_oidc_federation.ts";

test("the external RP forwards only its verified subject and grant to the fixed issuer audience", async () => {
  const calls: unknown[] = [];
  const port = { async issueForHostedSession(input: unknown) { calls.push(input); return "issuer-signed-jwt"; } };
  const identity = { kind: "authenticated" as const, accountId: "tsub_alice", sid: `hsid_${"a".repeat(43)}` };
  const issue = federatedAssertionForExternalOidcSession({ identity, environment: "staging",
    issuer: "https://auth-staging.takos.jp", port });
  expect(issue).toBeDefined();
  const claims = { iss: "https://auth-staging.takos.jp", aud: "https://api-staging.takoserver.com", sub: identity.accountId,
    sid: identity.sid,
    email: "caller-value@example.test", email_verified: true, exp: 9_999_999_999 };
  expect(await issue!(claims)).toBe("issuer-signed-jwt");
  expect(calls).toEqual([{ subject: identity.accountId, sid: identity.sid, audience: "https://api-staging.takoserver.com" }]);
  for (const patch of [
    { iss: "https://auth.takos.jp" }, { aud: "https://api.takoserver.com" }, { sub: "tsub_other" }, { sid: "hsid_other" },
  ]) expect(await issue!({ ...claims, ...patch })).toBe("");
  expect(calls).toHaveLength(1);
  for (const change of [
    { identity: { ...identity, sid: undefined } },
    { identity: { ...identity, accountId: "tsub_other", sid: undefined } },
    { environment: "production" }, { issuer: "https://auth.takos.jp" }, { port: undefined },
  ]) expect(federatedAssertionForExternalOidcSession({ identity, environment: "staging",
    issuer: "https://auth-staging.takos.jp", port, ...change })).toBeUndefined();
});

test("production external RP selects only the production issuer and Host audience", async () => {
  const calls: unknown[] = [];
  const identity = { kind: "authenticated" as const, accountId: "tsub_production_user", sid: `hsid_${"p".repeat(43)}` };
  const port = { async issueForHostedSession(input: unknown) { calls.push(input); return "issuer-signed-production-jwt"; } };
  const issue = federatedAssertionForExternalOidcSession({ identity, environment: "production",
    issuer: "https://auth.takos.jp", port });
  expect(issue).toBeDefined();
  const claims = { iss: "https://auth.takos.jp", aud: "https://api.takoserver.com", sub: identity.accountId, sid: identity.sid };
  expect(await issue!(claims)).toBe("issuer-signed-production-jwt");
  expect(calls).toEqual([{ subject: identity.accountId, sid: identity.sid, audience: "https://api.takoserver.com" }]);
  expect(await issue!({ ...claims, aud: "https://api-staging.takoserver.com" })).toBe("");
  expect(await issue!({ ...claims, iss: "https://auth-staging.takos.jp" })).toBe("");
  expect(calls).toHaveLength(1);
});
