/**
 * Who may call the Interface API with a Bearer on the shared sign-in profile:
 * an API key for the app that the request names, and the access token that an
 * installed app got at sign-in. Nothing else, and no other route.
 */
import { beforeAll, expect, test } from "bun:test";
import { sharedInterfaceCaller } from "../../../deploy/platform/shared-interface-callers.ts";
import platform, { type CloudflareWorkerEnv } from "../../../deploy/platform/worker.ts";
import { SqliteFakeD1 } from "../../helpers/deploy-control/sqlite_fake_d1.ts";
import {
  address,
  CLIENT,
  declareInterfaces,
  EXTRA,
  FOREIGN,
  OWNER,
  operatorToken,
  origin,
  PERMISSION,
  seedInterfaceHost,
  settings,
  STRANGER,
  TOOL,
} from "./fixtures/shared-interface-callers.ts";

async function host() {
  const databases = { accounts: new SqliteFakeD1(), control: new SqliteFakeD1() };
  const seeded = await seedInterfaceHost(databases);
  const env = {
    ...settings,
    TAKOSUMI_ACCOUNTS_DB: databases.accounts,
    TAKOSUMI_CONTROL_DB: databases.control,
    TAKOSUMI_CAPSULE_OWNER_SUBJECT: { ownerSubject: async () => OWNER },
    TAKOSUMI_WEB_BILLING: { holdsAppAddress: async () => true },
    TAKOSUMI_PLATFORM_EXTENSIONS: JSON.stringify([
      { id: "probe", basePath: "/extensions/probe", handlerKey: "PROBE", authDelivery: "context" },
    ]),
    PROBE: { fetchAuthenticated: async () => new Response("reached") },
  } as unknown as CloudflareWorkerEnv;
  const fetch = (path: string, init?: RequestInit, selected = env) =>
    platform.fetch(new Request(path.startsWith("https:") ? path : origin + path, init), selected);
  const ids = await declareInterfaces(fetch, [OWNER, STRANGER, seeded.appSubject]);
  return { ...seeded, env, fetch, ids };
}
type Host = Awaited<ReturnType<typeof host>>;

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const read = (h: Host, token: string, path: string, headers = {}) =>
  h.fetch(path, { headers: { ...bearer(token), ...headers } });
const write = (h: Host, token: string, path: string, body: unknown = {}, method = "POST", headers = {}) =>
  h.fetch(path, {
    method, headers: { ...bearer(token), "content-type": "application/json", ...headers },
    ...(method === "DELETE" ? {} : { body: JSON.stringify(body) }),
  });
/** The three reads and the token route of one app's Interface, as a key names them. */
const keyPaths = (h: Host, app: typeof TOOL | typeof EXTRA | typeof FOREIGN, named: string = app) => ({
  list: `/api/v1/interfaces?capsuleId=${named}`,
  one: `/api/v1/interfaces/${h.ids[app]}?capsuleId=${named}`,
  bindings: `/api/v1/interfaces/${h.ids[app]}/bindings?capsuleId=${named}`,
  token: `/api/v1/interfaces/${h.ids[app]}/token?capsuleId=${named}`,
});
/** The same four for an app's own token, which names no app and no Workspace. */
const appPaths = (h: Host, app: typeof TOOL | typeof EXTRA | typeof FOREIGN = TOOL) => ({
  list: `/api/v1/interfaces?type=mcp.server&phase=Resolved&permission=${PERMISSION}`,
  one: `/api/v1/interfaces/${h.ids[app]}?permission=${PERMISSION}`,
  bindings: `/api/v1/interfaces/${h.ids[app]}/bindings?permission=${PERMISSION}`,
  token: `/api/v1/interfaces/${h.ids[app]}/token`,
});
const invoke = { permission: PERMISSION };
const ids = async (response: Response) =>
  ((await response.json()) as { interfaces: { metadata: { id: string } }[] }).interfaces.map((item) => item.metadata.id);

async function expectInterfaceToken(h: Host, response: Response, subject: string) {
  const body = await response.clone().json() as Record<string, unknown>;
  expect([response.status, body]).toEqual([200, expect.objectContaining({
    token_type: "Bearer", scope: PERMISSION, resource: address(TOOL), access_token: expect.stringMatching(/^taksrv_/u),
  })]);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await h.store.findAccessToken(body.access_token as string)).toMatchObject({
    subject, role: "interface-runtime", capsuleId: TOOL, audience: address(TOOL), interfaceId: h.ids[TOOL],
  });
  return body.access_token as string;
}

