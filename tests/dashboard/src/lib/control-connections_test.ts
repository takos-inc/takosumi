import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  acceptAppOwnershipTransfer,
  cancelAppOwnershipTransfer,
  clearControlSessionProjections,
  connectionSetupCatalog,
  ControlReadTransportError,
  getCapsuleProviderBindingSet,
  listConnections,
  listConnectionsWithSignal,
  listIncomingOwnershipTransfers,
  listProviderConnections,
  listProviderConnectionsWithSignal,
  listReleaseOwnedProviderConnectionsWithSignal,
  pollTakoformV1DirectLogin,
  appOwnershipAvailable,
  resetAppOwnershipCache,
  startConnectionOAuth,
  startTakoformV1DirectLogin,
  testConnection,
} from "../../../../dashboard/src/lib/control-api.ts";

const realFetch = globalThis.fetch;

function stubFetch(): () => readonly string[] {
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = typeof input === "string" ? input : String(input);
    calls.push(path);
    return new Response(
      JSON.stringify({
        ...(path === "/api/v1/apps?projection=home" ? { projection: "home" } : {}),
        apps: [],
        connections: [],
        providerConnections: [],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  return () => calls;
}

afterEach(() => {
  resetAppOwnershipCache();
  globalThis.fetch = realFetch;
});
beforeEach(() => { resetAppOwnershipCache(); });

describe("connection verification client", () => {
  test("the POST's response must contain an actual verification status", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(`${init?.method} ${String(input)}`);
      return Response.json({ connection: { status: "verified" } });
    }) as typeof fetch;
    await expect(testConnection("conn_one")).resolves.toEqual({ status: "unconfirmed" });
    expect(calls).toEqual(["POST /api/v1/connections/conn_one/test"]);
  });

  test("retiring the verification owner before dispatch sends no POST", async () => {
    globalThis.fetch = (async () => { throw new Error("Unexpected request."); }) as typeof fetch;
    await expect(testConnection("conn_one", { isCurrent: () => false })).rejects.toHaveProperty("name", "AbortError");
  });
});

