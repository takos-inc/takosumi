import { expect, jest, spyOn, test } from "bun:test";
import {
  authenticateSharedAuthRequest,
  handleSharedAuthRouteRequest,
  handleSharedAuthAccountBoundaryRequest,
  resolveSharedAuthWorkspace,
  type SharedAuthEnvironment,
  type SharedAuthRpc,
} from "../../../worker/src/shared_auth_rpc.ts";
import worker, {
  handlePlatformExtensionRouteRequest,
  handlePlatformSharedAuthControlRequest,
  handlePlatformSharedAuthSessionRequest,
  handlePlatformSharedDashboardSessionRequest,
  verifyPlatformExtensionBearerToken,
  type CloudflareWorkerEnv,
} from "../../../deploy/platform/worker.ts";
import { D1AccountsStore } from "../../../accounts/service/src/d1-store.ts";
import { InMemoryAccountsStore } from "../../../accounts/service/src/store.ts";
import { canAccessWorkspace } from "../../../accounts/service/src/control/shared.ts";
import { officialManagementFailure } from "../../../accounts/service/src/control/official-management.ts";
import { ensureAutoConnectedTakoformPresets } from "../../../accounts/service/src/control/connections.ts";
import type { ControlDispatchContext } from "../../../accounts/service/src/control/shared.ts";
import type { ControlPlaneOperations } from "../../../accounts/service/src/control-operations.ts";
import {
  TAKOSUMI_SHARED_DASHBOARD_SESSION_PATH as dashboardSessionPath,
  TAKOSUMI_SHARED_DASHBOARD_SESSION_PROOF_HEADER as dashboardProof,
} from "../../../contract/capabilities.ts";
import { SqliteFakeD1 } from "../../helpers/deploy-control/sqlite_fake_d1.ts";
import { seedCapsuleModel } from "../../helpers/deploy-control/model_fixture.ts";
import { createTakosumiService } from "../../../core/bootstrap.ts";
import { InMemoryOpenTofuControlStore } from "../../../core/domains/deploy-control/store.ts";
import { createInMemoryInterfaceStores } from "../../../core/domains/interfaces/mod.ts";

const origin = "https://hosted.staging.example.test";
const cookie = "__Host-takosumi_hosted_session=opaque-rp-session";
const absenceHeader = "x-takosumi-shared-auth-absent";
function configured(rpc: SharedAuthRpc): SharedAuthEnvironment {
  return {
    TAKOSUMI_SHARED_AUTH_PROFILE: "shared-account",
    TAKOSUMI_SHARED_AUTH_ORIGIN: origin,
    TAKOSUMI_ENVIRONMENT: "staging",
    HOSTED: rpc,
  };
}
const rpc: SharedAuthRpc = {
  fetchSharedAuth: async () => new Response(null, { status: 204 }),
  authenticateSharedAuth: async () => ({ kind: "authenticated", accountId: "tsub_canonical" }),
  resolveSharedAuthWorkspace: async (_request, workspaceId) => ({
    kind: "authorized", accountId: "tsub_canonical", workspaceId, role: "viewer",
  }),
};
function request(path = "/extensions/hosted?workspaceId=ws_live", init: RequestInit = {}): Request {
  return new Request(`${origin}${path}`, { headers: { cookie }, ...init });
}

test("login callback receives only a reduced language and session reads receive none", async () => {
  const seen: Array<string | null> = [];
  const env = configured({ ...rpc, fetchSharedAuth: async (req) => {
    seen.push(req.headers.get("accept-language"));
    return new Response(null, { status: 204 });
  } });
  for (const path of ["/auth/oidc/callback", "/auth/oidc/session"]) {
    await handleSharedAuthRouteRequest(request(path, { headers: { "accept-language": "ja-JP,en;q=0.8" } }), env);
  }
  await handleSharedAuthRouteRequest(request("/auth/oidc/callback", {
    headers: { "accept-language": "ja;q=0,en" },
  }), env);
  expect(seen).toEqual(["ja", null, null]);
});

test("stock OSS never invokes an available private authentication service", async () => {
  let calls = 0;
  const env = { HOSTED: { ...rpc, authenticateSharedAuth: async () => { calls++; return { kind: "unauthenticated" as const }; } } };
  expect(await authenticateSharedAuthRequest(request(), env)).toBeUndefined();
  expect(await handleSharedAuthRouteRequest(request("/auth/oidc/login"), env)).toBeUndefined();
  expect(calls).toBe(0);
});

test("stock OSS reserves only the exact browser RP session GET as an absent route", async () => {
  const env = { HOSTED: rpc };
  const absent = await handleSharedAuthRouteRequest(request("/auth/oidc/session"), env);
  expect(absent?.status).toBe(404);
  expect(absent?.headers.get("cache-control")).toBe("no-store");
  expect(absent?.headers.get(absenceHeader)).toBe("1");
  expect(await absent?.json()).toEqual({ error: "not_found" });
  expect(await handleSharedAuthRouteRequest(request("/auth/oidc/session", { method: "HEAD" }), env)).toBeUndefined();
  expect(await handleSharedAuthRouteRequest(request("/auth/oidc/session?other=1"), env)).toBeUndefined();
  expect(await handleSharedAuthRouteRequest(request("/auth/oidc/login"), env)).toBeUndefined();
  const broken = await handleSharedAuthRouteRequest(request("/auth/oidc/session"), {
    ...configured(rpc),
    TAKOSUMI_SHARED_AUTH_ORIGIN: undefined,
  });
  expect(broken?.status).toBe(503);
});

test("configured RP response cannot forward the gateway's absence marker", async () => {
  const forwarded = await handleSharedAuthRouteRequest(request("/auth/oidc/session"),
    configured({
      ...rpc,
      fetchSharedAuth: async () => Response.json({ error: "not_found" }, {
        status: 404,
        headers: { [absenceHeader]: "1" },
      }),
    }));
  expect(forwarded?.status).toBe(404);
  expect(forwarded?.headers.get(absenceHeader)).toBeNull();
  expect(forwarded?.headers.get("cache-control")).toBe("no-store");
  expect(await forwarded?.json()).toEqual({ error: "not_found" });
});

test("local account management is absent on every opted-in product alias; separate issuer and self-host keep their account routes", async () => {
  const env = configured(rpc);
  for (const path of ["/api/v1/account/tokens", "/api/v1/account/shared-workspaces/bootstrap", "/api/v1/account/session/forged"]) {
    expect((await handleSharedAuthAccountBoundaryRequest(request(path), env))?.status).toBe(404);
    expect((await handleSharedAuthAccountBoundaryRequest(new Request("https://alias.staging.example.test" + path), env))?.status).toBe(404);
    expect(await handleSharedAuthAccountBoundaryRequest(request(path), { HOSTED: rpc })).toBeUndefined();
  }
  const signIn = await handleSharedAuthAccountBoundaryRequest(request("/sign-in?return=https://evil.example.test"), env);
  expect(signIn?.headers.get("location")).toBe(origin + "/auth/oidc/login");
  expect(await handleSharedAuthAccountBoundaryRequest(request("/oauth/token"), env)).toBeUndefined();
  expect(await handleSharedAuthAccountBoundaryRequest(request("/api/v1/account/session/me"), env)).toBeUndefined();
  // Takosumi Mobile pushers are served on the product host by the platform's
  // own RP-authenticated handler; alternate URLs still find nothing.
  for (const path of ["/api/v1/account/notification-pushers", "/api/v1/account/notification-pushers/npsh_x"]) {
    expect(await handleSharedAuthAccountBoundaryRequest(request(path), env)).toBeUndefined();
    expect((await handleSharedAuthAccountBoundaryRequest(new Request("https://alias.staging.example.test" + path), env))?.status).toBe(404);
  }
  // Only those two shapes: nothing else under the prefix passes.
  for (const path of ["/api/v1/account/notification-pushers/", "/api/v1/account/notification-pushers/npsh_x/",
    "/api/v1/account/notification-pushers/npsh_x/extra", "/api/v1/account/notification-pushersx"]) {
    expect((await handleSharedAuthAccountBoundaryRequest(request(path), env))?.status, path).toBe(404);
  }
  expect(await handleSharedAuthAccountBoundaryRequest(request("/sign-in"), {})).toBeUndefined();
});

test("guarded GET confirms the shared-profile response only after RP authentication", async () => {
  const path = "/api/v1/dashboard/bootstrap?includeWorkspaces=false";
  const headers = { cookie, "x-takosumi-shared-auth-read": "1" };
  const env = configured(rpc) as CloudflareWorkerEnv;
  const deps = {
    store: new InMemoryAccountsStore(),
    resolveOperations: async () => ({}) as ControlPlaneOperations,
  };
  const current = await handlePlatformSharedAuthControlRequest(request(path, { headers }), env, deps);
  expect(current?.status).toBe(200);
  expect(current?.headers.get("x-takosumi-shared-auth-read")).toBe("1");
  expect(await current?.json()).toMatchObject({ session: { subject: "tsub_canonical" } });
  const revoked = configured({
    ...rpc,
    authenticateSharedAuth: async () => ({ kind: "unauthenticated" }),
  }) as CloudflareWorkerEnv;
  const signedOut = await handlePlatformSharedAuthControlRequest(request(path, { headers }), revoked, deps);
  expect(signedOut?.status).toBe(401);
  expect(signedOut?.headers.get("x-takosumi-shared-auth-read")).toBeNull();
});

