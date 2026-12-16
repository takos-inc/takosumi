import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { setImmediate as realSetImmediate } from "node:timers";
import { INSTALLED_APP_PROJECTION, matchingInstalledApps } from "takosumi-contract";
import {
  listInstalledApps,
  listOpenGitInstallAttempts,
  resetAppOwnershipCache,
} from "../../../../dashboard/src/lib/control-api.ts";
import {
  clearSharedAuthSessionPreflight,
  probeInitialSharedAuthSession,
} from "../../../../dashboard/src/lib/shared-auth-session-preflight.ts";

const realFetch = globalThis.fetch;
beforeEach(async () => {
  globalThis.fetch = (async () => Response.json({ error: "not_found" }, {
    status: 404,
    headers: { "cache-control": "no-store", "x-takosumi-shared-auth-absent": "1" },
  })) as typeof fetch;
  await probeInitialSharedAuthSession();
});
afterEach(() => {
  globalThis.fetch = realFetch;
  clearSharedAuthSessionPreflight();
});

const repository = "https://github.com/example/office.git";
const projectionPath = "/api/v1/apps?projection=installed&limit=50";
const now = "2026-10-28T00:00:00.000Z";
const app = (id: string, state = "installed") => ({
  capsuleId: id, name: id, role: "owner", ownerDisplayName: "Owner",
  state, primaryAction: "open",
});
const capsule = (id: string, overrides: Record<string, unknown> = {}) => ({
  id, name: id, slug: id, installConfigId: `cfg_${id}`,
  sourceId: `src_${id}`, environment: "production", currentStateGeneration: 1,
  status: "active", createdAt: now, updatedAt: now, ...overrides,
});
const config = (id: string, overrides: Record<string, unknown> = {}) => ({
  id: `cfg_${id}`, name: id,
  sourceSelector: { url: repository, path: "./src/" },
  modulePath: "./deploy/app/", ...overrides,
});

function stub(reply: (path: string) => Response | Promise<Response>, supportsProjection = false) {
  resetAppOwnershipCache();
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input);
    calls.push(path);
    return await reply(!supportsProjection && path === projectionPath ? "/api/v1/apps" : path);
  }) as typeof fetch;
  return calls;
}

function flushContinuations(): Promise<void> {
  return new Promise((resolve) => { realSetImmediate(resolve); });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => { resolve = yes; });
  return { promise, resolve };
}

function observe<T>(promise: Promise<T>) {
  let outcome: { value: T } | { error: unknown } | undefined;
  void promise.then(
    (value) => { outcome = { value }; },
    (error) => { outcome = { error }; },
  );
  return () => outcome;
}

test("installed-app pagination shares one 30-second deadline and ignores late pages", async () => {
  jest.useFakeTimers();
  const first = deferred<Response>();
  const second = deferred<Response>();
  const calls: Array<{ path: string; signal?: AbortSignal | null }> = [];
  resetAppOwnershipCache();
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    calls.push({ path, signal: init?.signal });
    return path === projectionPath ? first.promise : second.promise;
  }) as typeof fetch;

  try {
    const outcome = observe(listInstalledApps("ws_a"));
    await flushContinuations();
    expect(calls.map(({ path }) => path)).toEqual([projectionPath]);

    jest.advanceTimersByTime(20_000);
    first.resolve(Response.json({
      projection: INSTALLED_APP_PROJECTION, complete: true, installedApps: [], nextCursor: "next",
    }));
    await flushContinuations();
    await flushContinuations();
    expect(calls.map(({ path }) => path)).toEqual([projectionPath, `${projectionPath}&cursor=next`]);
    expect(outcome()).toBeUndefined();

    jest.advanceTimersByTime(9_999);
    await flushContinuations();
    expect(outcome()).toBeUndefined();
    jest.advanceTimersByTime(1);
    await flushContinuations();
    expect(outcome()).toMatchObject({ error: { status: 0, code: "request_timeout" } });
    expect(calls[1]?.signal?.aborted).toBe(true);

    second.resolve(Response.json({
      projection: INSTALLED_APP_PROJECTION, complete: true, installedApps: [],
    }));
    await flushContinuations();
    expect(calls).toHaveLength(2);
    expect(outcome()).toMatchObject({ error: { status: 0, code: "request_timeout" } });
  } finally {
    jest.clearAllTimers();
    jest.useRealTimers();
  }
});