describe("connection list clients", () => {
  test("lists personal connections without a workspace", async () => {
    const calls = stubFetch();
    expect(await listConnections()).toEqual([]);
    expect(await listProviderConnections()).toEqual([]);
    expect(calls()).toEqual([
      "/api/v1/apps?projection=home", "/api/v1/connections",
      "/api/v1/connections",
    ]);
  });

  test("uses normalized workspace ids only after apps 404", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input); calls.push(url);
      return Response.json(url === "/api/v1/apps?projection=home" ? { error: { code: "route_not_found" } } : {}, { status: url === "/api/v1/apps?projection=home" ? 404 : 200 });
    }) as typeof fetch;
    expect(await listConnections(" space_1 ")).toEqual([]);
    expect(await listProviderConnections(" space_1 ")).toEqual([]);
    expect(await listReleaseOwnedProviderConnectionsWithSignal(" space_1 ")).toEqual([]);
    expect(calls).toEqual([
      "/api/v1/apps?projection=home", "/api/v1/connections?workspaceId=space_1",
      "/api/v1/provider-connections?workspaceId=space_1",
      "/api/v1/provider-connections?workspaceId=space_1&projection=release-owned",
    ]);
  });

  test("a scoped Git connection read does not wait for a shared ownership request", async () => {
    const shared = Promise.withResolvers<Response>();
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      if (calls.length === 1) return shared.promise;
      expect(init?.cache).toBe("no-store");
      return Response.json(url === "/api/v1/apps?projection=home" || url === "/api/v1/apps?projection=home&limit=1"
        ? { projection: "home", apps: [] }
        : { connections: [{ id: "conn_git" }] });
    }) as typeof fetch;
    const oldCapability = appOwnershipAvailable();
    try {
      await expect(listConnections("selected", { cache: "no-store", isCurrent: () => true }))
        .resolves.toEqual([{ id: "conn_git" }]);
      expect(calls).toEqual(["/api/v1/apps?projection=home", "/api/v1/apps?projection=home&limit=1", "/api/v1/connections"]);
    } finally {
      shared.resolve(Response.json({ apps: [] }));
      await oldCapability;
    }
  });

  test("scoped Git reads keep legacy route detection and retire before a fallback", async () => {
    const calls: string[] = [];
    let current = true;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url === "/api/v1/apps?projection=home&limit=1") {
        return Response.json({ error: { code: "route_not_found" } }, { status: 404 });
      }
      return Response.json({ connections: [{ id: "conn_legacy" }] });
    }) as typeof fetch;
    await expect(listConnections(" ws_fixture ", { isCurrent: () => current }))
      .resolves.toEqual([{ id: "conn_legacy" }]);
    expect(calls).toEqual([
      "/api/v1/apps?projection=home&limit=1",
      "/api/v1/connections?workspaceId=ws_fixture",
    ]);

    // Subsequent scoped reads reuse the resolved legacy capability with zero probes.
    await expect(listConnections(" ws_fixture ", { isCurrent: () => current }))
      .resolves.toEqual([{ id: "conn_legacy" }]);
    expect(calls).toEqual([
      "/api/v1/apps?projection=home&limit=1",
      "/api/v1/connections?workspaceId=ws_fixture",
      "/api/v1/connections?workspaceId=ws_fixture",
    ]);

    resetAppOwnershipCache();
    calls.length = 0;
    const beforeNavigation = Promise.withResolvers<Response>();
    globalThis.fetch = ((input: RequestInfo | URL) => {
      calls.push(String(input));
      return beforeNavigation.promise;
    }) as typeof fetch;
    const retired = listConnections("ws_fixture", { isCurrent: () => current });
    current = false;
    beforeNavigation.resolve(Response.json({ error: { code: "route_not_found" } }, { status: 404 }));
    await expect(retired).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toEqual(["/api/v1/apps?projection=home&limit=1"]);
  });

  test("scoped connection reads reuse resolved or in-flight ownership without aborting the shared probe", async () => {
    const shared = Promise.withResolvers<Response>();
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url === "/api/v1/apps?projection=home") return shared.promise;
      return Response.json({ connections: [{ id: "conn_1" }] });
    }) as typeof fetch;

    const shellProbe = appOwnershipAvailable();
    const abortController = new AbortController();
    let retiredCurrent = true;
    const abortedCaller = listProviderConnectionsWithSignal(undefined, abortController.signal, {
      isCurrent: () => true,
    });
    const retiredOutcome = listConnectionsWithSignal(undefined, undefined, {
      isCurrent: () => retiredCurrent,
    }).then(() => "resolved", (error: unknown) => error);
    const survivingCaller = listProviderConnectionsWithSignal(undefined, undefined, {
      isCurrent: () => true,
    });

    // Only the single shared shell probe was issued.
    expect(calls).toEqual(["/api/v1/apps?projection=home"]);

    abortController.abort();
    await expect(abortedCaller).rejects.toMatchObject({ name: "AbortError" });

    retiredCurrent = false;
    shared.resolve(Response.json({ projection: "home", apps: [] }));

    await expect(shellProbe).resolves.toBe(true);
    expect(await retiredOutcome).toMatchObject({ name: "AbortError" });
    await expect(survivingCaller).resolves.toEqual([{ id: "conn_1" }]);
    expect(calls).toEqual(["/api/v1/apps?projection=home", "/api/v1/connections"]);

    // Subsequent scoped reads reuse resolved ownership synchronously with 0 probes.
    await expect(listProviderConnectionsWithSignal(undefined, undefined, { isCurrent: () => true }))
      .resolves.toEqual([{ id: "conn_1" }]);
    await expect(listConnectionsWithSignal(undefined, undefined, { isCurrent: () => true }))
      .resolves.toEqual([{ id: "conn_1" }]);
    expect(calls).toEqual([
      "/api/v1/apps?projection=home",
      "/api/v1/connections",
      "/api/v1/connections",
      "/api/v1/connections",
    ]);
  });

  test("propagate cancellation to both connection discovery requests", async () => {
    const signals: AbortSignal[] = [];
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/v1/apps?projection=home") return Promise.resolve(Response.json({ projection: "home", apps: [] }));
      return (
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error("connection discovery omitted its AbortSignal"));
          return;
        }
        signals.push(signal);
        signal.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        );
      }));
    }) as typeof fetch;
    await appOwnershipAvailable();

    const controller = new AbortController();
    const pending = Promise.all([
      listConnectionsWithSignal("space_1", controller.signal),
      listProviderConnectionsWithSignal("space_1", controller.signal),
      listReleaseOwnedProviderConnectionsWithSignal(
        "space_1",
        controller.signal,
      ),
    ]);
    for (let round = 0; round < 20 && signals.length < 3; round += 1) await Promise.resolve();
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(signals).toEqual([
      controller.signal,
      controller.signal,
      controller.signal,
    ]);
  });
});