test("guarded completed Run reads retain current app access and the launcher Principal Binding", async () => {
  const ledger = new InMemoryOpenTofuControlStore();
  const { capsule, workspace } = await seedCapsuleModel(ledger);
  const subject = "tsub_canonical";
  await ledger.putWorkspace({ ...workspace, ownerUserId: subject });
  const member = {
    id: "member_fixture", workspaceId: workspace.id, accountId: subject,
    roles: ["owner"], status: "active", createdAt: workspace.createdAt, updatedAt: workspace.updatedAt,
  } as const;
  await ledger.putWorkspaceMember(member);
  await ledger.putCapsule({ ...capsule, status: "active", currentStateGeneration: 1 });
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: ledger,
    interfaceStores: createInMemoryInterfaceStores({ workspaceManagementAuthority: ledger }),
  });
  expect(await operations.appOwnership.initializeOwnershipIfMissing({
    capsuleId: capsule.id, ownerAccountId: subject, ownershipEpoch: 0,
    managementState: "active", managementEpoch: 0, storageRoot: `apps/${capsule.id}`,
  })).toBe(true);
  const launcher = await operations.interfaces.create({
    workspaceId: capsule.workspaceId,
    name: "shared-run-launcher",
    ownerRef: { kind: "Capsule", id: capsule.id },
    spec: { type: "interface.ui.surface", version: "1", document: { launcher: true },
      inputs: { url: { source: "literal", value: "https://fixture-app.example.test" } },
      access: { visibility: "workspace" } },
  });
  const binding = await operations.interfaces.createBinding(launcher.metadata.id, {
    subjectRef: { kind: "Principal", id: subject }, permissions: ["ui.open"], delivery: { type: "none" },
  });
  let identity: Awaited<ReturnType<SharedAuthRpc["authenticateSharedAuth"]>> = { kind: "authenticated", accountId: subject };
  const authenticate = jest.fn(async () => identity);
  const env = configured({ ...rpc, authenticateSharedAuth: authenticate }) as CloudflareWorkerEnv;
  const store = new InMemoryAccountsStore();
  const deps = { store, resolveOperations: async () => operations as unknown as ControlPlaneOperations };
  const marker = "x-takosumi-shared-auth-read";
  const get = (path: string) => handlePlatformSharedAuthControlRequest(
    request(path, { headers: { cookie, [marker]: "1" } }), env, deps,
  );
  const capsulePath = `/api/v1/capsules/${capsule.id}`;
  const screensPath = `/api/v1/ui-surfaces?capsuleId=${capsule.id}`;
  const reads = [capsulePath, capsulePath + "/state-versions", capsulePath + "/activity?limit=100", screensPath];
  for (const path of reads) {
    const response = await get(path);
    expect(response?.status, path).toBe(200);
    expect(response?.headers.get(marker), path).toBe("1");
    expect(response?.headers.get("cache-control"), path).toBe("no-store");
    if (path === screensPath) expect((await response?.json()).interfaces).toHaveLength(1);
  }
  expect(authenticate).toHaveBeenCalledTimes(reads.length);
  expect((await get("/api/v1/ui-surfaces"))?.headers.get(marker)).toBeNull();

  await ledger.putWorkspaceMember({ ...member, status: "suspended" });
  for (const path of reads.slice(0, -1)) expect((await get(path))?.ok, path).toBe(false);
  expect(await (await get(screensPath))?.json()).toMatchObject({ interfaces: [] });
  await ledger.putWorkspaceMember(member);
  await operations.interfaces.revokeBinding(launcher.metadata.id, binding.metadata.id);
  expect(await (await get(screensPath))?.json()).toMatchObject({ interfaces: [] });

  identity = { kind: "unauthenticated" };
  for (const path of reads) {
    const response = await get(path);
    expect(response?.status, path).toBe(401);
    expect(response?.headers.get(marker), path).toBeNull();
  }
});

test("cold dashboard bootstrap authenticates the RP once and only reads the session", async () => {
  let identity: Awaited<ReturnType<SharedAuthRpc["authenticateSharedAuth"]>> = { kind: "authenticated", accountId: "tsub_canonical" };
  const authenticate = jest.fn(async (incoming: Request) => {
    expect(incoming.headers.get("cookie")).toBe(cookie);
    return identity;
  });
  const health = jest.fn(rpc.fetchSharedAuth);
  const env = configured({ ...rpc, authenticateSharedAuth: authenticate, fetchSharedAuth: health }) as CloudflareWorkerEnv;
  const operations = jest.fn(async () => { throw new Error("fixture Control resolver unavailable"); });
  const deps = { store: new InMemoryAccountsStore(), resolveOperations: operations };
  const call = (path = dashboardSessionPath, init?: RequestInit) => handlePlatformSharedDashboardSessionRequest(request(path, init), env, deps);

  const success = await call();
  expect(success.status).toBe(200);
  expect(success.headers.get("cache-control")).toBe("no-store");
  expect(success.headers.get(dashboardProof)).toBe("1");
  expect(success.headers.get("server-timing")).toMatch(/^tk_dashboard;dur=\d+\.\d, tk_control_auth;dur=\d+\.\d$/u);
  expect(await success.json()).toEqual({ session: { subject: "tsub_canonical" } });
  expect(authenticate).toHaveBeenCalledTimes(1);
  expect(health).not.toHaveBeenCalled();
  expect(operations).not.toHaveBeenCalled();

  for (const [next, status] of [["unauthenticated", 401], ["unavailable", 503]] as const) {
    identity = { kind: next };
    const denied = await call();
    expect(denied.status).toBe(status);
    expect(denied.headers.get(dashboardProof)).toBe("1");
    expect(denied.headers.get("server-timing")).toBeNull();
    expect(await denied.json()).toEqual(next === "unauthenticated"
      ? { error: "unauthenticated" }
      : { error: { code: "oidc_unavailable" } });
  }
  const brokenBinding = configured({
    ...rpc,
    authenticateSharedAuth: async () => { throw new Error("fixture RPC transport failure"); },
  }) as CloudflareWorkerEnv;
  const failure = await handlePlatformSharedDashboardSessionRequest(request(dashboardSessionPath), brokenBinding, deps);
  expect(failure.status).toBe(503);
  expect(failure.headers.get("server-timing")).toBeNull();
  expect(await failure.json()).toEqual({ error: "authentication_unavailable" });
  expect((await call(dashboardSessionPath, { method: "POST" })).status).toBe(405);
  expect((await call(dashboardSessionPath + "?includeNotifications=true")).status).toBe(400);
  expect((await call(dashboardSessionPath, { headers: { authorization: "Bearer fixture" } })).status).toBe(401);
  expect(authenticate).toHaveBeenCalledTimes(3);
  expect(operations).not.toHaveBeenCalled();

  identity = { kind: "authenticated", accountId: "tsub_canonical" };
  for (const path of [
    "/api/v1/dashboard/bootstrap?includeWorkspaces=false",
    "/api/v1/dashboard/bootstrap?includeWorkspaces=false&includeNotifications=true",
    "/api/v1/apps",
  ]) {
    const ordinary = await handlePlatformSharedAuthControlRequest(
      request(path, { headers: { cookie, [dashboardProof]: "1" } }), env, deps,
    );
    expect(ordinary?.status, path).toBe(503);
    expect(ordinary?.headers.get("server-timing"), path).toContain("tk_control_init");
    expect(ordinary?.headers.get("server-timing"), path).not.toContain("tk_control_auth");
    expect(ordinary?.headers.get(dashboardProof), path).toBeNull();
  }
  expect(operations).toHaveBeenCalledTimes(1); // The existing failed-initializer cooldown is shared by these reads.
});

test("only the initial Dashboard session can await a valid RP result after five seconds", async () => {
  const entered = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<Awaited<ReturnType<SharedAuthRpc["authenticateSharedAuth"]>>>();
  const authenticate = jest.fn(() => {
    if (authenticate.mock.calls.length === 2) entered.resolve();
    return ready.promise;
  });
  const env = configured({ ...rpc, authenticateSharedAuth: authenticate }) as CloudflareWorkerEnv;
  const resolveOperations = jest.fn(async () => ({}) as ControlPlaneOperations);
  const deps = { store: new InMemoryAccountsStore(), resolveOperations };
  jest.useFakeTimers();
  try {
    const cold = handlePlatformSharedDashboardSessionRequest(request(dashboardSessionPath), env, deps);
    const ordinary = handlePlatformSharedAuthControlRequest(
      request("/api/v1/dashboard/bootstrap?includeWorkspaces=false", {
        headers: { cookie, [dashboardProof]: "1" },
      }), env, deps,
    );
    await entered.promise;
    jest.advanceTimersByTime(5_000);
    const timeout = await ordinary;
    expect(timeout?.status).toBe(503);
    expect(await timeout?.json()).toEqual({ error: "authentication_unavailable" });
    expect(resolveOperations).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1_000);
    ready.resolve({ kind: "authenticated", accountId: "tsub_canonical" });
    const response = await cold;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ session: { subject: "tsub_canonical" } });
    expect(resolveOperations).not.toHaveBeenCalled();
  } finally {
    ready.resolve({ kind: "unauthenticated" });
    jest.useRealTimers();
  }
});

test.each(["deadline", "cancel"])("cold Dashboard %s cannot start Control after the RP returns late", async (mode) => {
  const entered = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<Awaited<ReturnType<SharedAuthRpc["authenticateSharedAuth"]>>>();
  const env = configured({ ...rpc, authenticateSharedAuth: () => {
    entered.resolve();
    return ready.promise;
  } }) as CloudflareWorkerEnv;
  const resolveOperations = jest.fn(async () => ({}) as ControlPlaneOperations);
  const attempt = new AbortController();
  jest.useFakeTimers();
  try {
    const pending = handlePlatformSharedDashboardSessionRequest(request(dashboardSessionPath, { signal: attempt.signal }), env,
      { resolveOperations });
    await entered.promise;
    if (mode === "deadline") {
      let settled = false;
      void pending.then(() => { settled = true; });
      jest.advanceTimersByTime(39_999);
      for (let index = 0; index < 10; index++) await Promise.resolve();
      expect(settled).toBe(false);
      jest.advanceTimersByTime(1);
    } else {
      attempt.abort();
      ready.resolve({ kind: "authenticated", accountId: "tsub_canonical" });
    }
    const response = await pending;
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "authentication_unavailable" });
    ready.resolve({ kind: "authenticated", accountId: "tsub_canonical" });
    await Promise.resolve();
    expect(resolveOperations).not.toHaveBeenCalled();
  } finally {
    ready.resolve({ kind: "unauthenticated" });
    jest.useRealTimers();
  }
});

