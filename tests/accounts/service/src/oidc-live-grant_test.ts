import { expect, setSystemTime, spyOn, test } from "bun:test";
import type {
  CapsuleStatus,
  InstallConfig,
} from "takosumi-contract/install-configs";
import type { WorkspaceMemberStatus } from "takosumi-contract/workspaces";
import type { ControlPlaneOperations } from "../../../../accounts/service/src/control-operations.ts";
import type { AppRole } from "../../../../contract/app-access.ts";
import {
  handleAuthorize,
  handleToken,
  handleUserInfo,
} from "../../../../accounts/service/src/oidc-routes.ts";
import {
  InMemoryAccountsStore,
  type OidcClientRecord,
} from "../../../../accounts/service/src/store.ts";
import { validateOidcLiveGrant } from "../../../../accounts/service/src/oidc-live-grant.ts";
import { oidcClientActivationDigest } from "../../../../accounts/service/src/oidc-activation.ts";
import { derivePairwiseSubject } from "../../../../accounts/service/src/subject.ts";
import { createAccountsHandler } from "../../../../accounts/service/src/mod.ts";
import {
  ACCOUNT_SESSION_COOKIE_NAME,
  endAccountSession,
  handleAccountSessionMeDelete,
  requireAccountsBearer,
  rotateAccountSession,
} from "../../../../accounts/service/src/account-session.ts";
import { OpenTofuControllerError } from "../../../../core/domains/deploy-control/errors.ts";

const issuer = "https://accounts.example.test";
const clientId = "toc_live_grant";
const capsuleId = "cap_live_grant";
const workspaceId = "ws_live_grant";
const accountSubject = "tsub_live_member";
const redirectUri = "https://app.example.test/auth/callback";
const flow = {
  subject: "unused-static-subject",
  pairwiseSubjectSecret: "test-pairwise-secret",
  issueIdToken: async () => "test-id-token",
};

async function pkceChallenge(verifier: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  let binary = "";
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

async function liveGrantFixture() {
  const store = new InMemoryAccountsStore();
  const now = Date.now();
  const state: {
    capsuleStatus: CapsuleStatus;
    memberStatus: WorkspaceMemberStatus;
    memberRoles: string[];
    executionAuthorityEpoch: number;
    appRole: AppRole | undefined;
    ownerAccountId: string | undefined;
    capsuleLookupFailure: "transient" | "missing" | undefined;
  } = {
    capsuleStatus: "active",
    memberStatus: "active",
    memberRoles: ["member"],
    executionAuthorityEpoch: 1,
    appRole: "member",
    ownerAccountId: undefined,
    capsuleLookupFailure: undefined,
  };
  const client: OidcClientRecord = {
    clientId,
    capsuleId,
    namespacePath: "identity.oidc",
    issuerUrl: issuer,
    redirectUris: [redirectUri],
    allowedScopes: ["openid", "profile", "offline_access"],
    subjectMode: "pairwise",
    tokenEndpointAuthMethod: "none",
    createdAt: now,
    updatedAt: now,
  };
  const installConfig = {
    id: "cfg_live_grant",
    variableMapping: {
      application_url: "https://app.example.test",
      oidc_client_id: clientId,
    },
    installExperience: {
      projections: [
        {
          kind: "oidc_client",
          variables: { clientId: "oidc_client_id" },
          callbackPath: "/auth/callback",
          scopes: ["openid", "profile", "offline_access"],
        },
      ],
    },
    requiredInterfaces: undefined as InstallConfig["requiredInterfaces"],
    updatedAt: new Date(now).toISOString(),
  };
  const requiredInterfaceCalls: unknown[] = [];
  const operations = {
    capsules: {
      getCapsule: async () => {
        if (state.capsuleLookupFailure === "transient") {
          throw new Error("temporary Control store failure");
        }
        if (state.capsuleLookupFailure === "missing") {
          throw new OpenTofuControllerError("not_found", "Capsule not found");
        }
        return {
          id: capsuleId,
          workspaceId,
          installConfigId: installConfig.id,
          name: "live-app",
          status: state.capsuleStatus,
          ownerAccountId: state.ownerAccountId,
        };
      },
      getInstallConfig: async () => installConfig,
      getCapsuleExecutionAuthorityEpoch: async () =>
        state.executionAuthorityEpoch,
    },
    workspaces: {
      getWorkspace: async () => ({
        id: workspaceId,
        ownerUserId: "tsub_other_owner",
      }),
    },
    members: {
      listMembers: async () => [
        {
          workspaceId,
          accountId: accountSubject,
          status: state.memberStatus,
          roles: state.memberRoles,
        },
      ],
    },
    appOwnership: { getOwnership: async () => state.ownerAccountId ? {
      capsuleId, ownerAccountId: state.ownerAccountId, ownershipEpoch: 0,
      managementState: "active", managementEpoch: 0, storageRoot: `apps/${capsuleId}`,
    } : undefined },
    appAccess: {
      resolveAppAccess: async (_subject: string, requestedCapsuleId: string) =>
        requestedCapsuleId === capsuleId && state.appRole
          ? { capsuleId, role: state.appRole, ownerAccountId: "tsub_other_owner", ownershipEpoch: 0 }
          : undefined,
    },
    interfaces: {
      ensureCapsuleRequiredInterfaces: async (input: unknown) => {
        requiredInterfaceCalls.push(input);
      },
    },
  } as unknown as ControlPlaneOperations;

  store.saveAccount({
    subject: accountSubject,
    createdAt: now,
    updatedAt: now,
  });
  store.saveAccountSession({
    sessionId: "sess_live_grant",
    subject: accountSubject,
    createdAt: now,
    expiresAt: now + 30 * 24 * 60 * 60_000,
  });
  store.saveOidcClient({
    ...client,
    activationDigest: await oidcClientActivationDigest({
      scopeRef: workspaceId,
      capsuleId,
      executionAuthorityEpoch: state.executionAuthorityEpoch,
      installConfig: installConfig as InstallConfig,
    }),
  });
  return {
    store,
    state,
    operations,
    installConfig,
    requiredInterfaceCalls,
  };
}

function authorizeRequest(): { request: Request; url: URL } {
  const url = new URL(`${issuer}/oauth/authorize`);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: "openid profile offline_access",
    code_challenge: "test-s256-challenge",
    code_challenge_method: "S256",
  }).toString();
  return {
    url,
    request: new Request(url, {
      headers: { "x-takosumi-account-session": "sess_live_grant" },
    }),
  };
}

async function rpSessionProof(store: InMemoryAccountsStore, subject: `tsub_${string}`) {
  const identityGeneration = await store.getAccountAuthenticationGeneration(subject);
  const proof = {
    kind: "authenticated" as const, subject, identityGeneration,
    issuer: "https://rp-issuer.example.test", clientId: "hosted-rp",
    sessionId: `hsid_${subject}`, expiresAt: Date.now() + 60_000,
  };
  await store.saveHostedOidcGrant({
    sid: proof.sessionId, issuerSessionId: `issuer-session:${subject}`,
    issuer: proof.issuer, clientId: proof.clientId, subject, identityGeneration,
    scope: "openid", authTime: 1, createdAt: Date.now(), absoluteExpiresAt: proof.expiresAt,
  });
  return proof;
}