let h: Host;
beforeAll(async () => { h = await host(); });

test("an API key reads the Interfaces of the app it names and gets a token for them", async () => {
  const reader = await h.key({ scopes: ["read"], appIds: [TOOL] });
  const tool = keyPaths(h, TOOL);
  const listed = await read(h, reader.token, tool.list);
  expect(listed.status).toBe(200);
  // No Workspace was named, so the answer carries no Workspace deprecation.
  expect(listed.headers.get("deprecation")).toBeNull();
  expect(await ids(listed)).toEqual([h.ids[TOOL]]);
  expect(await (await read(h, reader.token, tool.one)).json()).toMatchObject({ metadata: { id: h.ids[TOOL] } });
  expect(await (await read(h, reader.token, tool.bindings)).json()).toMatchObject({
    bindings: expect.arrayContaining([expect.objectContaining({
      spec: expect.objectContaining({ subjectRef: { kind: "Principal", id: OWNER } }),
      status: expect.objectContaining({ phase: "Ready" }),
    })]),
  });
  expect((await h.store.findPersonalAccessTokenById(OWNER, reader.id))?.lastUsedAt).toBeNumber();

  for (const appIds of [[TOOL], [TOOL, EXTRA], undefined]) {
    const caller = await h.key({ ...(appIds ? { appIds } : {}) });
    await expectInterfaceToken(h, await write(h, caller.token, tool.token, invoke), OWNER);
  }
});

test("an API key stays within the app it names, its limits and its scope", async () => {
  const limited = (await h.key({ appIds: [TOOL] })).token;
  const open = (await h.key()).token;
  const bound = (await h.key({ workspaceId: "ws_owner" })).token;
  const readOnly = (await h.key({ scopes: ["read"] })).token;
  const writeOnly = (await h.key({ scopes: ["write"] })).token;
  const tool = keyPaths(h, TOOL);
  const extra = keyPaths(h, EXTRA);
  // An app outside its limit, and somebody else's app even though it was granted to this account.
  for (const [token, paths] of [[limited, extra], [limited, keyPaths(h, FOREIGN)], [open, keyPaths(h, FOREIGN)]] as const) {
    for (const path of [paths.list, paths.one, paths.bindings]) expect((await read(h, token, path)).status).toBe(403);
    expect((await write(h, token, paths.token, invoke)).status).toBe(403);
  }
  // The named app must own the Interface, also for a key that may use both apps.
  const mixed = keyPaths(h, EXTRA, TOOL);
  for (const token of [limited, open, bound]) {
    for (const path of [mixed.one, mixed.bindings]) expect((await read(h, token, path)).status).toBe(403);
    expect((await write(h, token, mixed.token, invoke)).status).toBe(403);
  }
  // A Workspace is no substitute for the app, in any of its three places.
  for (const token of [limited, open, bound]) {
    const named = `/api/v1/interfaces/${h.ids[TOOL]}`;
    expect((await read(h, token, named)).status).toBe(400);
    expect((await write(h, token, `${named}/token`, invoke)).status).toBe(400);
    expect((await read(h, token, "/api/v1/interfaces?workspaceId=ws_owner")).status).toBe(403);
    expect((await read(h, token, `${named}?workspaceId=ws_owner`)).status).toBe(403);
    expect((await read(h, token, tool.one, { "x-takosumi-platform-workspace-id": "ws_owner" })).status).toBe(403);
    expect((await write(h, token, tool.token, { ...invoke, workspaceId: "ws_owner" })).status).toBe(403);
  }
  // Asking for a token is a use of the app, not a read. It needs both scopes.
  for (const token of [readOnly, writeOnly]) {
    expect((await write(h, token, tool.token, invoke)).status).toBe(403);
  }
  expect((await read(h, readOnly, tool.one)).status).toBe(200);
  expect((await read(h, writeOnly, tool.one)).status).toBe(403);
  // A grant is still needed: the key cannot ask for what nobody granted.
  expect((await write(h, open, tool.token, { permission: "mcp.admin" })).status).toBe(404);
});

