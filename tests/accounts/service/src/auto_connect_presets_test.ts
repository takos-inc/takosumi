// takos-secret-scan: synthetic — local test fixtures, ephemeral ES256 keys, and fake federated responses only.
import { describe, expect, test } from "bun:test";
import { ACCOUNT_SESSION_COOKIE_NAME } from "../../../../accounts/service/src/account-session.ts";
import {
  handleAuthenticatedControlRoute,
  handleControlRoute,
} from "../../../../accounts/service/src/control-routes.ts";
import {
  connectionMatchesAutoConnectPreset,
  ensureAutoConnectedTakoformPresets,
  FEDERATED_AUTO_CONNECT_COOLDOWN_MS,
  FEDERATED_AUTO_CONNECT_TIMEOUT_COOLDOWN_MS,
  FEDERATED_AUTO_CONNECT_TIMEOUT_MS,
} from "../../../../accounts/service/src/control/connections.ts";
import type { ProviderConnection } from "takosumi-contract/connections";
import type { ControlPlaneOperations } from "../../../../accounts/service/src/control-operations.ts";
import { D1AccountsStore } from "../../../../accounts/service/src/d1-store.ts";
import { signEs256Jwt } from "../../../../accounts/service/src/jwt.ts";
import { InMemoryAccountsStore } from "../../../../accounts/service/src/store.ts";
import { handlePlatformSharedAuthControlRequest } from "../../../../deploy/platform/worker.ts";
import {
  federatedAssertionIssuerFromEnv,
  type CloudflareWorkerEnv as AccountsCloudflareWorkerEnv,
} from "../../../../deploy/accounts-cloudflare/src/handler.ts";
import type { CloudflareWorkerEnv } from "../../../../worker/src/bindings.ts";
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
      header: JSON.parse(
        new TextDecoder().decode(decodeBase64Url(encodedHeader)),
      ) as Record<string, unknown>,
      claims: JSON.parse(
        new TextDecoder().decode(decodeBase64Url(encodedClaims)),
      ) as Record<string, unknown>,
    };
  };
  return { keyId, issueFederatedAssertion, verifyJwt };
}