test("a verified RP subject, including a nonmember, is never replaced by a legacy session", async () => {
  const { store, state, operations } = await liveGrantFixture();
  state.memberStatus = "suspended";
  state.appRole = undefined;
  const other = "tsub_conflicting_legacy";
  const now = Date.now();
  store.saveAccount({ subject: other, createdAt: now, updatedAt: now });
  store.saveAccountSession({ sessionId: "sess_conflicting", subject: other, createdAt: now, expiresAt: now + 60_000 });
  const { url } = authorizeRequest();
  const proof = await rpSessionProof(store, accountSubject);
  const response = await handleAuthorize({
    issuer,
    url,
    request: new Request(url, { headers: { "x-takosumi-account-session": "sess_conflicting" } }),
    flow, clients: new Map(), store, operations,
    resolveCapsuleAuthorizeSession: async () => proof,
  });
  expect(response.status).toBe(302);
  const redirect = new URL(response.headers.get("location")!);
  expect(redirect.origin + redirect.pathname).toBe(redirectUri);
  const code = await store.consumeAuthorizationCode(redirect.searchParams.get("code")!);
  expect(code).toMatchObject({
    capsuleId, clientId, takosumiSubject: accountSubject,
    identityGeneration: await store.getAccountAuthenticationGeneration(accountSubject),
    subject: await derivePairwiseSubject({
      secret: flow.pairwiseSubjectSecret, takosumiSubject: accountSubject,
      clientId: `live-app:${capsuleId}:${clientId}`,
    }),
  });
  expect(code?.workspaceId).toBeUndefined();
  expect(code?.role).toBeUndefined();
});

test("the Accounts handler applies the login allowlist to the verified RP subject only", async () => {
  const { store, operations } = await liveGrantFixture();
  const account = (await store.findAccount(accountSubject))!;
  const legacySubject = "tsub_legacy_allowlist_test";
  const legacyId = "sess_legacy_allowlist_test";
  const now = Date.now();
  await store.saveAccount({ ...account, email: "allowed@example.test", emailVerified: true });
  await store.saveAccount({
    subject: legacySubject, email: "excluded@example.test", emailVerified: true,
    createdAt: now, updatedAt: now,
  });
  await store.saveAccountSession({ sessionId: legacyId, subject: legacySubject, createdAt: now, expiresAt: now + 60_000 });
  const options = {
    issuer, store, oidcFlow: flow, controlPlaneOperations: operations,
    loginEmailAllowlist: { emails: ["allowed@example.test"] },
  };
  let proof = await rpSessionProof(store, accountSubject);
  const handler = createAccountsHandler({
    ...options,
    resolveCapsuleAuthorizeSession: async () => proof,
  });
  const { url } = authorizeRequest();
  const verifier = "r".repeat(43);
  url.searchParams.set("code_challenge", await pkceChallenge(verifier));
  const legacy = { cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=${legacyId}` };
  const saved = spyOn(store, "saveAuthorizationCode");
  for (const headers of [new Headers(), new Headers(legacy), new Headers({
    "x-takosumi-account-session": legacyId,
  })]) {
    const response = await handler(new Request(url, { headers }));
    expect(response.status).toBe(302);
    expect(response.headers.get("set-cookie")).toBeNull();
    const code = new URL(response.headers.get("location")!).searchParams.get("code")!;
    const token = await handler(new Request(`${issuer}/oauth/token`, {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code", client_id: clientId, code,
        redirect_uri: redirectUri, code_verifier: verifier,
      }),
    }));
    expect(token.status).toBe(200);
    const body = await token.json() as { access_token: string };
    expect((await store.findAccessToken(body.access_token))?.takosumiSubject).toBe(accountSubject);
  }
  expect(await store.findAccountSession(legacyId)).toBeDefined();

  proof = await rpSessionProof(store, legacySubject);
  const rejected = await handler(new Request(url, {
    headers: { cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=sess_live_grant` },
  }));
  expect(rejected.status).toBe(403);
  expect(rejected.headers.get("set-cookie")).toBeNull();
  expect(await store.findAccountSession("sess_live_grant")).toBeDefined();
  expect(saved).toHaveBeenCalledTimes(3);

  const legacyHandler = createAccountsHandler(options);
  expect((await legacyHandler(new Request(url, { headers: legacy }))).status).toBe(403);
  expect(await store.findAccountSession(legacyId)).toBeUndefined();
});

test("registered Capsule authorization with RP proof refuses stale and cross-authority requests without a code", async () => {
  const { store, state, operations } = await liveGrantFixture();
  const save = spyOn(store, "saveAuthorizationCode");
  const proof = await rpSessionProof(store, accountSubject);
  const generation = proof.identityGeneration;
  let resolved = 0;
  const valid = async () => {
    resolved += 1;
    return proof;
  };
  const input = { issuer, flow, clients: new Map(), store, operations };
  const { url } = authorizeRequest();
  const badRedirect = new URL(url);
  badRedirect.searchParams.set("redirect_uri", "https://other.example.test/callback");
  const badPkce = new URL(url);
  badPkce.searchParams.set("code_challenge_method", "plain");
  const otherOrigin = new URL(url.pathname + url.search, "https://other.example.test");
  for (const [requestUrl, status] of [[badRedirect, 400], [badPkce, 400], [otherOrigin, 404]] as const) {
    const response = await handleAuthorize({
      ...input, request: new Request(requestUrl), url: requestUrl, resolveCapsuleAuthorizeSession: valid,
    });
    expect(response.status).toBe(status);
  }
  expect(resolved).toBe(0);
  const request = authorizeRequest();
  const missing = await handleAuthorize({
    ...input, ...request, resolveCapsuleAuthorizeSession: async () => ({ kind: "unauthenticated" }),
  });
  expect(new URL(missing.headers.get("location")!).pathname).toBe("/sign-in");
  for (const change of [
    { identityGeneration: generation + 1 },
    { subject: "tsub_unregistered_rp_user" as const },
    { clientId: "other-rp" },
    { sessionId: "other-session" },
    { expiresAt: Date.now() - 1 },
  ]) {
    const denied = await handleAuthorize({
      ...input, ...request, resolveCapsuleAuthorizeSession: async () => ({ ...proof, ...change }),
    });
    expect(denied.status).toBeGreaterThanOrEqual(400);
  }
  state.capsuleStatus = "destroyed";
  expect((await handleAuthorize({ ...input, ...request, resolveCapsuleAuthorizeSession: valid })).status).toBe(400);
  expect(save).not.toHaveBeenCalled();
});

test("registered Capsule authorization refuses a Hosted grant revoked during app access verification", async () => {
  const { store, operations } = await liveGrantFixture();
  const proof = await rpSessionProof(store, accountSubject);
  const save = spyOn(store, "saveAuthorizationCode");
  const findGrant = store.findHostedOidcGrant.bind(store);
  let reads = 0;
  store.findHostedOidcGrant = async (sid) => {
    if (++reads === 2) await store.revokeHostedOidcGrant(sid, Date.now());
    return findGrant(sid);
  };
  const response = await handleAuthorize({
    ...authorizeRequest(), issuer, flow, clients: new Map(), store, operations,
    resolveCapsuleAuthorizeSession: async () => proof,
  });
  expect(response.status).toBe(403);
  expect(reads).toBe(2);
  expect(save).not.toHaveBeenCalled();
});

test("authorize resolves a current Capsule grant and terminal status revokes its client", async () => {
  const { store, state, operations } = await liveGrantFixture();
  const first = authorizeRequest();
  const allowed = await handleAuthorize({
    ...first,
    flow,
    clients: new Map(),
    store,
    operations,
  });
  expect(allowed.status).toBe(302);

  state.capsuleStatus = "destroyed";
  const second = authorizeRequest();
  const denied = await handleAuthorize({
    ...second,
    flow,
    clients: new Map(),
    store,
    operations,
  });
  expect(denied.status).toBe(400);
  expect(await denied.json()).toMatchObject({ error: "unauthorized_client" });
  expect(store.findOidcClient(clientId)).toBeUndefined();
  expect(store.findOidcClientForCapsule(capsuleId)).toBeUndefined();
});