test("shared authentication is an exact HTTPS staging-only operator opt-in", async () => {
  for (const change of [
    { TAKOSUMI_ENVIRONMENT: "production" },
    { TAKOSUMI_SHARED_AUTH_PROFILE: "unknown" },
    { TAKOSUMI_SHARED_AUTH_ORIGIN: `${origin}/` },
    { TAKOSUMI_SHARED_AUTH_ORIGIN: "http://hosted.staging.example.test" },
    { HOSTED: undefined },
  ]) {
    expect(await authenticateSharedAuthRequest(request(), { ...configured(rpc), ...change })).toEqual({ kind: "unavailable" });
  }
  expect(await authenticateSharedAuthRequest(new Request("https://other.example.test/"), configured(rpc))).toEqual({ kind: "unauthenticated" });
});

test("a pending private identity RPC reaches a bounded unavailable result without retrying", async () => {
  let calls = 0;
  const env = configured({ ...rpc, authenticateSharedAuth: async () => {
    calls++;
    return await new Promise<never>(() => {});
  } });
  const startedAt = performance.now();
  expect(await authenticateSharedAuthRequest(request(), env)).toEqual({ kind: "unavailable" });
  expect(performance.now() - startedAt).toBeLessThan(7_000);
  expect(calls).toBe(1);
}, 10_000);

test("explicit bearer and issuer session headers cannot fall back to an RP cookie", async () => {
  for (const headers of [
    { cookie, authorization: "Bearer forged-id-token" },
    { cookie, "x-takosumi-account-session": "sess_forged" },
  ]) {
    expect(await authenticateSharedAuthRequest(request("/", { headers }), configured(rpc))).toEqual({ kind: "unauthenticated" });
    expect((await handleSharedAuthRouteRequest(request("/auth/oidc/login", { headers }), configured(rpc)))?.status).toBe(401);
  }
});

test("an active identity-only issuer grant cannot authorize an extension with no required scopes", async () => {
  const introspection = async () => Response.json({
    active: true, token_use: "oauth_access",
    sub: "tsub_canonical", aud: "private-rp", scope: "openid profile email",
  });
  const client = {
    TAKOSUMI_ACCOUNTS_CLIENT_ID: "private-rp", TAKOSUMI_ACCOUNTS_CLIENT_SECRET: "test-only-client-secret",
  };
  const result = await verifyPlatformExtensionBearerToken(request(), {
    ...configured(rpc), ...client,
  } as CloudflareWorkerEnv, "test-only-user-access-token", undefined, introspection);
  expect(result).toEqual({ authenticated: false });
  const stock = await verifyPlatformExtensionBearerToken(request(),
    client as CloudflareWorkerEnv, "test-only-user-access-token", undefined, introspection);
  expect(stock).toMatchObject({ authenticated: true, authKind: "oauth-access-token", subject: "tsub_canonical" });
});

test("the private RPC receives credentials only in the RP cookie, with no forged context", async () => {
  let forwarded: Request | undefined;
  const env = configured({ ...rpc, authenticateSharedAuth: async (value) => {
    forwarded = value;
    return { kind: "authenticated", accountId: "tsub_canonical" };
  } });
  const identity = await authenticateSharedAuthRequest(request("/", {
    method: "POST", headers: {
      cookie, origin, "content-type": "application/json",
      "x-takosumi-platform-subject": "tsub_attacker",
      "x-takosumi-actor-context": "owner", "x-auth-user-service-key": "forged",
    }, body: JSON.stringify({ accountId: "tsub_attacker", role: "owner" }),
  }), env);
  expect(identity).toEqual({ kind: "authenticated", accountId: "tsub_canonical" });
  expect(forwarded?.headers.get("cookie")).toBe(cookie);
  expect(forwarded?.headers.get("x-takosumi-platform-subject")).toBeNull();
  expect(forwarded?.headers.get("x-takosumi-actor-context")).toBeNull();
  expect(forwarded?.headers.get("x-auth-user-service-key")).toBeNull();
  expect(await forwarded?.text()).toBe("");
});

test("auth routes and logout alias retain exact-origin CSRF and no-store", async () => {
  const env = configured(rpc);
  for (const suppliedOrigin of [undefined, "https://evil.example.test"]) {
    const response = await handleSharedAuthRouteRequest(request("/auth/oidc/logout", {
      method: "POST", headers: { cookie, ...(suppliedOrigin ? { origin: suppliedOrigin } : {}) },
    }), env);
    expect(response?.status).toBe(403);
  }
  expect((await handlePlatformSharedAuthSessionRequest(request("/api/v1/account/session/me", {
    method: "DELETE", headers: { cookie, origin },
  }), env))?.status).toBe(204);
  const mirror = await handlePlatformSharedAuthSessionRequest(request("/api/v1/account/session/me"), env);
  expect(await mirror?.json()).toEqual({ subject: "tsub_canonical", primaryAccountId: "tsub_canonical", expiresAt: 0 });
  expect(mirror?.headers.get("cache-control")).toBe("no-store");
  expect(await handleSharedAuthRouteRequest(request("/auth/oidc/session/extra"), env)).toBeUndefined();
});

test("the shared session mirror reads only the current RP account on a profile request", async () => {
  const path = "/api/v1/account/session/me";
  const env = configured(rpc);
  const store = new InMemoryAccountsStore();
  const account = { subject: "tsub_canonical", createdAt: 1, updatedAt: 1 } as const;
  const session = { subject: account.subject, primaryAccountId: account.subject, expiresAt: 0 };
  const findAccount = spyOn(store, "findCanonicalAccount");
  const lookup = () => store;
  const read = (query = "") => handlePlatformSharedAuthSessionRequest(request(path + query), env, lookup);
  store.saveAccount({ subject: "tsub_other", displayName: "Other person", email: "other@example.test",
    emailVerified: true, createdAt: 1, updatedAt: 1 });
  expect(await (await read())?.json()).toEqual(session);
  expect(await (await read("?include=profile&subject=tsub_other"))?.json()).toEqual(session);
  expect(findAccount).not.toHaveBeenCalled();

  const unregistered = await read("?include=profile");
  expect(unregistered?.status).toBe(401);
  expect(await unregistered?.json()).toEqual({ error: "unauthenticated" });
  for (const emailVerified of [undefined, false, true]) {
    store.saveAccount({ ...account, displayName: "  Current person  ", email: " self@example.test ", emailVerified,
      picture: "https://profile.example.test/image" });
    const response = await read("?include=profile");
    expect(response?.status).toBe(200);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(await response?.json()).toEqual({
      ...session, displayName: "Current person",
      ...(emailVerified === true ? { email: "self@example.test" } : {}),
    });
  }
  expect(findAccount.mock.calls).toEqual(Array.from({ length: 4 }, () => [account.subject]));

  for (const [kind, status, body] of [
    ["unauthenticated", 401, { error: "unauthenticated" }],
    ["unavailable", 503, { error: "authentication_unavailable" }],
  ] as const) {
    const response = await handlePlatformSharedAuthSessionRequest(
      request(path + "?include=profile"), configured({ ...rpc, authenticateSharedAuth: async () => ({ kind }) }), lookup,
    );
    expect(response?.status).toBe(status);
    expect(await response?.json()).toEqual(body);
  }
  expect(findAccount).toHaveBeenCalledTimes(4);
});

test("the shared profile refuses actual Accounts redirects and merge fences without changing the ordinary mirror", async () => {
  const db = new SqliteFakeD1();
  const store = new D1AccountsStore(db);
  await store.initialize();
  const subject = "tsub_canonical";
  const target = "tsub_target";
  for (const account of [subject, target]) {
    await store.saveAccount({ subject: account, displayName: account, email: `${account}@example.test`,
      emailVerified: true, createdAt: 1, updatedAt: 1 });
  }
  const path = "/api/v1/account/session/me";
  const getProfile = () => handlePlatformSharedAuthSessionRequest(request(path + "?include=profile"), configured(rpc), () => store);
  const assertRefused = async () => {
    const response = await getProfile();
    expect(response?.status).toBe(401);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(await response?.json()).toEqual({ error: "unauthenticated" });
  };
  const insertRecord = (bucket: string, key: string, document: object) => db
    .prepare("INSERT INTO takosumi_accounts_documents (bucket, key, document, updated_at) VALUES (?, ?, ?, ?)")
    .bind(bucket, key, JSON.stringify(document), 2);

  expect(await (await getProfile())?.json()).toMatchObject({ email: `${subject}@example.test` });
  const operationId = "fixture-migration";
  await insertRecord("identity_merge_locks", subject, { operationId }).run();
  expect(await store.isAccountAuthenticationFenced(subject)).toBe(true);
  const canonical = spyOn(store, "findCanonicalAccount");
  await assertRefused();
  expect(canonical).not.toHaveBeenCalled();

  // Finish the local merge when the profile reaches the real store fence
  // read. The subsequent canonical read must see the newly redirected subject.
  const readFence = store.isAccountAuthenticationFenced.bind(store);
  spyOn(store, "isAccountAuthenticationFenced").mockImplementationOnce(async (candidate) => {
    expect(canonical).not.toHaveBeenCalled();
    await db.batch([
      insertRecord("identity_merge_operations", operationId, { status: "active" }),
      insertRecord("canonical_accounts", subject, { targetSubject: target }),
    ]);
    return await readFence(candidate);
  });
  await assertRefused();
  expect(canonical.mock.calls).toEqual([[subject]]);
  expect((await store.findCanonicalAccount(subject))?.subject).toBe(target);
  expect(await store.isAccountAuthenticationFenced(subject)).toBe(false);
  await assertRefused();

  const env = configured(rpc);
  const noStore = () => { throw new Error("fixture store unavailable"); };
  const unavailable = await handlePlatformSharedAuthSessionRequest(request(path + "?include=profile"), env, noStore);
  expect(unavailable?.status).toBe(503);
  expect(await unavailable?.json()).toEqual({ error: "authentication_unavailable" });
  const ordinary = await handlePlatformSharedAuthSessionRequest(request(path), env, noStore);
  expect(ordinary?.status).toBe(200);
  expect(await ordinary?.json()).toEqual({ subject, primaryAccountId: subject, expiresAt: 0 });
});