test("caller abort retires installed-app discovery without fallback or late continuation", async () => {
  const held = deferred<Response>();
  const calls: Array<{ path: string; signal?: AbortSignal | null }> = [];
  const controller = new AbortController();
  resetAppOwnershipCache();
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ path: String(input), signal: init?.signal });
    return held.promise;
  }) as typeof fetch;

  const outcome = observe(listInstalledApps("ws_a", { signal: controller.signal }));
  await flushContinuations();
  expect(calls.map(({ path }) => path)).toEqual([projectionPath]);
  controller.abort();
  await flushContinuations();
  expect(outcome()).toMatchObject({ error: { name: "AbortError" } });
  expect(calls[0]?.signal?.aborted).toBe(true);

  held.resolve(Response.json({ apps: [] }));
  await flushContinuations();
  expect(calls.map(({ path }) => path)).toEqual([projectionPath]);
  expect(outcome()).toMatchObject({ error: { name: "AbortError" } });
});

test("legacy detail workers stop claiming apps after the whole-read deadline", async () => {
  jest.useFakeTimers();
  const heldConfigs = new Map<string, ReturnType<typeof deferred<Response>>>();
  const calls: string[] = [];
  resetAppOwnershipCache();
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const requested = String(input);
    const path = requested === projectionPath ? "/api/v1/apps" : requested;
    calls.push(path);
    if (path === "/api/v1/apps") return Response.json({ apps: Array.from({ length: 5 }, (_, i) => app(`legacy_${i}`)) });
    if (path.startsWith("/api/v1/capsules/")) {
      const id = path.split("/").at(-1)!;
      return Response.json({ capsule: capsule(id) });
    }
    if (path.startsWith("/api/v1/capsule-configs/")) {
      const id = path.split("/capsule-configs/").at(-1)!;
      const held = deferred<Response>();
      heldConfigs.set(id, held);
      return await held.promise;
    }
    throw new Error(`unexpected ${path}`);
  }) as typeof fetch;

  try {
    const outcome = observe(listInstalledApps());
    const deadline = performance.now() + 1_000;
    while (heldConfigs.size < 4 && performance.now() < deadline) {
      await flushContinuations();
    }
    expect(heldConfigs.size).toBe(4);
    expect(calls.filter((path) => path.startsWith("/api/v1/capsules/"))).toHaveLength(4);

    jest.advanceTimersByTime(30_000);
    await flushContinuations();
    expect(outcome()).toMatchObject({ error: { status: 0, code: "request_timeout" } });
    for (const [id, held] of heldConfigs) held.resolve(Response.json({ installConfig: config(id.replace("cfg_", "")) }));
    await flushContinuations();
    await flushContinuations();
    expect(calls.filter((path) => path.startsWith("/api/v1/capsules/"))).toHaveLength(4);
    expect(calls).not.toContain("/api/v1/capsules/legacy_4");
    expect(outcome()).toMatchObject({ error: { status: 0, code: "request_timeout" } });
  } finally {
    jest.clearAllTimers();
    jest.useRealTimers();
  }
});

test("the Store uses only one canonical request per projected page", async () => {
  const projected = (id: string, path: string) => ({
    capsuleId: id, name: id, state: "installed", installedFrom: { url: repository, path },
  });
  const calls = stub((path) => {
    if (path === projectionPath) return Response.json({
      projection: INSTALLED_APP_PROJECTION,
      complete: true,
      installedApps: [{ ...projected("cap_a", "src/deploy/app"), updateAvailable: true }],
      nextCursor: "next",
    });
    if (path === `${projectionPath}&cursor=next`) return Response.json({
      projection: INSTALLED_APP_PROJECTION,
      complete: true,
      installedApps: [projected("cap_b", "src/deploy/other")],
    });
    throw new Error(`unexpected ${path}`);
  }, true);
  const result = await listInstalledApps("ws_legacy");
  expect(result.complete).toBe(true);
  expect(matchingInstalledApps(result.installedApps, { url: repository, path: "src/deploy/app" }))
    .toMatchObject([{ capsuleId: "cap_a", updateAvailable: true }]);
  expect(calls).toEqual([projectionPath, `${projectionPath}&cursor=next`]);
});

