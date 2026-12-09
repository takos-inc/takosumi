// takos-secret-scan: synthetic — local test fixtures, fake OAuth helpers, and synthetic tokens only.
import { describe, expect, test } from "bun:test";
import { ACCOUNT_SESSION_COOKIE_NAME } from "../../../../accounts/service/src/account-session.ts";
import { handleAuthenticatedControlRoute, handleControlRoute } from "../../../../accounts/service/src/control-routes.ts";
import type { ControlPlaneOperations } from "../../../../accounts/service/src/control-operations.ts";
import { D1AccountsStore } from "../../../../accounts/service/src/d1-store.ts";
import { InMemoryAccountsStore } from "../../../../accounts/service/src/store.ts";
import { createConnectionOAuthHelpers } from "../../../../core/api/connection_oauth_helpers.ts";
import {
  createTakoformV1DirectLoginService,
  TAKOFORM_V1_DIRECT_LOGIN_AUTH_MODE,
  TAKOFORM_V1_DIRECT_LOGIN_RECIPE_ID,
} from "../../../../core/api/takoform_v1_direct_login.ts";
import { PartitionedSecretBoundaryCrypto } from "../../../../core/adapters/secret-store/memory.ts";
import { StaticSecretConnectionVault } from "../../../../core/adapters/vault/mod.ts";
import { createTakosumiService } from "../../../../core/bootstrap.ts";
import { InMemoryOpenTofuControlStore } from "../../../../core/domains/deploy-control/store.ts";
import { createInMemoryInterfaceStores } from "../../../../core/domains/interfaces/mod.ts";
import { REFERENCE_CREDENTIAL_RECIPES } from "../../../../providers/credential-recipes.generated.ts";
import { connectionOAuthDescriptorsFromEnv } from "../../../../providers/registry.ts";
import { seedCapsuleModel } from "../../../helpers/deploy-control/model_fixture.ts";
import { SqliteFakeD1 } from "../../../helpers/deploy-control/sqlite_fake_d1.ts";

const ORIGIN = "https://app.example.test";
const TEST_TAKOFORM_SECRET = "takoform-v1-reconnect-test-secret-32bytes!";
const HOST_ORIGIN = "https://host.example";

function makeAccountSession(
  store: InMemoryAccountsStore | D1AccountsStore,
  subject: string,
  sessionId: string,
) {
  const now = Date.now();
  return Promise.all([
    store.saveAccount({ subject, createdAt: now, updatedAt: now }),
    store.saveAccountSession({ sessionId, subject, createdAt: now, expiresAt: now + 300_000 }),
  ]);
}