test("an application's codes and tokens stay bound to the issuing service", async () => {
  const { store, operations } = await liveGrantFixture();
  const clients = new Map();
  const v = "v".repeat(45);
  const nextIssuer = "https://new-accounts.example.test";
  const current = store.findOidcClient(clientId)!;
  const authorize = async (origin: string) => {
    const { url } = authorizeRequest();
    url.host = new URL(origin).host;
    url.searchParams.set("code_challenge", await pkceChallenge(v));
    return handleAuthorize({
      request: new Request(url, { headers: { "x-takosumi-account-session": "sess_live_grant" } }),
      url, issuer: origin, store, clients, flow, operations,
    });
  };
  const codeFor = async (origin: string) => {
    const response = await authorize(origin);
    expect(response.status).toBe(302);
    return new URL(response.headers.get("location")!).searchParams.get("code")!;
  };
  const tokens = (origin: string, body: Record<string, string>) => handleToken({
    issuer: origin, store, flow, clients, operations,
    request: new Request(origin + "/oauth/token", {
      method: "POST", body: new URLSearchParams({ client_id: clientId, ...body }),
    }),
  });
  const exchange = (origin: string, code: string) => tokens(origin, {
    grant_type: "authorization_code", redirect_uri: redirectUri, code_verifier: v, code,
  });
  const userInfo = (origin: string, access: string) => handleUserInfo({
    issuer: origin, store, clients, operations,
    request: new Request(origin + "/oauth/userinfo", {
      headers: { authorization: "Bearer " + access },
    }),
  });
  expect((await authorize(nextIssuer)).status).toBe(400);
  const pending = await codeFor(issuer);
  const first = await exchange(issuer, await codeFor(issuer));
  expect(first.status).toBe(200);
  const grant = await first.json() as { access_token: string; refresh_token: string };
  expect((await store.findAccessToken(grant.access_token))?.issuer).toBe(issuer);
  expect((await store.findRefreshToken(grant.refresh_token))?.issuer).toBe(issuer);
  expect((await userInfo(nextIssuer, grant.access_token)).status).toBe(401);
  expect((await userInfo(issuer, grant.access_token)).status).toBe(200);
  const rotate = (origin: string) => tokens(origin, {
    grant_type: "refresh_token", refresh_token: grant.refresh_token,
  });
  expect((await rotate(nextIssuer)).status).toBe(400);
  expect(await store.getRefreshChainChild(grant.refresh_token)).toBeUndefined();
  const rotated = await rotate(issuer);
  expect(rotated.status).toBe(200);
  const child = await rotated.json() as { access_token: string; refresh_token: string };
  expect((await store.findRefreshToken(child.refresh_token))?.issuer).toBe(issuer);

  // Keeping the same client ID cannot carry a prior grant to a new issuer.
  store.saveOidcClient({ ...current, issuerUrl: nextIssuer });
  expect((await authorize(issuer)).status).toBe(400);
  expect((await exchange(nextIssuer, pending)).status).toBe(400);
  expect((await userInfo(nextIssuer, child.access_token)).status).toBe(401);
  expect((await tokens(nextIssuer, {
    grant_type: "refresh_token", refresh_token: child.refresh_token,
  })).status).toBe(400);
  expect((await exchange(nextIssuer, await codeFor(nextIssuer))).status).toBe(200);
});

test("a temporary Capsule lookup failure denies login without retiring the client, then recovers", async () => {
  const { store, state, operations } = await liveGrantFixture();
  const saveCode = spyOn(store, "saveAuthorizationCode");
  const revokeClient = spyOn(store, "revokeOidcClient");
  const authorize = async () => await handleAuthorize({
    ...authorizeRequest(), issuer, flow, clients: new Map(), store, operations,
  });

  state.capsuleLookupFailure = "transient";
  const unavailable = await authorize();
  expect(unavailable.status).toBe(503);
  expect(await unavailable.json()).toMatchObject({ error: "temporarily_unavailable" });
  expect(saveCode).not.toHaveBeenCalled();
  expect(revokeClient).not.toHaveBeenCalled();
  expect(store.findOidcClient(clientId)).toBeDefined();
  expect(store.findOidcClientForCapsule(capsuleId)).toBeDefined();

  state.capsuleLookupFailure = undefined;
  const recovered = await authorize();
  expect(recovered.status).toBe(302);
  expect(await store.consumeAuthorizationCode(
    new URL(recovered.headers.get("location")!).searchParams.get("code")!,
  )).toMatchObject({ clientId, capsuleId, takosumiSubject: accountSubject });
  expect(revokeClient).not.toHaveBeenCalled();

  state.capsuleLookupFailure = "missing";
  const missing = await authorize();
  expect(missing.status).toBe(400);
  expect(await missing.json()).toMatchObject({ error: "unauthorized_client" });
  expect(revokeClient).toHaveBeenCalledTimes(1);
  expect(store.findOidcClient(clientId)).toBeUndefined();
  expect(store.findOidcClientForCapsule(capsuleId)).toBeUndefined();
});

test("refresh waits for the current application grant without rotating or revoking on outage", async () => {
  const { store, state, operations } = await liveGrantFixture();
  const token = "takrt_wait_for_application_grant";
  store.saveRefreshToken(token, {
    clientId, scope: "openid profile offline_access", subject: "pairwise-member",
    takosumiSubject: accountSubject, capsuleId, expiresAt: Date.now() + 60_000,
  });
  const refresh = () => handleToken({
    issuer, store, flow, operations, clients: new Map(),
    request: new Request(issuer + "/oauth/token", {
      method: "POST",
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, client_id: clientId }),
    }),
  });
  const saveAccess = spyOn(store, "saveAccessToken");
  const revoke = spyOn(store, "revokeRefreshChain");
  const getConfig = operations.capsules.getInstallConfig;
  state.capsuleLookupFailure = "transient";
  for (const failure of ["capsule", "config"]) {
    if (failure === "config") {
      state.capsuleLookupFailure = undefined;
      operations.capsules.getInstallConfig = async () => { throw new Error("configuration unavailable"); };
    }
    const response = await refresh();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "temporarily_unavailable" });
    expect(await store.getRefreshChainChild(token)).toBeUndefined();
    expect(await store.findRefreshToken(token)).toBeDefined();
    expect(revoke).not.toHaveBeenCalled();
    expect(saveAccess).not.toHaveBeenCalled();
  }
  operations.capsules.getInstallConfig = getConfig;
  expect((await refresh()).status).toBe(200);
  expect(saveAccess).toHaveBeenCalledTimes(1);
  const child = await store.getRefreshChainChild(token);
  expect(child).toBeDefined();
  // The successfully rotated grant retains normal replay protection.
  expect((await refresh()).status).toBe(400);
  expect(revoke).toHaveBeenCalledTimes(1);
});

test("the live grant check waits for few storage round trips, and reads ownership last", async () => {
  const { store, operations } = await liveGrantFixture();
  let rounds = 0;
  let waiting: { name: string; run: () => void }[] = [];
  const order: string[][] = [];
  // Every read that starts before the current round ends shares that round.
  const slow = <T extends object>(target: T, names: readonly string[]): T =>
    new Proxy(target, {
      get(inner, name) {
        const value = Reflect.get(inner, name);
        if (typeof value !== "function") return value;
        if (!names.includes(String(name))) return value.bind(inner);
        return async (...input: unknown[]) => {
          await new Promise<void>((run) => {
            if (!waiting.length) setTimeout(() => {
              rounds += 1;
              const round = waiting;
              waiting = [];
              order.push(round.map((read) => read.name).sort());
              for (const read of round) read.run();
            }, 0);
            waiting.push({ name: String(name), run });
          });
          return await value.apply(inner, input);
        };
      },
    });
  const o = operations as unknown as Record<string, object>;
  const result = await validateOidcLiveGrant({
    store: slow(store, ["findAccount", "findOidcClient"]),
    operations: {
      ...o,
      capsules: slow(o.capsules!, ["getCapsule", "getInstallConfig", "getCapsuleExecutionAuthorityEpoch"]),
      workspaces: slow(o.workspaces!, ["getWorkspace"]),
      members: slow(o.members!, ["listMembers"]),
      appOwnership: slow(o.appOwnership!, ["getOwnership"]),
      appAccess: slow(o.appAccess!, ["resolveAppAccess"]),
    } as unknown as ControlPlaneOperations,
    client: { clientId, capsuleId },
    issuer, capsuleId, workspaceId,
    scope: "openid profile",
    takosumiSubject: accountSubject,
  });
  expect(result).toMatchObject({ ok: true, workspaceId, role: "member", appRole: "member" });
  expect(rounds).toBe(5);
  expect(order.at(-1)).toEqual(["getOwnership"]);
});