test("workspace RPC must return the same account and requested Workspace, with a valid live role", async () => {
  for (const result of [
    { kind: "authorized", accountId: "tsub_attacker", workspaceId: "ws_live", role: "owner" },
    { kind: "authorized", accountId: "tsub_canonical", workspaceId: "ws_attacker", role: "owner" },
    { kind: "authorized", accountId: "tsub_canonical", workspaceId: "ws_live", role: "superadmin" },
  ]) {
    const env = configured({ ...rpc, resolveSharedAuthWorkspace: async () => result as never });
    expect(await resolveSharedAuthWorkspace(request(), env, "tsub_canonical", "ws_live")).toEqual({ kind: "unavailable" });
  }
});

test("extension context carries only the live common membership, and rejects viewer mutation or revoked membership", async () => {
  let calls = 0;
  let role: "viewer" | "admin" | "forbidden" = "viewer";
  const env = { ...configured({ ...rpc, resolveSharedAuthWorkspace: async (_request, workspaceId) => role === "forbidden"
    ? { kind: "forbidden" }
    : { kind: "authorized", accountId: "tsub_canonical", workspaceId, role } }),
    HOSTED_EXTENSION: { fetchAuthenticated: async (value: Request, context: unknown) => {
      calls++;
      expect(value.headers.get("cookie")).toBeNull();
      return Response.json(context);
    } },
  } as CloudflareWorkerEnv;
  const route = { basePath: "/extensions/hosted", handlerKey: "HOSTED_EXTENSION", authDelivery: "context" as const, workspaceContext: "query-required" as const };
  const read = await handlePlatformExtensionRouteRequest(request(), env, route);
  // The shared account is also named as the account (TASK-0118 P9.1-e).
  expect(await read.json()).toEqual({ authKind: "session", subject: "tsub_canonical", accountId: "tsub_canonical", workspaceId: "ws_live", workspaceRole: "viewer" });
  expect((await handlePlatformExtensionRouteRequest(request(undefined, { method: "POST", headers: { cookie, origin } }), env, route)).status).toBe(403);
  role = "admin";
  expect((await handlePlatformExtensionRouteRequest(request(undefined, { method: "POST", headers: { cookie, origin } }), env, route)).status).toBe(200);
  role = "forbidden";
  expect((await handlePlatformExtensionRouteRequest(request(), env, route)).status).toBe(403);
  expect(calls).toBe(2);
});

test("shared current-membership policy denies a suspended owner and mismatched membership; OSS owner behavior remains", async () => {
  let status: "active" | "suspended" = "suspended";
  const workspace = { id: "ws_live", ownerUserId: "tsub_canonical" };
  const operations = { workspaces: { getWorkspace: async () => workspace }, members: {
    getMember: async () => ({ workspaceId: "ws_live", accountId: "tsub_canonical", status, roles: ["owner"] }),
  } } as unknown as ControlPlaneOperations;
  const base = { operations, store: new InMemoryAccountsStore(), workspaceId: "ws_live" };
  expect(await canAccessWorkspace({ ...base, session: { subject: "tsub_canonical" } })).toBe(true);
  expect(await canAccessWorkspace({ ...base, session: { subject: "tsub_canonical", requireCurrentMembership: true } })).toBe(false);
  status = "active";
  expect(await canAccessWorkspace({ ...base, session: { subject: "tsub_canonical", requireCurrentMembership: true } })).toBe(true);
});

test("opted-in official management requires the funded Workspace verdict independently of Runner allowance", async () => {
  let funded: unknown = false;
  let memberActive = true;
  const calls: string[] = [];
  const official = configured({
    ...rpc,
    readNextRuntimeAuthorization: async () => ({ hostOrigin: origin }),
    readNextManagementAuthorization: async (forwarded: Request, session: unknown, workspaceId: string) => {
      expect(forwarded.headers.get("authorization")).toBeNull();
      expect(forwarded.headers.get("x-takosumi-workspace-id")).toBeNull();
      expect(forwarded.body).toBeNull();
      expect(session).toEqual({ authKind: "session", subject: "tsub_canonical" });
      calls.push(workspaceId);
      return funded;
    },
  } as SharedAuthRpc) as CloudflareWorkerEnv;
  const env = { ...official, TAKOSUMI_NEXT_MANAGEMENT_AUTHORIZATION: "1" } as CloudflareWorkerEnv;
  const operations = {
    workspaces: { getWorkspace: async (id: string) => ({ id, ownerUserId: "tsub_canonical" }) },
    members: { getMember: async (id: string) => id === "ws_live" && memberActive
      ? { workspaceId: id, accountId: "tsub_canonical", status: "active", roles: ["owner"] }
      : undefined },
    getCurrentResourceInventory: async (capsuleId: string) => ({ capsuleId, resources: [] }),
    capsules: { getCapsule: async (id: string) => ({ id, workspaceId: "ws_live", status: "active" }) },
    listCapsuleRunsPage: async () => ({ runs: [] }),
  } as unknown as ControlPlaneOperations;
  const deps = { store: new InMemoryAccountsStore(), resolveOperations: async () => operations };
  const view = (path: string, selected = env) => handlePlatformSharedAuthControlRequest(request(path), selected, deps);
  expect((await view("/api/v1/workspaces/ws_live", official))?.status).toBe(200);
  // Free management uses shared identity with separate mandatory Runner billing.
  const free = { ...official, TAKOSUMI_BILLING_REQUIRED: "1" } as CloudflareWorkerEnv;
  const inventory = "/api/v1/capsules/cap_live/current-resource-inventory";
  const response = await view(inventory, free);
  expect(response?.status).toBe(200);
  expect(await response?.json()).toEqual({ capsuleId: "cap_live", resources: [] });
  expect((await view("/api/v1/workspaces/ws_wrong", free))?.status).toBe(403);
  memberActive = false;
  expect((await view(inventory, free))?.status).toBe(403);
  memberActive = true;
  expect(calls).toEqual([]);
  expect((await view("/api/v1/workspaces/ws_live"))?.status).toBe(403);
  expect((await view("/api/v1/capsules/cap_live"))?.status).toBe(403);
  expect(calls).toEqual(["ws_live", "ws_live"]);
  // The internal extension partition lookup reuses the app's own Control
  // authorization without imposing Takosumi's subscription on another target.
  memberActive = false;
  expect((await handlePlatformSharedAuthControlRequest(request("/api/v1/capsules/cap_live"), env, {
    ...deps, appPartitionAuthorizationOnly: true,
  }))?.status).toBe(403);
  memberActive = true;
  expect(calls).toHaveLength(2);
  expect((await handlePlatformSharedAuthControlRequest(request("/api/v1/capsules/cap_live/install-config-re-adoption-context"), env, {
    ...deps, appPartitionAuthorizationOnly: true,
  }))?.status).toBe(403);
  expect(calls).toHaveLength(3);
  expect((await view("/api/v1/workspaces/ws_wrong"))?.status).toBe(403);
  expect(calls).toHaveLength(3);
  expect((await view("/api/v1/dashboard/bootstrap?includeWorkspaces=false"))?.status).toBe(200);
  expect((await view("/api/v1/workspaces/ws_live", { ...env, HOSTED: { ...rpc } } as CloudflareWorkerEnv))?.status).toBe(403);
  funded = { active: true };
  expect((await view("/api/v1/workspaces/ws_live"))?.status).toBe(403);
  funded = true;
  expect((await view("/api/v1/workspaces/ws_live"))?.status).toBe(200);
  const install = await handlePlatformSharedAuthControlRequest(request("/api/v1/workspaces/ws_live/install-plans", {
    method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: "{}",
  }), env, deps);
  expect(install?.status).toBe(400); // Passed paid admission; idempotency key is absent.
  memberActive = false;
  expect((await view("/api/v1/workspaces/ws_live"))?.status).toBe(403);
  expect((await view("/api/v1/workspaces/ws_live", official))?.status).toBe(403);
  expect((await view("/api/v1/workspaces/ws_live", { ...official, TAKOSUMI_NEXT_MANAGEMENT_AUTHORIZATION: "typo" } as CloudflareWorkerEnv))?.status).toBe(503);
  expect(await handlePlatformSharedAuthControlRequest(request("/api/v1/workspaces/ws_live"), {} as CloudflareWorkerEnv, deps)).toBeUndefined();
});

test("unfunded official recovery and discovery stay open while unknown management writers deny", async () => {
  let consulted = 0;
  const base = {
    session: { subject: "tsub_canonical", credential: "session" as const, requireCurrentMembership: true as const },
    operations: {} as ControlPlaneOperations,
    store: new InMemoryAccountsStore(),
    authorize: async () => { consulted++; return false; },
  };
  for (const [path, method] of [
    ["/api/v1/dashboard/bootstrap", "GET"],
    ["/api/v1/dashboard/notifications/acknowledge", "POST"],
    ["/api/v1/connections/takoform-v1/login/start", "POST"],
    ["/api/v1/connections/takoform-v1/login/poll", "POST"],
    ["/api/v1/connections/oauth/cloudflare/start", "POST"],
    ["/api/v1/workspaces", "GET"],
    ["/api/v1/workspaces/ws_live/billing", "GET"],
    ["/api/v1/workspaces/ws_live/installed-apps", "GET"],
    ["/api/v1/workspaces/ws_live/runs", "GET"],
    ["/api/v1/sources/src_live/snapshots", "GET"],
    ["/api/v1/capsules/cap_live/outputs", "GET"],
    ["/api/v1/capsules/cap_live/runs", "GET"],
    ["/api/v1/runs/run_live/cancel", "POST"],
    ["/api/v1/capsules/cap_live/destroy-plan", "POST"],
    ["/api/v1/capsules/cap_live/uninstall", "POST"],
    ["/api/v1/state-versions/sv_live/rollback-plan", "POST"],
  ] as const) {
    expect(await officialManagementFailure({ ...base, request: request(path, { method }) })).toBeUndefined();
  }
  expect(consulted).toBe(0);
  const unknown = await officialManagementFailure({ ...base, request: request("/api/v1/new-paid-management", { method: "POST" }) });
  expect(unknown?.status).toBe(503);
  expect(consulted).toBe(0);
});