describe("Capsule ProviderBinding client", () => {
  test("keeps only the canonical read route", async () => {
    const calls: Array<{ readonly url: string; readonly init?: RequestInit }> =
      [];
    const providerBindingSet = {
      id: "pbs_1",
      workspaceId: "ws_1",
      capsuleId: "cap_1",
      environment: "production",
      bindings: [
        {
          provider: "registry.opentofu.org/hashicorp/aws",
          connectionId: "conn_1",
        },
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    } as const;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      calls.push({
        url: typeof input === "string" ? input : String(input),
        ...(init ? { init } : {}),
      });
      return new Response(JSON.stringify({ providerBindingSet }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    expect(await getCapsuleProviderBindingSet("cap_1")).toEqual(
      providerBindingSet,
    );

    expect(calls.map((call) => call.url)).toEqual([
      "/api/v1/capsules/cap_1/provider-bindings",
    ]);
    expect(JSON.stringify(calls)).not.toContain("providerConnectionSet");
    expect(JSON.stringify(calls)).not.toContain('"method":"PUT"');
  });
});

describe("Takoform v1 Direct Login client", () => {
  test("sends single-encoded JSON objects for login/start and login/poll", async () => {
    const requests: Array<{
      readonly url: string;
      readonly method?: string;
      readonly body?: string;
    }> = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : String(input);
      requests.push({
        url,
        method: init?.method,
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      if (url.endsWith("/login/start")) {
        return Response.json({
          state: "opaque_state",
          endpoint: "https://api.takoserver.com",
          userCode: "ABC123",
          verificationUrl: "https://api.takoserver.com/takoform/v1/login/approve?userCode=ABC123",
          expiresAt: "2026-12-09T03:00:00.000Z",
          pollIntervalSeconds: 2,
        });
      }
      return Response.json({ status: "pending" });
    }) as typeof fetch;

    await startTakoformV1DirectLogin({
      presetId: "takoserver",
      provider: "registry.opentofu.org/takos-inc/edge",
      displayName: "Takoserver",
    });
    await pollTakoformV1DirectLogin("opaque_state");

    expect(requests).toHaveLength(2);
    expect(requests[0]!.url).toBe("/api/v1/connections/takoform-v1/login/start");
    expect(requests[0]!.method).toBe("POST");
    expect(JSON.parse(requests[0]!.body!)).toEqual({
      presetId: "takoserver",
      provider: "registry.opentofu.org/takos-inc/edge",
      displayName: "Takoserver",
    });
    expect(requests[1]!.url).toBe("/api/v1/connections/takoform-v1/login/poll");
    expect(requests[1]!.method).toBe("POST");
    expect(JSON.parse(requests[1]!.body!)).toEqual({ state: "opaque_state" });
  });
});

describe("connectionSetupCatalog caching and fencing", () => {
  test("deduplicates in-flight reads, caches for 30s, never caches errors, and isolates caller aborts", async () => {
    const realNow = Date.now;
    let now = 100_000;
    Date.now = () => now;
    try {
      let calls = 0;
      const first = Promise.withResolvers<Response>();
      globalThis.fetch = (async () => {
        calls += 1;
        if (calls === 1) return first.promise;
        if (calls === 2) return Response.json({ error: "temporary" }, { status: 503 });
        return Response.json({ recipes: [{ id: `recipe_${calls}` }], oauthHelpers: [] });
      }) as typeof fetch;

      const controller = new AbortController();
      const canceled = connectionSetupCatalog({ signal: controller.signal });
      const survivor = connectionSetupCatalog();
      expect(calls).toBe(1);
      controller.abort();
      await expect(canceled).rejects.toMatchObject({ name: "AbortError" });

      first.resolve(Response.json({ recipes: [{ id: "recipe_1" }], oauthHelpers: [] }));
      expect((await survivor).recipes).toEqual([{ id: "recipe_1" }] as never);

      // Cached for 30s (including SolidJS createResource signature).
      now += 29_999;
      expect((await connectionSetupCatalog()).recipes).toEqual([{ id: "recipe_1" }] as never);
      expect((await connectionSetupCatalog(true, { value: undefined, refetching: false })).recipes)
        .toEqual([{ id: "recipe_1" }] as never);
      expect(calls).toBe(1);

      // Expires at 30s; errors are never cached.
      now += 1;
      await expect(connectionSetupCatalog()).rejects.toMatchObject({ status: 503 });
      expect((await connectionSetupCatalog()).recipes).toEqual([{ id: "recipe_3" }] as never);
      expect(calls).toBe(3);

      // Session projection reset clears the cache.
      clearControlSessionProjections();
      expect((await connectionSetupCatalog()).recipes).toEqual([{ id: "recipe_4" }] as never);
      expect(calls).toBe(4);
    } finally {
      Date.now = realNow;
    }
  });

  test("force: true bypasses in-flight cache and prevents slower pre-force reads from overwriting fresher data", async () => {
    const slow = Promise.withResolvers<Response>();
    const fast = Promise.withResolvers<Response>();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return calls === 1 ? slow.promise : fast.promise;
    }) as typeof fetch;

    const staleRead = connectionSetupCatalog();
    const forcedRead = connectionSetupCatalog({ force: true });
    expect(calls).toBe(2);

    fast.resolve(Response.json({ recipes: [{ id: "fresh" }], oauthHelpers: [] }));
    expect((await forcedRead).recipes).toEqual([{ id: "fresh" }] as never);

    slow.resolve(Response.json({ recipes: [{ id: "stale" }], oauthHelpers: [] }));
    expect((await staleRead).recipes).toEqual([{ id: "stale" }] as never);

    // Cache keeps the fresher forced result.
    expect((await connectionSetupCatalog()).recipes).toEqual([{ id: "fresh" }] as never);
    expect(calls).toBe(2);
  });
});

describe("listIncomingOwnershipTransfers caching", () => {
  test("deduplicates in-flight reads, caches for 10s, bypasses on no-store, and clears on accept/cancel", async () => {
    const realNow = Date.now;
    let now = 200_000;
    Date.now = () => now;
    try {
      let reads = 0;
      const pending = Promise.withResolvers<Response>();
      const transfer = (id: string) => ({
        transferId: id,
        capsuleId: "cap_1",
        fromAccountId: "owner_1",
        toAccountId: "member_1",
        state: "pending",
      });
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input);
        if (init?.method === "POST" || init?.method === "DELETE") {
          return new Response(null, { status: 204 });
        }
        expect(path).toBe("/api/v1/ownership-transfers?state=pending");
        reads += 1;
        if (reads === 1) return pending.promise;
        return Response.json({ ownershipTransfers: [transfer(`tr_${reads}`)] });
      }) as typeof fetch;

      const controller = new AbortController();
      const canceled = listIncomingOwnershipTransfers({ signal: controller.signal });
      const survivor = listIncomingOwnershipTransfers();
      expect(reads).toBe(1);
      controller.abort();
      await expect(canceled).rejects.toMatchObject({ name: "AbortError" });

      pending.resolve(Response.json({ ownershipTransfers: [transfer("tr_1")] }));
      expect((await survivor)?.map((item) => item.transferId)).toEqual(["tr_1"]);

      now += 9_999;
      expect((await listIncomingOwnershipTransfers())?.map((item) => item.transferId)).toEqual(["tr_1"]);
      expect(reads).toBe(1);

      // no-store bypasses the cache.
      expect((await listIncomingOwnershipTransfers({ cache: "no-store" }))?.map((item) => item.transferId))
        .toEqual(["tr_2"]);
      expect(reads).toBe(2);

      // acceptAppOwnershipTransfer clears the cache.
      await acceptAppOwnershipTransfer("tr_2");
      expect((await listIncomingOwnershipTransfers())?.map((item) => item.transferId)).toEqual(["tr_3"]);
      expect(reads).toBe(3);

      // cancelAppOwnershipTransfer clears the cache.
      await cancelAppOwnershipTransfer("tr_3");
      expect((await listIncomingOwnershipTransfers())?.map((item) => item.transferId)).toEqual(["tr_4"]);
      expect(reads).toBe(4);

      // TTL expiry refreshes after 10s.
      now += 10_000;
      expect((await listIncomingOwnershipTransfers())?.map((item) => item.transferId)).toEqual(["tr_5"]);
      expect(reads).toBe(5);
    } finally {
      Date.now = realNow;
    }
  });
});

