// takos-secret-scan: synthetic — local test fixtures, ephemeral ES256 keys, and fake federated responses only.
import { describe, expect, test } from "bun:test";
import { ACCOUNT_SESSION_COOKIE_NAME } from "../../../../accounts/service/src/account-session.ts";
import { handleControlRoute } from "../../../../accounts/service/src/control-routes.ts";
import type { ControlPlaneOperations } from "../../../../accounts/service/src/control-operations.ts";
import { D1AccountsStore } from "../../../../accounts/service/src/d1-store.ts";
import { signEs256Jwt } from "../../../../accounts/service/src/jwt.ts";
import { InMemoryAccountsStore } from "../../../../accounts/service/src/store.ts";
import {
  createTakoformV1DirectLoginService,
  parseTakoformV1PresetHosts,
  TAKOFORM_V1_DIRECT_LOGIN_AUTH_MODE,
  TAKOFORM_V1_DIRECT_LOGIN_RECIPE_ID,
} from "../../../../core/api/takoform_v1_direct_login.ts";
import { PartitionedSecretBoundaryCrypto } from "../../../../core/adapters/secret-store/memory.ts";
import { StaticSecretConnectionVault } from "../../../../core/adapters/vault/mod.ts";
import { createTakosumiService } from "../../../../core/bootstrap.ts";
import { InMemoryOpenTofuControlStore } from "../../../../core/domains/deploy-control/store.ts";
import { createInMemoryInterfaceStores } from "../../../../core/domains/interfaces/mod.ts";
import { REFERENCE_CREDENTIAL_RECIPES } from "../../../../providers/credential-recipes.generated.ts";
import { REFERENCE_CREDENTIAL_RECIPE_COMPOSITION } from "../../../../providers/registry.ts";
import { SqliteFakeD1 } from "../../../helpers/deploy-control/sqlite_fake_d1.ts";

const ISSUER = "https://accounts.example.test";
const PRESET_HOST = "https://host.example";
const PRESET_AUDIENCE = "https://aud.host.example";
const TEST_STATE_SECRET = "takoform-v1-auto-connect-test-secret-32bytes!";