test("destroy and restore Run approval is a canonical recovery exception; ordinary apply stays paid", async () => {
  let runType: "destroy_plan" | "restore" | "plan" = "destroy_plan";
  let consulted = 0;
  const operations = {
    getRun: async () => ({ id: "run_live", workspaceId: "ws_live", type: runType }),
    workspaces: { getWorkspace: async () => ({ id: "ws_live", ownerUserId: "tsub_canonical" }) },
    members: { getMember: async () => ({ workspaceId: "ws_live", accountId: "tsub_canonical", status: "active", roles: ["owner"] }) },
  } as unknown as ControlPlaneOperations;
  const base = {
    session: { subject: "tsub_canonical", credential: "session" as const, requireCurrentMembership: true as const, requiredAccess: "write" as const },
    operations, store: new InMemoryAccountsStore(),
    authorize: async () => { consulted++; return false; },
  };
  const invoke = (leaf: string) => officialManagementFailure({
    ...base, request: request(`/api/v1/runs/run_live/${leaf}`, { method: "POST" }),
  });
  expect(await invoke("approve")).toBeUndefined();
  runType = "restore";
  expect(await invoke("approve")).toBeUndefined();
  runType = "plan";
  expect((await invoke("apply"))?.status).toBe(403);
  expect(consulted).toBe(1);
});

test("official transfer decisions bind the transfer's Capsule Workspace and current actor", async () => {
  let actor = "recipient";
  let targetWorkspace = "ws_live";
  let memberActive = true;
  let funded = false;
  let revokeAfterFirstGrant = false;
  let accepted = 0;
  let cancelled = 0;
  const checked: string[] = [];
  const env = { ...configured({
    ...rpc,
    authenticateSharedAuth: async () => ({ kind: "authenticated", accountId: actor }),
    readNextManagementAuthorization: async (_request, session, workspaceId) => {
      expect(session.subject).toBe(actor);
      checked.push(workspaceId);
      if (revokeAfterFirstGrant && workspaceId === "ws_live") {
        revokeAfterFirstGrant = false;
        funded = false;
        return true;
      }
      return funded && workspaceId === "ws_live";
    },
  }), TAKOSUMI_NEXT_MANAGEMENT_AUTHORIZATION: "1" } as CloudflareWorkerEnv;
  const transfer = { transferId: "tx_live", capsuleId: "cap_live", fromAccountId: "sender",
    toAccountId: "recipient", state: "pending" as const };
  const operations = {
    appAuthorization: {
      getTransfer: async () => transfer,
      listTransfers: async () => [transfer],
      acceptTransfer: async () => { accepted++; return { transferId: "tx_live", state: "accepted" }; },
      cancelTransfer: async () => { cancelled++; },
    },
    appAccess: { resolveAppAccess: async (subject: string) => subject === "sender"
      ? { capsuleId: "cap_live", ownerAccountId: "sender", ownershipEpoch: 1, role: "owner" } : undefined },
    capsules: {
      getCapsule: async () => ({ id: "cap_live", workspaceId: targetWorkspace, status: "active" }),
      getCapsulesByIds: async () => [],
    },
    workspaces: { getWorkspace: async (id: string) => ({ id, ownerUserId: "sender" }) },
    members: { getMember: async (id: string, subject: string) => memberActive
      ? { workspaceId: id, accountId: subject, status: "active", roles: [subject === "sender" ? "owner" : "member"] }
      : undefined },
  } as unknown as ControlPlaneOperations;
  const deps = { store: new InMemoryAccountsStore(), resolveOperations: async () => operations };
  const decide = (path: string, method: string) => handlePlatformSharedAuthControlRequest(request(path, {
    method, headers: { cookie, origin },
  }), env, deps);
  expect((await decide("/api/v1/ownership-transfers/tx_live/accept", "POST"))?.status).toBe(403);
  expect(accepted).toBe(0);
  funded = true;
  expect((await decide("/api/v1/ownership-transfers/tx_live/accept", "POST"))?.status).toBe(200);
  expect(accepted).toBe(1);
  revokeAfterFirstGrant = true;
  expect((await decide("/api/v1/ownership-transfers/tx_live/accept", "POST"))?.status).toBe(403);
  expect(accepted).toBe(1);
  funded = true;
  targetWorkspace = "ws_else";
  expect((await decide("/api/v1/ownership-transfers/tx_live/accept", "POST"))?.status).toBe(403);
  expect(checked.at(-1)).toBe("ws_else");
  expect(accepted).toBe(1);
  targetWorkspace = "ws_live";
  memberActive = false;
  const beforeRevocation = checked.length;
  expect((await decide("/api/v1/ownership-transfers/tx_live/accept", "POST"))?.status).toBe(403);
  expect(checked).toHaveLength(beforeRevocation);
  const staleList = await handlePlatformSharedAuthControlRequest(request("/api/v1/ownership-transfers"), env, deps);
  expect(await staleList?.json()).toEqual({ ownershipTransfers: [] });
  actor = "sender";
  memberActive = true;
  funded = false;
  expect((await decide("/api/v1/ownership-transfers/tx_live", "DELETE"))?.status).toBe(204);
  expect(cancelled).toBe(1);
  expect((await decide("/api/v1/ownership-transfers/tx_live/accept", "POST"))?.status).toBe(403);
});

test("official OAuth callback requires the original RP session and funded canonical namespace before Connection mint", async () => {
  const store = new InMemoryAccountsStore();
  const now = Date.now();
  await store.saveAccount({ subject: "tsub_canonical", createdAt: now, updatedAt: now });
  const workspace = { id: "ws_personal", type: "personal", ownerUserId: "tsub_canonical",
    createdAt: "2026-12-14T00:00:00Z", archivedAt: undefined };
  let funded = false;
  let minted = 0;
  let memberActive = true;
  const observed: string[] = [];
  const env = { ...configured({
    ...rpc,
    authenticateSharedAuth: async (incoming) => incoming.headers.get("cookie") === cookie
      ? { kind: "authenticated", accountId: "tsub_canonical" } : { kind: "unauthenticated" },
    readNextManagementAuthorization: async (forwarded, session, workspaceId) => {
      expect(forwarded.body).toBeNull();
      expect(session).toEqual({ authKind: "session", subject: "tsub_canonical" });
      observed.push(workspaceId);
      return funded;
    },
  }), TAKOSUMI_NEXT_MANAGEMENT_AUTHORIZATION: "1" } as CloudflareWorkerEnv;
  const operations = {
    connectionOAuth: { cloudflare: { complete: async () => ({
      subject: "tsub_canonical",
      request: { scope: "personal", ownerAccountId: "tsub_canonical", provider: "fixture", providerSource: "fixture" },
    }) } },
    workspaces: { listWorkspacesByOwner: async () => [workspace], getWorkspace: async () => workspace },
    members: { getMember: async () => memberActive
      ? { workspaceId: workspace.id, accountId: "tsub_canonical", status: "active", roles: ["owner"] }
      : undefined },
    createConnection: async () => { minted++; return { connection: { id: `conn_${minted}` } }; },
    testConnection: async () => ({ status: "verified" }),
  } as unknown as ControlPlaneOperations;
  const path = "/api/v1/connections/oauth/cloudflare/callback?code=synthetic&state=opaque";
  const call = (headers: HeadersInit) => handlePlatformSharedAuthControlRequest(request(path, { headers }), env, {
    store, resolveOperations: async () => operations,
  });
  expect((await call({}))?.status).toBe(401);
  expect(minted).toBe(0);
  const unpaid = await call({ cookie });
  expect(unpaid?.status).toBe(303);
  expect(unpaid?.headers.get("location")).toContain("connection_error=management_subscription_required");
  expect(minted).toBe(0);
  expect(observed).toEqual([workspace.id]);
  memberActive = false;
  funded = true;
  expect((await call({ cookie }))?.headers.get("location")).toContain("connection_error=management_subscription_required");
  expect(observed).toHaveLength(1);
  memberActive = true;
  const approved = await call({ cookie });
  expect(approved?.status).toBe(303);
  expect(approved?.headers.get("location")).toContain("connected=1");
  expect(minted).toBe(1);
});

test("official Direct Login poll uses the signed state's Workspace and refuses stale membership before mint", async () => {
  let stateWorkspace = "ws_live";
  let memberActive = true;
  let funded = false;
  let minted = 0;
  const checked: string[] = [];
  const env = { ...configured({
    ...rpc,
    readNextManagementAuthorization: async (_request, _session, workspaceId) => {
      checked.push(workspaceId);
      return funded;
    },
  }), TAKOSUMI_NEXT_MANAGEMENT_AUTHORIZATION: "1" } as CloudflareWorkerEnv;
  const operations = {
    workspaces: {
      getWorkspace: async (id: string) => ({ id, ownerUserId: "tsub_canonical" }),
      captureManagementAuthority: async () => ({}),
    },
    members: { getMember: async () => memberActive
      ? { workspaceId: "ws_live", accountId: "tsub_canonical", status: "active", roles: ["owner"] }
      : undefined },
    takoformV1DirectLogin: {
      inspectState: async () => ({ consumed: false, scope: "workspace", workspaceId: stateWorkspace, endpoint: "https://host.example.test" }),
      poll: async () => ({ status: "approved", nonce: "nonce_fixture", request: { scope: "workspace", ownerAccountId: "tsub_canonical" } }),
    },
    createConnection: async () => { minted++; throw new Error("unexpected Connection mint"); },
  } as unknown as ControlPlaneOperations;
  const deps = { store: new InMemoryAccountsStore(), resolveOperations: async () => operations };
  const poll = () => handlePlatformSharedAuthControlRequest(request("/api/v1/connections/takoform-v1/login/poll", {
    method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: '{"state":"signed_fixture"}',
  }), env, deps);
  expect((await poll())?.status).toBe(403);
  expect(checked).toEqual(["ws_live"]);
  expect(minted).toBe(0);
  stateWorkspace = "ws_else";
  funded = true;
  expect((await poll())?.status).toBe(403);
  expect(checked).toHaveLength(1);
  stateWorkspace = "ws_live";
  memberActive = false;
  expect((await poll())?.status).toBe(403);
  expect(checked).toHaveLength(1);
  expect(minted).toBe(0);
});