test("a nonmember can sign in to an installed app without management or Workspace claims", async () => {
  const { store, state, operations, installConfig, requiredInterfaceCalls } = await liveGrantFixture();
  state.memberStatus = "suspended";
  state.appRole = undefined;
  installConfig.requiredInterfaces = [{
    key: "ai",
    interface: { type: "takosumi.ai.gateway", version: "1" },
    permissions: ["ai.chat"],
    delivery: { type: "oauth2" },
  }];
  store.saveOidcClient({
    ...store.findOidcClient(clientId)!,
    activationDigest: await oidcClientActivationDigest({
      scopeRef: workspaceId, capsuleId, executionAuthorityEpoch: 1,
      installConfig: installConfig as InstallConfig,
    }),
  });
  const verifier = "nonmember-app-sign-in-verifier";
  const { url } = authorizeRequest();
  url.searchParams.set("scope", "openid profile");
  url.searchParams.set("code_challenge", await pkceChallenge(verifier));
  let idClaims: Record<string, unknown> | undefined;
  const claimFlow = {
    ...flow,
    issueIdToken: async (claims: Record<string, unknown>) => {
      idClaims = claims;
      return "nonmember-id-token";
    },
  };
  const authorized = await handleAuthorize({
    url,
    request: new Request(url, { headers: { "x-takosumi-account-session": "sess_live_grant" } }),
    flow: claimFlow,
    clients: new Map(),
    store,
    operations,
  });
  expect(authorized.status).toBe(302);
  expect(requiredInterfaceCalls).toHaveLength(0);
  const code = new URL(authorized.headers.get("location")!).searchParams.get("code");
  const tokenResponse = await handleToken({
    issuer,
    request: new Request(`${issuer}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code", code: code!, redirect_uri: redirectUri,
        client_id: clientId, code_verifier: verifier,
      }),
    }),
    store,
    flow: claimFlow,
    clients: new Map(),
    operations,
  });
  expect(tokenResponse.status).toBe(200);
  expect(idClaims?.takosumi).toEqual({ capsule_id: capsuleId });
  const token = await tokenResponse.json() as { access_token: string; expires_in: number };
  // The app's own browser session lasts as long. The ID token stays short.
  expect(token.expires_in).toBe(12 * 60 * 60);
  expect(Number(idClaims?.exp) - Number(idClaims?.iat)).toBe(300);
  const readUserInfo = () => handleUserInfo({
    request: new Request(`${issuer}/oauth/userinfo`, {
      headers: { authorization: `Bearer ${token.access_token}` },
    }),
    store,
    clients: new Map(),
    operations,
  });
  const userInfo = await readUserInfo();
  expect(userInfo.status).toBe(200);
  const body = await userInfo.json() as Record<string, unknown>;
  expect(body.takosumi).toEqual({ capsule_id: capsuleId });
  expect(body.workspace_memberships).toBeUndefined();

  const signedInAt = Date.now();
  try {
    setSystemTime(signedInAt + 11 * 60 * 60_000);
    expect((await readUserInfo()).status).toBe(200);
    // An uninstall ends the session at once, however long the token lasts.
    state.capsuleStatus = "uninstalled";
    expect((await readUserInfo()).status).toBe(401);
    state.capsuleStatus = "active";
    expect((await readUserInfo()).status).toBe(200);
    setSystemTime(signedInAt + 13 * 60 * 60_000);
    expect((await readUserInfo()).status).toBe(401);
  } finally {
    setSystemTime();
  }
});

interface AppSignInInput {
  readonly sessionId?: string;
  readonly scope?: string;
  readonly routes?: Pick<typeof import("../../../../accounts/service/src/oidc-routes.ts"), "handleAuthorize" | "handleToken">;
}

/** Opens an app as the person of a session, up to its sign-in callback. */
async function openApp(
  fixture: Awaited<ReturnType<typeof liveGrantFixture>>,
  input: AppSignInInput = {},
) {
  const { store, operations } = fixture;
  const verifier = "app-sign-in-session-verifier";
  const { url } = authorizeRequest();
  url.searchParams.set("scope", input.scope ?? "openid profile");
  url.searchParams.set("code_challenge", await pkceChallenge(verifier));
  const routes = input.routes ?? { handleAuthorize, handleToken };
  const authorized = await routes.handleAuthorize({
    url,
    request: new Request(url, { headers: { "x-takosumi-account-session": input.sessionId ?? "sess_live_grant" } }),
    flow, clients: new Map(), store, operations,
  });
  const location = new URL(authorized.headers.get("location")!, issuer);
  const code = location.searchParams.get("code");
  const exchange = async () => await routes.handleToken({
    issuer,
    request: new Request(`${issuer}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code", code: code!, redirect_uri: redirectUri,
        client_id: clientId, code_verifier: verifier,
      }),
    }),
    store, flow, clients: new Map(), operations,
  });
  return { path: location.pathname, exchange };
}

async function signInToApp(
  fixture: Awaited<ReturnType<typeof liveGrantFixture>>,
  input: AppSignInInput = {},
) {
  const { store, operations } = fixture;
  const response = await (await openApp(fixture, input)).exchange();
  expect(response.status).toBe(200);
  const token = await response.json() as { access_token: string; refresh_token?: string; expires_in: number };
  const authorization = { authorization: `Bearer ${token.access_token}` };
  return {
    ...token,
    userInfo: async () => (await handleUserInfo({
      request: new Request(`${issuer}/oauth/userinfo`, { headers: authorization }),
      store, clients: new Map(), operations,
    })).status,
    control: async (current: ControlPlaneOperations | undefined = operations) => {
      const decision = await requireAccountsBearer({
        request: new Request(`${issuer}/api/v1/capsules`, { headers: authorization }),
        store, scope: "read", operations: async () => current,
      });
      return decision.ok ? 200 : decision.response.status;
    },
  };
}

async function allowAppScopes(
  { store, installConfig }: Awaited<ReturnType<typeof liveGrantFixture>>,
  scopes: string[],
): Promise<void> {
  installConfig.installExperience.projections[0]!.scopes = scopes;
  store.saveOidcClient({
    ...store.findOidcClient(clientId)!,
    allowedScopes: scopes,
    activationDigest: await oidcClientActivationDigest({
      scopeRef: workspaceId, capsuleId, executionAuthorityEpoch: 1,
      installConfig: installConfig as InstallConfig,
    }),
  });
}