test("a failed later projection page preserves known rows without Workspace or app-detail fallback", async () => {
  const known = {
    capsuleId: "known", name: "known", state: "installed", installedFrom: { url: repository, path: "deploy/app" },
  };
  for (const later of [
    Response.json({ apps: [] }),
    Response.json({ error: "route_not_found" }, { status: 404 }),
    Response.json({ error: "unavailable" }, { status: 503 }),
  ]) {
    const calls = stub((path) => {
      if (path === projectionPath) return Response.json({
        projection: "installed", complete: true, installedApps: [known], nextCursor: "next",
      });
      if (path === `${projectionPath}&cursor=next`) return later;
      throw new Error(`unexpected ${path}`);
    }, true);
    expect(await listInstalledApps()).toEqual({ installedApps: [known], complete: false });
    expect(calls).toEqual([projectionPath, `${projectionPath}&cursor=next`]);
  }
});

test("a failed later projection page with no known rows rejects discovery", async () => {
  const calls = stub((path) => {
    if (path === projectionPath) return Response.json({
      projection: INSTALLED_APP_PROJECTION, complete: true, installedApps: [], nextCursor: "next",
    });
    if (path === `${projectionPath}&cursor=next`) {
      return Response.json({ error: { code: "feature_unavailable" } }, { status: 503 });
    }
    throw new Error(`unexpected ${path}`);
  }, true);
  await expect(listInstalledApps("ws_legacy")).rejects.toMatchObject({ status: 503, code: "feature_unavailable" });
  expect(calls).toEqual([projectionPath, `${projectionPath}&cursor=next`]);
});

test("shared installs reject a legacy or malformed first result before reading any Workspace", async () => {
  for (const legacy of [
    Response.json({ apps: [] }, { headers: { "x-takosumi-shared-auth-read": "1" } }),
    Response.json({ error: { code: "route_not_found" } }, { status: 404, headers: { "x-takosumi-shared-auth-read": "1" } }),
  ]) {
    const calls = stub((path) => {
      if (path === "/auth/oidc/session") return Response.json({ authenticated: true });
      if (path === projectionPath) return legacy;
      throw new Error(`unexpected ${path}`);
    }, true);
    await probeInitialSharedAuthSession();
    await expect(listInstalledApps("ws_legacy")).rejects.toBeDefined();
    expect(calls).toEqual(["/auth/oidc/session", projectionPath]);
    clearSharedAuthSessionPreflight();
  }
});

test("older stock OSS app lists retain the previous Store detail compatibility", async () => {
  const calls = stub((path) => {
    if (path === "/api/v1/apps") return Response.json({ apps: [app("cap_a", "update_available")] });
    if (path === "/api/v1/capsules/cap_a") return Response.json({ capsule: capsule("cap_a") });
    if (path === "/api/v1/capsule-configs/cfg_cap_a") return Response.json({
      installConfig: config("cap_a", {
        store: { name: { ja: "オフィス", en: "Office" }, iconUrl: "https://example.test/icon.png" },
      }),
    });
    throw new Error(`unexpected ${path}`);
  });
  const result = await listInstalledApps();
  expect(result).toEqual({
    installedApps: [{
      capsuleId: "cap_a", name: "cap_a", displayName: { ja: "オフィス", en: "Office" },
      iconUrl: "https://example.test/icon.png", state: "installed", updateAvailable: true,
      installedFrom: { url: repository, path: "src/deploy/app" },
    }],
    complete: true,
  });
  expect(matchingInstalledApps(result.installedApps, { url: `${repository}/`, path: "src/deploy/app" })).toHaveLength(1);
  expect(matchingInstalledApps(result.installedApps, { url: repository, path: "src/deploy/other" })).toHaveLength(0);
  expect(calls).toEqual([
    projectionPath, "/api/v1/capsules/cap_a", "/api/v1/capsule-configs/cfg_cap_a",
  ]);
});

