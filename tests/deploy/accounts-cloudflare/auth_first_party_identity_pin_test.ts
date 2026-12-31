import { expect, test } from "bun:test";
import {
  AUTH_PRODUCTION_HOSTED_CLIENT,
  AUTH_PRODUCTION_ISSUER,
  AUTH_STAGING_HOSTED_CLIENT,
  AUTH_STAGING_ISSUER,
  resolveAuthTarget,
} from "../../../deploy/accounts-cloudflare/src/auth-target.ts";

test("official issuer composition pins first-party consent to its own shared identity RP", () => {
  for (const [environment, issuer, client] of [
    ["staging", AUTH_STAGING_ISSUER, AUTH_STAGING_HOSTED_CLIENT],
    ["production", AUTH_PRODUCTION_ISSUER, AUTH_PRODUCTION_HOSTED_CLIENT],
  ] as const) {
    const target = resolveAuthTarget({TAKOSUMI_ENVIRONMENT:environment});
    expect(target.firstPartyIdentityConsent).toEqual({
      kind:"first-party-identity", issuer,
      clientId:client.clientId, redirectUri:client.redirectUris[0],
    });
    expect(target.clients.find((candidate) => candidate.clientId === client.clientId)?.redirectUris)
      .toEqual([client.redirectUris[0]]);
  }
});