test("signing out ends the app sign-ins that session approved, and no others", async () => {
  const fixture = await liveGrantFixture();
  const { store } = fixture;
  const now = Date.now();
  store.saveAccountSession({ sessionId: "sess_other_browser", subject: accountSubject, createdAt: now, expiresAt: now + 24 * 60 * 60_000 });
  const here = await signInToApp(fixture);
  const elsewhere = await signInToApp(fixture, { sessionId: "sess_other_browser" });
  expect([here.expires_in, elsewhere.expires_in]).toEqual([12 * 60 * 60, 12 * 60 * 60]);
  expect([await here.userInfo(), await elsewhere.userInfo()]).toEqual([200, 200]);

  const signedOut = await handleAccountSessionMeDelete({
    request: new Request(`${issuer}/api/v1/account/session/me`, {
      method: "DELETE", headers: { cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=sess_live_grant` },
    }),
    store, secureCookie: true,
  });
  expect(signedOut.status).toBe(204);
  expect([await here.userInfo(), await elsewhere.userInfo()]).toEqual([401, 200]);
});

test("signing in again in the same browser ends the app sign-ins of the replaced session", async () => {
  const fixture = await liveGrantFixture();
  const before = await signInToApp(fixture);
  const next = await rotateAccountSession({
    store: fixture.store, oldSessionId: "sess_live_grant", subject: accountSubject,
    now: Date.now(), ttlMs: 60_000,
  });
  expect(await before.userInfo()).toBe(401);
  const after = await signInToApp(fixture, { sessionId: next.sessionId });
  expect(await after.userInfo()).toBe(200);
});

for (const hostedPolicy of [false, true]) {
  test(`another person signing in ends the app sign-ins of the first one (${hostedPolicy ? "hosted" : "ordinary"} sessions)`, async () => {
    const fixture = await liveGrantFixture();
    const { store } = fixture;
    const now = Date.now();
    const other = "tsub_other_person" as const;
    store.saveAccount({ subject: other, createdAt: now, updatedAt: now });
    const signIn = async (subject: typeof other | typeof accountSubject, oldSessionId?: string) =>
      (await rotateAccountSession({ store, oldSessionId, subject, now: Date.now(), ttlMs: 24 * 60 * 60_000, hostedPolicy })).sessionId;

    const first = await signIn(accountSubject);
    const app = await signInToApp(fixture, { sessionId: first });
    expect(app.expires_in).toBe(12 * 60 * 60);
    expect(await app.userInfo()).toBe(200);
    const second = await signIn(other, first);
    expect(await app.userInfo()).toBe(401);
    // The second person's apps are theirs alone.
    expect(await (await signInToApp(fixture, { sessionId: second })).userInfo()).toBe(200);
  });
}

test("the same person confirming a hosted sign-in keeps the apps signed in", async () => {
  const fixture = await liveGrantFixture();
  const { store } = fixture;
  const signIn = async (oldSessionId?: string) => (await rotateAccountSession({
    store, oldSessionId, subject: accountSubject, now: Date.now(), ttlMs: 60_000, hostedPolicy: true,
  })).sessionId;
  const first = await signIn();
  const app = await signInToApp(fixture, { sessionId: first });
  const second = await signIn(first);
  expect(await app.userInfo()).toBe(200);
  // Signing out of the later session still ends them.
  await endAccountSession(store, second);
  expect(await app.userInfo()).toBe(401);
});

test("a code from before a sign-out is refused, with or without a refresh token", async () => {
  for (const scope of ["openid profile", "openid profile offline_access"]) {
    const fixture = await liveGrantFixture();
    const opened = await openApp(fixture, { scope });
    await endAccountSession(fixture.store, "sess_live_grant");
    const response = await opened.exchange();
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_grant" });
  }
});

test("a sign-out that could not remove its session asks for a new sign-in", async () => {
  const fixture = await liveGrantFixture();
  const { store } = fixture;
  const broken = new Proxy(store, {
    get(target, key) {
      if (key === "deleteAccountSession") return () => { throw new Error("temporary store failure"); };
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const signedOut = await handleAccountSessionMeDelete({
    request: new Request(`${issuer}/api/v1/account/session/me`, {
      method: "DELETE", headers: { cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=sess_live_grant` },
    }),
    store: broken, secureCookie: true,
  });
  expect(signedOut.status).toBe(503);
  expect(store.findAccountSession("sess_live_grant")).toBeDefined();
  expect((await openApp(fixture)).path).toBe("/sign-in");
  expect(store.findAccountSession("sess_live_grant")).toBeUndefined();
});

test("an app's sign-in and its code end with the session that approved them", async () => {
  for (const hosted of [false, true]) {
    const fixture = await liveGrantFixture();
    const now = Date.now();
    const sessionId = hosted ? "sess_h_last_hour" : "sess_last_hour";
    fixture.store.saveAccountSession({
      sessionId, subject: accountSubject, createdAt: now, expiresAt: now + 60 * 60_000,
      ...(hosted ? {
        policy: "hosted", identityGeneration: 0, authTime: Math.floor(now / 1000),
        absoluteExpiresAt: now + 60 * 60_000,
      } as const : {}),
    });
    const app = await signInToApp(fixture, { sessionId });
    expect(app.expires_in).toBeLessThanOrEqual(60 * 60);
    expect(app.expires_in).toBeGreaterThan(59 * 60);
    try {
      setSystemTime(now + 59 * 60_000);
      expect(await app.userInfo()).toBe(200);
      const late = await openApp(fixture, { sessionId });
      setSystemTime(now + 60 * 60_000 + 1);
      expect(await app.userInfo()).toBe(401);
      expect((await late.exchange()).status).toBe(400);
      expect((await openApp(fixture, { sessionId })).path).toBe("/sign-in");
    } finally {
      setSystemTime();
    }
  }
});