test("partial detail failures keep proven rows and private source queries cannot match", async () => {
  const calls = stub((path) => {
    if (path === "/api/v1/apps") return Response.json({ apps: [app("good"), app("failed"), app("private")] });
    if (path.startsWith("/api/v1/capsules/")) return Response.json({ capsule: capsule(path.split("/").at(-1)!) });
    if (path === "/api/v1/capsule-configs/cfg_failed") return Response.json({}, { status: 503 });
    if (path === "/api/v1/capsule-configs/cfg_private") return Response.json({
      installConfig: config("private", { sourceSelector: { url: `${repository}?token=secret`, path: "src" } }),
    });
    if (path.startsWith("/api/v1/capsule-configs/")) return Response.json({ installConfig: config("good") });
    throw new Error(`unexpected ${path}`);
  });
  const result = await listInstalledApps();
  expect(result.complete).toBe(false);
  expect(result.installedApps.map((row) => row.capsuleId)).toEqual(["good", "private"]);
  expect(result.installedApps[1]?.installedFrom).toEqual({ url: repository, path: "src/deploy/app", matchable: false });
  expect(matchingInstalledApps(result.installedApps, { url: repository, path: "src/deploy/app" }).map((row) => row.capsuleId)).toEqual(["good"]);
  expect(JSON.stringify(result)).not.toContain("secret");
  expect(calls.some((path) => path.startsWith("/api/v1/sources/"))).toBe(false);
});

test("legacy config falls back to authorized Source rather than Store presentation", async () => {
  const calls = stub((path) => {
    if (path === "/api/v1/apps") return Response.json({ apps: [app("legacy")] });
    if (path === "/api/v1/capsules/legacy") return Response.json({ capsule: capsule("legacy", { workspaceId: "ws_a" }) });
    if (path === "/api/v1/capsule-configs/cfg_legacy") return Response.json({ installConfig: config("legacy", { sourceSelector: undefined }) });
    if (path === "/api/v1/sources/src_legacy") return Response.json({ source: {
      id: "src_legacy", workspaceId: "ws_a", name: "legacy", url: repository,
      defaultRef: "main", defaultPath: "./legacy/", status: "active", autoSync: false,
      createdAt: now, updatedAt: now,
    } });
    throw new Error(`unexpected ${path}`);
  });
  const result = await listInstalledApps();
  expect(result).toMatchObject({ installedApps: [{ installedFrom: { url: repository, path: "legacy/deploy/app" } }], complete: true });
  expect(calls).toContain("/api/v1/sources/src_legacy");
});

test("a later app-list failure retains known identities and marks discovery incomplete", async () => {
  const calls = stub((path) => {
    if (path === "/api/v1/apps") return Response.json({ apps: [app("known")], nextCursor: "next" });
    if (path === "/api/v1/apps?cursor=next") return Response.json({}, { status: 503 });
    if (path === "/api/v1/capsules/known") return Response.json({ capsule: capsule("known") });
    if (path === "/api/v1/capsule-configs/cfg_known") return Response.json({ installConfig: config("known") });
    throw new Error(`unexpected ${path}`);
  });
  expect(await listInstalledApps()).toMatchObject({ installedApps: [{ capsuleId: "known" }], complete: false });
  expect(calls).toContain("/api/v1/apps?cursor=next");

  stub((path) => {
    if (path === "/api/v1/apps") return Response.json({ apps: [app("known"), { capsuleId: "broken" }] });
    if (path === "/api/v1/capsules/known") return Response.json({ capsule: capsule("known") });
    if (path === "/api/v1/capsule-configs/cfg_known") return Response.json({ installConfig: config("known") });
    throw new Error(`unexpected ${path}`);
  });
  await expect(listInstalledApps()).rejects.toMatchObject({ status: 502, code: "invalid_installed_apps_response" });

  stub((path) => {
    if (path === "/api/v1/apps") return Response.json({ apps: [app("known")], nextCursor: "next" });
    if (path === "/api/v1/apps?cursor=next") return Response.json({ apps: [{ capsuleId: "broken" }] });
    if (path === "/api/v1/capsules/known") return Response.json({ capsule: capsule("known") });
    if (path === "/api/v1/capsule-configs/cfg_known") return Response.json({ installConfig: config("known") });
    throw new Error(`unexpected ${path}`);
  });
  expect(await listInstalledApps()).toMatchObject({ installedApps: [{ capsuleId: "known" }], complete: false });
});

