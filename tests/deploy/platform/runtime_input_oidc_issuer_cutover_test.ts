import { describe, expect, test } from "bun:test";
import { createTakosumiRuntimeInputOidcClientSource } from "../../../deploy/platform/runtime_input_oidc_client_source.ts";
import { derivePublicOidcClientId, runtimeOidcClientDerivationParts } from "../../../deploy/shared/runtime-composition/accounts_oidc_client_registration.ts";
import { capsuleScopeRef } from "../../../contract/capsules.ts";
import { derivePairwiseSubject } from "../../../accounts/service/src/subject.ts";
import type { OidcClientRecord } from "../../../accounts/service/src/store.ts";

const BINDINGS = {
  callbackPath: "/api/auth/callback/takos",
  scopes: ["openid", "profile", "email"],
  issuerBinding: "OIDC_ISSUER",
  clientIdBinding: "OIDC_CLIENT_ID",
  ownerSubjectBinding: "OIDC_OWNER_SUB",
  redirectUriBinding: "OIDC_REDIRECT_URI",
} as const;

const NEW_ISSUER = "https://auth.takos.jp";
const RETAINED_ISSUER = "https://app.takosumi.com";
const PAIRWISE_SECRET = "pairwise-secret-fixture-1234567890";
const DERIVATION_KEY = "derivation-key-fixture-1234567890";
const INSTALLER = "tsub_installer_fixture_1234567890" as const;
const AUTH_OWNER_SUBJECT = "tsub_" + "A".repeat(32);

function makeHarness(existingRecord?: OidcClientRecord) {
  let stored = existingRecord;
  const capsule = {
    id: "cap_oidc_1",
    workspaceId: "ws_oidc_1",
    name: "sample-app",
    installConfigId: "ic_oidc_1",
    installingPrincipalId: INSTALLER,
    status: "active",
  } as never;
  const scopeRef = capsuleScopeRef(capsule);
  const installConfig = {
    id: "ic_oidc_1",
    workspaceId: "ws_oidc_1",
    runtimeBindingMaterialization: {
      contract: "takosumi.runtime-binding-profile/v2",
      oidcClient: BINDINGS,
    },
    installExperience: {
      projections: [
        {
          kind: "oidc_client",
          callbackPath: BINDINGS.callbackPath,
          scopes: [...BINDINGS.scopes],
          variables: {},
        },
      ],
    },
  } as never;
  const authorityCalls: string[] = [];
  const source = createTakosumiRuntimeInputOidcClientSource({
    control: {
      getCapsule: async () => capsule,
      getInstallConfig: async () => installConfig,
      getCapsuleExecutionAuthorityEpoch: async () => 1,
    },
    accounts: {
      findOidcClient: async (id) => (stored?.clientId === id ? stored : undefined),
      findOidcClientForCapsule: async (id) => (stored?.capsuleId === id ? stored : undefined),
      saveOidcClient: async (record) => {
        stored = record;
        return record;
      },
    },
    issuer: NEW_ISSUER,
    retainedIssuer: RETAINED_ISSUER,
    ownerSubjectAuthority: {
      port: {
        ownerSubject: async (req) => {
          authorityCalls.push(req.issuer);
          return AUTH_OWNER_SUBJECT;
        },
      },
    },
    pairwiseSubjectSecret: PAIRWISE_SECRET,
    derivationKey: DERIVATION_KEY,
    capsulePublicOrigin: async () => "https://sample-app.apps.takoserver.com",
  });
  return {
    source,
    authorityCalls,
    getStored: () => stored,
    request: {
      workspaceId: "ws_oidc_1",
      scopeRef,
      capsuleId: "cap_oidc_1",
      installConfigId: "ic_oidc_1",
      profileContract: "takosumi.runtime-binding-profile/v2" as const,
      bindings: BINDINGS,
    },
  };
}

describe("runtime_input_oidc_client_source shared-account issuer cutover", () => {
  test("registers new capsules on newIssuer using ownerSubjectAuthority", async () => {
    const h = makeHarness();
    const materialized = await h.source.materialize(h.request);
    expect(materialized.values.OIDC_ISSUER).toBe(NEW_ISSUER);
    expect(materialized.values.OIDC_OWNER_SUB).toBe(AUTH_OWNER_SUBJECT);
    expect(h.authorityCalls).toEqual([NEW_ISSUER, NEW_ISSUER]);
    expect(h.getStored()?.issuerUrl).toBe(NEW_ISSUER);
  });

  test("preserves retainedIssuer for already-registered capsules without calling ownerSubjectAuthority", async () => {
    const scopeRef = capsuleScopeRef({ id: "cap_oidc_1", workspaceId: "ws_oidc_1" } as never);
    const clientId = await derivePublicOidcClientId(
      DERIVATION_KEY,
      runtimeOidcClientDerivationParts(
        "takosumi.runtime-binding-profile/v2",
        { scopeRef, capsuleId: "cap_oidc_1" },
        "ic_oidc_1",
      ),
    );
    const ownerSubject = await derivePairwiseSubject({
      secret: PAIRWISE_SECRET,
      takosumiSubject: INSTALLER,
      clientId: `sample-app:cap_oidc_1:${clientId}`,
    });
    const h = makeHarness({
      clientId,
      capsuleId: "cap_oidc_1",
      namespacePath: "identity.oidc",
      issuerUrl: RETAINED_ISSUER,
      redirectUris: [`https://sample-app.apps.takoserver.com${BINDINGS.callbackPath}`],
      allowedScopes: [...BINDINGS.scopes],
      tokenEndpointAuthMethod: "none",
      subjectMode: "pairwise",
      ownerSubject,
      activationDigest: "placeholder",
      status: "active",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    } as OidcClientRecord);
    const gen = await h.source.generation(h.request);
    expect(typeof gen).toBe("string");
    expect(h.authorityCalls).toEqual([]);
  });
});