test("only an app sign-in that a sign-out can end lasts for hours", async () => {
  const fixture = await liveGrantFixture();
  // A refresh token, and any scope beyond signing in, keep the short lifetime.
  const refreshable = await signInToApp(fixture, { scope: "openid profile offline_access" });
  expect(refreshable.refresh_token).toBeString();
  expect(refreshable.expires_in).toBe(300);

  await allowAppScopes(fixture, ["openid", "profile", "capsules:read", "capsules:write"]);
  expect((await signInToApp(fixture, { scope: "openid capsules:write" })).expires_in).toBe(300);
  expect((await signInToApp(fixture, { scope: "openid capsules:read" })).expires_in).toBe(12 * 60 * 60);

  // A store that cannot record a sign-out never issues the long one.
  const withoutRevocation = new Proxy(fixture.store, {
    get(target, key) {
      if (key === "isHostedOidcSessionRevoked") return undefined;
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  expect((await signInToApp({ ...fixture, store: withoutRevocation })).expires_in).toBe(300);
});

test("an operator's own access-token lifetime applies to app sign-ins", async () => {
  const name = "TAKOSUMI_ACCOUNTS_ACCESS_TOKEN_TTL_MS";
  const configured = process.env[name];
  // Lifetimes are read when the module loads, so load a second copy of it.
  const copy = "../../../../accounts/service/src/oidc-routes.ts?operator-lifetime";
  try {
    process.env[name] = "60000";
    const routes = await import(copy);
    expect((await signInToApp(await liveGrantFixture(), { routes })).expires_in).toBe(60);
  } finally {
    if (configured === undefined) delete process.env[name];
    else process.env[name] = configured;
  }
});

test("an app's long sign-in reaches the control API only while the app is installed and registered", async () => {
  const fixture = await liveGrantFixture();
  const { store } = fixture;
  await allowAppScopes(fixture, ["openid", "profile", "capsules:read"]);
  const app = await signInToApp(fixture, { scope: "openid capsules:read" });
  expect(await app.control()).toBe(200);
  // A scope the app no longer has, then no registration at all.
  await allowAppScopes(fixture, ["openid", "profile"]);
  expect(await app.control()).toBe(401);
  await allowAppScopes(fixture, ["openid", "profile", "capsules:read"]);
  expect(await app.control()).toBe(200);
  // As at UserInfo, an app that is not installed any more has no access.
  fixture.state.capsuleStatus = "uninstalled";
  expect(await app.control()).toBe(401);
  fixture.state.capsuleStatus = "active";
  fixture.state.capsuleLookupFailure = "transient";
  expect(await app.control()).toBe(503);
  fixture.state.capsuleLookupFailure = undefined;
  expect(await app.control()).toBe(200);
  await store.revokeOidcClient(clientId);
  expect(await app.control()).toBe(401);
});

test("owned app exposes the Workspace compatibility role only with live app access", async () => {
  const { store, state, operations } = await liveGrantFixture();
  state.ownerAccountId = "tsub_other_owner";
  state.appRole = undefined;
  state.memberRoles = ["owner"];
  store.saveAccessToken("takat_migrated_workspace_member", {
    clientId, scope: "openid profile", subject: "pairwise-member",
    takosumiSubject: accountSubject, capsuleId, workspaceId, role: "owner",
    expiresAt: Date.now() + 60_000,
  });
  const request = new Request(`${issuer}/oauth/userinfo`, {
    headers: { authorization: "Bearer takat_migrated_workspace_member" },
  });
  const withoutAppAccess = await handleUserInfo({ request, store, clients: new Map(), operations });
  expect(withoutAppAccess.status).toBe(200);
  expect((await withoutAppAccess.json() as { takosumi: unknown }).takosumi).toEqual({ capsule_id: capsuleId });

  state.appRole = "member";
  const withAppAccess = await handleUserInfo({ request, store, clients: new Map(), operations });
  expect(withAppAccess.status).toBe(200);
  expect((await withAppAccess.json() as { takosumi: unknown }).takosumi).toEqual({
    capsule_id: capsuleId, workspace_id: workspaceId, role: "owner", app_role: "member",
  });

  state.memberRoles = ["admin"];
  const withAdminWorkspaceRole = await handleUserInfo({ request, store, clients: new Map(), operations });
  expect((await withAdminWorkspaceRole.json() as { takosumi: unknown }).takosumi).toEqual({
    capsule_id: capsuleId, workspace_id: workspaceId, role: "admin", app_role: "member",
  });
});

test("an uninstalled Capsule pauses sign-in without revoking its client", async () => {
  const { store, state, operations } = await liveGrantFixture();
  state.capsuleStatus = "uninstalled";
  const paused = await handleAuthorize({
    ...authorizeRequest(),
    flow,
    clients: new Map(),
    store,
    operations,
  });
  expect(paused.status).toBe(400);
  expect(await paused.json()).toMatchObject({ error: "unauthorized_client" });
  // Cancelling the uninstall must be able to resume the same client.
  expect(store.findOidcClient(clientId)).toBeDefined();

  state.capsuleStatus = "active";
  const resumed = await handleAuthorize({
    ...authorizeRequest(),
    flow,
    clients: new Map(),
    store,
    operations,
  });
  expect(resumed.status).toBe(302);
});

test("repository-materialized OIDC keeps its live grant without a static client id mapping", async () => {
  const { store, operations, installConfig } = await liveGrantFixture();
  const generic = installConfig as unknown as InstallConfig & {
    internal: NonNullable<InstallConfig["internal"]>;
  };
  generic.internal = {
    reason: "per_install_overrides",
    sourceSnapshotId: "snap_live_grant",
    repositoryInstallUxDigest: `sha256:${"a".repeat(64)}`,
  };
  generic.variableMapping = {
    public_url: "https://app.example.test",
  };
  generic.installExperience = {
    projections: [
      { kind: "public_endpoint", variables: { url: "public_url" } },
      {
        kind: "oidc_client",
        variables: {
          accountsUrl: "takosumi_accounts_url",
          issuerUrl: "takosumi_accounts_issuer_url",
          clientId: "takosumi_accounts_client_id",
          redirectUri: "takosumi_accounts_redirect_uri",
        },
        callbackPath: "/auth/callback",
        scopes: ["openid", "profile", "offline_access"],
      },
    ],
    repositoryInstallUx: { status: "accepted" },
  };
  generic.policy = {
    repositoryInstallUx: {
      allowedInterfacePermissions: [],
      allowedOidcScopes: ["openid", "profile", "offline_access"],
    },
  };
  const current = store.findOidcClient(clientId)!;
  store.saveOidcClient({
    ...current,
    activationDigest: await oidcClientActivationDigest({
      scopeRef: workspaceId,
      capsuleId,
      executionAuthorityEpoch: 1,
      installConfig: generic,
    }),
  });

  const response = await handleAuthorize({
    ...authorizeRequest(),
    flow,
    clients: new Map(),
    store,
    operations,
  });

  expect(response.status).toBe(302);
});

test("dynamic grant denies a legacy or stale activation digest without revoking its Apply-repairable client", async () => {
  const { store, state, operations } = await liveGrantFixture();
  const current = store.findOidcClient(clientId)!;
  store.saveOidcClient({ ...current, activationDigest: undefined });
  const legacy = authorizeRequest();
  expect((await handleAuthorize({
    ...legacy,
    flow,
    clients: new Map(),
    store,
    operations,
  })).status).toBe(400);
  expect(store.findOidcClient(clientId)).toBeDefined();

  store.saveOidcClient(current);
  state.executionAuthorityEpoch = 2;
  const stale = authorizeRequest();
  expect((await handleAuthorize({
    ...stale,
    flow,
    clients: new Map(),
    store,
    operations,
  })).status).toBe(400);
  expect(store.findOidcClient(clientId)?.activationDigest).toBe(
    current.activationDigest,
  );
});

test("dynamic grant denies current InstallConfig or OIDC profile drift", async () => {
  const { store, operations, installConfig } = await liveGrantFixture();
  installConfig.variableMapping.application_url =
    "https://changed.example.test";
  const changedConfig = authorizeRequest();
  expect((await handleAuthorize({
    ...changedConfig,
    flow,
    clients: new Map(),
    store,
    operations,
  })).status).toBe(400);
});

test("authorize materializes required Interfaces for the exact pairwise Principal", async () => {
  const {
    store,
    operations,
    installConfig,
    requiredInterfaceCalls,
  } = await liveGrantFixture();
  installConfig.requiredInterfaces = [
    {
      key: "ai",
      interface: { type: "takosumi.ai.gateway", version: "1" },
      permissions: ["ai.chat"],
      delivery: { type: "oauth2" },
    },
  ];
  const currentClient = store.findOidcClient(clientId)!;
  store.saveOidcClient({
    ...currentClient,
    activationDigest: await oidcClientActivationDigest({
      scopeRef: workspaceId,
      capsuleId,
      executionAuthorityEpoch: 1,
      installConfig: installConfig as InstallConfig,
    }),
  });
  const request = authorizeRequest();

  const response = await handleAuthorize({
    ...request,
    flow,
    clients: new Map(),
    store,
    operations,
  });

  expect(response.status).toBe(302);
  expect(requiredInterfaceCalls).toHaveLength(1);
  expect(requiredInterfaceCalls[0]).toMatchObject({
    workspaceId,
    capsuleId,
    requirements: installConfig.requiredInterfaces,
  });
  const principalId = (requiredInterfaceCalls[0] as { principalId: string })
    .principalId;
  expect(principalId).not.toBe(accountSubject);
  expect(principalId.length).toBeGreaterThan(20);
});

test("app member outside the Workspace still materializes required Interfaces", async () => {
  const { store, state, operations, installConfig, requiredInterfaceCalls } = await liveGrantFixture();
  state.ownerAccountId = "tsub_other_owner";
  state.memberStatus = "suspended";
  installConfig.requiredInterfaces = [{
    key: "ai", interface: { type: "takosumi.ai.gateway", version: "1" },
    permissions: ["ai.chat"], delivery: { type: "oauth2" },
  }];
  store.saveOidcClient({
    ...store.findOidcClient(clientId)!,
    activationDigest: await oidcClientActivationDigest({
      scopeRef: workspaceId, capsuleId, executionAuthorityEpoch: 1,
      installConfig: installConfig as InstallConfig,
    }),
  });
  const response = await handleAuthorize({ ...authorizeRequest(), flow, clients: new Map(), store, operations });
  expect(response.status).toBe(302);
  expect(requiredInterfaceCalls).toHaveLength(1);
});

test("composition OIDC client may request one live Workspace-bound Principal token", async () => {
  const { store, operations } = await liveGrantFixture();
  const compositionClientId = "takosumi-platform-local";
  const compositionRedirectUri =
    "https://app.example.test/platform/callback";
  const compositionSecret = "composition-secret";
  const verifier = "composition-workspace-verifier";
  const url = new URL(`${issuer}/oauth/authorize`);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: compositionClientId,
    redirect_uri: compositionRedirectUri,
    scope: "openid capsules:read",
    workspace_id: workspaceId,
    code_challenge: await pkceChallenge(verifier),
    code_challenge_method: "S256",
  }).toString();
  const clients = new Map([
    [
      compositionClientId,
      {
        clientId: compositionClientId,
        redirectUris: [compositionRedirectUri],
        clientSecret: compositionSecret,
        tokenEndpointAuthMethod: "client_secret_post" as const,
        allowedScopes: ["openid", "capsules:read"],
      },
    ],
  ]);

  const authorization = await handleAuthorize({
    request: new Request(url, {
      headers: { "x-takosumi-account-session": "sess_live_grant" },
    }),
    url,
    flow,
    clients,
    store,
    operations,
  });
  expect(authorization.status).toBe(302);
  const code = new URL(authorization.headers.get("location")!).searchParams.get(
    "code",
  );
  expect(code).toBeTruthy();

  const tokenResponse = await handleToken({
    issuer,
    request: new Request(`${issuer}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code!,
        redirect_uri: compositionRedirectUri,
        client_id: compositionClientId,
        client_secret: compositionSecret,
        code_verifier: verifier,
      }),
    }),
    store,
    flow,
    clients,
    operations,
  });
  expect(tokenResponse.status).toBe(200);
  const token = (await tokenResponse.json()) as { access_token: string };
  expect(await store.findAccessToken(token.access_token)).toMatchObject({
    clientId: compositionClientId,
    subject: accountSubject,
    takosumiSubject: accountSubject,
    workspaceId,
    role: "member",
  });

  const deniedUrl = new URL(url);
  deniedUrl.searchParams.set("workspace_id", "ws_not_a_member");
  const denied = await handleAuthorize({
    request: new Request(deniedUrl, {
      headers: { "x-takosumi-account-session": "sess_live_grant" },
    }),
    url: deniedUrl,
    flow,
    clients,
    store,
    operations: {
      ...operations,
      workspaces: {
        ...operations.workspaces,
        getWorkspace: async () => {
          throw new Error("Workspace is unavailable to this account");
        },
      },
      members: {
        ...operations.members,
        listMembers: async () => [],
      },
    },
  });
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({ error: "access_denied" });
});

test("Workspace-bound composition tokens project Workspace claims without a Capsule", async () => {
  const { store, state, operations } = await liveGrantFixture();
  const compositionClientId = "takosumi-platform-workspace-claims";
  const compositionRedirectUri =
    "https://app.example.test/platform/workspace-callback";
  const compositionSecret = "composition-workspace-claims-secret";
  const verifier = "composition-workspace-claims-verifier";
  const clients = new Map([
    [
      compositionClientId,
      {
        clientId: compositionClientId,
        redirectUris: [compositionRedirectUri],
        clientSecret: compositionSecret,
        tokenEndpointAuthMethod: "client_secret_post" as const,
        allowedScopes: ["openid", "profile", "offline_access"],
      },
    ],
  ]);
  let idTokenClaims: Record<string, unknown> | undefined;
  const claimFlow = {
    ...flow,
    issueIdToken: async (claims: Record<string, unknown>) => {
      idTokenClaims = claims;
      return "workspace-claims-id-token";
    },
  };
  const url = new URL(`${issuer}/oauth/authorize`);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: compositionClientId,
    redirect_uri: compositionRedirectUri,
    scope: "openid profile offline_access",
    workspace_id: workspaceId,
    code_challenge: await pkceChallenge(verifier),
    code_challenge_method: "S256",
  }).toString();

  // TASK-0118 Phase 9: an anonymous request is sent to sign-in and repeated
  // afterwards, so only the signed-in request counts as a Workspace use.
  let workspaceRequests = 0;
  const observeWorkspaceRequest = () => {
    workspaceRequests += 1;
  };
  const anonymous = await handleAuthorize({
    request: new Request(url),
    url,
    flow: claimFlow,
    clients,
    store,
    operations,
    observeWorkspaceRequest,
  });
  expect(anonymous.status).toBeGreaterThanOrEqual(300);
  expect(anonymous.status).toBeLessThan(400);
  expect(new URL(anonymous.headers.get("location")!, issuer).searchParams.get("code")).toBeNull();
  expect(workspaceRequests).toBe(0);

  const authorization = await handleAuthorize({
    request: new Request(url, {
      headers: { "x-takosumi-account-session": "sess_live_grant" },
    }),
    url,
    flow: claimFlow,
    clients,
    store,
    operations,
    observeWorkspaceRequest,
  });
  expect(authorization.status).toBe(302);
  expect(workspaceRequests).toBe(1);
  const code = new URL(authorization.headers.get("location")!).searchParams.get(
    "code",
  );
  expect(code).toBeTruthy();

  const claimLog = spyOn(console, "info").mockImplementation(() => {});
  const tokenResponse = await handleToken({
    issuer,
    request: new Request(`${issuer}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code!,
        redirect_uri: compositionRedirectUri,
        client_id: compositionClientId,
        client_secret: compositionSecret,
        code_verifier: verifier,
      }),
    }),
    store,
    flow: claimFlow,
    clients,
    operations,
  });
  expect(tokenResponse.status).toBe(200);
  const token = (await tokenResponse.json()) as {
    access_token: string;
    refresh_token: string;
  };

  expect(idTokenClaims).toMatchObject({
    takosumi: { workspace_id: workspaceId, role: "member" },
  });
  expect((idTokenClaims?.takosumi as Record<string, unknown>).capsule_id).toBe(
    undefined,
  );

  const userInfo = await handleUserInfo({
    request: new Request(`${issuer}/oauth/userinfo`, {
      headers: { authorization: `Bearer ${token.access_token}` },
    }),
    store,
    clients,
    operations,
  });
  const claimEvents = claimLog.mock.calls
    .map(([line]) => String(line))
    .filter((line) => line.includes("legacy_workspace_claim_emitted"));
  claimLog.mockRestore();
  // TASK-0118 Phase 9: each emitted Workspace claim is counted, value-free.
  expect(claimEvents.map((line) => JSON.parse(line))).toEqual([
    {
      event: "legacy_workspace_claim_emitted",
      surface: "id_token",
      clientId: compositionClientId,
      capsuleBound: false,
      appRole: false,
      memberships: false,
    },
    {
      event: "legacy_workspace_claim_emitted",
      surface: "userinfo",
      clientId: compositionClientId,
      capsuleBound: false,
      appRole: false,
      memberships: true,
    },
  ]);
  expect(claimEvents.join("\n")).not.toContain(workspaceId);
  expect(userInfo.status).toBe(200);
  const userInfoBody = (await userInfo.json()) as Record<string, unknown>;
  expect(userInfoBody).toMatchObject({
    takosumi: { workspace_id: workspaceId, role: "member" },
    workspace_memberships: [workspaceId],
  });
  expect(
    (userInfoBody.takosumi as Record<string, unknown>).capsule_id,
  ).toBeUndefined();
  expect(userInfoBody.workspace_memberships).toEqual([workspaceId]);

  state.memberStatus = "suspended";
  const staleUserInfo = await handleUserInfo({
    request: new Request(`${issuer}/oauth/userinfo`, {
      headers: { authorization: `Bearer ${token.access_token}` },
    }),
    store,
    clients,
    operations,
  });
  expect(staleUserInfo.status).toBe(401);

  const refreshed = await handleToken({
    issuer,
    request: new Request(`${issuer}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: token.refresh_token,
        client_id: compositionClientId,
        client_secret: compositionSecret,
      }),
    }),
    store,
    flow: claimFlow,
    clients,
    operations,
  });
  expect(refreshed.status).toBe(400);
  expect(await refreshed.json()).toEqual({ error: "invalid_grant" });
});

test("authorization-code denial logs only its closed diagnostic stage", async () => {
  const { store, operations } = await liveGrantFixture();
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const response = await handleToken({
      issuer,
      request: new Request(`${issuer}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: "secret-client-id-must-not-be-logged",
        }),
      }),
      store,
      flow,
      clients: new Map(),
      operations,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_grant" });
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = String(warn.mock.calls[0]?.[0]);
    expect(JSON.parse(logged)).toEqual({
      event: "oidc_token_denied",
      stage: "authorization_code_missing",
    });
    expect(logged).not.toContain("secret-client-id");
  } finally {
    warn.mockRestore();
  }
});