test("discovery caps at 200 apps and never exceeds four concurrent detail reads", async () => {
  let active = 0;
  let peak = 0;
  const calls = stub(async (path) => {
    if (path === "/api/v1/apps") return Response.json({ apps: Array.from({ length: 201 }, (_, i) => app(`cap_${i}`)) });
    if (path.startsWith("/api/v1/capsules/")) {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      return Response.json({ capsule: capsule(path.split("/").at(-1)!) });
    }
    if (path.startsWith("/api/v1/capsule-configs/")) return Response.json({ installConfig: config(path.slice("/api/v1/capsule-configs/cfg_".length)) });
    throw new Error(`unexpected ${path}`);
  });
  const result = await listInstalledApps();
  expect(result).toMatchObject({ complete: false });
  expect(result.installedApps).toHaveLength(200);
  expect(calls.filter((path) => path.startsWith("/api/v1/capsules/"))).toHaveLength(200);
  expect(peak).toBeLessThanOrEqual(4);
  expect(peak).toBe(4);
});

test("only missing /apps falls back to an existing authorized legacy Workspace", async () => {
  const calls = stub((path) => {
    if (path === "/api/v1/apps") return Response.json({ error: { code: "route_not_found" } }, { status: 404 });
    if (path.startsWith("/api/v1/workspaces?")) return Response.json({ workspaces: [{ id: "ws_a" }], returned: 1, limit: 50, truncated: false });
    if (path === "/api/v1/workspaces/ws_a/installed-apps") return Response.json({ installedApps: [{ capsuleId: "old" }], complete: true });
    if (path === "/api/v1/workspaces/ws_a/install-plans?open=1") return Response.json({ installPlans: [
      { installPlan: { id: "gip_1", workspaceId: "ws_a" } },
      { installPlan: { id: "gip_2", workspaceId: "ws_else" } },
    ] });
    throw new Error(`unexpected ${path}`);
  });
  expect(await listInstalledApps()).toEqual({ installedApps: [{ capsuleId: "old" }], complete: true });
  expect((await listOpenGitInstallAttempts()).map((row) => row.installPlan.id)).toEqual(["gip_1"]);
  expect(calls).toContain("/api/v1/workspaces/ws_a/installed-apps");
  expect(calls).toContain("/api/v1/workspaces/ws_a/install-plans?open=1");

  const absent = stub((path) => {
    if (path === "/api/v1/apps") return Response.json({ error: { code: "route_not_found" } }, { status: 404 });
    if (path.startsWith("/api/v1/workspaces?")) return Response.json({ workspaces: [], returned: 0, limit: 50, truncated: false });
    throw new Error(`unexpected ${path}`);
  });
  expect(await listInstalledApps()).toEqual({ installedApps: [], complete: false });
  expect(await listOpenGitInstallAttempts()).toEqual([]);
  expect(absent.some((path) => path.includes("/installed-apps") || path.includes("/install-plans"))).toBe(false);
});

test("first-page failures go to Retry and never fall back", async () => {
  for (const status of [401, 403, 503]) {
    const calls = stub(() => Response.json({}, { status }));
    await expect(listInstalledApps()).rejects.toMatchObject({ status });
    expect(calls).toEqual([projectionPath]);
  }
  const calls = stub(() => Response.json({ unexpected: [] }));
  await expect(listInstalledApps()).rejects.toMatchObject({ status: 502, code: "invalid_installed_apps_response" });
  expect(calls).toEqual([projectionPath]);
});