describe("startConnectionOAuth signal forwarding and transport error name", () => {
  test("forwards AbortSignal to OAuth start and legacy workspace fallback", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return Response.json({});
    }) as typeof fetch;
    await expect(
      startConnectionOAuth({ helperId: "cloudflare", signal: preAborted.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toBe(0);

    const observedSignals: Array<{ path: string; signal: AbortSignal | null | undefined }> = [];
    const active = new AbortController();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      observedSignals.push({ path, signal: init?.signal });
      if (path === "/api/v1/apps?projection=home") {
        return Response.json({ error: { code: "route_not_found" } }, { status: 404 });
      }
      if (path.startsWith("/api/v1/workspaces")) {
        return Response.json({ workspaces: [{ id: "ws_legacy" }] });
      }
      return Response.json({ authorizationUrl: "https://provider.example.test/auth", state: "s1" });
    }) as typeof fetch;

    const started = await startConnectionOAuth({ helperId: "cloudflare", signal: active.signal });
    expect(started.legacyWorkspaceId).toBe("ws_legacy");
    expect(observedSignals.find((row) => row.path.startsWith("/api/v1/workspaces"))?.signal)
      .toBe(active.signal);
    expect(observedSignals.find((row) => row.path === "/api/v1/connections/oauth/cloudflare/start")?.signal)
      .toBe(active.signal);
  });

  test("ControlReadTransportError sets an explicit error name", () => {
    const error = new ControlReadTransportError("offline");
    expect(error.name).toBe("ControlReadTransportError");
  });
});