test("UserInfo uses current app and Workspace roles; Workspace loss does not revoke app sign-in", async () => {
  const { store, state, operations } = await liveGrantFixture();
  state.memberRoles = ["viewer"];
  store.saveAccessToken("takat_live_grant", {
    clientId,
    scope: "openid profile",
    subject: "pairwise-live-member",
    takosumiSubject: accountSubject,
    capsuleId,
    workspaceId,
    role: "member",
    expiresAt: Date.now() + 60_000,
  });
  store.saveRefreshToken("takrt_live_grant", {
    clientId,
    scope: "openid profile offline_access",
    subject: "pairwise-live-member",
    takosumiSubject: accountSubject,
    capsuleId,
    workspaceId,
    role: "member",
    expiresAt: Date.now() + 60_000,
  });

  const current = await handleUserInfo({
    request: new Request(`${issuer}/oauth/userinfo`, {
      headers: { authorization: "Bearer takat_live_grant" },
    }),
    store,
    clients: new Map(),
    operations,
  });
  expect(current.status).toBe(200);
  expect(await current.json()).toMatchObject({
    takosumi: {
      capsule_id: capsuleId,
      workspace_id: workspaceId,
      role: "viewer",
      app_role: "member",
    },
  });

  state.memberStatus = "suspended";
  const refreshed = await handleToken({
    issuer,
    request: new Request(`${issuer}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: "takrt_live_grant",
        client_id: clientId,
      }),
    }),
    store,
    flow,
    clients: new Map(),
    operations,
  });
  expect(refreshed.status).toBe(200);
  const refreshedBody = await refreshed.json() as { access_token: string };

  const staleUserInfo = await handleUserInfo({
    request: new Request(`${issuer}/oauth/userinfo`, {
      headers: { authorization: "Bearer takat_live_grant" },
    }),
    store,
    clients: new Map(),
    operations,
  });
  expect(staleUserInfo.status).toBe(200);
  const staleBody = await staleUserInfo.json() as Record<string, unknown>;
  expect(staleBody.takosumi).toEqual({ capsule_id: capsuleId, app_role: "member" });
  expect(staleBody.workspace_memberships).toBeUndefined();
  const refreshedUserInfo = await handleUserInfo({
    request: new Request(`${issuer}/oauth/userinfo`, {
      headers: { authorization: `Bearer ${refreshedBody.access_token}` },
    }),
    store,
    clients: new Map(),
    operations,
  });
  expect((await refreshedUserInfo.json() as { takosumi: unknown }).takosumi).toEqual({
    capsule_id: capsuleId, app_role: "member",
  });
  expect(store.findOidcClient(clientId)).toBeDefined();
});

test("required Interface domain unavailability permits sign-in while infrastructure failure returns 503", async () => {
  const { InterfaceServiceError } = await import("../../../../core/domains/interfaces/service.ts");
  for (const [failure, status] of [[new InterfaceServiceError("failed_precondition", "provider unavailable"), 302], [new InterfaceServiceError("not_found", "link missing"), 302], [new Error("Interface store unavailable"), 503]] as const) {
    const { store, operations, installConfig } = await liveGrantFixture();
    installConfig.requiredInterfaces = [{ key: "ai", interface: { type: "takosumi.ai.gateway", version: "1" }, permissions: ["ai.chat"], delivery: { type: "oauth2" } }];
    const currentClient = store.findOidcClient(clientId)!;
    store.saveOidcClient({ ...currentClient, activationDigest: await oidcClientActivationDigest({ scopeRef: workspaceId, capsuleId, executionAuthorityEpoch: 1, installConfig: installConfig as InstallConfig }) });
    operations.interfaces!.ensureCapsuleRequiredInterfaces = async () => { throw failure; };
    const response = await handleAuthorize({ ...authorizeRequest(), flow, clients: new Map(), store, operations });
    expect(response.status).toBe(status);
  }
});

test("v75 D1 without interface_links permits OIDC sign-in and Capsule retirement", async () => {
  const { InterfaceService, createD1InterfaceStores } = await import("../../../../core/domains/interfaces/mod.ts");
  const { ensureD1OpenTofuLedgerSchema } = await import("../../../../worker/src/d1_opentofu_store.ts");
  const { SqliteFakeD1 } = await import("../../../helpers/deploy-control/sqlite_fake_d1.ts");
  const db = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(db, { throughMigrationVersion: 75 });
  const stores = createD1InterfaceStores(db);
  const service = new InterfaceService({ stores });
  const requiredInterface = { key: "ai", interface: { type: "takosumi.ai.gateway", version: "1" }, permissions: ["ai.chat"], delivery: { type: "oauth2" } } as const;
  expect(await stores.interfaces.create({
    apiVersion: "takosumi/v1alpha1",
    kind: "Interface",
    metadata: { id: "if_v75_candidate", workspaceId, ownerRef: { kind: "Capsule", id: "provider" }, name: "provider", generation: 1, createdAt: "2026-10-28T00:00:00.000Z", updatedAt: "2026-10-28T00:00:00.000Z" },
    spec: { type: requiredInterface.interface.type, version: requiredInterface.interface.version, document: {}, access: { visibility: "workspace" } },
    status: { phase: "Resolved", observedGeneration: 1, resolvedRevision: 1 },
  })).toBe(true);
  expect(await service.listInterfaceLinkCandidates({ workspaceId, capsuleId, requirement: requiredInterface })).toEqual([]);
  await expect(service.ensureCapsuleInterfaceLinks({
    workspaceId,
    capsuleId,
    requirements: [requiredInterface],
    selections: [{ requirementKey: "ai", interfaceId: "if_unavailable", selection: "auto_single" }],
  })).rejects.toMatchObject({ code: "failed_precondition" });
  const { store, operations, installConfig } = await liveGrantFixture();
  installConfig.requiredInterfaces = [requiredInterface];
  const currentClient = store.findOidcClient(clientId)!;
  store.saveOidcClient({ ...currentClient, activationDigest: await oidcClientActivationDigest({ scopeRef: workspaceId, capsuleId, executionAuthorityEpoch: 1, installConfig: installConfig as InstallConfig }) });
  operations.interfaces!.ensureCapsuleRequiredInterfaces = service.ensureCapsuleRequiredInterfaces.bind(service);
  const response = await handleAuthorize({ ...authorizeRequest(), flow, clients: new Map(), store, operations });
  expect(response.status).toBe(302);
  expect(await db.prepare("select name from sqlite_master where name='interface_links'").first()).toBeNull();
  await expect(service.retireCapsule(workspaceId, capsuleId)).resolves.toBeUndefined();
});