test("an API key is refused wherever the Control routes refuse it", async () => {
  const mine = await host();
  const tool = keyPaths(mine, TOOL);
  const control = `/api/v1/capsules/${TOOL}`;
  const live = await mine.key({ appIds: [TOOL] });
  const probes = (token: string, headers = {}, base = "", selected = mine.env) => [
    mine.fetch(base + control, { headers: { ...bearer(token), ...headers } }, selected),
    mine.fetch(base + tool.list, { headers: { ...bearer(token), ...headers } }, selected),
    mine.fetch(base + tool.one, { headers: { ...bearer(token), ...headers } }, selected),
    mine.fetch(base + tool.token, {
      method: "POST", headers: { ...bearer(token), "content-type": "application/json", ...headers }, body: JSON.stringify(invoke),
    }, selected),
  ];
  const statuses = async (...input: Parameters<typeof probes>) =>
    (await Promise.all(probes(...input))).map((response) => response.status);
  expect(await statuses(live.token)).toEqual([200, 200, 200, 200]);

  const off = { ...mine.env, TAKOSUMI_SHARED_AUTH_API_KEYS: undefined } as unknown as CloudflareWorkerEnv;
  expect(await statuses(live.token, {}, "", off)).toEqual([401, 401, 401, 401]);
  expect(await statuses(live.token, {}, "https://alias.example.test")).toEqual([401, 401, 401, 401]);
  expect(await statuses(live.token, { cookie: "takosumi_session=synthetic" })).toEqual([401, 401, 401, 401]);
  expect(await statuses(live.token, { "x-takosumi-account-session": "synthetic" })).toEqual([401, 401, 401, 401]);

  const expired = await mine.key({ expiresAt: mine.now - 1 });
  expect(await statuses(expired.token)).toEqual([401, 401, 401, 401]);
  const revoked = await mine.key();
  await mine.store.revokePersonalAccessToken({ subject: OWNER, tokenId: revoked.id, revokedAt: Date.now() });
  expect(await statuses(revoked.token)).toEqual([401, 401, 401, 401]);
  expect(await statuses("synthetic-unknown-key")).toEqual([401, 401, 401, 401]);

  // A suspended membership, then a suspended account, then no account at all.
  const member = {
    id: "member_ws_owner", workspaceId: "ws_owner", accountId: OWNER, roles: ["owner" as const],
    createdAt: "2026-06-06T00:00:00.000Z", updatedAt: "2026-06-06T00:00:00.000Z",
  };
  await mine.ledger.putWorkspaceMember({ ...member, status: "suspended" });
  expect(await statuses(live.token)).toEqual([403, 403, 403, 403]);
  await mine.ledger.putWorkspaceMember({ ...member, status: "active" });
  expect(await statuses(live.token)).toEqual([200, 200, 200, 200]);
  const account = (await mine.store.findAccount(OWNER))!;
  await mine.store.saveAccount({ ...account, disabledAt: Date.now() });
  expect(await statuses(live.token)).toEqual([401, 401, 401, 401]);
});

test("an installed app finds the Interfaces granted to it and gets a token, without a Workspace", async () => {
  const token = await h.appToken();
  const own = appPaths(h);
  const listed = await read(h, token, own.list);
  expect(listed.status).toBe(200);
  expect(listed.headers.get("deprecation")).toBeNull();
  // The same subject was also bound to two Interfaces that this app does not own.
  expect(await ids(listed)).toEqual([h.ids[TOOL]]);
  expect(await (await read(h, token, own.one)).json()).toMatchObject({ metadata: { id: h.ids[TOOL] } });
  const bindings = await (await read(h, token, own.bindings)).json() as { bindings: { spec: { subjectRef: { id: string } } }[] };
  expect(bindings.bindings.map((binding) => binding.spec.subjectRef.id)).toEqual([h.appSubject]);
  await expectInterfaceToken(h, await write(h, token, own.token, invoke), h.appSubject);
  // A Workspace recorded at sign-in does not widen what the app reaches.
  const older = await h.appToken({ workspaceId: "ws_owner" });
  expect(await ids(await read(h, older, own.list))).toEqual([h.ids[TOOL]]);
  expect((await read(h, older, appPaths(h, EXTRA).one)).status).toBe(404);
});

test("an app's own token gives nothing beyond its own grants", async () => {
  const token = await h.appToken();
  const own = appPaths(h);
  for (const app of [EXTRA, FOREIGN] as const) {
    const other = appPaths(h, app);
    expect((await read(h, token, other.one)).status).toBe(404);
    expect((await read(h, token, other.bindings)).status).toBe(404);
    expect((await write(h, token, other.token, invoke)).status).toBe(404);
  }
  expect((await read(h, token, `${own.list}&workspaceId=ws_owner`)).status).toBe(403);
  expect((await write(h, token, own.token, { ...invoke, workspaceId: "ws_owner" })).status).toBe(403);
  const signInOnly = await h.appToken({ scope: "openid profile" });
  expect((await read(h, signInOnly, own.list)).status).toBe(403);
  expect((await write(h, signInOnly, own.token, invoke)).status).toBe(403);
});