test("unfunded dashboard and connection discovery cannot auto-connect a third-party preset", async () => {
  const workspace = { id: "ws_live", type: "personal", ownerUserId: "tsub_canonical", archivedAt: undefined, createdAt: "2026-12-14T00:00:00Z" };
  let writes = 0;
  let grants = 0;
  const operations = {
    workspaces: { listWorkspacesByOwner: async () => [workspace], getWorkspace: async () => workspace },
    members: { getMember: async () => ({ workspaceId: workspace.id, accountId: workspace.ownerUserId, status: "active", roles: ["owner"] }) },
    takoformV1DirectLogin: { autoConnectPresets: () => [{ id: "fixture" }] },
    listCredentialRecipes: async () => { writes++; throw new Error("paid auto-connect preparation reached"); },
  } as unknown as ControlPlaneOperations;
  const ctx = {
    request: request("/api/v1/dashboard/bootstrap"), url: new URL(origin + "/api/v1/dashboard/bootstrap"),
    operations, store: new InMemoryAccountsStore(),
    session: { subject: "tsub_canonical", credential: "session", requireCurrentMembership: true },
    issuer: origin, issueFederatedAssertion: async () => "unused",
    officialManagementAuthorization: async () => { grants++; return false; },
  } as ControlDispatchContext;
  expect(await ensureAutoConnectedTakoformPresets(ctx)).toBe(false);
  expect(grants).toBe(1);
  expect(writes).toBe(0);
});

test("public shared Control gate never initializes Control for invalid identity, CSRF, or issuer-header impersonation", async () => {
  let calls = 0;
  const dependencies = { resolveOperations: async () => { calls++; throw new Error("unexpected Control initialization"); } };
  const env = configured({ ...rpc, authenticateSharedAuth: async () => ({ kind: "unauthenticated" }) }) as CloudflareWorkerEnv;
  expect((await handlePlatformSharedAuthControlRequest(request("/api/v1/workspaces/ws_live"), env, dependencies))?.status).toBe(401);
  expect((await handlePlatformSharedAuthControlRequest(request("/api/v1/workspaces/ws_live", { method: "PATCH", headers: { cookie, origin: "https://evil.example.test" } }), configured(rpc) as CloudflareWorkerEnv, dependencies))?.status).toBe(403);
  expect((await handlePlatformSharedAuthControlRequest(request("/api/v1/workspaces/ws_live", { headers: { cookie, "x-takosumi-account-session": "sess_forged" } }), configured(rpc) as CloudflareWorkerEnv, dependencies))?.status).toBe(401);
  expect((await handlePlatformSharedAuthControlRequest(request("/api/v1/workspaces/ws_live", { headers: { cookie, authorization: "Basic forged" } }), configured(rpc) as CloudflareWorkerEnv, dependencies))?.status).toBe(401);
  expect(calls).toBe(0);
});

test("shared Control routes the Cloudflare redirect before session auth only for the exact GET on the product origin", async () => {
  let checks = 0;
  let resolves = 0;
  const env = configured({ ...rpc, authenticateSharedAuth: async () => {
    checks++;
    return { kind: "unauthenticated" };
  } }) as CloudflareWorkerEnv;
  const dependencies = {
    store: new InMemoryAccountsStore(),
    resolveOperations: async () => {
      resolves++;
      return { connectionOAuth: { cloudflare: { browserBindingRequired: true } } } as unknown as ControlPlaneOperations;
    },
  };
  const path = "/api/v1/connections/oauth/cloudflare/callback";
  const callback = await handlePlatformSharedAuthControlRequest(new Request(origin + path), env, dependencies);
  expect(callback?.status).toBe(303);
  expect(callback?.headers.get("location")).toBe(origin + "/connections?connection_error=missing_code");
  expect(callback?.headers.get("cache-control")).toBe("no-store");
  expect(checks).toBe(0);
  expect((await handlePlatformSharedAuthControlRequest(new Request("https://alias.staging.example.test" + path), env, dependencies))?.status).toBe(404);
  for (const header of ["authorization", "x-takosumi-account-session"]) {
    const explicitAuth = new Request(origin + path, { headers: { [header]: "unexpected" } });
    expect((await handlePlatformSharedAuthControlRequest(explicitAuth, env, dependencies))?.status).toBe(401);
  }
  expect((await handlePlatformSharedAuthControlRequest(new Request(origin + path, { method: "POST" }), env, dependencies))?.status).toBe(401);
  expect((await handlePlatformSharedAuthControlRequest(new Request(origin + path + "/extra"), env, dependencies))?.status).toBe(401);
  expect((await handlePlatformSharedAuthControlRequest(new Request(origin + "/api/v1/connections/oauth/cloudflare/start", { method: "POST" }), env, dependencies))?.status).toBe(401);
  expect(resolves).toBe(1);
});

test("shared Run GET reports its read and current Workspace/member phases", async () => {
  const phaseRows: Array<Record<string, unknown>> = [];
  const info = spyOn(console, "info").mockImplementation((value: unknown) => {
    if (typeof value !== "string") return;
    try {
      const row = JSON.parse(value) as Record<string, unknown>;
      if (row.event === "request_phase") phaseRows.push(row);
    } catch {
      // Other diagnostic output is not part of this route's oracle.
    }
  });
  const operations = {
    getRun: async () => ({
      id: "run_shared", workspaceId: "ws_live", type: "plan", status: "succeeded",
      createdBy: "tsub_canonical", createdAt: "2026-10-14T00:00:00.000Z",
    }),
    workspaces: { getWorkspace: async () => ({ id: "ws_live", ownerUserId: "tsub_canonical" }) },
    members: { getMember: async () => ({
      workspaceId: "ws_live", accountId: "tsub_canonical", status: "active", roles: ["owner"],
    }) },
  } as unknown as ControlPlaneOperations;
  try {
    const response = await handlePlatformSharedAuthControlRequest(
      request("/api/v1/runs/run_shared", {
        headers: {
          cookie,
          "x-takosumi-request-probe-id": "a444000000000013",
          "x-takosumi-shared-auth-read": "1",
        },
      }),
      { ...configured(rpc), TAKOSUMI_REQUEST_PHASE_DIAGNOSTICS: "true" } as CloudflareWorkerEnv,
      { store: new InMemoryAccountsStore(), resolveOperations: async () => operations },
    );
    expect(response?.status).toBe(200);
    expect(response?.headers.get("x-takosumi-shared-auth-read")).toBe("1");
    expect((await response?.json()).run.id).toBe("run_shared");
    const phases = phaseRows.filter((row) => row.probeId === "a444000000000013");
    for (const phase of ["run_get_read", "run_get_access", "run_get_workspace", "run_get_member"]) {
      expect(phases.filter((row) => row.phase === phase).map((row) => row.outcome)).toEqual([
        "started", "fulfilled",
      ]);
    }
    expect(JSON.stringify(phases)).not.toContain("run_shared");
    expect(JSON.stringify(phases)).not.toContain(cookie);
  } finally {
    info.mockRestore();
  }
});

test("shared Run GET retains one five-second budget across RP auth and Run read", async () => {
  let releaseAuth = () => {};
  let enteredAuth = () => {};
  const authHeld = new Promise<void>((resolve) => { releaseAuth = resolve; });
  const authEntered = new Promise<void>((resolve) => { enteredAuth = resolve; });
  let releaseRun = () => {};
  let enteredRun = () => {};
  const runHeld = new Promise<void>((resolve) => { releaseRun = resolve; });
  const runEntered = new Promise<void>((resolve) => { enteredRun = resolve; });
  let workspaceReads = 0;
  let memberReads = 0;
  const env = configured({
    ...rpc,
    authenticateSharedAuth: async () => {
      enteredAuth();
      await authHeld;
      return { kind: "authenticated", accountId: "tsub_canonical" };
    },
  }) as CloudflareWorkerEnv;
  const operations = {
    getRun: async () => {
      enteredRun();
      await runHeld;
      return {
        id: "run_shared", workspaceId: "ws_live", type: "plan", status: "succeeded",
        createdBy: "tsub_canonical", createdAt: "2026-10-14T00:00:00.000Z",
      };
    },
    workspaces: { getWorkspace: async () => {
      workspaceReads++;
      return { id: "ws_live", ownerUserId: "tsub_canonical" };
    } },
    members: { getMember: async () => {
      memberReads++;
      return { workspaceId: "ws_live", accountId: "tsub_canonical", status: "active", roles: ["owner"] };
    } },
  } as unknown as ControlPlaneOperations;
  let pending: Promise<Response | undefined> | undefined;
  jest.useFakeTimers();
  try {
    pending = handlePlatformSharedAuthControlRequest(
      request("/api/v1/runs/run_shared"), env,
      { store: new InMemoryAccountsStore(), resolveOperations: async () => operations },
    );
    await authEntered;
    jest.advanceTimersByTime(3_000);
    releaseAuth();
    await runEntered;
    let settled = false;
    const observed = pending.then(() => { settled = true; }, () => { settled = true; });
    jest.advanceTimersByTime(1_999);
    for (let index = 0; index < 12; index++) await Promise.resolve();
    expect(settled).toBe(false);
    jest.advanceTimersByTime(1);
    for (let index = 0; index < 12; index++) await Promise.resolve();
    expect(settled).toBe(true);
    const response = await pending;
    await observed;
    expect(response?.status).toBe(503);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect((await response?.json()).error.code).toBe("feature_unavailable");
    releaseRun();
    for (let index = 0; index < 12; index++) await Promise.resolve();
    expect(workspaceReads).toBe(0);
    expect(memberReads).toBe(0);
  } finally {
    releaseAuth();
    releaseRun();
    jest.useRealTimers();
    await pending?.catch(() => undefined);
  }
});