function decodeBase64Url(segment: string): Uint8Array {
  const padded = segment
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .padEnd(Math.ceil(segment.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function createEs256Signer() {
  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const keyId = "test-es256-kid-1";
  const issueFederatedAssertion = (claims: Record<string, unknown>) =>
    signEs256Jwt({
      header: { alg: "ES256", typ: "JWT", kid: keyId },
      claims,
      privateKey: keyPair.privateKey,
    });
  const verifyJwt = async (token: string) => {
    const parts = token.split(".");
    expect(parts).toHaveLength(3);
    const [encodedHeader, encodedClaims, encodedSig] = parts as [
      string,
      string,
      string,
    ];
    const signingInput = new TextEncoder().encode(
      `${encodedHeader}.${encodedClaims}`,
    );
    const sigBytes = decodeBase64Url(encodedSig);
    const valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      keyPair.publicKey,
      sigBytes.buffer.slice(
        sigBytes.byteOffset,
        sigBytes.byteOffset + sigBytes.byteLength,
      ) as ArrayBuffer,
      signingInput,
    );
    expect(valid).toBe(true);
    return {
      header: JSON.parse(new TextDecoder().decode(decodeBase64Url(encodedHeader))) as Record<string, unknown>,
      claims: JSON.parse(new TextDecoder().decode(decodeBase64Url(encodedClaims))) as Record<string, unknown>,
    };
  };
  return { keyId, issueFederatedAssertion, verifyJwt };
}

async function createHarness(options: {
  readonly store: InMemoryAccountsStore | D1AccountsStore;
  readonly presetsJson: string;
}) {
  const presets = parseTakoformV1PresetHosts(options.presetsJson);
  const directLogin = createTakoformV1DirectLoginService({
    stateSecret: TEST_STATE_SECRET,
    credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
    presets,
  });
  const recipeById = new Map(
    REFERENCE_CREDENTIAL_RECIPES.map((recipe) => [recipe.id, recipe]),
  );
  const controlStore = new InMemoryOpenTofuControlStore();
  const secretCrypto = new PartitionedSecretBoundaryCrypto({
    globalPassphrase: TEST_STATE_SECRET,
  });
  const vault = new StaticSecretConnectionVault({
    store: controlStore,
    crypto: secretCrypto,
    credentialRecipeResolver: (id) => recipeById.get(id),
    driverRegistry: undefined,
  });
  const service = await createTakosumiService({
    ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_ENVIRONMENT: "test", TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: controlStore,
    opentofuConnectionVault: vault,
    interfaceStores: createInMemoryInterfaceStores(),
    takoformV1DirectLogin: directLogin,
  });
  const baseOperations = service.operations as unknown as ControlPlaneOperations;
  const operations: ControlPlaneOperations = {
    ...baseOperations,
    testConnection: async (id) => {
      const conn = await controlStore.getConnection(id);
      if (conn) {
        await controlStore.putConnection({
          ...conn,
          status: "verified",
          updatedAt: new Date().toISOString(),
        });
      }
      return {
        connectionId: id,
        status: "verified",
        checkedAt: new Date().toISOString(),
        message: "Verified",
      };
    },
  };

  const subject = "tsub_autoconnect_alice";
  const sessionId = "sess_autoconnect_alice";
  const now = Date.now();
  await options.store.saveAccount({
    subject,
    email: "alice@example.test",
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
  await options.store.saveAccountSession({
    sessionId,
    subject,
    createdAt: now,
    expiresAt: now + 300_000,
  });

  return { subject, sessionId, operations, vault };
}

describe("Operator preset autoConnect federated login hook", () => {
  test("auto-connects once with verifiable 60s ES256 JWT + jti, deduplicates concurrent requests, and stays dismissed after user revokes (InMemory & D1)", async () => {
    for (const mode of ["memory", "d1"] as const) {
      const store =
        mode === "d1"
          ? new D1AccountsStore(new SqliteFakeD1())
          : new InMemoryAccountsStore();
      const { subject, sessionId, operations, vault } = await createHarness({
        store,
        presetsJson: JSON.stringify([
          {
            id: "hosted-default",
            label: "Hosted Default Host",
            endpoint: PRESET_HOST,
            defaultAllowanceLimit: "1.50",
            defaultAllowanceWindow: "utc-month",
            autoConnect: true,
            federatedAudience: PRESET_AUDIENCE,
          },
        ]),
      });
      const signer = await createEs256Signer();

      const federatedCalls: Array<{
        readonly url: string;
        readonly method: string;
        readonly redirect?: RequestRedirect;
        readonly body: Record<string, unknown>;
      }> = [];
      let releaseFirstFetch!: () => void;
      const firstFetchGate = new Promise<void>((resolve) => {
        releaseFirstFetch = resolve;
      });
      const federatedLoginFetch: typeof fetch = async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        federatedCalls.push({
          url,
          method: (init?.method ?? "GET").toUpperCase(),
          redirect: init?.redirect,
          body,
        });
        await firstFetchGate;
        return new Response(
          JSON.stringify({
            credential: {
              scheme: "Bearer",
              token: `tf1_federated_token_${mode}`,
              expiresAt: "2027-01-01T00:00:00.000Z",
            },
            allowance: { id: `allow_${mode}_1` },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };

      const callControl = (path: string, method = "GET") =>
        handleControlRoute({
          request: new Request(`${ISSUER}${path}`, {
            method,
            headers: {
              cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=${sessionId}`,
            },
          }),
          url: new URL(`${ISSUER}${path}`),
          store,
          issuer: ISSUER,
          operations,
          issueFederatedAssertion: signer.issueFederatedAssertion,
          federatedLoginFetch,
        });

      // Fire 3 concurrent requests across connections, provider-connections, and dashboard/bootstrap.
      // Single-flight dedup must produce EXACTLY 1 federated POST and 1 saved connection.
      const p1 = callControl("/api/v1/connections");
      const p2 = callControl("/api/v1/provider-connections");
      const p3 = callControl("/api/v1/dashboard/bootstrap");
      // Allow microtasks to enter single-flight before releasing the remote response.
      await new Promise((resolve) => setTimeout(resolve, 25));
      releaseFirstFetch();

      const [res1, res2, res3] = await Promise.all([p1, p2, p3]);
      expect(res1?.status).toBe(200);
      expect(res2?.status).toBe(200);
      expect(res3?.status).toBe(200);
      expect(federatedCalls).toHaveLength(1);

      const call = federatedCalls[0]!;
      expect(call.url).toBe(`${PRESET_HOST}/takoform/v1/login/federated`);
      expect(call.method).toBe("POST");
      expect(call.redirect).toBe("manual");
      expect(call.body.label).toBe("Hosted Default Host");
      expect(call.body.allowance).toEqual({
        limit: "1.50",
        window: "utc-month",
      });
      const verified = await signer.verifyJwt(String(call.body.assertion));
      expect(verified.header).toEqual({
        alg: "ES256",
        typ: "JWT",
        kid: signer.keyId,
      });
      expect(verified.claims.iss).toBe(ISSUER);
      expect(verified.claims.aud).toBe(PRESET_AUDIENCE);
      expect(verified.claims.sub).toBe(subject);
      expect(verified.claims.email).toBe("alice@example.test");
      expect(verified.claims.email_verified).toBe(true);
      expect(typeof verified.claims.jti).toBe("string");
      expect((verified.claims.jti as string).length).toBeGreaterThanOrEqual(16);
      expect(
        Number(verified.claims.exp) - Number(verified.claims.iat),
      ).toBe(60);

      const body1 = (await res1!.json()) as {
        connections: Array<{
          id: string;
          scope: string;
          status: string;
          displayName?: string;
          expiresAt?: string;
          credentialRecipe?: { id: string; authMode: string };
        }>;
      };
      expect(body1.connections).toHaveLength(1);
      const saved = body1.connections[0]!;
      expect(saved.scope).toBe("personal");
      expect(saved.status).toBe("verified");
      expect(saved.displayName).toBe("Hosted Default Host");
      expect(saved.expiresAt).toBe("2027-01-01T00:00:00.000Z");
      expect(saved.credentialRecipe?.id).toBe(TAKOFORM_V1_DIRECT_LOGIN_RECIPE_ID);
      expect(saved.credentialRecipe?.authMode).toBe(
        TAKOFORM_V1_DIRECT_LOGIN_AUTH_MODE,
      );

      // Verify stored scopeHints.providerSettings + decrypted execution env vars.
      const storedConnection = await operations.getConnection(saved.id);
      expect(storedConnection.scopeHints?.providerSettings).toEqual({
        endpoint: PRESET_HOST,
        presetId: "hosted-default",
      });
      expect(storedConnection.scopeHints?.providerConfig).toBeUndefined();
      const minted = await vault.mintForCapsuleProviderBindings(
        "ws_autoconnect_check",
        [
          {
            provider: "registry.opentofu.org/takos-inc/edge",
            connectionId: saved.id,
          },
        ],
        { phase: "plan", capsuleOwnerAccountId: subject },
      );
      expect(minted.env.TAKOFORM_ENDPOINT).toBe(PRESET_HOST);
      expect(minted.env.TAKOFORM_TOKEN).toBe(`tf1_federated_token_${mode}`);
      expect(minted.env.TAKOFORM_ALLOWANCE_ID).toBe(`allow_${mode}_1`);

      // Subsequent list call does NOT call federated endpoint again.
      const repeat = await callControl("/api/v1/connections");
      expect(repeat?.status).toBe(200);
      expect(federatedCalls).toHaveLength(1);

      // User explicitly deletes (revokes) the auto-connected preset -> records dismissal.
      const revokeRes = await callControl(
        `/api/v1/connections/${saved.id}/revoke`,
        "POST",
      );
      expect(revokeRes?.status).toBe(204);
      expect(
        await store.isAutoConnectPresetDismissed(subject, "hosted-default"),
      ).toBe(true);
      // Dismissal is strictly scoped per (subject, presetId).
      expect(
        await store.isAutoConnectPresetDismissed(subject, "other-preset"),
      ).toBe(false);
      expect(
        await store.isAutoConnectPresetDismissed("tsub_other_user", "hosted-default"),
      ).toBe(false);

      // Subsequent list calls stay empty and NEVER zombie-recreate the deleted preset!
      const afterDelete1 = await callControl("/api/v1/connections");
      const afterDelete2 = await callControl("/api/v1/provider-connections");
      expect(afterDelete1?.status).toBe(200);
      expect(afterDelete2?.status).toBe(200);
      const afterJson = (await afterDelete1!.json()) as {
        connections: Array<{ status: string }>;
      };
      expect(
        afterJson.connections.filter((c) => c.status !== "revoked"),
      ).toHaveLength(0);
      expect(federatedCalls).toHaveLength(1);
    }
  });

  test("fails soft on missing signing key, remote 500, redirect, timeout, and scoped credentials", async () => {
    const store = new InMemoryAccountsStore();
    const { subject, sessionId, operations } = await createHarness({
      store,
      presetsJson: JSON.stringify([
        {
          id: "auto-default",
          label: "Auto Host",
          endpoint: PRESET_HOST,
          autoConnect: true,
        },
      ]),
    });
    const signer = await createEs256Signer();

    let remoteCalls = 0;
    const callList = (opts: {
      readonly issueFederatedAssertion?: (
        claims: Record<string, unknown>,
      ) => Promise<string>;
      readonly federatedLoginFetch?: typeof fetch;
      readonly headers?: Record<string, string>;
    }) =>
      handleControlRoute({
        request: new Request(`${ISSUER}/api/v1/connections`, {
          method: "GET",
          headers: opts.headers ?? {
            cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=${sessionId}`,
          },
        }),
        url: new URL(`${ISSUER}/api/v1/connections`),
        store,
        issuer: ISSUER,
        operations,
        ...(opts.issueFederatedAssertion
          ? { issueFederatedAssertion: opts.issueFederatedAssertion }
          : {}),
        ...(opts.federatedLoginFetch
          ? { federatedLoginFetch: opts.federatedLoginFetch }
          : {}),
      });

    // 1. Missing signing key (e.g. self-host): returns 200 with 0 outbound calls.
    const noKeyRes = await callList({
      federatedLoginFetch: async () => {
        remoteCalls += 1;
        return new Response("{}", { status: 200 });
      },
    });
    expect(noKeyRes?.status).toBe(200);
    expect(remoteCalls).toBe(0);

    // 2. Remote 500 error: returns 200 with empty connections list.
    const errRes = await callList({
      issueFederatedAssertion: signer.issueFederatedAssertion,
      federatedLoginFetch: async () => {
        remoteCalls += 1;
        return new Response("internal error", { status: 500 });
      },
    });
    expect(errRes?.status).toBe(200);
    expect(((await errRes!.json()) as { connections: unknown[] }).connections).toEqual([]);
    expect(remoteCalls).toBe(1);

    // 3. Remote 302 redirect: rejected cleanly without following redirect.
    const redirRes = await callList({
      issueFederatedAssertion: signer.issueFederatedAssertion,
      federatedLoginFetch: async () => {
        remoteCalls += 1;
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example/steal" },
        });
      },
    });
    expect(redirRes?.status).toBe(200);
    expect(((await redirRes!.json()) as { connections: unknown[] }).connections).toEqual([]);
    expect(remoteCalls).toBe(2);

    // 4. Remote network error / abort: fails soft with 200.
    const netErrRes = await callList({
      issueFederatedAssertion: signer.issueFederatedAssertion,
      federatedLoginFetch: async () => {
        remoteCalls += 1;
        throw new DOMException("The operation was aborted.", "AbortError");
      },
    });
    expect(netErrRes?.status).toBe(200);
    expect(((await netErrRes!.json()) as { connections: unknown[] }).connections).toEqual([]);
    expect(remoteCalls).toBe(3);

    // 5. Personal Access Token (non-session credential) does NOT trigger auto-connect.
    const patSecret = "tkp_test_autoconnect_pat_secret";
    await store.savePersonalAccessToken(patSecret, {
      tokenId: "pat_autoconnect_1",
      tokenPrefix: "tkp_test",
      subject,
      name: "ci-pat",
      scopes: ["read"],
      createdAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    const patRes = await callList({
      headers: { authorization: `Bearer ${patSecret}` },
      issueFederatedAssertion: signer.issueFederatedAssertion,
      federatedLoginFetch: async () => {
        remoteCalls += 1;
        return new Response(JSON.stringify({ token: "should_not_run" }), {
          status: 200,
        });
      },
    });
    expect(patRes?.status).toBe(200);
    expect(remoteCalls).toBe(3);
  });
});
