// takos-secret-scan: synthetic — local test fixtures, fake OAuth helpers, and synthetic tokens only.
import { describe, expect, test } from "bun:test";
import { readCapsuleAppLiveAttentionCounts } from "../../../../accounts/service/src/control/capsule-app.ts";
import { stableJsonDigest } from "../../../../core/shared/runtime/digest.ts";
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
    // Correct actor consumes it once and leaves a consumed tombstone.
    const consumed = await store.consumeConnectionReconnectIntent("sha256:reconnect_intent_1", remoteSubject, now + 1);
    expect(consumed?.connectionId).toBe("conn_1");
    const tombstone = await store.findConnectionReconnectIntent("sha256:reconnect_intent_1");
    expect(tombstone?.consumedAt).toBe(now + 1);
    expect(tombstone?.browserBindingHash).toBe("__consumed__");
    // Second consume (replay) returns undefined and keeps the tombstone intact.
    expect(await store.consumeConnectionReconnectIntent("sha256:reconnect_intent_1", remoteSubject, now + 2)).toBeUndefined();
    expect((await store.findConnectionReconnectIntent("sha256:reconnect_intent_1"))?.consumedAt).toBe(now + 1);

    // [P1-1] Expired & tombstoned reconnect intents are pruned by scheduled retention sweep while live intents remain.
    await store.createConnectionReconnectIntent({
      id: "sha256:reconnect_intent_live",
      browserBindingHash: remoteSubject,
      purpose: "connection_reconnect",
      flow: "takoform_v1",
      connectionId: "conn_2",
      actorAccountId: remoteSubject,
      providerSource: "registry.opentofu.org/takos-inc/takoform",
      createdAt: now,
      expiresAt: now + 4 * 60 * 60 * 1000,
    });
    await store.createConnectionReconnectIntent({
      id: "sha256:reconnect_intent_expired",
      browserBindingHash: remoteSubject,
      purpose: "connection_reconnect",
      flow: "oauth",
      helperId: "cloudflare",
      connectionId: "conn_3",
      actorAccountId: remoteSubject,
      providerSource: "registry.opentofu.org/cloudflare/cloudflare",
      createdAt: now - 10_000,
      expiresAt: now - 1,
    });
    // Running pruneConnectionOAuthAttempts also sweeps expired reconnect intents automatically!
    await store.pruneConnectionOAuthAttempts({ now: now + 2 * 60 * 60 * 1000 });
    expect(await store.findConnectionReconnectIntent("sha256:reconnect_intent_1")).toBeUndefined();
    expect(await store.findConnectionReconnectIntent("sha256:reconnect_intent_expired")).toBeUndefined();
    expect((await store.findConnectionReconnectIntent("sha256:reconnect_intent_live"))?.connectionId).toBe("conn_2");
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

    // [P1-1] Far-future acknowledgedAt (e.g. 2099-01-01) is rejected with 400 and never poisons the watermark.
    const postFuture = await call("/api/v1/dashboard/notifications/acknowledge", "sess_alice", "POST", {
      acknowledgedAt: "2099-01-01T00:00:00.000Z",
    });
    expect(postFuture?.status).toBe(400);
    expect(await (await call("/api/v1/dashboard/notifications/acknowledge", "sess_alice"))!.json()).toEqual({
      acknowledgedAt: "2026-12-09T12:00:00.000Z",
    });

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

    let fundedManagement = false;
    const managementChecks: string[] = [];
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
        officialManagementAuthorization: async (_session, workspaceId) => {
          managementChecks.push(workspaceId);
          return fundedManagement;
        },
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

    // The unaffiliated Host may complete authentication, but no official
    // management Connection is minted while this Workspace is unfunded.
    const blockedPoll = await call("/api/v1/connections/takoform-v1/login/poll", {
      state: started.state,
    });
    expect(blockedPoll!.status).toBe(403);
    expect(managementChecks).toHaveLength(1);
    expect((await operations.connections.listOwnedConnections!("user_owner"))[0]?.status).toBe("expired");
    fundedManagement = true;
    // The external approval has already been consumed; restarting after
    // funding produces a fresh signed login state instead of replaying it.
    const fundedStart = await call("/api/v1/connections/takoform-v1/login/start", {
      endpoint: HOST_ORIGIN, reconnectConnectionId: targetId,
    });
    expect(fundedStart!.status).toBe(200);
    const fundedState = (await fundedStart!.json() as { state: string }).state;

    // Poll updates the existing connection in place.
    const pollRes = await call("/api/v1/connections/takoform-v1/login/poll", {
      state: fundedState,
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
      state: fundedState,
    });
    expect(replayPoll!.status).toBe(409);

    // [P0-2a] Even if a Direct Login reconnect intent was pruned/expired before poll AND
    // the account has unlimited connection quota, the signed state prefix forces 409 conflict
    // and NEVER falls through to createConnection!
    const start2Res = await call("/api/v1/connections/takoform-v1/login/start", {
      endpoint: HOST_ORIGIN,
      reconnectConnectionId: targetId,
    });
    expect(start2Res!.status).toBe(200);
    const started2 = await start2Res!.json() as { state: string };
    await store.pruneConnectionReconnectIntents({ now: Date.now() + 2 * 60 * 60 * 1000 });
    expect(await store.findConnectionReconnectIntent(await stableJsonDigest(started2.state))).toBeUndefined();
    let directLoginCreateCalls = 0;
    const unlimitedOps: ControlPlaneOperations = {
      ...(operations as unknown as ControlPlaneOperations),
      createConnection: async (...args) => {
        directLoginCreateCalls += 1;
        return await operations.createConnection(...args);
      },
    };
    const poll2Url = new URL(`${ORIGIN}/api/v1/connections/takoform-v1/login/poll`);
    const expiredPoll = await handleControlRoute({
      request: new Request(poll2Url, {
        method: "POST",
        headers: {
          cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=sess_owner`,
          origin: ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ state: started2.state }),
      }),
      url: poll2Url,
      store,
      operations: unlimitedOps,
    });
    expect(expiredPoll!.status).toBe(409);
    expect(directLoginCreateCalls).toBe(0);
    expect(await operations.connections.listOwnedConnections!("user_owner")).toHaveLength(1);
  });

  test("[P0-2a & P1-3] expired/missing/consumed reconnect intents NEVER fall through to createConnection, spoofed prefix is rejected, and allowedProviders allows reconnecting pre-existing connections", async () => {
    const ledger = new InMemoryOpenTofuControlStore();
    const store = new InMemoryAccountsStore();
    await makeAccountSession(store, "user_owner", "sess_owner");

    let createCalls = 0;
    const rawHelper = createConnectionOAuthHelpers({
      stateSecret: "reconnect-fail-closed-state-secret-32b!",
      descriptors: connectionOAuthDescriptorsFromEnv({
        TAKOSUMI_CLOUDFLARE_OAUTH_CLIENT_ID: "cf-client",
        TAKOSUMI_CLOUDFLARE_OAUTH_REDIRECT_URI: `${ORIGIN}/api/v1/connections/oauth/cloudflare/callback`,
      }),
    }, (async () =>
      Response.json({
        access_token: "SYNTHETIC_ACCESS_FAIL_CLOSED",
        refresh_token: "SYNTHETIC_REFRESH_FAIL_CLOSED",
        expires_in: 3600,
      })) as typeof fetch);
    // Simulate a helper without browser-binding cookie rejection so the reconnect
    // intent & signed state fail-closed guards are exercised directly!
    const helpers = {
      cloudflare: {
        ...rawHelper.cloudflare!,
        browserBindingRequired: false,
      },
    };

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

    const initial = await operations.createConnection({
      scope: "personal",
      ownerAccountId: "user_owner",
      provider: "registry.opentofu.org/cloudflare/cloudflare",
      providerSource: "registry.opentofu.org/cloudflare/cloudflare",
      displayName: "Legacy Cloudflare",
      materialization: "env",
      credentialRecipe: { id: "cloudflare", authMode: "oauth", secretPartition: "provider-credentials" },
      values: { CLOUDFLARE_API_TOKEN: "SYNTHETIC_OLD_CF" },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    } as never, undefined, "user_owner");
    const targetId = initial.connection.id;
    await ledger.putConnection({
      ...(await ledger.getConnection(targetId))!,
      status: "expired",
      expiresAt: new Date(Date.now() - 60_000).toISOString(),
    });

    // Restrict TAKOSUMI_ALLOWED_PROVIDERS to a different provider — in-place reconnect on
    // an already-existing owned Cloudflare connection MUST still be permitted!
    const restrictedOps: ControlPlaneOperations = {
      ...(operations as unknown as ControlPlaneOperations),
      allowedProviders: ["registry.opentofu.org/takos-inc/takoform"],
      createConnection: async (...args) => {
        createCalls += 1;
        return await operations.createConnection(...args);
      },
      testConnection: async (id) => {
        const current = await ledger.getConnection(id);
        if (current) await ledger.putConnection({ ...current, status: "verified", updatedAt: new Date().toISOString() });
        return { status: "verified" };
      },
    };

    const dispatch = (path: string, init?: RequestInit) => {
      const url = new URL(`${ORIGIN}${path}`);
      return handleControlRoute({ request: new Request(url, init), url, store, operations: restrictedOps });
    };

    // 1. Spoofing the internal reconnect prefix on normal create is rejected with 400.
    const spoofed = await dispatch("/api/v1/connections/oauth/cloudflare/start", {
      method: "POST",
      headers: {
        cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=sess_owner`,
        origin: ORIGIN,
        "content-type": "application/json",
      },
      body: JSON.stringify({ displayName: `__takosumi_reconnect_v1__:${targetId}` }),
    });
    expect(spoofed!.status).toBe(400);

    // 2. Start reconnect on existing legacy Cloudflare connection even though allowedProviders excludes Cloudflare!
    const startedRes = await dispatch("/api/v1/connections/oauth/cloudflare/start", {
      method: "POST",
      headers: {
        cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=sess_owner`,
        origin: ORIGIN,
        "content-type": "application/json",
      },
      body: JSON.stringify({ reconnectConnectionId: targetId }),
    });
    expect(startedRes!.status).toBe(200);
    const { state } = await startedRes!.json() as { state: string };

    // First callback succeeds in place and preserves original displayName ("Legacy Cloudflare").
    const cb1 = await dispatch(
      `/api/v1/connections/oauth/cloudflare/callback?code=syn_1&state=${encodeURIComponent(state)}`,
    );
    expect(cb1!.status).toBe(303);
    const url1 = new URL(cb1!.headers.get("location")!);
    expect(url1.searchParams.get("connected")).toBe("1");
    expect(url1.searchParams.get("connection_id")).toBe(targetId);
    expect((await ledger.getConnection(targetId))?.displayName).toBe("Legacy Cloudflare");
    expect(createCalls).toBe(0);

    // Second callback with the SAME state (tombstoned reconnect intent) MUST fail closed and NEVER call createConnection!
    const cb2 = await dispatch(
      `/api/v1/connections/oauth/cloudflare/callback?code=syn_2&state=${encodeURIComponent(state)}`,
    );
    expect(cb2!.status).toBe(303);
    expect(new URL(cb2!.headers.get("location")!).searchParams.get("connection_error")).toBe("oauth_failed");
    expect(createCalls).toBe(0);

    // Even after the tombstone is pruned/evicted (simulate cross-isolate/expired intent!),
    // the signed state prefix STILL forces fail-closed and NEVER calls createConnection!
    await store.pruneConnectionReconnectIntents({ now: Date.now() + 2 * 60 * 60 * 1000 });
    expect(await store.findConnectionReconnectIntent(await stableJsonDigest(state))).toBeUndefined();
    const cb3 = await dispatch(
      `/api/v1/connections/oauth/cloudflare/callback?code=syn_3&state=${encodeURIComponent(state)}`,
    );
    expect(cb3!.status).toBe(303);
    expect(new URL(cb3!.headers.get("location")!).searchParams.get("connection_error")).toBe("oauth_failed");
    expect(createCalls).toBe(0);
  });

  test("[P1-2] readCapsuleAppLiveAttentionCounts chunks getInstallConfigsByIds <= 40 and bounds overview concurrency <= 8", async () => {
    const configBatchSizes: number[] = [];
    let activeRunsReads = 0;
    let maxConcurrentRunsReads = 0;
    const capsules = Array.from({ length: 90 }, (_, i) => ({
      id: `cap_${i}`,
      workspaceId: "ws_chunk",
      installConfigId: `cfg_${i}`,
      sourceId: `src_${i}`,
      name: `app-${i}`,
      environment: "production",
      status: i < 3 ? "error" : "active",
      currentStateVersionId: `sv_${i}`,
      currentStateGeneration: 1,
      createdAt: "2026-12-09T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    }));
    const ctx = {
      session: { subject: "user_chunk", credential: "session" },
      url: new URL(ORIGIN),
      store: new InMemoryAccountsStore(),
      operations: {
        capsules: {
          getInstallConfigsByIds: async (ids: readonly string[]) => {
            configBatchSizes.push(ids.length);
            return ids.map((id) => ({ id, workspaceId: "ws_chunk", modulePath: "." }));
          },
          getProviderBindingSetByCapsule: async () => undefined,
        },
        connections: {
          listProviderConnections: async () => [],
        },
        gitInstallPlans: {
          preparingCoordinatorForCapsule: async () => undefined,
        },
        listInterfaceMaterializationFailures: async () => [],
        listCapsuleRunsPage: async () => {
          activeRunsReads += 1;
          maxConcurrentRunsReads = Math.max(maxConcurrentRunsReads, activeRunsReads);
          await new Promise((resolve) => setTimeout(resolve, 1));
          activeRunsReads -= 1;
          return { runs: [] };
        },
      },
    } as never;

    const counts = await readCapsuleAppLiveAttentionCounts(ctx, capsules as never, Date.now());
    expect(counts).toEqual({ needsAttentionApps: 3, pendingApprovals: 0 });
    const withUnapplied = [
      ...capsules,
      {
        id: "cap_unapplied_err",
        workspaceId: "ws_chunk",
        projectId: "proj_chunk",
        sourceId: "src_unapplied_err",
        installConfigId: "cfg_unapplied_err",
        name: "app-unapplied-err",
        environment: "production",
        status: "error",
        currentStateGeneration: 0,
        createdAt: "2026-12-09T00:00:00.000Z",
        updatedAt: "2026-12-09T00:00:00.000Z",
      },
    ];
    const countsWithUnapplied = await readCapsuleAppLiveAttentionCounts(ctx, withUnapplied as never, Date.now());
    expect(countsWithUnapplied).toEqual({ needsAttentionApps: 3, pendingApprovals: 0 });
    expect(configBatchSizes).toEqual([40, 40, 10, 40, 40, 11]);
    expect(Math.max(...configBatchSizes)).toBeLessThanOrEqual(40);
    // Each app issues up to 2 run-page reads (latest lifecycle + drift), across at most 8 apps concurrently.
    expect(maxConcurrentRunsReads).toBeLessThanOrEqual(16);
  });
});