test("shared Run GET expires during a pending RP response without Control work", async () => {
  let releaseAuth = () => {};
  const authHeld = new Promise<void>((resolve) => { releaseAuth = resolve; });
  let authCalls = 0;
  let controlCalls = 0;
  const env = configured({
    ...rpc,
    authenticateSharedAuth: async () => {
      authCalls++;
      await authHeld;
      return { kind: "authenticated", accountId: "tsub_canonical" };
    },
  }) as CloudflareWorkerEnv;
  jest.useFakeTimers();
  try {
    const pending = handlePlatformSharedAuthControlRequest(
      request("/api/v1/runs/run_shared"), env,
      { resolveOperations: async () => {
        controlCalls++;
        throw new Error("Control must not start after RP timeout");
      } },
    );
    for (let index = 0; index < 12; index++) await Promise.resolve();
    expect(authCalls).toBe(1);
    jest.advanceTimersByTime(5_000);
    for (let index = 0; index < 12; index++) await Promise.resolve();
    const response = await pending;
    expect(response?.status).toBe(503);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect((await response?.json()).error.code).toBe("feature_unavailable");
    releaseAuth();
    for (let index = 0; index < 12; index++) await Promise.resolve();
    expect(authCalls).toBe(1);
    expect(controlCalls).toBe(0);
  } finally {
    releaseAuth();
    jest.useRealTimers();
  }
});

test("shared Workspace menu never pins or repairs a suspended recorded owner", async () => {
  let repairs = 0;
  const workspace = { id: "ws_live", handle: "owned", displayName: "Owned", type: "personal",
    ownerUserId: "tsub_canonical", createdAt: "2026-10-14T00:00:00.000Z", updatedAt: "2026-10-14T00:00:00.000Z" };
  const operations = {
    workspaces: {
      listWorkspacesForAccountPage: async () => ({ items: [], total: 0 }),
      getWorkspaceForAccount: async () => workspace,
      getWorkspace: async () => workspace,
      ensurePersonalWorkspace: async () => { repairs++; return workspace; },
    },
    members: { getMember: async () => ({ workspaceId: "ws_live", accountId: "tsub_canonical", status: "suspended", roles: ["owner"] }) },
  } as unknown as ControlPlaneOperations;
  const deps = { store: new InMemoryAccountsStore(), resolveOperations: async () => operations };
  const env = configured(rpc) as CloudflareWorkerEnv;
  const list = await handlePlatformSharedAuthControlRequest(request("/api/v1/workspaces?selectedWorkspaceId=ws_live"), env, deps);
  expect(list?.status).toBe(200);
  expect(await list?.json()).toMatchObject({ workspaces: [] });
  // The Workspace inventory is opt-in on the bootstrap (TASK-0118 9.1).
  const bootstrap = await handlePlatformSharedAuthControlRequest(request("/api/v1/dashboard/bootstrap?includeWorkspaces=true&workspaceId=ws_live"), env, deps);
  expect(bootstrap?.status).toBe(200);
  expect(await bootstrap?.json()).toMatchObject({ session: { subject: "tsub_canonical" }, workspaces: [] });
  const defaultBootstrap = await handlePlatformSharedAuthControlRequest(request("/api/v1/dashboard/bootstrap?workspaceId=ws_live"), env, deps);
  expect(defaultBootstrap?.status).toBe(200);
  expect(await defaultBootstrap?.json()).not.toHaveProperty("workspaces");
  expect(repairs).toBe(0);
});

test.each(["grant", "account", "membership"] as const)(
  "shared Run stream stops before another snapshot after current %s changes",
  async (change) => {
    let active = true;
    let accountId = "tsub_canonical";
    let memberActive = true;
    let now = 0;
    let tick: (() => void) | undefined;
    let reads = 0;
    const env = configured({ ...rpc, authenticateSharedAuth: async () => active
      ? { kind: "authenticated", accountId }
      : { kind: "unauthenticated" } }) as CloudflareWorkerEnv;
    const workspace = { id: "ws_live", ownerUserId: "tsub_canonical" };
    const operations = {
      workspaces: { getWorkspace: async () => workspace },
      members: { getMember: async () => memberActive
        ? { workspaceId: "ws_live", accountId: "tsub_canonical", status: "active", roles: ["owner"] }
        : undefined },
      getRun: async () => {
        reads++;
        return { id: "run_shared", workspaceId: "ws_live", type: "plan", status: "running",
          createdBy: "tsub_canonical", createdAt: "2026-10-14T00:00:00.000Z", heartbeatAt: now };
      },
    } as unknown as ControlPlaneOperations;
    const response = await handlePlatformSharedAuthControlRequest(request("/api/v1/runs/run_shared/stream"), env, {
      store: new InMemoryAccountsStore(), resolveOperations: async () => operations,
      runStreamTiming: { now: () => now, wait: () => new Promise<void>((resolve) => { tick = resolve; }) },
    });
    expect(response?.status).toBe(200);
    const reader = response!.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("run_shared");
    if (change === "grant") active = false;
    if (change === "account") accountId = "tsub_successor";
    if (change === "membership") memberActive = false;
    now = 60_000;
    if (!tick) throw new Error("shared stream polling timer missing");
    tick();
    expect(await reader.read()).toEqual({ done: true, value: undefined });
    expect(reads).toBe(1);
  },
);

test("trusted shared-auth cookies retain first-party authority for app members and transfers", async () => {
  const accounts = new InMemoryAccountsStore();
  accounts.saveAccount({ subject: "recipient" as never, createdAt: 1, updatedAt: 1 });
  const authorization = {
    resolveAppAccess: async () => ({ capsuleId: "cap_shared", role: "owner", ownerAccountId: "tsub_canonical", ownershipEpoch: 0 }),
    listMembers: async () => ({ ownerAccountId: "tsub_canonical", ownershipEpoch: 0, members: [] }),
    listTransfers: async () => [],
    createTransfer: async () => ({ transferId: "transfer_shared", state: "pending" }),
  };
  const operations = { appAccess: authorization, appAuthorization: authorization,
    capsules: { getCapsulesByIds: async () => [] } } as unknown as ControlPlaneOperations;
  const env = configured(rpc) as CloudflareWorkerEnv;
  const dependencies = { store: accounts, resolveOperations: async () => operations };
  const sharedRead = "x-takosumi-shared-auth-read";
  const pending = "/api/v1/ownership-transfers?state=pending";
  for (const path of ["/api/v1/capsules/cap_shared/members", "/api/v1/ownership-transfers", pending]) {
    const response = await handlePlatformSharedAuthControlRequest(
      request(path, { headers: { cookie, [sharedRead]: "1" } }), env, dependencies,
    );
    expect(response?.status).toBe(200);
    expect(response?.headers.get(sharedRead)).toBe(path === pending ? "1" : null);
  }
  const signedOut = configured({
    ...rpc,
    authenticateSharedAuth: async () => ({ kind: "unauthenticated" }),
  }) as CloudflareWorkerEnv;
  const denied = await handlePlatformSharedAuthControlRequest(
    request(pending, { headers: { cookie, [sharedRead]: "1" } }), signedOut, dependencies,
  );
  expect(denied?.status).toBe(401);
  expect(denied?.headers.get(sharedRead)).toBeNull();
  const transfer = await handlePlatformSharedAuthControlRequest(request("/api/v1/capsules/cap_shared/ownership-transfers", {
    method: "POST", headers: { cookie, origin, "content-type": "application/json" },
    body: JSON.stringify({ toAccountId: "recipient" }),
  }), env, dependencies);
  expect(transfer?.status).toBe(201);
  expect(await transfer?.json()).toEqual({ transferId: "transfer_shared", state: "pending" });

  // The operator kill switch reaches this direct Control dispatch too: reads stay, writes return 409.
  const frozen = { ...env, TAKOSUMI_APP_OWNERSHIP_MUTATIONS: "frozen" } as CloudflareWorkerEnv;
  expect((await handlePlatformSharedAuthControlRequest(request("/api/v1/capsules/cap_shared/members"), frozen, dependencies))?.status).toBe(200);
  const paused = await handlePlatformSharedAuthControlRequest(request("/api/v1/capsules/cap_shared/ownership-transfers", {
    method: "POST", headers: { cookie, origin, "content-type": "application/json" },
    body: JSON.stringify({ toAccountId: "recipient" }),
  }), frozen, dependencies);
  expect(paused?.status).toBe(409);
  expect((await paused?.json()).error).toMatchObject({ code: "failed_precondition", details: { reason: "app_ownership_mutations_frozen" } });

  // A malformed trusted native client list trusts none but never fails Control requests.
  const logged = spyOn(console, "error").mockImplementation(() => {});
  try {
    const malformed = { ...env, TAKOSUMI_ACCOUNTS_TRUSTED_NATIVE_CLIENTS: "[{\"id\":\"platform-gateway-marker\"}]" } as CloudflareWorkerEnv;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect((await handlePlatformSharedAuthControlRequest(request("/api/v1/capsules/cap_shared/members"), malformed, dependencies))?.status).toBe(200);
    }
    const lines = logged.mock.calls.map((call) => String(call[0]));
    expect(lines.filter((line) => line.includes("trusted_native_clients_config_invalid"))).toHaveLength(1);
    expect(lines.join("\n")).not.toContain("platform-gateway-marker");
  } finally {
    logged.mockRestore();
  }
});

