import { expect, test } from "bun:test";
import { isolatedWorkerRuntime } from "../../helpers/isolated_workerd.ts";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { ensureD1OpenTofuLedgerSchema, CloudflareD1OpenTofuControlStore } from "../../../worker/src/d1_opentofu_store.ts";
import type { D1Database } from "../../../worker/src/bindings.ts";

const origin = "https://hosted.staging.example.test";
const cookie = "__Host-takosumi_hosted_session=server-held-native-session";

test("native service binding and DO transport preserves RP cookies and denies forged context, revoked sessions and suspended canonical owners", async () => {
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "fixtures/shared-auth-gateway-runtime.ts")],
    target: "browser", format: "esm", external: ["cloudflare:workers"],
  });
  expect(build.success, build.logs.map(String).join("\n")).toBe(true);
  const artifact = build.outputs[0];
  if (!artifact) throw new Error("shared authentication runtime bundle missing");
  const runtime = await isolatedWorkerRuntime({ workers: [
    { name: "gateway", compatibilityDate: "2026-07-17", compatibilityFlags: ["nodejs_compat"],
      modules: [{ type: "ESModule", path: "shared-auth-gateway.mjs", contents: await artifact.text() }],
      bindings: { TAKOSUMI_SHARED_AUTH_PROFILE: "shared-account", TAKOSUMI_SHARED_AUTH_ORIGIN: origin, TAKOSUMI_ENVIRONMENT: "staging" },
      serviceBindings: { HOSTED: { name: "rp", entrypoint: "Authentication" } },
      d1Databases: { CONTROL: "shared-auth-control-native" },
    },
    { name: "rp", compatibilityDate: "2026-07-17",
      modules: [{ type: "ESModule", path: "shared-auth-rpc-runtime.mjs", contents: await readFile(resolve(import.meta.dir, "fixtures/shared-auth-rpc-runtime.mjs"), "utf8") }],
      durableObjects: { SESSIONS: "Sessions" },
    },
  ] }, "database-and-durable-object");
  try {
    const native = await runtime.getD1Database("CONTROL", "gateway");
    const db = native as unknown as D1Database;
    await ensureD1OpenTofuLedgerSchema(db);
    const store = new CloudflareD1OpenTofuControlStore(db);
    const timestamp = "2026-10-14T00:00:00.000Z";
    await store.putWorkspace({ id: "ws_native", handle: "native", displayName: "Native", type: "personal", ownerUserId: "tsub_native", createdAt: timestamp, updatedAt: timestamp });
    const member = { id: "member_native", workspaceId: "ws_native", accountId: "tsub_native", status: "active" as const, roles: ["owner" as const], createdAt: timestamp, updatedAt: timestamp };
    await store.putWorkspaceMember(member);
    // getWorker reaches the real workerd Fetcher while preserving the incoming
    // HTTPS origin; Miniflare's HTTP proxy rewrites it to its local listener.
    const gateway = await runtime.getWorker("gateway");
    const fetch = (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers ?? { cookie });
      const fixtureOrigin = headers.get("origin");
      if (fixtureOrigin !== null) {
        headers.delete("origin");
        headers.set("x-fixture-original-origin", fixtureOrigin);
      }
      return gateway.fetch(origin + path, { ...init, headers, redirect: "manual" });
    };
    const workspace = await fetch("/api/v1/workspaces/ws_native");
    expect(workspace.status).toBe(200);
    expect(await workspace.json()).toMatchObject({ workspace: { id: "ws_native", ownerUserId: "tsub_native" } });
    expect((await fetch("/api/v1/workspaces/ws_native", { headers: { cookie: "takosumi_session=sess_forged", "x-takosumi-platform-subject": "tsub_native" } })).status).toBe(401);
    const extension = await fetch("/extensions/native?workspaceId=ws_native", { headers: { cookie, "x-takosumi-platform-subject": "tsub_attacker", "x-takosumi-actor-context": "owner" } });
    expect(extension.status).toBe(200);
    expect(await extension.json()).toEqual({ context: { authKind: "session", subject: "tsub_native", accountId: "tsub_native", workspaceId: "ws_native", workspaceRole: "viewer" }, cookie: null, actor: null });
    expect((await fetch("/extensions/native?workspaceId=ws_native", { method: "POST", headers: { cookie, origin: "https://evil.example.test" } })).status).toBe(403);
    expect((await fetch("/extensions/native?workspaceId=ws_native", { method: "POST", headers: { cookie, origin } })).status).toBe(403);
    const callback = await fetch("/auth/oidc/callback?code=server-bound&state=state");
    expect(callback.status).toBe(302);
    expect(callback.headers.getSetCookie()).toEqual([
      cookie + "; Secure; HttpOnly; SameSite=Lax; Path=/",
      "__Host-takosumi_oidc_attempt=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0",
    ]);
    expect(callback.headers.get("cache-control")).toBe("no-store");
    // Use the real gateway, account routes and D1 adapter. Each request
    // constructs a fresh store, as on another device after synchronization.
    const account = "/api/v1/install-plans";
    const workspacePlans = "/api/v1/workspaces/ws_native/install-plans";
    const read = async (path: string) => {
      const response = await fetch(path + "?open=1&runnerProfiles=1");
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = await response.json() as {
        installPlans: unknown[];
        runnerProfileIds: string[];
        operatorRunnerProfileIds: string[];
        runnerPreference: { revision: number; runnerProfileId: string | null };
      };
      expect(body.installPlans).toEqual([]);
      expect(body.runnerProfileIds).toEqual(["cloud", "home"]);
      expect(body.operatorRunnerProfileIds).toEqual(["cloud"]);
      return body.runnerPreference;
    };
    const save = (path: string, expectedRevision: number, runnerProfileId: string | null) =>
      fetch(path + "/runner-preference", {
        method: "PUT", headers: { cookie, origin, "content-type": "application/json" },
        body: JSON.stringify({ runnerProfileId, expectedRevision }),
      });
    const empty = { revision: 0, runnerProfileId: null };
    expect(await read(account)).toEqual(empty);
    expect((await save(account, 0, "home")).status).toBe(200);
    expect(await read(account)).toEqual({ revision: 1, runnerProfileId: "home" });
    expect(await read(workspacePlans)).toEqual(empty);
    const concurrent = await Promise.all([save(workspacePlans, 0, "home"), save(workspacePlans, 0, "cloud")]);
    expect(concurrent.map(r => r.status).sort()).toEqual([200, 409]);
    const winner = await concurrent.find(r => r.ok)!.json() as { runnerPreference: { revision: number; runnerProfileId: string } };
    expect(winner.runnerPreference.revision).toBe(1);
    expect(await read(workspacePlans)).toEqual(winner.runnerPreference);
    expect((await save(account, 1, "withdrawn")).status).toBe(400);
    expect(await read(account)).toEqual({ revision: 1, runnerProfileId: "home" });
    const suspend = { cookie, "x-fixture-suspend-during-catalog": "1" };
    const pendingSettings = await fetch(workspacePlans + "/runner-preference", { headers: suspend });
    expect(pendingSettings.status).toBe(403);
    await store.putWorkspaceMember(member);
    const pendingRead = await fetch(workspacePlans + "?open=1&runnerProfiles=1", { headers: suspend });
    await store.putWorkspaceMember(member);
    const pendingWrite = await fetch(workspacePlans + "/runner-preference", {
      method: "PUT", headers: { ...suspend, origin, "content-type": "application/json" },
      body: JSON.stringify({ runnerProfileId: "home", expectedRevision: 1 }),
    });
    expect([pendingRead.status, pendingWrite.status]).toEqual([403, 403]);
    await store.putWorkspaceMember(member);
    expect(await read(workspacePlans)).toEqual(winner.runnerPreference);
    await store.putWorkspaceMember({ ...member, status: "suspended" });
    expect((await save(workspacePlans, 1, null)).status).toBe(403);
    expect((await fetch(workspacePlans + "?open=1&runnerProfiles=1")).status).toBe(403);
    expect((await fetch(workspacePlans + "/runner-preference")).status).toBe(403);
    expect((await fetch("/api/v1/workspaces/ws_native")).status).toBe(403);
    const sessions = await runtime.getDurableObjectNamespace("SESSIONS", "rp");
    const session = sessions.get(sessions.idFromName("current"));
    await session.change("unavailable");
    expect((await fetch("/extensions/native?workspaceId=ws_native")).status).toBe(503);
    await session.change("tsub_successor");
    expect(await read(account)).toEqual(empty);
    expect((await fetch("/api/v1/workspaces/ws_native")).status).toBe(403);
    await session.change("tsub_native");
    expect(await read(account)).toEqual({ revision: 1, runnerProfileId: "home" });
    expect((await save(account, 1, null)).status).toBe(200);
    expect(await read(account)).toEqual({ revision: 2, runnerProfileId: null });
    expect((await fetch("/api/v1/account/session/me", { method: "DELETE", headers: { cookie, origin } })).status).toBe(204);
    expect((await fetch("/api/v1/workspaces/ws_native")).status).toBe(401);
    expect((await save(account, 2, "cloud")).status).toBe(401);
  } finally {
    await runtime.dispose();
  }
}, 60_000);