test("a token that is not this app's current sign-in is refused", async () => {
  const mine = await host();
  const own = appPaths(mine);
  const statuses = async (token: string, headers = {}, base = "", selected = mine.env) => [
    (await mine.fetch(base + own.list, { headers: { ...bearer(token), ...headers } }, selected)).status,
    (await mine.fetch(base + own.one, { headers: { ...bearer(token), ...headers } }, selected)).status,
    (await mine.fetch(base + own.token, {
      method: "POST", headers: { ...bearer(token), "content-type": "application/json", ...headers }, body: JSON.stringify(invoke),
    }, selected)).status,
  ];
  const accepted = [200, 200, 200];
  const refused = [401, 401, 401];
  const live = await mine.appToken();
  expect(await statuses(live)).toEqual(accepted);

  expect(await statuses(live, { cookie: "takosumi_session=synthetic" })).toEqual(refused);
  expect(await statuses(live, { "x-takosumi-account-session": "synthetic" })).toEqual(refused);
  expect(await statuses(live, {}, "https://alias.example.test")).toEqual(refused);
  expect(await statuses(await mine.appToken({ issuer: origin }))).toEqual(refused);
  expect(await statuses(await mine.appToken({ issuer: undefined }))).toEqual(refused);
  expect(await statuses(await mine.appToken({ expiresAt: mine.now - 1 }))).toEqual(refused);
  // A shared sign-in token of the product itself, a token of no app, and a token that changed app.
  expect(await statuses(await mine.appToken({ oidcProfile: "shared-account", sid: "sid_fixture" }))).toEqual(refused);
  expect(await statuses(await mine.appToken({ capsuleId: undefined }))).toEqual(refused);
  expect(await statuses(await mine.appToken({ capsuleId: EXTRA }))).toEqual(refused);

  // The Interface token is for the app it names. It stays valid there after it was refused here.
  const interfaceToken = await expectInterfaceToken(mine, await write(mine, live, own.token, invoke), mine.appSubject);
  expect(await statuses(interfaceToken)).toEqual(refused);
  expect(await mine.store.findAccessToken(interfaceToken)).toBeDefined();
  const sharedData = await mine.appToken({ role: "interface-runtime", audience: address(TOOL) });
  expect(await statuses(sharedData)).toEqual(refused);
  expect(await mine.store.findAccessToken(sharedData)).toBeDefined();

  const session = "synthetic-issuer-session";
  await mine.store.saveAccountSession({ sessionId: session, subject: OWNER, createdAt: mine.now, expiresAt: mine.now + 60_000 });
  expect(await statuses(session)).toEqual(refused);
  expect(await mine.store.findAccountSession(session)).toBeDefined();
  // One value that names two credentials names nobody.
  const twice = await mine.appToken();
  await mine.store.saveAccountSession({ sessionId: twice, subject: OWNER, createdAt: mine.now, expiresAt: mine.now + 60_000 });
  expect(await statuses(twice)).toEqual(refused);
  const alsoKey = await mine.appToken();
  await mine.store.savePersonalAccessToken(alsoKey, {
    tokenId: "pat_collision", tokenPrefix: "fixture", subject: OWNER, name: "Collision", scopes: ["read", "write"], createdAt: mine.now,
  });
  expect(await statuses(alsoKey)).toEqual(refused);

  const revoked = await mine.appToken();
  await mine.store.deleteToken(revoked);
  expect(await statuses(revoked)).toEqual(refused);
  // A sign-out ends the apps that were opened from that sign-in.
  const anchor = `sha256:${"e".repeat(43)}`;
  const signedOut = await mine.appToken({ issuerSessionId: anchor });
  expect(await statuses(signedOut)).toEqual(accepted);
  await mine.store.revokeHostedOidcSessionGrants(anchor, Date.now());
  expect(await statuses(signedOut)).toEqual(refused);
});

test("the caller check itself refuses a Bearer next to a browser credential", async () => {
  const unused = async () => { throw new Error("a refused caller needs no Control state"); };
  for (const [token, path] of [
    [(await h.key()).token, keyPaths(h, TOOL).list], [await h.appToken(), appPaths(h).list],
  ] as const) {
    for (const extra of [{ cookie: "takosumi_session=synthetic" }, { "x-takosumi-account-session": "synthetic" }]) {
      const request = new Request(origin + path, { headers: { ...bearer(token), ...extra } });
      expect(await sharedInterfaceCaller(request, h.env, unused)).toBeUndefined();
    }
  }
});