describe("Zero-migration D1 & InMemory notification acknowledgement + liveAttention bootstrap", () => {
  test("D1AccountsStore persists notification watermark, dismissed plan, and reconnect intent without any schema migration (including shared-account subjects)", async () => {
    const d1 = new SqliteFakeD1();
    const store = new D1AccountsStore(d1);

    // 1. Notification watermark works even for a remote shared-account subject with NO local accounts row!
    const remoteSubject = "shared_remote_alice";
    expect(await store.getNotificationAcknowledgedAt(remoteSubject)).toBeUndefined();
    const saved1 = await store.saveNotificationAcknowledgedAt(remoteSubject, "2026-12-09T10:00:00.000Z");
    expect(saved1).toBe("2026-12-09T10:00:00.000Z");
    // Monotonic: an older timestamp never rewinds the stored watermark.
    const savedOlder = await store.saveNotificationAcknowledgedAt(remoteSubject, "2026-12-09T09:00:00.000Z");
    expect(savedOlder).toBe("2026-12-09T10:00:00.000Z");
    // Newer timestamp advances cleanly.
    const savedNewer = await store.saveNotificationAcknowledgedAt(remoteSubject, "2026-12-09T11:30:00.000Z");
    expect(savedNewer).toBe("2026-12-09T11:30:00.000Z");
    expect(await store.getNotificationAcknowledgedAt(remoteSubject)).toBe("2026-12-09T11:30:00.000Z");
    // Isolated per account subject.
    expect(await store.getNotificationAcknowledgedAt("shared_remote_bob")).toBeUndefined();

    // 2. Dismissed capsule plan persists cleanly across reads.
    expect(await store.getDismissedCapsulePlan("cap_d1_1")).toBeUndefined();
    await store.saveDismissedCapsulePlan({
      capsuleId: "cap_d1_1",
      runId: "plan_failed_1",
      actorAccountId: remoteSubject,
      dismissedAt: "2026-12-09T11:00:00.000Z",
    });
    expect(await store.getDismissedCapsulePlan("cap_d1_1")).toEqual({
      capsuleId: "cap_d1_1",
      runId: "plan_failed_1",
      actorAccountId: remoteSubject,
      dismissedAt: "2026-12-09T11:00:00.000Z",
    });

    // 3. Reconnect intent is atomically consumed ONCE and enforces actor + expiry.
    const now = Date.now();
    expect(await store.createConnectionReconnectIntent({
      id: "sha256:reconnect_intent_1",
      browserBindingHash: remoteSubject,
      purpose: "connection_reconnect",
      flow: "oauth",
      helperId: "cloudflare",
      connectionId: "conn_1",
      actorAccountId: remoteSubject,
      providerSource: "registry.opentofu.org/cloudflare/cloudflare",
      createdAt: now,
      expiresAt: now + 60_000,
    })).toBe(true);
    // Duplicate ID rejected.
    expect(await store.createConnectionReconnectIntent({
      id: "sha256:reconnect_intent_1",
      browserBindingHash: remoteSubject,
      purpose: "connection_reconnect",
      flow: "oauth",
      helperId: "cloudflare",
      connectionId: "conn_1",
      actorAccountId: remoteSubject,
      providerSource: "registry.opentofu.org/cloudflare/cloudflare",
      createdAt: now,
      expiresAt: now + 60_000,
    })).toBe(false);
    // Wrong actor cannot consume it.
    expect(await store.consumeConnectionReconnectIntent("sha256:reconnect_intent_1", "shared_remote_bob", now + 1)).toBeUndefined();
    // Correct actor consumes it once.
    const consumed = await store.consumeConnectionReconnectIntent("sha256:reconnect_intent_1", remoteSubject, now + 1);
    expect(consumed?.connectionId).toBe("conn_1");
    // Second consume (replay) returns undefined.
    expect(await store.consumeConnectionReconnectIntent("sha256:reconnect_intent_1", remoteSubject, now + 2)).toBeUndefined();
  });

  test("GET/POST /api/v1/dashboard/notifications/acknowledge and bootstrap liveAttention work end-to-end and refuse scoped tokens", async () => {
    const ledger = new InMemoryOpenTofuControlStore();
    const store = new D1AccountsStore(new SqliteFakeD1());
    await makeAccountSession(store, "user_alice", "sess_alice");
    await makeAccountSession(store, "user_bob", "sess_bob");

    const seeded = await seedCapsuleModel(ledger, {
      workspaceId: "ws_alice",
      capsuleId: "cap_err",
      sourceId: "src_err",
      snapshotId: "snap_err",
      installConfigId: "cfg_err",
      name: "errored-app",
      requiredProviders: [],
    });
    await ledger.putWorkspace({
      id: "ws_alice",
      name: "Alice WS",
      slug: "alice-ws",
      ownerUserId: "user_alice",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    await ledger.putCapsule({ ...seeded.capsule, status: "error", currentStateVersionId: "sv_1", currentStateGeneration: 1 });
    const { operations } = await createTakosumiService({
      authorizeInterfaceBearer: () => undefined,
      role: "takosumi-api",
      runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
      opentofuControlStore: ledger,
      interfaceStores: createInMemoryInterfaceStores(),
    });
    await operations.appOwnership.initializeOwnershipIfMissing({
      capsuleId: "cap_err",
      ownerAccountId: "user_alice",
      ownershipEpoch: 0,
      managementState: "active",
      managementEpoch: 0,
      storageRoot: "apps/cap_err",
    });

    const call = (path: string, sessionId: string, method = "GET", body?: unknown) => {
      const url = new URL(`${ORIGIN}${path}`);
      return handleControlRoute({
        request: new Request(url, {
          method,
          headers: {
            cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=${sessionId}`,
            origin: ORIGIN,
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
        url,
        store,
        operations: operations as unknown as ControlPlaneOperations,
      });
    };

    // Initial GET returns null watermark.
    const initialGet = await call("/api/v1/dashboard/notifications/acknowledge", "sess_alice");
    expect(initialGet?.status).toBe(200);
    expect(await initialGet!.json()).toEqual({ acknowledgedAt: null });

    // POST persists the watermark monotonically.
    const post1 = await call("/api/v1/dashboard/notifications/acknowledge", "sess_alice", "POST", {
      acknowledgedAt: "2026-12-09T12:00:00.000Z",
    });
    expect(post1?.status).toBe(200);
    expect(await post1!.json()).toEqual({ acknowledgedAt: "2026-12-09T12:00:00.000Z" });

    // Older POST does not rewind it.
    const postOld = await call("/api/v1/dashboard/notifications/acknowledge", "sess_alice", "POST", {
      acknowledgedAt: "2026-12-09T11:00:00.000Z",
    });
    expect(await postOld!.json()).toEqual({ acknowledgedAt: "2026-12-09T12:00:00.000Z" });

    // Bob's watermark is completely isolated.
    const bobGet = await call("/api/v1/dashboard/notifications/acknowledge", "sess_bob");
    expect(await bobGet!.json()).toEqual({ acknowledgedAt: null });

    // Bootstrap with includeNotifications=true surfaces notificationsAcknowledgedAt AND liveAttention counts.
    const boot = await call("/api/v1/dashboard/bootstrap?includeNotifications=true", "sess_alice");
    expect(boot?.status).toBe(200);
    const bootBody = await boot!.json() as {
      notificationsAcknowledgedAt?: string;
      liveAttention?: { needsAttentionApps: number; pendingApprovals: number };
    };
    expect(bootBody.notificationsAcknowledgedAt).toBe("2026-12-09T12:00:00.000Z");
    expect(bootBody.liveAttention).toEqual({ needsAttentionApps: 1, pendingApprovals: 0 });

    // App/workspace-scoped PAT is refused (403) on account-wide notification acknowledge.
    const scopedUrl = new URL(`${ORIGIN}/api/v1/dashboard/notifications/acknowledge`);
    const scopedRes = await handleAuthenticatedControlRoute({
      request: new Request(scopedUrl, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
      url: scopedUrl,
      store,
      operations: operations as unknown as ControlPlaneOperations,
      subject: "user_alice",
      credential: "pat",
      workspaceId: "ws_alice",
    });
    expect(scopedRes?.status).toBe(403);
  });
});

describe("In-Place Connection Reconnect (OAuth helper + Takoform v1 Direct Login + Vault CAS)", () => {
  test("OAuth helper reconnect updates existing connection credentials in place, keeps ID immutable, and rejects cross-user/operator/revoked/provider-mismatch/replay", async () => {
    const ledger = new InMemoryOpenTofuControlStore();
    const store = new InMemoryAccountsStore();
    await makeAccountSession(store, "user_owner", "sess_owner");
    await makeAccountSession(store, "user_other", "sess_other");

    let tokenCount = 0;
    const helpers = createConnectionOAuthHelpers({
      stateSecret: "reconnect-oauth-state-secret-32bytes!",
      descriptors: connectionOAuthDescriptorsFromEnv({
        TAKOSUMI_CLOUDFLARE_OAUTH_CLIENT_ID: "cf-client",
        TAKOSUMI_CLOUDFLARE_OAUTH_REDIRECT_URI: `${ORIGIN}/api/v1/connections/oauth/cloudflare/callback`,
        TAKOSUMI_GCP_OAUTH_CLIENT_ID: "gcp-client",
        TAKOSUMI_GCP_OAUTH_REDIRECT_URI: `${ORIGIN}/api/v1/connections/oauth/gcp/callback`,
      }),
    }, (async () => {
      tokenCount += 1;
      return Response.json({
        access_token: `SYNTHETIC_ACCESS_${tokenCount}`,
        refresh_token: `SYNTHETIC_REFRESH_${tokenCount}`,
        expires_in: 7200,
      });
    }) as typeof fetch);

    const recipeById = new Map(REFERENCE_CREDENTIAL_RECIPES.map((r) => [r.id, r]));
    const vault = new StaticSecretConnectionVault({
      store: ledger,
      crypto: new PartitionedSecretBoundaryCrypto({ globalPassphrase: "test-global-vault-passphrase-32bytes" }),
      credentialRecipeResolver: (id) => recipeById.get(id),
    });
    const { operations } = await createTakosumiService({
      authorizeInterfaceBearer: () => undefined,
      role: "takosumi-api",
      runtimeEnv: { TAKOSUMI_ENVIRONMENT: "test", TAKOSUMI_DEV_MODE: "1" },
      opentofuControlStore: ledger,
      opentofuConnectionVault: vault,
      interfaceStores: createInMemoryInterfaceStores(),
      connectionOAuthHelpers: helpers,
    });

    // Override testConnection so local test doesn't make live Cloudflare network calls.
    const testOps: ControlPlaneOperations = {
      ...(operations as unknown as ControlPlaneOperations),
      testConnection: async (id) => {
        const current = await ledger.getConnection(id);
        if (current) {
          await ledger.putConnection({ ...current, status: "verified", updatedAt: new Date().toISOString() });
        }
        return { status: "verified" };
      },
    };

    // Create initial personal Cloudflare OAuth connection via Vault.
    const initial = await operations.createConnection({
      scope: "personal",
      ownerAccountId: "user_owner",
      provider: "registry.opentofu.org/cloudflare/cloudflare",
      providerSource: "registry.opentofu.org/cloudflare/cloudflare",
      displayName: "My Cloudflare",
      materialization: "env",
      credentialRecipe: {
        id: "cloudflare",
        authMode: "oauth",
        secretPartition: "provider-credentials",
      },
      values: {
        CLOUDFLARE_API_TOKEN: "SYNTHETIC_EXPIRED_TOKEN",
      },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    } as never, undefined, "user_owner");
    const targetId = initial.connection.id;
    const originalCreatedAt = initial.connection.createdAt;
    // Mark connection expired.
    await ledger.putConnection({
      ...(await ledger.getConnection(targetId))!,
      status: "expired",
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });

    // Also seed an operator connection and a revoked personal connection for negative checks.
    await ledger.putConnection({
      id: "conn_operator",
      scope: "operator",
      provider: "registry.opentofu.org/cloudflare/cloudflare",
      providerSource: "registry.opentofu.org/cloudflare/cloudflare",
      status: "verified",
      materialization: "secret",
      envNames: [],
      createdAt: originalCreatedAt,
      updatedAt: originalCreatedAt,
    } as never);
    const revoked = await operations.createConnection({
      scope: "personal",
      ownerAccountId: "user_owner",
      provider: "registry.opentofu.org/cloudflare/cloudflare",
      providerSource: "registry.opentofu.org/cloudflare/cloudflare",
      displayName: "Revoked CF",
      materialization: "env",
      credentialRecipe: {
        id: "cloudflare",
        authMode: "oauth",
        secretPartition: "provider-credentials",
      },
      values: { CLOUDFLARE_API_TOKEN: "SYNTHETIC_REVOKED" },
    } as never, undefined, "user_owner");
    await ledger.putConnection({
      ...(await ledger.getConnection(revoked.connection.id))!,
      status: "revoked",
    });

    const dispatch = (path: string, init?: RequestInit) => {
      const url = new URL(`${ORIGIN}${path}`);
      return handleControlRoute({ request: new Request(url, init), url, store, operations: testOps });
    };

    const startReconnect = (helperId: string, sessionId: string, reconnectConnectionId: string) =>
      dispatch(`/api/v1/connections/oauth/${helperId}/start`, {
        method: "POST",
        headers: {
          cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=${sessionId}`,
          origin: ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ reconnectConnectionId }),
      });

    // Negative security checks BEFORE start:
    // 1. Cross-user attempt rejected (404 / 403).
    const crossUser = await startReconnect("cloudflare", "sess_other", targetId);
    expect([403, 404]).toContain(crossUser!.status);
    // 2. Operator connection rejected (403).
    const opRes = await startReconnect("cloudflare", "sess_owner", "conn_operator");
    expect(opRes!.status).toBe(403);
    // 3. Revoked connection rejected (409).
    const revokedRes = await startReconnect("cloudflare", "sess_owner", revoked.connection.id);
    expect(revokedRes!.status).toBe(409);
    // 4. Provider mismatch (GCP helper for Cloudflare connection) rejected (400).
    const mismatchRes = await startReconnect("gcp", "sess_owner", targetId);
    expect(mismatchRes!.status).toBe(400);

    // Positive in-place OAuth reconnect flow:
    const startedRes = await startReconnect("cloudflare", "sess_owner", targetId);
    expect(startedRes!.status).toBe(200);
    const cookie = startedRes!.headers.get("set-cookie")!.split(";")[0]!;
    const started = await startedRes!.json() as { state: string };

    const cbRes = await dispatch(
      `/api/v1/connections/oauth/cloudflare/callback?code=synthetic_code&state=${encodeURIComponent(started.state)}`,
      { headers: { cookie } },
    );
    expect(cbRes!.status).toBe(303);
    const redirectUrl = new URL(cbRes!.headers.get("location")!);
    expect(redirectUrl.searchParams.get("connected")).toBe("1");
    expect(redirectUrl.searchParams.get("connection_id")).toBe(targetId);
    expect(redirectUrl.searchParams.get("connection_status")).toBe("verified");

    // Verify existing connection updated IN PLACE (same ID, owner, scope, provider, createdAt; fresh status & expiry!).
    const updated = await ledger.getConnection(targetId);
    expect(updated).toBeDefined();
    expect(updated!.id).toBe(targetId);
    expect(updated!.ownerAccountId).toBe("user_owner");
    expect(updated!.scope).toBe("personal");
    expect(updated!.providerSource).toBe("registry.opentofu.org/cloudflare/cloudflare");
    expect(updated!.displayName).toBe("My Cloudflare");
    expect(updated!.createdAt).toBe(originalCreatedAt);
    expect(updated!.status).toBe("verified");
    // Refresh-token-backed OAuth clears any stale past expiry (or sets a future expiry).
    expect(updated!.expiresAt === undefined || Date.parse(updated!.expiresAt) > Date.now() + 60_000).toBe(true);

    // No duplicate personal connection was created!
    const ownedConnections = await operations.connections.listOwnedConnections!("user_owner");
    expect(ownedConnections.filter((c) => c.status !== "revoked")).toHaveLength(1);

    // Replaying the callback fails closed and never creates a duplicate connection.
    const replayRes = await dispatch(
      `/api/v1/connections/oauth/cloudflare/callback?code=synthetic_code&state=${encodeURIComponent(started.state)}`,
      { headers: { cookie } },
    );
    expect(replayRes!.status).toBe(303);
    expect(new URL(replayRes!.headers.get("location")!).searchParams.get("connection_error")).toBe("oauth_failed");
    expect((await operations.connections.listOwnedConnections!("user_owner")).filter((c) => c.status !== "revoked")).toHaveLength(1);
  });

  test("Takoform v1 Direct Login reconnect updates existing connection in place and bypasses connection quota cap", async () => {
    const ledger = new InMemoryOpenTofuControlStore();
    const store = new InMemoryAccountsStore();
    await makeAccountSession(store, "user_owner", "sess_owner");

    const freshExpiryIso = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    const fetchMock = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === `${HOST_ORIGIN}/.well-known/takoform` && method === "GET") {
        return Response.json({
          api: "takoform.com/v1",
          baseUrl: `${HOST_ORIGIN}/v1`,
          name: "Example Takoform Host",
          login: true,
          settlement: {
            paymentMethods: [{
              method: "prepaid_credit", asset: "USD", billingModel: "prepaid",
              autonomous: true, supportsStanding: true,
            }],
          },
        });
      }
      if (url === `${HOST_ORIGIN}/v1/login` && method === "POST") {
        return Response.json({
          status: "pending",
          id: "login_reconnect_1",
          pollSecret: "poll_secret_reconnect_1",
          userCode: "RCNT-1234",
          verificationUrl: `${HOST_ORIGIN}/device/verify`,
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          pollIntervalSeconds: 1,
        });
      }
      if (url === `${HOST_ORIGIN}/v1/login/login_reconnect_1/poll` && method === "POST") {
        return Response.json({
          status: "approved",
          credential: {
            scheme: "Bearer",
            token: "SYNTHETIC_FRESH_TAKOFORM_KEY",
            expiresAt: freshExpiryIso,
          },
        });
      }
      if (url === `${HOST_ORIGIN}/v1/allowances?status=active` && method === "GET") {
        return Response.json({
          items: [{
            id: "alw_fresh_1",
            method: "prepaid_credit",
            asset: "USD",
            status: "active",
            availableAmount: "5.00",
            windowSeconds: null,
          }],
        });
      }
      throw new Error(`unexpected fetch ${method} ${url}`);
    }) as typeof fetch;

    const takoformDirectLogin = createTakoformV1DirectLoginService({
      stateSecret: TEST_TAKOFORM_SECRET,
      credentialRecipes: REFERENCE_CREDENTIAL_RECIPES,
      fetchImpl: fetchMock,
    });
    const recipeById = new Map(REFERENCE_CREDENTIAL_RECIPES.map((r) => [r.id, r]));
    const vault = new StaticSecretConnectionVault({
      store: ledger,
      crypto: new PartitionedSecretBoundaryCrypto({ globalPassphrase: "test-global-vault-passphrase-32bytes" }),
      credentialRecipeResolver: (id) => recipeById.get(id),
    });

    const { operations } = await createTakosumiService({
      authorizeInterfaceBearer: () => undefined,
      role: "takosumi-api",
      runtimeEnv: { TAKOSUMI_ENVIRONMENT: "test", TAKOSUMI_DEV_MODE: "1" },
      opentofuControlStore: ledger,
      opentofuConnectionVault: vault,
      interfaceStores: createInMemoryInterfaceStores(),
      takoformV1DirectLogin: takoformDirectLogin,
    });

    // Enforce maxConnections = 1 so creating a NEW connection would be quota-blocked,
    // proving in-place reconnect succeeds even at the connection quota ceiling!
    const quotaOps: ControlPlaneOperations = {
      ...(operations as unknown as ControlPlaneOperations),
      testConnection: async (id) => {
        const current = await ledger.getConnection(id);
        if (current) {
          await ledger.putConnection({ ...current, status: "verified", updatedAt: new Date().toISOString() });
        }
        return { status: "verified" };
      },
      accountQuotas: {
        getEntitlements: async () => ({
          planTier: "free",
          limits: { maxApps: 5, maxConnections: 1, maxRunsPerDay: 50 },
        }),
      } as never,
    };

    const existing = await operations.createConnection({
      scope: "personal",
      ownerAccountId: "user_owner",
      provider: "registry.opentofu.org/takos-inc/takoform",
      providerSource: "registry.opentofu.org/takos-inc/takoform",
      displayName: "My Takoform",
      materialization: "env",
      credentialRecipe: {
        id: TAKOFORM_V1_DIRECT_LOGIN_RECIPE_ID,
        authMode: TAKOFORM_V1_DIRECT_LOGIN_AUTH_MODE,
        secretPartition: "provider-credentials",
      },
      values: {
        TAKOFORM_ENDPOINT: HOST_ORIGIN,
        TAKOFORM_TOKEN: "SYNTHETIC_OLD_TAKOFORM_KEY",
        TAKOFORM_ALLOWANCE_ID: "alw_old_1",
      },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    } as never, undefined, "user_owner");
    const targetId = existing.connection.id;
    await ledger.putConnection({
      ...(await ledger.getConnection(targetId))!,
      status: "expired",
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });

    const call = (path: string, body: unknown) => {
      const url = new URL(`${ORIGIN}${path}`);
      return handleControlRoute({
        request: new Request(url, {
          method: "POST",
          headers: {
            cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=sess_owner`,
            origin: ORIGIN,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        }),
        url,
        store,
        operations: quotaOps,
      });
    };

    // Start Direct Login with reconnectConnectionId even though user is at maxConnections = 1!
    const startRes = await call("/api/v1/connections/takoform-v1/login/start", {
      endpoint: HOST_ORIGIN,
      reconnectConnectionId: targetId,
    });
    expect(startRes!.status).toBe(200);
    const started = await startRes!.json() as { state: string; verificationUrl: string };
    expect(started.verificationUrl).toContain(`${HOST_ORIGIN}/device/verify`);

    // Poll updates the existing connection in place.
    const pollRes = await call("/api/v1/connections/takoform-v1/login/poll", {
      state: started.state,
    });
    expect(pollRes!.status).toBe(200);
    const polled = await pollRes!.json() as { status: string; reconnected?: boolean; connection: { id: string; status: string } };
    expect(polled.status).toBe("approved");
    expect(polled.reconnected).toBe(true);
    expect(polled.connection.id).toBe(targetId);
    expect(polled.connection.status).toBe("verified");

    // Still only 1 connection owned by user_owner, updated in place with verified status!
    const allOwned = await operations.connections.listOwnedConnections!("user_owner");
    expect(allOwned).toHaveLength(1);
    expect(allOwned[0]!.id).toBe(targetId);
    expect(allOwned[0]!.status).toBe("verified");
    expect(allOwned[0]!.expiresAt === undefined || Date.parse(allOwned[0]!.expiresAt) > Date.now() + 20 * 24 * 60 * 60 * 1000).toBe(true);
    // Replaying the same poll state fails closed (409 conflict).
    const replayPoll = await call("/api/v1/connections/takoform-v1/login/poll", {
      state: started.state,
    });
    expect(replayPoll!.status).toBe(409);
  });
});