async function buildOperations(options: {
  readonly presetsJson: string;
  readonly controlStore?: InMemoryOpenTofuControlStore;
  readonly allowedProviders?: readonly string[];
  readonly maxConnections?: number;
  readonly currentConnections?: number;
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
  const controlStore = options.controlStore ?? new InMemoryOpenTofuControlStore();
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
    ...(options.allowedProviders !== undefined
      ? { allowedProviders: options.allowedProviders }
      : {}),
    ...(options.maxConnections !== undefined
      ? {
          getRunQuotaStatus: async () => ({
            active: 0,
            usedToday: 0,
            usedMonth: 0,
            resources: {
              capsules: 0,
              sources: 0,
              connections: options.currentConnections ?? 0,
              maxConnections: options.maxConnections,
            },
          }),
        }
      : {}),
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
  return { operations, vault, controlStore };
}

async function createHarness(options: {
  readonly store: InMemoryAccountsStore | D1AccountsStore;
  readonly presetsJson: string;
  readonly subject?: string;
  readonly sessionId?: string;
  readonly email?: string;
  readonly allowedProviders?: readonly string[];
  readonly maxConnections?: number;
  readonly currentConnections?: number;
}) {
  const { operations, vault, controlStore } = await buildOperations({
    presetsJson: options.presetsJson,
    allowedProviders: options.allowedProviders,
    maxConnections: options.maxConnections,
    currentConnections: options.currentConnections,
  });

  const subject = options.subject ?? "tsub_autoconnect_alice";
  const sessionId = options.sessionId ?? "sess_autoconnect_alice";
  const now = Date.now();
  await options.store.saveAccount({
    subject,
    email: options.email ?? "alice@example.test",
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

  return { subject, sessionId, operations, vault, controlStore };
}

describe("Operator preset autoConnect federated login hook", () => {
  test("a stale saved Host cannot suppress a same-name or same-id preset", () => {
    const preset = { id: "current", label: "Takoserver Rehearsal", endpoint: PRESET_HOST };
    const connection = {
      scope: "personal", displayName: preset.label,
      credentialRecipe: { id: TAKOFORM_V1_DIRECT_LOGIN_RECIPE_ID },
      scopeHints: { providerSettings: { presetId: preset.id, endpoint: "https://old.example.test" } },
    } as ProviderConnection;
    expect(connectionMatchesAutoConnectPreset(connection, preset)).toBe(false);
    expect(connectionMatchesAutoConnectPreset({ ...connection,
      scopeHints: { providerSettings: { presetId: preset.id, endpoint: PRESET_HOST } },
    }, preset)).toBe(true);
    expect(connectionMatchesAutoConnectPreset({ ...connection,
      scopeHints: { providerSettings: { presetId: preset.id, endpoint: "not-a-url" } },
    }, preset)).toBe(false);
  });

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
      const firstFetchStarted = Promise.withResolvers<void>();
      const firstFetchGate = Promise.withResolvers<void>();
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
        firstFetchStarted.resolve();
        await firstFetchGate.promise;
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

      const bootstrapBefore = await callControl("/api/v1/dashboard/bootstrap");
      expect(bootstrapBefore?.status).toBe(200);
      expect(federatedCalls).toHaveLength(0);

      // Connection readers share a single POST; bootstrap can complete while it is pending.
      const p1 = callControl("/api/v1/connections");
      const p2 = callControl("/api/v1/provider-connections");
      try {
        await firstFetchStarted.promise;
        expect((await callControl("/api/v1/dashboard/bootstrap"))?.status).toBe(200);
      } finally {
        firstFetchGate.resolve();
      }
      const [res1, res2] = await Promise.all([p1, p2]);
      expect(res1?.status).toBe(200);
      expect(res2?.status).toBe(200);
      expect(federatedCalls).toHaveLength(1);

      const call = federatedCalls[0]!;
      expect(call.url).toBe(`${PRESET_HOST}/takoform/v1/login/federated`);
      expect(call.method).toBe("POST");
      expect(call.redirect).toBe("manual");
      expect(call.body.label).toBe("Hosted Default Host");
      expect("allowance" in call.body).toBe(false);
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
      expect(minted.env.TAKOFORM_ALLOWANCE_ID).toBeUndefined();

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

  test("[P0-1] durable D1 atomic claim prevents duplicate federated logins across racing isolates and sweeps expired claims", async () => {
    const sharedD1 = new SqliteFakeD1();
    const sharedControlStore = new InMemoryOpenTofuControlStore();
    const storeIsolateA = new D1AccountsStore(sharedD1);
    const storeIsolateB = new D1AccountsStore(sharedD1);

    const presetsJson = JSON.stringify([
      {
        id: "hosted-default",
        label: "Hosted Default Host",
        endpoint: PRESET_HOST,
        autoConnect: true,
      },
    ]);
    // Two independent operations facades simulate two separate Cloudflare Workers isolates.
    const isoA = await buildOperations({
      presetsJson,
      controlStore: sharedControlStore,
    });
    const isoB = await buildOperations({
      presetsJson,
      controlStore: sharedControlStore,
    });

    const subject = "tsub_cross_isolate";
    const sessionId = "sess_cross_isolate";
    const now = Date.now();
    await storeIsolateA.saveAccount({
      subject,
      email: "race@example.test",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await storeIsolateA.saveAccountSession({
      sessionId,
      subject,
      createdAt: now,
      expiresAt: now + 300_000,
    });

    const signer = await createEs256Signer();
    let remoteCalls = 0;
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const federatedLoginFetch: typeof fetch = async () => {
      remoteCalls += 1;
      await fetchGate;
      return new Response(
        JSON.stringify({
          credential: { scheme: "Bearer", token: "tf1_cross_isolate_tok" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const reqA = handleControlRoute({
      request: new Request(`${ISSUER}/api/v1/connections`, {
        method: "GET",
        headers: { cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=${sessionId}` },
      }),
      url: new URL(`${ISSUER}/api/v1/connections`),
      store: storeIsolateA,
      issuer: ISSUER,
      operations: isoA.operations,
      issueFederatedAssertion: signer.issueFederatedAssertion,
      federatedLoginFetch,
    });
    const reqB = handleControlRoute({
      request: new Request(`${ISSUER}/api/v1/provider-connections`, {
        method: "GET",
        headers: { cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=${sessionId}` },
      }),
      url: new URL(`${ISSUER}/api/v1/provider-connections`),
      store: storeIsolateB,
      issuer: ISSUER,
      operations: isoB.operations,
      issueFederatedAssertion: signer.issueFederatedAssertion,
      federatedLoginFetch,
    });

    await new Promise((resolve) => setTimeout(resolve, 25));
    releaseFetch();
    const [resA, resB] = await Promise.all([reqA, reqB]);
    expect(resA?.status).toBe(200);
    expect(resB?.status).toBe(200);

    // Durable atomic claim ensures ONLY 1 isolate performed the federated POST
    // and ONLY 1 personal connection exists in the shared store.
    expect(remoteCalls).toBe(1);
    const owned = await isoA.operations.connections.listOwnedConnections!(subject);
    expect(owned?.filter((c) => c.status !== "revoked")).toHaveLength(1);

    // Verify expired claims can be reclaimed atomically and swept by pruneConnectionOAuthAttempts.
    const t0 = 1_700_000_000_000;
    expect(
      await storeIsolateA.claimAutoConnectPresetAttempt(subject, "sweep-preset", "claim-1", t0, 30_000),
    ).toBe(true);
    // Competing isolate rejected while TTL active.
    expect(
      await storeIsolateB.claimAutoConnectPresetAttempt(subject, "sweep-preset", "claim-2", t0 + 10_000, 30_000),
    ).toBe(false);
    // Competing isolate atomically takes over once TTL expires.
    expect(
      await storeIsolateB.claimAutoConnectPresetAttempt(subject, "sweep-preset", "claim-2", t0 + 30_000, 30_000),
    ).toBe(true);
    // Prune sweep reaps expired entries cleanly.
    const swept = await storeIsolateA.pruneAutoConnectPresetAttempts({
      now: t0 + 60_000,
    });
    expect(swept.deleted).toBe(1);
  });

  test("[P1-1] omits allowance in federated login POST and trims account email", async () => {
    const store = new InMemoryAccountsStore();
    const { sessionId, operations } = await createHarness({
      store,
      email: "  spaced.alice@example.test  ",
      presetsJson: JSON.stringify([
        {
          id: "window-only-preset",
          label: "Default Free Host",
          endpoint: PRESET_HOST,
          autoConnect: true,
        },
      ]),
    });
    const signer = await createEs256Signer();

    const seenBodies: Array<Record<string, unknown>> = [];
    const res = await handleControlRoute({
      request: new Request(`${ISSUER}/api/v1/connections`, {
        method: "GET",
        headers: { cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=${sessionId}` },
      }),
      url: new URL(`${ISSUER}/api/v1/connections`),
      store,
      issuer: ISSUER,
      operations,
      issueFederatedAssertion: signer.issueFederatedAssertion,
      federatedLoginFetch: async (_input, init) => {
        seenBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            credential: { scheme: "Bearer", token: "tf1_no_allowance_tok" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    expect(res?.status).toBe(200);
    expect(seenBodies).toHaveLength(1);
    // A login assertion never requests an Allowance or approves a purchase.
    expect("allowance" in seenBodies[0]!).toBe(false);
    expect(seenBodies[0]!.label).toBe("Default Free Host");

    const verified = await signer.verifyJwt(String(seenBodies[0]!.assertion));
    expect(verified.claims.email).toBe("spaced.alice@example.test");
  });

  test("[P1-2] skips remote login when connection quota is full or provider is disallowed, and enforces 5-minute durable failure cooldown", async () => {
    const signer = await createEs256Signer();
    const presetsJson = JSON.stringify([
      {
        id: "auto-default",
        label: "Auto Host",
        endpoint: PRESET_HOST,
        autoConnect: true,
      },
    ]);

    // 1. Quota-full account -> 0 remote fetches.
    {
      const store = new InMemoryAccountsStore();
      const { sessionId, operations } = await createHarness({
        store,
        presetsJson,
        currentConnections: 5,
        maxConnections: 5,
      });
      let calls = 0;
      const res = await handleControlRoute({
        request: new Request(`${ISSUER}/api/v1/connections`, {
          method: "GET",
          headers: { cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=${sessionId}` },
        }),
        url: new URL(`${ISSUER}/api/v1/connections`),
        store,
        issuer: ISSUER,
        operations,
        issueFederatedAssertion: signer.issueFederatedAssertion,
        federatedLoginFetch: async () => {
          calls += 1;
          return new Response(JSON.stringify({ token: "should_not_mint" }), { status: 200 });
        },
      });
      expect(res?.status).toBe(200);
      expect(calls).toBe(0);
    }

    // 2. Disallowed provider via TAKOSUMI_ALLOWED_PROVIDERS -> 0 remote fetches.
    {
      const store = new InMemoryAccountsStore();
      const { sessionId, operations } = await createHarness({
        store,
        presetsJson,
        allowedProviders: ["registry.opentofu.org/cloudflare/cloudflare"],
      });
      let calls = 0;
      const res = await handleControlRoute({
        request: new Request(`${ISSUER}/api/v1/connections`, {
          method: "GET",
          headers: { cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=${sessionId}` },
        }),
        url: new URL(`${ISSUER}/api/v1/connections`),
        store,
        issuer: ISSUER,
        operations,
        issueFederatedAssertion: signer.issueFederatedAssertion,
        federatedLoginFetch: async () => {
          calls += 1;
          return new Response(JSON.stringify({ token: "should_not_mint" }), { status: 200 });
        },
      });
      expect(res?.status).toBe(200);
      expect(calls).toBe(0);
    }

    // 3. Failed remote fetch writes durable 5-minute cooldown across isolates so
    //    subsequent connection reads fail fast with 0 remote fetches.
    {
      const sharedD1 = new SqliteFakeD1();
      const storeA = new D1AccountsStore(sharedD1);
      const storeB = new D1AccountsStore(sharedD1);
      const isoA = await createHarness({ store: storeA, presetsJson });
      const isoB = await buildOperations({ presetsJson, controlStore: isoA.controlStore });

      let calls = 0;
      const failingFetch: typeof fetch = async () => {
        calls += 1;
        return new Response("upstream down", { status: 500 });
      };

      const first = await handleControlRoute({
        request: new Request(`${ISSUER}/api/v1/connections`, {
          method: "GET",
          headers: { cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=${isoA.sessionId}` },
        }),
        url: new URL(`${ISSUER}/api/v1/connections`),
        store: storeA,
        issuer: ISSUER,
        operations: isoA.operations,
        issueFederatedAssertion: signer.issueFederatedAssertion,
        federatedLoginFetch: failingFetch,
      });
      expect(first?.status).toBe(200);
      expect(calls).toBe(1);

      // Immediate retry on a second isolate hitting /api/v1/provider-connections
      // is blocked by the durable 5-minute cooldown (0 additional remote calls).
      const second = await handleControlRoute({
        request: new Request(`${ISSUER}/api/v1/provider-connections`, {
          method: "GET",
          headers: { cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=${isoA.sessionId}` },
        }),
        url: new URL(`${ISSUER}/api/v1/provider-connections`),
        store: storeB,
        issuer: ISSUER,
        operations: isoB.operations,
        issueFederatedAssertion: signer.issueFederatedAssertion,
        federatedLoginFetch: failingFetch,
      });
      expect(second?.status).toBe(200);
      expect(calls).toBe(1);

      // Confirm cooldown still blocks 4m59s later, then clears at +5m01s.
      const now = Date.now();
      expect(
        await storeB.claimAutoConnectPresetAttempt(
          isoA.subject,
          "auto-default",
          "too-early",
          now + 4 * 60_000,
          30_000,
        ),
      ).toBe(false);
      expect(
        await storeB.claimAutoConnectPresetAttempt(
          isoA.subject,
          "auto-default",
          "after-cooldown",
          now + 5 * 60_000 + 1_000,
          30_000,
        ),
      ).toBe(true);
    }
  });

  test("fails soft on missing signing key, 302 redirect, network abort, and scoped PAT credentials", async () => {
    const signer = await createEs256Signer();
    const presetsJson = JSON.stringify([
      {
        id: "auto-default",
        label: "Auto Host",
        endpoint: PRESET_HOST,
        autoConnect: true,
      },
    ]);

    // 1. Missing signing key (self-host): 200 with 0 outbound calls.
    {
      const store = new InMemoryAccountsStore();
      const { sessionId, operations } = await createHarness({ store, presetsJson });
      let calls = 0;
      const res = await handleControlRoute({
        request: new Request(`${ISSUER}/api/v1/connections`, {
          method: "GET",
          headers: { cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=${sessionId}` },
        }),
        url: new URL(`${ISSUER}/api/v1/connections`),
        store,
        issuer: ISSUER,
        operations,
        federatedLoginFetch: async () => {
          calls += 1;
          return new Response("{}", { status: 200 });
        },
      });
      expect(res?.status).toBe(200);
      expect(calls).toBe(0);
    }

    // 2. Remote 302 redirect: rejected cleanly without following redirect.
    {
      const store = new InMemoryAccountsStore();
      const { sessionId, operations } = await createHarness({ store, presetsJson });
      let calls = 0;
      const res = await handleControlRoute({
        request: new Request(`${ISSUER}/api/v1/connections`, {
          method: "GET",
          headers: { cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=${sessionId}` },
        }),
        url: new URL(`${ISSUER}/api/v1/connections`),
        store,
        issuer: ISSUER,
        operations,
        issueFederatedAssertion: signer.issueFederatedAssertion,
        federatedLoginFetch: async () => {
          calls += 1;
          return new Response(null, {
            status: 302,
            headers: { location: "https://evil.example/steal" },
          });
        },
      });
      expect(res?.status).toBe(200);
      expect(((await res!.json()) as { connections: unknown[] }).connections).toEqual([]);
      expect(calls).toBe(1);
    }

    // 3. Remote network error / abort: fails soft with 200.
    {
      const store = new InMemoryAccountsStore();
      const { sessionId, operations } = await createHarness({ store, presetsJson });
      let calls = 0;
      const res = await handleControlRoute({
        request: new Request(`${ISSUER}/api/v1/connections`, {
          method: "GET",
          headers: { cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=${sessionId}` },
        }),
        url: new URL(`${ISSUER}/api/v1/connections`),
        store,
        issuer: ISSUER,
        operations,
        issueFederatedAssertion: signer.issueFederatedAssertion,
        federatedLoginFetch: async () => {
          calls += 1;
          throw new DOMException("The operation was aborted.", "AbortError");
        },
      });
      expect(res?.status).toBe(200);
      expect(((await res!.json()) as { connections: unknown[] }).connections).toEqual([]);
      expect(calls).toBe(1);
    }

    // 4. Personal Access Token (non-session credential) never triggers auto-connect.
    {
      const store = new InMemoryAccountsStore();
      const { subject, operations } = await createHarness({ store, presetsJson });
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
      let calls = 0;
      const res = await handleControlRoute({
        request: new Request(`${ISSUER}/api/v1/connections`, {
          method: "GET",
          headers: { authorization: `Bearer ${patSecret}` },
        }),
        url: new URL(`${ISSUER}/api/v1/connections`),
        store,
        issuer: ISSUER,
        operations,
        issueFederatedAssertion: signer.issueFederatedAssertion,
        federatedLoginFetch: async () => {
          calls += 1;
          return new Response(JSON.stringify({ token: "should_not_run" }), { status: 200 });
        },
      });
      expect(res?.status).toBe(200);
      expect(calls).toBe(0);
    }
  });

  test("shared_auth_session auto-connects with verified session email when local store account row is absent, and never fabricates email_verified=true", async () => {
    const presetsJson = JSON.stringify([
      {
        id: "hosted-staging",
        label: "Hosted Staging Host",
        endpoint: PRESET_HOST,
        autoConnect: true,
        federatedAudience: PRESET_AUDIENCE,
      },
    ]);

    // 1. Shared-auth session with verified email and NO local store.findAccount row:
    //    goes through handlePlatformSharedAuthControlRequest -> handleAuthenticatedControlRoute
    //    using TAKOSUMI_ACCOUNTS_ES256_PRIVATE_JWK and emits email + email_verified: true.
    {
      const store = new InMemoryAccountsStore();
      const { operations, controlStore } = await buildOperations({ presetsJson });
      const keyPair = await crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" },
        true,
        ["sign", "verify"],
      );
      const privateJwk = await crypto.subtle.exportKey("jwk", keyPair.privateKey);
      const subject = "tsub_shared_verified_alice";
      const capturedClaims: Array<Record<string, unknown>> = [];

      const env = {
        TAKOSUMI_ENVIRONMENT: "staging",
        TAKOSUMI_SHARED_AUTH_PROFILE: "shared-account",
        TAKOSUMI_SHARED_AUTH_ORIGIN: ISSUER,
        TAKOSUMI_ACCOUNTS_ISSUER: ISSUER,
        TAKOSUMI_ACCOUNTS_ES256_PRIVATE_JWK: JSON.stringify(privateJwk),
        TAKOSUMI_ACCOUNTS_ES256_KEY_ID: "staging-shared-kid-1",
        HOSTED: {
          fetchSharedAuth: async () => new Response(null, { status: 404 }),
          authenticateSharedAuth: async () => ({
            kind: "authenticated" as const,
            accountId: subject,
            email: "alice-shared@example.test",
            emailVerified: true,
          }),
          resolveSharedAuthWorkspace: async () => ({ kind: "forbidden" as const }),
        },
      } as unknown as CloudflareWorkerEnv;

      const res = await handlePlatformSharedAuthControlRequest(
        new Request(`${ISSUER}/api/v1/provider-connections`, {
          method: "GET",
          headers: { cookie: "shared_session=opaque-fixture" },
        }),
        env,
        {
          store,
          resolveOperations: async () => operations,
          federatedLoginFetch: async (_input, init) => {
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              assertion: string;
            };
            const parts = body.assertion.split(".");
            expect(parts).toHaveLength(3);
            const [encodedHeader, encodedClaims, encodedSig] = parts as [
              string,
              string,
              string,
            ];
            const header = JSON.parse(
              new TextDecoder().decode(decodeBase64Url(encodedHeader)),
            ) as Record<string, unknown>;
            expect(header.kid).toBe("staging-shared-kid-1");
            const valid = await crypto.subtle.verify(
              { name: "ECDSA", hash: "SHA-256" },
              keyPair.publicKey,
              decodeBase64Url(encodedSig).buffer as ArrayBuffer,
              new TextEncoder().encode(`${encodedHeader}.${encodedClaims}`),
            );
            expect(valid).toBe(true);
            capturedClaims.push(
              JSON.parse(
                new TextDecoder().decode(decodeBase64Url(encodedClaims)),
              ) as Record<string, unknown>,
            );
            return new Response(
              JSON.stringify({
                token: "tf_shared_verified_token_123",
                allowance_id: "allow_shared_1",
                endpoint: PRESET_HOST,
              }),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            );
          },
        },
      );

      expect(res?.status).toBe(200);
      expect(capturedClaims).toHaveLength(1);
      expect(capturedClaims[0]).toMatchObject({
        iss: ISSUER,
        aud: PRESET_AUDIENCE,
        sub: subject,
        email: "alice-shared@example.test",
        email_verified: true,
      });
      const connections = await controlStore.listOwnedConnections(subject);
      expect(connections).toHaveLength(1);
      expect(connections[0]?.status).toBe("verified");
    }

    // 2. Shared-auth session with UNVERIFIED or omitted emailVerified (and no local row):
    //    must NEVER fabricate email_verified: true.
    for (const caseInput of [
      {
        label: "explicit emailVerified=false",
        email: "unverified@example.test",
        emailVerified: false,
        expectedEmail: "unverified@example.test",
      },
      {
        label: "omitted emailVerified",
        email: "unknown-verify@example.test",
        emailVerified: undefined,
        expectedEmail: "unknown-verify@example.test",
      },
      {
        label: "emailVerified=true with blank email",
        email: "   ",
        emailVerified: true,
        expectedEmail: undefined,
      },
    ]) {
      const store = new InMemoryAccountsStore();
      const { operations } = await buildOperations({ presetsJson });
      const signer = await createEs256Signer();
      const subject = `tsub_shared_${caseInput.label.replace(/[^a-z0-9]+/giu, "_")}`;
      const capturedClaims: Array<Record<string, unknown>> = [];

      const res = await handleAuthenticatedControlRoute({
        request: new Request(`${ISSUER}/api/v1/provider-connections`, {
          method: "GET",
        }),
        url: new URL(`${ISSUER}/api/v1/provider-connections`),
        store,
        issuer: ISSUER,
        operations,
        subject,
        credential: "session",
        entry: "shared_auth",
        email: caseInput.email,
        ...(caseInput.emailVerified !== undefined
          ? { emailVerified: caseInput.emailVerified }
          : {}),
        issueFederatedAssertion: signer.issueFederatedAssertion,
        federatedLoginFetch: async (_input, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            assertion: string;
          };
          const verified = await signer.verifyJwt(body.assertion);
          capturedClaims.push(verified.claims);
          return new Response(
            JSON.stringify({ error: "email_not_verified" }),
            { status: 403, headers: { "content-type": "application/json" } },
          );
        },
      });

      expect(res?.status).toBe(200);
      expect(capturedClaims).toHaveLength(1);
      expect(capturedClaims[0]?.sub).toBe(subject);
      expect(capturedClaims[0]?.email).toBe(caseInput.expectedEmail);
      expect(capturedClaims[0]?.email_verified).toBe(false);
    }

    // 3. Local store account row with emailVerified=false cannot be upgraded by session fallback.
    {
      const store = new InMemoryAccountsStore();
      const { operations } = await buildOperations({ presetsJson });
      const signer = await createEs256Signer();
      const subject = "tsub_local_unverified_cannot_upgrade";
      const now = Date.now();
      await store.saveAccount({
        subject,
        email: "local-unverified@example.test",
        emailVerified: false,
        createdAt: now,
        updatedAt: now,
      });
      const capturedClaims: Array<Record<string, unknown>> = [];

      const res = await handleAuthenticatedControlRoute({
        request: new Request(`${ISSUER}/api/v1/provider-connections`, {
          method: "GET",
        }),
        url: new URL(`${ISSUER}/api/v1/provider-connections`),
        store,
        issuer: ISSUER,
        operations,
        subject,
        credential: "session",
        entry: "shared_auth",
        email: "session-claimed@example.test",
        emailVerified: true,
        issueFederatedAssertion: signer.issueFederatedAssertion,
        federatedLoginFetch: async (_input, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            assertion: string;
          };
          const verified = await signer.verifyJwt(body.assertion);
          capturedClaims.push(verified.claims);
          return new Response(
            JSON.stringify({ error: "email_not_verified" }),
            { status: 403, headers: { "content-type": "application/json" } },
          );
        },
      });

      expect(res?.status).toBe(200);
      expect(capturedClaims).toHaveLength(1);
      expect(capturedClaims[0]).toMatchObject({
        sub: subject,
        email: "local-unverified@example.test",
        email_verified: false,
      });
    }

    // 4. Merged-away source subject (canonicalAccount.subject !== subject, both
    //    with and without a direct local account row) and broken/chained canonical
    //    mappings fail closed with 0 federated POSTs.
    for (const scenario of [
      "merged-with-direct-row",
      "merged-without-direct-row",
      "broken-canonical-chain",
    ] as const) {
      const baseStore = new InMemoryAccountsStore();
      const { operations } = await buildOperations({ presetsJson });
      const signer = await createEs256Signer();
      const sourceSubject = `tsub_source_${scenario.replaceAll("-", "_")}`;
      const targetSubject = `tsub_target_${scenario.replaceAll("-", "_")}`;
      const now = Date.now();
      if (scenario !== "merged-without-direct-row") {
        await baseStore.saveAccount({
          subject: sourceSubject,
          email: "merged-source@example.test",
          emailVerified: true,
          createdAt: now,
          updatedAt: now,
        });
      }
      await baseStore.saveAccount({
        subject: targetSubject,
        email: "merged-target@example.test",
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      });
      const wrappedStore: typeof baseStore = new Proxy(baseStore, {
        get(target, prop) {
          if (prop === "findCanonicalAccount") {
            return async (subject: string) => {
              if (subject === sourceSubject) {
                return scenario === "broken-canonical-chain"
                  ? undefined
                  : await target.findAccount(targetSubject as never);
              }
              return await target.findCanonicalAccount(subject as never);
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      let calls = 0;
      const res = await handleAuthenticatedControlRoute({
        request: new Request(`${ISSUER}/api/v1/provider-connections`, {
          method: "GET",
        }),
        url: new URL(`${ISSUER}/api/v1/provider-connections`),
        store: wrappedStore,
        issuer: ISSUER,
        operations,
        subject: sourceSubject,
        credential: "session",
        entry: "shared_auth",
        email: "merged-source@example.test",
        emailVerified: true,
        issueFederatedAssertion: signer.issueFederatedAssertion,
        federatedLoginFetch: async () => {
          calls += 1;
          return new Response(JSON.stringify({ token: "must_not_run" }), {
            status: 200,
          });
        },
      });
      expect(res?.status).toBe(200);
      expect(calls).toBe(0);
    }
  });

  test("federatedAssertionIssuerFromEnv rejects non-object/non-P256 JWKs without throwing and clears poisoned keyPromise on importKey failure", async () => {
    for (const invalidJwk of [
      "null",
      "123",
      "[]",
      "{}",
      "{bad-json",
      JSON.stringify({ kty: "RSA", crv: "P-256", d: "abc" }),
      JSON.stringify({ kty: "EC", crv: "P-384", d: "abc" }),
      JSON.stringify({ kty: "EC", crv: "P-256", d: "   " }),
    ]) {
      expect(
        federatedAssertionIssuerFromEnv({
          TAKOSUMI_ACCOUNTS_ES256_PRIVATE_JWK: invalidJwk,
        } as unknown as AccountsCloudflareWorkerEnv),
      ).toBeUndefined();
    }

    const keyPair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    const validPrivateJwk = await crypto.subtle.exportKey(
      "jwk",
      keyPair.privateKey,
    );
    const issuer = federatedAssertionIssuerFromEnv({
      TAKOSUMI_ACCOUNTS_ES256_PRIVATE_JWK: JSON.stringify(validPrivateJwk),
      TAKOSUMI_ACCOUNTS_ES256_KEY_ID: "retry-kid-1",
    } as unknown as AccountsCloudflareWorkerEnv);
    expect(issuer).toBeDefined();

    const originalImportKey = crypto.subtle.importKey.bind(crypto.subtle);
    let attempts = 0;
    crypto.subtle.importKey = (async (...args: Parameters<typeof crypto.subtle.importKey>) => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("transient_import_failure");
      }
      return await originalImportKey(...args);
    }) as typeof crypto.subtle.importKey;
    try {
      await expect(issuer!({ sub: "tsub_retry" })).rejects.toThrow(
        "transient_import_failure",
      );
      const jwt = await issuer!({ sub: "tsub_retry" });
      expect(jwt.split(".")).toHaveLength(3);
      expect(attempts).toBe(2);
    } finally {
      crypto.subtle.importKey = originalImportKey;
    }
  });

  test("cold-start timeout headroom, shorter timeout cooldown, and value-free structured failure diagnostics (D1)", async () => {
    // A connection read must allow for a cold remote JWKS fetch (5s).
    expect(FEDERATED_AUTO_CONNECT_TIMEOUT_MS).toBeGreaterThanOrEqual(10_000);
    expect(FEDERATED_AUTO_CONNECT_TIMEOUT_COOLDOWN_MS).toBeGreaterThan(0);
    expect(FEDERATED_AUTO_CONNECT_TIMEOUT_COOLDOWN_MS).toBeLessThan(
      FEDERATED_AUTO_CONNECT_COOLDOWN_MS,
    );

    const presetsJson = JSON.stringify([
      {
        id: "cold-rehearsal-host",
        label: "Cold Rehearsal Host",
        endpoint: PRESET_HOST,
        autoConnect: true,
      },
    ]);
    const signer = await createEs256Signer();

    // 2. Real AbortController timeout emits a value-free structured warning and
    //    sets the shorter 30s timeout cooldown (not a 5-minute lockout).
    {
      const sharedD1 = new SqliteFakeD1();
      const store = new D1AccountsStore(sharedD1);
      const { subject, operations } = await createHarness({
        store,
        presetsJson,
        subject: "tsub_timeout_diag_user",
        email: "secret-timeout-user@example.test",
      });
      const warnings: string[] = [];
      const originalWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        warnings.push(args.map((arg) => String(arg)).join(" "));
      };
      try {
        const result = await ensureAutoConnectedTakoformPresets(
          {
            request: new Request(`${ISSUER}/api/v1/connections`),
            url: new URL(`${ISSUER}/api/v1/connections`),
            tail: "connections",
            operations,
            store,
            issuer: ISSUER,
            issueFederatedAssertion: signer.issueFederatedAssertion,
            federatedLoginFetch: (_input, init) =>
              new Promise<Response>((_resolve, reject) => {
                const signal = init?.signal;
                if (signal?.aborted) {
                  reject(new DOMException("Aborted", "AbortError"));
                  return;
                }
                signal?.addEventListener(
                  "abort",
                  () => reject(new DOMException("Aborted", "AbortError")),
                  { once: true },
                );
              }),
            session: {
              subject,
              credential: "session",
              requiredAccess: "read",
            },
          },
          [],
          { timeoutMs: 40 },
        );
        expect(result).toBe(false);
      } finally {
        console.warn = originalWarn;
      }

      expect(warnings).toHaveLength(1);
      const payload = JSON.parse(warnings[0]!) as Record<string, unknown>;
      expect(payload).toEqual({
        event: "takosumi.auto_connect_preset_failed",
        presetId: "cold-rehearsal-host",
        reason: "timeout",
        timeoutMs: 40,
      });
      // Strictly value-free: never logs subject, email, or assertion material.
      expect(warnings[0]).not.toContain(subject);
      expect(warnings[0]).not.toContain("secret-timeout-user@example.test");

      // Shorter timeout cooldown blocks at +20s, clears after +30s (well before 5m).
      const now = Date.now();
      expect(
        await store.claimAutoConnectPresetAttempt(
          subject,
          "cold-rehearsal-host",
          "too-early-timeout",
          now + FEDERATED_AUTO_CONNECT_TIMEOUT_COOLDOWN_MS - 10_000,
          30_000,
        ),
      ).toBe(false);
      expect(
        await store.claimAutoConnectPresetAttempt(
          subject,
          "cold-rehearsal-host",
          "after-timeout-cooldown",
          now + FEDERATED_AUTO_CONNECT_TIMEOUT_COOLDOWN_MS + 1_000,
          30_000,
        ),
      ).toBe(true);
    }

    // 3. HTTP 500 error cancels the unread body, logs value-free http_error
    //    with httpStatus, and retains the full 5-minute cooldown.
    {
      const sharedD1 = new SqliteFakeD1();
      const store = new D1AccountsStore(sharedD1);
      const { subject, operations } = await createHarness({
        store,
        presetsJson,
        subject: "tsub_http_err_diag_user",
        email: "secret-http-user@example.test",
      });
      let bodyCancelled = false;
      const warnings: string[] = [];
      const originalWarn = console.warn;
      console.warn = (...args: unknown[]) => {
        warnings.push(args.map((arg) => String(arg)).join(" "));
      };
      try {
        const result = await ensureAutoConnectedTakoformPresets(
          {
            request: new Request(`${ISSUER}/api/v1/connections`),
            url: new URL(`${ISSUER}/api/v1/connections`),
            tail: "connections",
            operations,
            store,
            issuer: ISSUER,
            issueFederatedAssertion: signer.issueFederatedAssertion,
            federatedLoginFetch: async () =>
              new Response(
                new ReadableStream({
                  cancel() {
                    bodyCancelled = true;
                  },
                }),
                { status: 503 },
              ),
            session: {
              subject,
              credential: "session",
              requiredAccess: "read",
            },
          },
          [],
        );
        expect(result).toBe(false);
      } finally {
        console.warn = originalWarn;
      }

      expect(bodyCancelled).toBe(true);
      expect(warnings).toHaveLength(1);
      expect(JSON.parse(warnings[0]!)).toEqual({
        event: "takosumi.auto_connect_preset_failed",
        presetId: "cold-rehearsal-host",
        reason: "http_error",
        httpStatus: 503,
      });
      expect(warnings[0]).not.toContain(subject);
      expect(warnings[0]).not.toContain("secret-http-user@example.test");

      const now = Date.now();
      expect(
        await store.claimAutoConnectPresetAttempt(
          subject,
          "cold-rehearsal-host",
          "still-in-5m-cooldown",
          now + FEDERATED_AUTO_CONNECT_TIMEOUT_COOLDOWN_MS + 60_000,
          30_000,
        ),
      ).toBe(false);
      expect(
        await store.claimAutoConnectPresetAttempt(
          subject,
          "cold-rehearsal-host",
          "after-5m-cooldown",
          now + FEDERATED_AUTO_CONNECT_COOLDOWN_MS + 1_000,
          30_000,
        ),
      ).toBe(true);
    }
  });

  test("shared_auth_session GET /api/v1/connections auto-connects with D1AccountsStore and Takoserver federated response shape", async () => {
    const store = new D1AccountsStore(new SqliteFakeD1());
    const presetsJson = JSON.stringify([
      {
        id: "takoserver-rehearsal",
        label: "Takoserver Rehearsal",
        endpoint: PRESET_HOST,
        autoConnect: true,
      },
    ]);
    const { operations, vault, controlStore } = await buildOperations({
      presetsJson,
    });
    const keyPair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    const privateJwk = await crypto.subtle.exportKey("jwk", keyPair.privateKey);
    const subject = "tsub_staging_shared_d1_user";
    const now = Date.now();
    await store.saveAccount({
      subject,
      email: "staging-user@example.test",
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });

    const env = {
      TAKOSUMI_ENVIRONMENT: "staging",
      TAKOSUMI_SHARED_AUTH_PROFILE: "shared-account",
      TAKOSUMI_SHARED_AUTH_ORIGIN: ISSUER,
      TAKOSUMI_ACCOUNTS_ISSUER: ISSUER,
      TAKOSUMI_ACCOUNTS_ES256_PRIVATE_JWK: JSON.stringify(privateJwk),
      TAKOSUMI_ACCOUNTS_ES256_KEY_ID: "staging-es256-kid",
      HOSTED: {
        fetchSharedAuth: async () => new Response(null, { status: 404 }),
        authenticateSharedAuth: async () => ({
          kind: "authenticated" as const,
          accountId: subject,
        }),
        resolveSharedAuthWorkspace: async () => ({
          kind: "forbidden" as const,
        }),
      },
    } as unknown as CloudflareWorkerEnv;

    const res = await handlePlatformSharedAuthControlRequest(
      new Request(`${ISSUER}/api/v1/connections`, {
        method: "GET",
        headers: { cookie: "shared_session=opaque-staging-fixture" },
      }),
      env,
      {
        store,
        resolveOperations: async () => operations,
        federatedLoginFetch: async () =>
          new Response(
            JSON.stringify({
              id: "tf1_sess_rehearsal_1",
              status: "approved",
              organizationId: "org_rehearsal_1",
              allowanceId: "allow_rehearsal_free_1",
              expiresAt: "2027-01-08T19:14:10.154Z",
              session: {
                id: "tf1_sess_rehearsal_1",
                expiresAt: "2027-01-08T19:14:10.154Z",
              },
              credential: {
                scheme: "Bearer",
                token: "tf1_live_rehearsal_token",
                expiresAt: "2027-01-08T19:14:10.154Z",
              },
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          ),
      },
    );

    expect(res?.status).toBe(200);
    const body = (await res!.json()) as {
      connections: Array<{
        id: string;
        scope: string;
        status: string;
        displayName?: string;
        expiresAt?: string;
      }>;
    };
    expect(body.connections).toHaveLength(1);
    expect(body.connections[0]).toMatchObject({
      scope: "personal",
      status: "verified",
      displayName: "Takoserver Rehearsal",
      expiresAt: "2027-01-08T19:14:10.154Z",
    });

    const saved = await controlStore.getConnection(body.connections[0]!.id);
    expect(saved?.scopeHints?.providerSettings).toEqual({
      endpoint: PRESET_HOST,
      presetId: "takoserver-rehearsal",
    });
    const minted = await vault.mintForCapsuleProviderBindings(
      "ws_staging_d1_check",
      [
        {
          provider: "registry.opentofu.org/takos-inc/edge",
          connectionId: body.connections[0]!.id,
        },
      ],
      { phase: "plan", capsuleOwnerAccountId: subject },
    );
    expect(minted.env.TAKOFORM_ENDPOINT).toBe(PRESET_HOST);
    expect(minted.env.TAKOFORM_TOKEN).toBe("tf1_live_rehearsal_token");
    expect(minted.env.TAKOFORM_ALLOWANCE_ID).toBeUndefined();
  });
});