test("guarded shared-auth GET allowlist covers app, runs, usage, credential-recipes, and connection usage with strict fail-closed boundaries", async () => {
  const ledger = new InMemoryOpenTofuControlStore();
  const { capsule, workspace } = await seedCapsuleModel(ledger);
  const subject = "tsub_canonical";
  await ledger.putWorkspace({ ...workspace, ownerUserId: subject });
  await ledger.putWorkspaceMember({
    id: "member_allowlist",
    workspaceId: workspace.id,
    accountId: subject,
    roles: ["owner"],
    status: "active",
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
  });
  await ledger.putCapsule({ ...capsule, status: "active", currentStateGeneration: 1 });
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: ledger,
    interfaceStores: createInMemoryInterfaceStores({ workspaceManagementAuthority: ledger }),
  });
  expect(await operations.appOwnership.initializeOwnershipIfMissing({
    capsuleId: capsule.id,
    ownerAccountId: subject,
    ownershipEpoch: 0,
    managementState: "active",
    managementEpoch: 0,
    storageRoot: `apps/${capsule.id}`,
  })).toBe(true);
  const connection = {
    id: "conn_allowlist",
    workspaceId: workspace.id,
    ownerAccountId: subject,
    scope: "workspace" as const,
    provider: "registry.opentofu.org/cloudflare/cloudflare",
    providerSource: "registry.opentofu.org/cloudflare/cloudflare",
    credentialRecipe: {
      id: "cloudflare_api_token",
      authMode: "api_token",
      secretPartition: "cloudflare",
    },
    secretPartition: "cloudflare",
    status: "verified" as const,
    envNames: ["CLOUDFLARE_API_TOKEN"],
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
    verifiedAt: workspace.updatedAt,
  };
  await ledger.putConnection(connection);

  const store = new InMemoryAccountsStore();
  const controlOperations = {
    ...operations,
    getConnection: async (id: string) => {
      if (id === connection.id) return connection;
      throw new Error("not found");
    },
    readConnectionUsage: async () => ({ status: "available" as const, items: [] }),
    accountResources: {
      listUsage: async () => ({ items: [] }),
    },
  } as unknown as ControlPlaneOperations;
  const deps = {
    store,
    resolveOperations: async () => controlOperations,
  };
  const marker = "x-takosumi-shared-auth-read";
  const env = configured(rpc) as CloudflareWorkerEnv;

  const allowlistedPaths = [
    `/api/v1/capsules/${capsule.id}/app`,
    `/api/v1/capsules/${capsule.id}/runs?limit=5`,
    "/api/v1/usage?limit=5",
    "/api/v1/credential-recipes",
    `/api/v1/connections/${connection.id}/usage`,
  ] as const;

  // 1. Authenticated GET echoes x-takosumi-shared-auth-read: 1 and cache-control: no-store.
  for (const path of allowlistedPaths) {
    const response = await handlePlatformSharedAuthControlRequest(
      request(path, { headers: { cookie, [marker]: "1" } }),
      env,
      deps,
    );
    expect(response?.status, path).toBe(200);
    expect(response?.headers.get(marker), path).toBe("1");
    expect(response?.headers.get("cache-control"), path).toBe("no-store");
  }

  // 2. Unauthenticated session returns 401 without echoing the marker.
  const signedOut = configured({
    ...rpc,
    authenticateSharedAuth: async () => ({ kind: "unauthenticated" }),
  }) as CloudflareWorkerEnv;
  for (const path of allowlistedPaths) {
    const response = await handlePlatformSharedAuthControlRequest(
      request(path, { headers: { cookie, [marker]: "1" } }),
      signedOut,
      deps,
    );
    expect(response?.status, path).toBe(401);
    expect(response?.headers.get(marker), path).toBeNull();
  }

  // 3. Explicit authorization / x-takosumi-account-session headers are refused with 401.
  for (const path of allowlistedPaths) {
    for (const authHeader of [
      { authorization: "Bearer tk_pat_forged" },
      { "x-takosumi-account-session": "sess_forged" },
    ]) {
      const response = await handlePlatformSharedAuthControlRequest(
        request(path, { headers: { cookie, [marker]: "1", ...authHeader } }),
        env,
        deps,
      );
      expect(response?.status, path).toBe(401);
      expect(response?.headers.get(marker), path).toBeNull();
    }
  }

  // 4. Non-GET methods and non-allowlisted / multi-segment subpaths never echo the marker.
  for (const [method, path] of [
    ["POST", "/api/v1/usage"],
    ["GET", `/api/v1/capsules/${capsule.id}/app/extra`],
    ["GET", `/api/v1/capsules/${capsule.id}/runs/extra`],
    ["GET", `/api/v1/connections/${connection.id}/usage/extra`],
    ["GET", "/api/v1/usage/extra"],
    ["GET", "/api/v1/credential-recipes/extra"],
  ] as const) {
    const response = await handlePlatformSharedAuthControlRequest(
      request(path, { method, headers: { cookie, origin, [marker]: "1" } }),
      env,
      deps,
    );
    expect(response?.headers.get(marker), `${method} ${path}`).toBeNull();
  }

  // 5. When shared auth is disabled (stock OSS worker), every allowlisted path fails closed with 503.
  const stockEnv = {
    TAKOSUMI_CONTROL_DB: new SqliteFakeD1(),
    TAKOSUMI_DEV_MODE: "1",
    TAKOSUMI_ENVIRONMENT: "test",
    ASSETS: { fetch: async () => new Response("<html></html>") },
  } as unknown as CloudflareWorkerEnv;
  for (const path of allowlistedPaths) {
    const response = await worker.fetch(
      new Request(`https://app.takosumi.test${path}`, {
        headers: { cookie, [marker]: "1" },
      }),
      stockEnv,
    );
    expect(response.status, path).toBe(503);
    expect(response.headers.get("cache-control"), path).toBe("no-store");
  }
});

test("Direct Login reads the private runtime grant only for the current browser subject and bound Host", async () => {
  const staging = "https://app-staging.takosumi.com";
  const endpoint = "https://runtime.example.test";
  const fingerprint = "Ab09".repeat(16);
  const calls: unknown[][] = [];
  const polls: unknown[] = [];
  let waiting = true;
  const operations = {
    workspaces: {
      captureManagementAuthority: async () => ({}),
      getWorkspace: async (id: string) => ({ id, ownerUserId: "tsub_canonical" }),
    },
    members: { getMember: async (workspaceId: string) => ({
      workspaceId, accountId: "tsub_canonical", status: "active", roles: ["owner"],
    }) },
    takoformV1DirectLogin: {
      start: async (_input: unknown, check: (origin: string) => Promise<boolean>) => ({
        allowed: await check(endpoint),
      }),
      inspectState: async () => ({ scope: "workspace", workspaceId: "ws_live", endpoint }),
      poll: async (_input: unknown, resolve: () => Promise<unknown>) => {
        if (waiting) return { status: "pending" };
        polls.push(await resolve());
        return { status: "denied" };
      },
    },
  } as unknown as ControlPlaneOperations;
  const deps = { store: new InMemoryAccountsStore(), resolveOperations: async () => operations };
  async function login(mode: "valid" | "changed" | "wrong-host" | "header" | "bearer", action = "poll") {
    const value = new Request(staging + "/api/v1/connections/takoform-v1/login/" + action, {
      method: "POST", body: JSON.stringify(action === "start" ? { workspaceId: "ws_live", endpoint } : { state: "opaque" }),
      headers: { cookie, origin: staging, "content-type": "application/json", "sec-fetch-site": "same-origin",
        "cf-cert-fingerprint-sha256": fingerprint, ...(mode === "bearer" ? { authorization: "Bearer invalid" } : {}) },
    });
    if (mode !== "header") Object.defineProperty(value, "cf", { configurable: true, value: { tlsClientAuth: {
      certPresented: "1", certVerified: "SUCCESS", certRevoked: "0", certFingerprintSHA256: fingerprint,
    } } });
    let authenticated = false;
    const binding = {
      ...rpc,
      authenticateSharedAuth: async () => {
        Object.defineProperty(value, "cf", { value: undefined });
        const changed = authenticated && mode === "changed";
        authenticated = true;
        return { kind: "authenticated" as const, accountId: changed ? "tsub_other" : "tsub_canonical" };
      },
      readNextRuntimeAuthorization: async (...args: unknown[]) => {
        calls.push(args);
        return { hostOrigin: mode === "wrong-host" ? origin : endpoint };
      },
    };
    return await handlePlatformSharedAuthControlRequest(value, {
      ...configured(binding), TAKOSUMI_SHARED_AUTH_ORIGIN: staging,
    } as CloudflareWorkerEnv, deps);
  }
  expect((await login("valid"))?.status).toBe(200);
  expect(calls).toHaveLength(0);
  waiting = false;
  expect((await login("valid"))?.status).toBe(200);
  expect(calls).toHaveLength(1);
  const [forwarded, ...args] = calls[0]!;
  expect(args).toEqual([{ authKind: "session", subject: "tsub_canonical" }, "ws_live",
    { clientCertificateSha256: fingerprint.toLowerCase() }]);
  expect((forwarded as Request).body).toBeNull();
  expect((forwarded as Request).headers.get("cf-cert-fingerprint-sha256")).toBeNull();
  expect(polls[0]).toMatchObject({ hostOrigin: endpoint });
  await login("changed");
  await login("bearer");
  expect(calls).toHaveLength(1);
  expect((await login("wrong-host"))?.status).toBe(200);
  expect(polls.at(-1)).toBeUndefined();
  expect((await login("header"))?.status).toBe(200);
  expect(calls).toHaveLength(3);
  expect(calls.at(-1)).toHaveLength(3);
  const count = polls.length;
  const mismatch = spyOn(deps.store, "findConnectionReconnectIntent").mockImplementation(async id => ({
    id, purpose: "connection_reconnect" as const, flow: "takoform_v1" as const,
    browserBindingHash: "bound", connectionId: "connection", providerSource: "registry.opentofu.org/takos-inc/edge",
    actorAccountId: "tsub_canonical", workspaceId: "ws_other", createdAt: Date.now(), expiresAt: Date.now() + 60000,
  }));
  try {
    expect((await login("valid"))?.status).toBe(409);
    expect(calls).toHaveLength(3);
    expect(polls).toHaveLength(count);
  } finally {
    mismatch.mockRestore();
  }
  const start = await login("valid", "start");
  expect(await start?.json()).toEqual({ allowed: true });
  expect(calls.at(-1)?.slice(1)).toEqual(args);
  expect((calls.at(-1)?.[0] as Request).body).toBeNull();
  expect(await (await login("wrong-host", "start"))?.json()).toEqual({ allowed: false });
  const beforeChange = calls.length;
  await login("changed", "start");
  expect(calls).toHaveLength(beforeChange);
});
