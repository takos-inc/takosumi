import { afterEach, describe, expect, test } from "bun:test";
import { clearControlSessionProjections } from "../../../../dashboard/src/lib/control-transport.ts";
import {
  clearPlatformContributionsCache,
  loadPlatformContributions,
  PLATFORM_CONTRIBUTIONS_PATH,
  type PlatformContributionCatalog,
} from "../../../../dashboard/src/lib/platform-contributions.ts";

const realFetch = globalThis.fetch;

function catalog(id: string): PlatformContributionCatalog {
  return {
    kind: "takosumi.platform-extension-contributions@v1",
    generatedAt: "2026-12-15T00:00:00.000Z",
    contributions: [
      {
        id,
        slot: "account.footer",
        href: "/legal/terms",
        label: id,
      },
    ],
  };
}

afterEach(() => {
  clearPlatformContributionsCache();
  globalThis.fetch = realFetch;
});

describe("loadPlatformContributions", () => {
  test("deduplicates concurrent reads, caches successful responses for 60s, and isolates caller aborts", async () => {
    const realNow = Date.now;
    let now = 100_000;
    Date.now = () => now;
    try {
      const pending = Promise.withResolvers<Response>();
      let calls = 0;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        expect(String(input)).toBe(PLATFORM_CONTRIBUTIONS_PATH);
        calls += 1;
        if (calls === 1) return pending.promise;
        return Response.json(catalog(`v${calls}`));
      }) as typeof fetch;

      const controller = new AbortController();
      const abortedCaller = loadPlatformContributions({ signal: controller.signal });
      const survivingCaller = loadPlatformContributions();
      expect(calls).toBe(1);

      controller.abort();
      expect(await abortedCaller).toBeUndefined();

      pending.resolve(Response.json(catalog("v1")));
      expect((await survivingCaller)?.contributions[0]?.id).toBe("v1");

      // Served from cache within 60s (including SolidJS createResource signature).
      now += 59_999;
      expect((await loadPlatformContributions())?.contributions[0]?.id).toBe("v1");
      expect(
        (await loadPlatformContributions(true, { value: undefined, refetching: false }))?.contributions[0]?.id,
      ).toBe("v1");
      expect(calls).toBe(1);

      // Refreshes after 60s TTL.
      now += 1;
      expect((await loadPlatformContributions())?.contributions[0]?.id).toBe("v2");
      expect(calls).toBe(2);

      // Pre-aborted signal never fetches.
      const preAborted = new AbortController();
      preAborted.abort();
      expect(await loadPlatformContributions({ force: true, signal: preAborted.signal })).toBeUndefined();
      expect(calls).toBe(2);
    } finally {
      Date.now = realNow;
    }
  });

  test("never caches non-OK, invalid, or transport error responses and never rejects", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) return new Response(null, { status: 404 });
      if (calls === 2) return Response.json({ kind: "wrong" });
      if (calls === 3) throw new TypeError("offline");
      return Response.json(catalog("recovered"));
    }) as typeof fetch;

    expect(await loadPlatformContributions()).toBeUndefined();
    expect(await loadPlatformContributions()).toBeUndefined();
    expect(await loadPlatformContributions()).toBeUndefined();
    expect((await loadPlatformContributions())?.contributions[0]?.id).toBe("recovered");
    expect(calls).toBe(4);
  });

  test("clears cache on control session reset and prevents pre-reset in-flight reads from populating cache", async () => {
    const stale = Promise.withResolvers<Response>();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) return stale.promise;
      return Response.json(catalog(`session_${calls}`));
    }) as typeof fetch;

    const beforeReset = loadPlatformContributions();
    clearControlSessionProjections();

    stale.resolve(Response.json(catalog("old_session")));
    expect((await beforeReset)?.contributions[0]?.id).toBe("old_session");

    expect((await loadPlatformContributions())?.contributions[0]?.id).toBe("session_2");
    expect(calls).toBe(2);

    clearControlSessionProjections();
    expect((await loadPlatformContributions())?.contributions[0]?.id).toBe("session_3");
    expect(calls).toBe(3);
  });

  test("force: true bypasses in-flight cache and fences slower pre-force reads", async () => {
    const slow = Promise.withResolvers<Response>();
    const fast = Promise.withResolvers<Response>();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return calls === 1 ? slow.promise : fast.promise;
    }) as typeof fetch;

    const first = loadPlatformContributions();
    const forced = loadPlatformContributions({ force: true });
    expect(calls).toBe(2);

    fast.resolve(Response.json(catalog("fresh")));
    expect((await forced)?.contributions[0]?.id).toBe("fresh");

    slow.resolve(Response.json(catalog("stale")));
    expect((await first)?.contributions[0]?.id).toBe("stale");

    // Cache holds the fresher forced response.
    expect((await loadPlatformContributions())?.contributions[0]?.id).toBe("fresh");
    expect(calls).toBe(2);
  });
});
