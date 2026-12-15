import { afterEach, describe, expect, test } from "bun:test";
import {
  clearWorkspaceListCache,
  listWorkspacesCached,
  primeWorkspaceListCache,
} from "../../../../dashboard/src/lib/workspace-list.ts";
import { setNotificationSubject } from "../../../../dashboard/src/lib/notifications.ts";
import {
  primeWorkspaceListCacheFromSession,
  registerNotificationSubjectConsumer,
  registerWorkspaceListPrimer,
  runControlSessionResets,
  setNotificationSubjectFromSession,
} from "../../../../dashboard/src/lib/control-session-bridge.ts";
import {
  listWorkspacePage,
  type Workspace,
} from "../../../../dashboard/src/lib/control-api.ts";

const realFetch = globalThis.fetch;

function workspace(id: string): Workspace {
  return {
    id,
    handle: id,
    displayName: id,
    type: "personal",
    ownerUserId: "user_1",
    createdAt: "2026-06-30T00:00:00.000Z",
    updatedAt: "2026-06-30T00:00:00.000Z",
  };
}

function stubWorkspaceFetch(): () => number {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response(
      JSON.stringify({
        workspaces: [
          {
            id: "space_1",
            handle: "prod",
            displayName: "Production",
            type: "personal",
            ownerUserId: "user_1",
            createdAt: "2026-06-30T00:00:00.000Z",
            updatedAt: "2026-06-30T00:00:00.000Z",
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  return () => calls;
}

afterEach(() => {
  clearWorkspaceListCache();
  globalThis.fetch = realFetch;
});

describe("listWorkspacesCached", () => {
  test("shares the initial in-flight Workspace list request", async () => {
    const calls = stubWorkspaceFetch();

    const [a, b] = await Promise.all([
      listWorkspacesCached(),
      listWorkspacesCached(),
    ]);

    expect(calls()).toBe(1);
    expect(a).toEqual(b);
    expect(a[0]?.id).toBe("space_1");
  });

  test("serves fresh cached Workspace lists until invalidated", async () => {
    const calls = stubWorkspaceFetch();

    await listWorkspacesCached();
    await listWorkspacesCached();
    expect(calls()).toBe(1);

    clearWorkspaceListCache();
    await listWorkspacesCached();
    expect(calls()).toBe(2);
  });

  test("passes selected Workspace id to the lightweight bootstrap", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = typeof input === "string" ? input : String(input);
      calls.push(path);
      return new Response(
        JSON.stringify({
          workspaces: [
            {
              id: "space_selected",
              handle: "selected",
              displayName: "Selected",
              type: "personal",
              ownerUserId: "user_1",
              createdAt: "2026-06-30T00:00:00.000Z",
              updatedAt: "2026-06-30T00:00:00.000Z",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    await listWorkspacesCached({ selectedWorkspaceId: "space_selected" });

    expect(calls).toEqual([
      "/api/v1/dashboard/bootstrap?includeWorkspaces=true&workspaceLimit=50&workspaceId=space_selected",
    ]);
  });

  test("uses the bounded page fallback and pins the selected Workspace", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = typeof input === "string" ? input : String(input);
      calls.push(path);
      return new Response(
        JSON.stringify({
          workspaces: [
            {
              id: "space_selected",
              handle: "selected",
              displayName: "Selected",
              type: "personal",
              ownerUserId: "user_1",
              createdAt: "2026-06-30T00:00:00.000Z",
              updatedAt: "2026-06-30T00:00:00.000Z",
            },
          ],
          total: 70,
          returned: 1,
          limit: 50,
          truncated: true,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    await listWorkspacesCached({
      force: true,
      selectedWorkspaceId: "space_selected",
    });

    expect(calls).toEqual([
      "/api/v1/workspaces?limit=50&order=updated_desc&selectedWorkspaceId=space_selected",
    ]);
  });

  test("refreshes a fresh page when it does not contain the selected Workspace", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = typeof input === "string" ? input : String(input);
      calls.push(path);
      const selected = new URL(path, "https://dashboard.test").searchParams.get(
        "workspaceId",
      );
      return Response.json({
        workspaces: [workspace(selected ?? "space_recent")],
      });
    }) as typeof fetch;

    expect((await listWorkspacesCached())[0]?.id).toBe("space_recent");
    expect(
      (
        await listWorkspacesCached({
          selectedWorkspaceId: "space_off_page",
        })
      )[0]?.id,
    ).toBe("space_off_page");
    expect(calls).toEqual([
      "/api/v1/dashboard/bootstrap?includeWorkspaces=true&workspaceLimit=50",
      "/api/v1/dashboard/bootstrap?includeWorkspaces=true&workspaceLimit=50&workspaceId=space_off_page",
    ]);
  });

  test("keeps concurrent selected Workspace loads scoped and caches the latest", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = typeof input === "string" ? input : String(input);
      const selected = new URL(path, "https://dashboard.test").searchParams.get(
        "workspaceId",
      );
      if (selected !== "space_a" && selected !== "space_b") {
        throw new Error(`unexpected selected Workspace: ${selected}`);
      }
      calls.push(selected);
      await new Promise((resolve) =>
        setTimeout(resolve, selected === "space_a" ? 10 : 1),
      );
      return Response.json({ workspaces: [workspace(selected)] });
    }) as typeof fetch;

    const loadingA = listWorkspacesCached({ selectedWorkspaceId: "space_a" });
    await Promise.resolve();
    const loadingB = listWorkspacesCached({ selectedWorkspaceId: "space_b" });
    const [a, b] = await Promise.all([loadingA, loadingB]);

    expect(a[0]?.id).toBe("space_a");
    expect(b[0]?.id).toBe("space_b");
    expect(calls).toEqual(["space_a", "space_b"]);
    expect(
      (await listWorkspacesCached({ selectedWorkspaceId: "space_b" }))[0]?.id,
    ).toBe("space_b");
    expect(calls).toHaveLength(2);
  });

  test("follows a bounded cursor so the 51st switcher target remains reachable", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = typeof input === "string" ? input : String(input);
      calls.push(path);
      if (path.includes("cursor=cursor_next")) {
        return Response.json({
          workspaces: [workspace("space_51")],
          returned: 1,
          limit: 50,
          truncated: false,
        });
      }
      return Response.json({
        workspaces: [
          workspace("space_current"),
          ...Array.from({ length: 50 }, (_, index) =>
            workspace(`space_${index + 1}`),
          ),
        ],
        returned: 51,
        limit: 50,
        truncated: true,
        nextCursor: "cursor_next",
        pinnedWorkspaceId: "space_current",
      });
    }) as typeof fetch;

    const first = await listWorkspacePage({
      limit: 50,
      order: "updated_desc",
      selectedWorkspaceId: "space_current",
    });
    const second = await listWorkspacePage({
      limit: 50,
      order: "updated_desc",
      cursor: first.nextCursor,
    });
    expect(second.workspaces.map((item) => item.id)).toEqual(["space_51"]);
    expect(first.workspaces.filter((item) => item.id === "space_current")).toHaveLength(
      1,
    );
    expect(calls).toEqual([
      "/api/v1/workspaces?limit=50&order=updated_desc&selectedWorkspaceId=space_current",
      "/api/v1/workspaces?limit=50&cursor=cursor_next&order=updated_desc",
    ]);
  });

  test("force: true bypasses in-flight dedup and prevents slower non-forced read from overwriting fresher cache", async () => {
    const slow = Promise.withResolvers<Response>();
    const fast = Promise.withResolvers<Response>();
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = String(input);
      calls.push(path);
      return calls.length === 1 ? slow.promise : fast.promise;
    }) as typeof fetch;

    const slowReq = listWorkspacesCached({ selectedWorkspaceId: "space_a" });
    const forcedReq = listWorkspacesCached({
      selectedWorkspaceId: "space_a",
      force: true,
    });
    expect(calls).toEqual([
      "/api/v1/dashboard/bootstrap?includeWorkspaces=true&workspaceLimit=50&workspaceId=space_a",
      "/api/v1/workspaces?limit=50&order=updated_desc&selectedWorkspaceId=space_a",
    ]);

    fast.resolve(
      Response.json({
        workspaces: [{ ...workspace("space_a"), displayName: "Fresh" }],
      }),
    );
    expect((await forcedReq)[0]?.displayName).toBe("Fresh");

    slow.resolve(
      Response.json({
        workspaces: [{ ...workspace("space_a"), displayName: "Stale" }],
      }),
    );
    expect((await slowReq)[0]?.displayName).toBe("Stale");

    // Cache retains the fresher forced list.
    expect((await listWorkspacesCached({ selectedWorkspaceId: "space_a" }))[0]?.displayName)
      .toBe("Fresh");
    expect(calls).toHaveLength(2);
  });

  test("non-forced A to B to A reuses in-flight A and still caches A", async () => {
    const wsA = Promise.withResolvers<Response>();
    const wsB = Promise.withResolvers<Response>();
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const id =
        new URL(String(input), "https://dashboard.test").searchParams.get(
          "workspaceId",
        ) ?? "";
      calls.push(id);
      return id === "space_a" ? wsA.promise : wsB.promise;
    }) as typeof fetch;

    const firstA = listWorkspacesCached({ selectedWorkspaceId: "space_a" });
    const middleB = listWorkspacesCached({ selectedWorkspaceId: "space_b" });
    const reusedA = listWorkspacesCached({ selectedWorkspaceId: "space_a" });
    expect(calls).toEqual(["space_a", "space_b"]);

    wsB.resolve(Response.json({ workspaces: [workspace("space_b")] }));
    expect((await middleB)[0]?.id).toBe("space_b");

    wsA.resolve(Response.json({ workspaces: [workspace("space_a")] }));
    const [firstAResult, reusedAResult] = await Promise.all([firstA, reusedA]);
    expect(firstAResult[0]?.id).toBe("space_a");
    expect(reusedAResult[0]?.id).toBe("space_a");

    // Reused A must have primed the cache, so a subsequent read hits cache without fetching.
    expect(
      (await listWorkspacesCached({ selectedWorkspaceId: "space_a" }))[0]?.id,
    ).toBe("space_a");
    expect(calls).toEqual(["space_a", "space_b"]);
  });

  test("slow earlier scope read does not clobber fresher cross-scope cache after cache hit", async () => {
    const wsA = Promise.withResolvers<Response>();
    const wsB = Promise.withResolvers<Response>();
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const id =
        new URL(String(input), "https://dashboard.test").searchParams.get(
          "workspaceId",
        ) ?? "";
      calls.push(id);
      return id === "space_a" ? wsA.promise : wsB.promise;
    }) as typeof fetch;

    const slowA = listWorkspacesCached({ selectedWorkspaceId: "space_a" });
    const fastB = listWorkspacesCached({ selectedWorkspaceId: "space_b" });
    expect(calls).toEqual(["space_a", "space_b"]);

    const freshA = { ...workspace("space_a"), displayName: "Fresh A" };
    wsB.resolve(Response.json({ workspaces: [workspace("space_b"), freshA] }));
    expect((await fastB).map((item) => item.id)).toEqual([
      "space_b",
      "space_a",
    ]);

    // Caller reads space_a and gets a cache hit from fastB's fresher page.
    const hitA = await listWorkspacesCached({ selectedWorkspaceId: "space_a" });
    expect(hitA.find((item) => item.id === "space_a")?.displayName).toBe(
      "Fresh A",
    );
    expect(calls).toEqual(["space_a", "space_b"]);

    // Slow earlier space_a resolves with stale data and must not clobber the cache.
    const staleA = { ...workspace("space_a"), displayName: "Stale A" };
    wsA.resolve(Response.json({ workspaces: [staleA] }));
    expect((await slowA)[0]?.displayName).toBe("Stale A");

    const afterSlow = await listWorkspacesCached({
      selectedWorkspaceId: "space_a",
    });
    expect(afterSlow.map((item) => item.id)).toEqual(["space_b", "space_a"]);
    expect(afterSlow.find((item) => item.id === "space_a")?.displayName).toBe(
      "Fresh A",
    );
    expect(calls).toEqual(["space_a", "space_b"]);
  });

  test("direct primeWorkspaceListCache blocks earlier in-flight read from overwriting cache", async () => {
    const slowA = Promise.withResolvers<Response>();
    globalThis.fetch = (async () => slowA.promise) as typeof fetch;

    const pending = listWorkspacesCached({ selectedWorkspaceId: "space_a" });
    const primed = { ...workspace("space_a"), displayName: "Primed Fresh" };
    primeWorkspaceListCache([primed]);

    slowA.resolve(
      Response.json({
        workspaces: [{ ...workspace("space_a"), displayName: "Stale Slow" }],
      }),
    );
    expect((await pending)[0]?.displayName).toBe("Stale Slow");
    expect(
      (await listWorkspacesCached({ selectedWorkspaceId: "space_a" }))[0]
        ?.displayName,
    ).toBe("Primed Fresh");
  });

  test("control-session-bridge buffers early workspace priming and notification subjects until lazy registration and clears on reset", () => {
    // Temporarily detach real workspace primer to simulate lazy module load.
    const detachReal = registerWorkspaceListPrimer(() => undefined);
    detachReal();
    const detachSubject = registerNotificationSubjectConsumer(() => undefined);
    detachSubject();

    try {
      const earlyWorkspaces = [workspace("space_early")];
      primeWorkspaceListCacheFromSession(earlyWorkspaces);
      setNotificationSubjectFromSession("tsub_early");

      // Registering in the same epoch replays buffered values immediately.
      let receivedWorkspaces: readonly Workspace[] | undefined;
      let receivedSubject: string | undefined;
      const offWs = registerWorkspaceListPrimer((rows) => {
        receivedWorkspaces = rows;
      });
      const offSub = registerNotificationSubjectConsumer((sub) => {
        receivedSubject = sub;
      });
      expect(receivedWorkspaces).toEqual(earlyWorkspaces);
      expect(receivedSubject).toBe("tsub_early");
      offWs();
      offSub();

      // A session reset discards buffered handoffs before lazy consumers load.
      primeWorkspaceListCacheFromSession([workspace("space_stale")]);
      setNotificationSubjectFromSession("tsub_stale");
      runControlSessionResets();

      let leakedWorkspaces: readonly Workspace[] | undefined;
      let leakedSubject: string | undefined;
      const offWs2 = registerWorkspaceListPrimer((rows) => {
        leakedWorkspaces = rows;
      });
      const offSub2 = registerNotificationSubjectConsumer((sub) => {
        leakedSubject = sub;
      });
      expect(leakedWorkspaces).toBeUndefined();
      expect(leakedSubject).toBeUndefined();
      offWs2();
      offSub2();
    } finally {
      registerWorkspaceListPrimer(primeWorkspaceListCache);
      registerNotificationSubjectConsumer(setNotificationSubject);
    }
  });
});