test("an app token ends with the account and with the installed app", async () => {
  for (const end of [
    async (mine: Host) => mine.store.saveAccount({ ...(await mine.store.findAccount(OWNER))!, disabledAt: Date.now() }),
    async (mine: Host) => mine.accounts
      .prepare("delete from takosumi_accounts_documents where bucket = 'accounts' and key = ?").bind(OWNER).run(),
    // Held by an account merge that has not finished.
    async (mine: Host) => mine.accounts
      .prepare("insert into takosumi_accounts_documents (bucket, key, document, updated_at) values ('identity_merge_locks', ?, ?, 1)")
      .bind(OWNER, JSON.stringify({ operationId: "merge_fixture" })).run(),
    async (mine: Host) => mine.store.revokeOidcClient(CLIENT),
    async (mine: Host) => mine.ledger.putCapsule({ ...(await mine.ledger.getCapsule(TOOL))!, status: "disabled" }),
  ]) {
    // Also for a token from before sign-ins were recorded on it.
    for (const record of [{}, { issuerSessionId: undefined }]) {
      const mine = await host();
      const token = await mine.appToken(record);
      const own = appPaths(mine);
      expect((await read(mine, token, own.list)).status).toBe(200);
      await end(mine);
      expect((await read(mine, token, own.list)).status).toBe(401);
      expect((await write(mine, token, own.token, invoke)).status).toBe(401);
    }
  }
}, 180_000);

test("a database that does not answer is no refusal and no acceptance", async () => {
  const silent = { prepare: () => { throw new Error("no answer"); }, batch: async () => { throw new Error("no answer"); } };
  const env = { ...h.env, TAKOSUMI_ACCOUNTS_DB: silent } as unknown as CloudflareWorkerEnv;
  const noKeys = { ...env, TAKOSUMI_SHARED_AUTH_API_KEYS: undefined } as unknown as CloudflareWorkerEnv;
  const unset = { ...h.env, TAKOSUMI_ACCOUNT_SESSION_HASH_SALT: undefined } as unknown as CloudflareWorkerEnv;
  for (const [token, path] of [
    [(await h.key()).token, keyPaths(h, TOOL).list], [await h.appToken(), appPaths(h).list],
  ] as const) {
    for (const selected of [env, noKeys, unset]) {
      expect((await h.fetch(path, { headers: bearer(token) }, selected)).status).toBe(503);
    }
  }
});

test("neither caller changes an Interface or reaches another route", async () => {
  const key = (await h.key({ scopes: ["read", "write", "admin"] })).token;
  const app = await h.appToken({ scope: "openid profile capsules:read" });
  const one = `/api/v1/interfaces/${h.ids[TOOL]}`;
  for (const token of [key, app]) {
    for (const [method, path] of [
      ["POST", "/api/v1/interfaces"], ["PATCH", one], ["PUT", one], ["DELETE", one], ["POST", `${one}/status`],
      ["POST", `${one}/bindings`], ["DELETE", `${one}/bindings/ifb_any`], ["DELETE", `${one}/token`],
      ["POST", `${one}/token/extra`],
    ] as const) {
      const response = await write(h, token, `${path}?capsuleId=${TOOL}`, {
        name: "changed", ownerRef: { kind: "Capsule", id: TOOL }, permission: PERMISSION,
      }, method);
      expect([method, path, response.status]).toEqual([method, path, 401]);
    }
    for (const path of [`${one}/bindings/ifb_any?capsuleId=${TOOL}`, `${one}/unknown?capsuleId=${TOOL}`]) {
      expect([path, (await read(h, token, path)).status]).toEqual([path, 401]);
    }
  }
  // Every other route answers as it answers a Bearer that nobody issued.
  expect(await (await read(h, operatorToken, "/extensions/probe")).text()).toBe("reached");
  const elsewhere = ["/extensions/probe", "/api/v1/billing", "/api/v1/billing/top-up", "/__takosumi/platform/web-billing"];
  for (const [token, paths] of [
    [key, elsewhere],
    [app, [...elsewhere, `/api/v1/capsules/${TOOL}`, "/api/v1/apps", "/api/v1/ui-surfaces", "/api/v1/runs/run_any/events"]],
  ] as const) {
    for (const path of paths) {
      const [got, unknown] = [await read(h, token, path), await read(h, "synthetic-unknown", path)];
      expect([path, got.ok, got.status]).toEqual([path, false, unknown.status]);
    }
  }
  expect(await (await read(h, key, keyPaths(h, TOOL).one)).json()).toMatchObject({ metadata: { name: "mcp", generation: 1 } });
});
