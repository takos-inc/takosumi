import { afterEach, expect, test } from "bun:test";
import { resolve } from "node:path";
import { createHomeLibrary } from "../../../dashboard/src/lib/home-apps.ts";
import { clearWorkspaceListCache, primeWorkspaceListCache } from "../../../dashboard/src/lib/workspace-list.ts";
import { clearCapsuleListCache } from "../../../dashboard/src/lib/capsule-list.ts";
import { setCurrentWorkspaceId } from "../../../dashboard/src/lib/workspace-state.ts";
import { resetAppOwnershipCache } from "../../../dashboard/src/lib/control-api.ts";

const solid = await import(resolve(import.meta.dir, "../../../dashboard/node_modules/solid-js/dist/solid.js"));
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; resetAppOwnershipCache(); clearWorkspaceListCache(); clearCapsuleListCache(); setCurrentWorkspaceId(""); });
const settle = (ms = 0) => new Promise((done) => setTimeout(done, ms));
const app = (id: string, name = id) => ({ capsuleId: id, name, state: "installed", role: "owner", screens: [] });
function deferred() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { resolve, promise };
}
function stub(reply: (url: URL) => Response | Promise<Response>) {
  resetAppOwnershipCache();
  globalThis.fetch = (async (input: RequestInfo | URL) => reply(new URL(String(input), "https://dashboard.test"))) as typeof fetch;
}

test("search scans empty server pages without claiming no match before completion", async () => {
  const last = deferred();
  const calls: string[] = [];
  stub((url) => {
    calls.push(url.search);
    if (!url.searchParams.has("q")) return Response.json({ apps: [app("initial")] });
    if (url.searchParams.has("cursor")) return last.promise;
    return Response.json({ apps: [{ ...app("draft"), state: "needs_attention", applied: false }], appliedQuery: "資料", nextCursor: "last" });
  });
  await solid.createRoot(async (dispose: () => void) => {
    const home = createHomeLibrary();
    try {
      await settle();
      home.setQuery("資料");
      expect(home.searchComplete()).toBe(false);
      await settle(250);
      expect(home.matches()).toEqual([]);
      expect(home.searching()).toBe(true);
      expect(home.searchComplete()).toBe(false);
      last.resolve(Response.json({ apps: [{ ...app("archive"), displayName: { ja: "資料保管", en: "Archive" } }], appliedQuery: "資料" }));
      await settle();
      expect(home.matches().map((row) => row.id)).toEqual(["archive"]);
      expect(home.searchComplete()).toBe(true);
      expect(home.searching()).toBe(false);
      expect(calls).toEqual([
        "?projection=home",
        "?q=%E8%B3%87%E6%96%99&projection=home",
        "?cursor=last&q=%E8%B3%87%E6%96%99&projection=home",
      ]);
    } finally { dispose(); }
  });
});

test("legacy servers ignoring q retain client filtering over every ordinary page", async () => {
  stub((url) => Response.json(url.searchParams.has("cursor")
    ? { apps: [app("beta", "Beta office")] }
    : { apps: [app("alpha", "Alpha mail")], nextCursor: "more" }));
  await solid.createRoot(async (dispose: () => void) => {
    const home = createHomeLibrary();
    try {
      await settle();
      home.setQuery("beta");
      await settle(250);
      expect(home.matches().map((row) => row.id)).toEqual(["beta"]);
      expect(home.apps()).toHaveLength(2);
      expect(home.searchComplete()).toBe(true);
      expect(home.firstPage()?.appliedQuery).toBeUndefined();
    } finally { dispose(); }
  });
});

test("Home uses the marked home projection and trusts only its applied-query marker", async () => {
  const calls: string[] = [];
  stub((url) => {
    calls.push(url.pathname + url.search);
    const q = url.searchParams.get("q") ?? "";
    return Response.json({ projection: "home", apps: [app(q || "all")],
      ...(q ? { appliedQuery: q } : {}) });
  });
  await solid.createRoot(async (dispose: () => void) => {
    const home = createHomeLibrary();
    try {
      await settle();
      expect(home.firstPage()?.projection).toBe("home");
      home.setQuery("needle"); await settle(250);
      expect(home.firstPage()?.projection).toBe("home");
      expect(home.firstPage()?.appliedQuery).toBe("needle");
      expect(home.matches().map((row) => row.id)).toEqual(["needle"]);
      expect(calls).toEqual([
        "/api/v1/apps?projection=home",
        "/api/v1/apps?q=needle&projection=home",
      ]);
    } finally { dispose(); }
  });
});

test("complete connection-attention rows keep their screens and never trigger a second launcher read", async () => {
  const calls: string[] = [];
  const screens = [{ interfaceId: "if_old", url: "https://old.example.test/" }];
  stub((url) => {
    calls.push(url.pathname);
    if (url.pathname !== "/api/v1/apps") throw new Error("unexpected detail read");
    return Response.json({ projection: "home", apps: [
      { ...app("healthy"), applied: true, screens },
      { ...app("old-login"), applied: true, state: "needs_attention", primaryAction: "none", signInIssue: "issuer_changed", screens },
      { ...app("old-open"), applied: true, state: "needs_attention", primaryAction: "fix_connection", screens },
      { ...app("old-no-screen"), applied: true, state: "needs_attention", primaryAction: "fix_connection" },
    ] });
  });
  await solid.createRoot(async (dispose: () => void) => {
    const home = createHomeLibrary();
    try {
      await settle();
      home.setVisible(home.apps());
      await settle();
      expect(calls).toEqual(["/api/v1/apps"]);
      expect(home.failedScreens()).toBe(false);
      expect(home.apps().map((row) => [row.id, row.attention, row.needsScreenRead, row.surfaces.length]))
        .toEqual([["healthy", undefined, false, 1], ["old-login", "sign_in", false, 1], ["old-no-screen", "connection", false, 0],
          ["old-open", "connection", false, 1]]);
    } finally { dispose(); }
  });
});

test("an attention-only detail failure does not claim missing launch data, but a missing screen summary does", async () => {
  const frame = globalThis.requestAnimationFrame;
  const cancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (callback) => setTimeout(() => callback(performance.now()), 0) as unknown as number;
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  const requests: string[] = [];
  stub((url) => {
    requests.push(url.pathname);
    if (url.pathname === "/api/v1/apps") return Response.json({ projection: "home", apps: [
      { ...app("attention"), applied: true, state: "needs_attention", primaryAction: "retry" },
      { capsuleId: "missing", role: "owner", applied: true, state: "installed" },
    ] });
    return Response.json({ error: { code: "unavailable" } }, { status: 503 });
  });
  try {
    await solid.createRoot(async (dispose: () => void) => {
      const home = createHomeLibrary();
      try {
        await settle();
        home.setVisible(home.apps());
        await settle(30);
        expect(requests).toContain("/api/v1/capsules/attention/app");
        expect(requests).toContain("/api/v1/capsules/missing/app");
        expect(home.screens().get("attention")?.failed).toBe(false);
        expect(home.screens().get("missing")?.failed).toBe(true);
        expect(home.failedScreens()).toBe(true);
      } finally { dispose(); }
    });
  } finally {
    globalThis.requestAnimationFrame = frame;
    globalThis.cancelAnimationFrame = cancel;
  }
});

test("only explicit, current Home drafts supply a face and never an app or a screen", async () => {
  const reads: string[] = [];
  let legacy = false;
  const draft = {
    ...app("draft"), applied: false, state: "installing", displayName: "Morning Notes",
    iconUrl: "https://images.example.test/notes.png",
    screens: [{ interfaceId: "not-ready", url: "https://unready.example.test" }],
  };
  stub((url) => {
    reads.push(url.search);
    const cursor = url.searchParams.get("cursor");
    if (legacy) return Response.json({ apps: [draft] });
    return Response.json(cursor
      ? { projection: "home", apps: [draft,
        { ...draft, capsuleId: "broken", state: "needs_attention", primaryAction: "fix_connection" },
        { ...draft, capsuleId: "known", state: "needs_attention", primaryAction: "retry" }] }
      : { projection: "home", apps: [
        { ...app("known"), applied: true },
        { ...draft, capsuleId: "older", applied: undefined },
        { ...draft, capsuleId: "legacy-icon", iconUrl: "http://images.example.test/notes.png" },
      ], nextCursor: "two" });
  });
  await solid.createRoot(async (dispose: () => void) => {
    const home = createHomeLibrary();
    try {
      await settle();
      expect(home.installFace("known")).toBeUndefined();
      expect(home.installFace("older")).toBeUndefined();
      expect(home.installFace("legacy-icon")).toEqual({ label: "Morning Notes", iconUrl: undefined });
      expect(home.installFace("draft")).toEqual({ laterPage: true, mayRead: true });
      expect(reads).toHaveLength(1);
      await home.loadNext();
      expect(home.installFace("draft")).toEqual({ label: "Morning Notes", iconUrl: draft.iconUrl });
      expect(home.draftRecoveries()).toEqual([]);
      expect(home.apps().map((entry) => entry.id)).toEqual(["known"]);
      expect(home.names().has("draft")).toBe(false);
      expect(home.matches().map((entry) => entry.id)).toEqual(["known"]);
      expect(reads).toHaveLength(2);
      legacy = true;
      await home.refresh();
      expect(home.installFace("draft")).toBeUndefined();
      expect(home.installFace("legacy-icon")).toBeUndefined();
      expect(home.draftRecoveries()).toEqual([]);
      expect(home.apps()).toEqual([]);
      expect(reads).toHaveLength(3);
    } finally { dispose(); }
  });
});

test("Home does not downgrade an invalid or unavailable selector into the legacy Workspace list", async () => {
  for (const status of [400, 503]) {
    const calls: string[] = [];
    stub((url) => {
      calls.push(url.pathname + url.search);
      return Response.json({ error: { code: "projection_unavailable" } }, { status });
    });
    await solid.createRoot(async (dispose: () => void) => {
      const home = createHomeLibrary();
      try {
        await settle();
        expect(home.home.error).toMatchObject({ status });
        expect(calls).toEqual(["/api/v1/apps?projection=home"]);
      } finally { dispose(); }
    });
  }
});

test("a failed or repeating later page stays incomplete and can be retried", async () => {
  let fail = true;
  stub((url) => {
    if (!url.searchParams.has("q")) return Response.json({ apps: [app("initial")] });
    if (!url.searchParams.has("cursor")) return Response.json({ apps: [], appliedQuery: "missing", nextCursor: "more" });
    return fail ? Response.json({ error: { code: "unavailable" } }, { status: 503 })
      : Response.json({ apps: [], appliedQuery: "missing" });
  });
  await solid.createRoot(async (dispose: () => void) => {
    const home = createHomeLibrary();
    try {
      await settle(); home.setQuery("missing"); await settle(250);
      expect(home.moreFailed()).toBe(true);
      expect(home.searchComplete()).toBe(false);
      expect(home.matches()).toEqual([]);
      fail = false;
      expect(await home.loadNext()).toBe(true);
      expect(home.searchComplete()).toBe(true);
    } finally { dispose(); }
  });
  stub((url) => Response.json(url.searchParams.has("q")
    ? { apps: [], appliedQuery: "missing", nextCursor: "same" } : { apps: [app("initial")] }));
  await solid.createRoot(async (dispose: () => void) => {
    const home = createHomeLibrary();
    try {
      await settle(); home.setQuery("missing"); await settle(250);
      expect(home.moreFailed()).toBe(true);
      expect(home.searchComplete()).toBe(false);
    } finally { dispose(); }
  });
});

test("changing query discards a delayed old response and never merges its rows", async () => {
  const old = deferred();
  stub((url) => {
    const q = url.searchParams.get("q");
    if (q === "old") return old.promise;
    return Response.json({ apps: [app(q ?? "initial")], ...(q ? { appliedQuery: q } : {}) });
  });
  await solid.createRoot(async (dispose: () => void) => {
    const home = createHomeLibrary();
    try {
      await settle(); home.setQuery("old"); await settle(250);
      home.setQuery("new"); expect(home.searchComplete()).toBe(false);
      // Resolve inside the input-to-debounce window, before the next request starts.
      old.resolve(Response.json({ apps: [app("old")], appliedQuery: "old", nextCursor: "stale" }));
      await settle();
      expect(home.apps().map((row) => row.id)).toEqual(["initial"]);
      expect(home.cursor()).toBeUndefined();
      expect(home.searchComplete()).toBe(false);
      await settle(250);
      expect(home.matches().map((row) => row.id)).toEqual(["new"]);
      expect(home.searchComplete()).toBe(true);
    } finally { dispose(); }
  });
});


test("clearing input immediately rejects stale first and later search pages", async () => {
  for (const stage of ["first", "later"]) {
    const old = deferred();
    let waiting = false;
    stub((url) => {
      const q = url.searchParams.get("q");
      if (!q) return Response.json({ apps: [app("initial")] });
      if (stage === "later" && !url.searchParams.has("cursor")) return Response.json({ apps: [], appliedQuery: q, nextCursor: "more" });
      waiting = true;
      return old.promise;
    });
    await solid.createRoot(async (dispose: () => void) => {
      const home = createHomeLibrary();
      try {
        await settle(); home.setQuery("old"); await settle(250);
        expect(waiting).toBe(true);
        home.setQuery("");
        old.resolve(Response.json({ apps: [app("old")], appliedQuery: "old", nextCursor: "stale" }));
        await settle();
        expect(home.apps().map((row) => row.id)).toEqual(["initial"]);
        expect(home.cursor()).toBeUndefined();
        expect(home.searchComplete()).toBe(true);
        expect(home.moreFailed()).toBe(false);
      } finally { dispose(); }
    });
  }
});

test("malformed later pages settle as one failure without auto-retry", async () => {
  let reads = 0;
  stub((url) => {
    if (!url.searchParams.has("q")) return Response.json({ apps: [app("initial")] });
    if (!url.searchParams.has("cursor")) return Response.json({ apps: [], appliedQuery: "missing", nextCursor: "more" });
    reads += 1;
    return Response.json({ apps: [null], appliedQuery: "missing" });
  });
  await solid.createRoot(async (dispose: () => void) => {
    const home = createHomeLibrary();
    try {
      await settle(); home.setQuery("missing"); await settle(250);
      expect(home.moreFailed()).toBe(true);
      expect(home.loadingMore()).toBe(false);
      expect(home.searching()).toBe(false);
      expect(home.searchComplete()).toBe(false);
      await settle(50);
      expect(reads).toBe(1);
    } finally { dispose(); }
  });
});

test("legacy surface failure stays incomplete but stops searching after reads settle", async () => {
  setCurrentWorkspaceId("workspace");
  primeWorkspaceListCache([{ id: "workspace" }] as never);
  stub((url) => {
    if (url.pathname === "/api/v1/apps") return Response.json({ error: { code: "route_not_found" } }, { status: 404 });
    if (url.pathname.endsWith("/capsules")) return Response.json({ capsules: [{ id: "legacy", name: "Legacy", status: "active", currentStateGeneration: 1 }] });
    if (url.pathname.endsWith("/ui-surfaces")) return Response.json({ error: { code: "unavailable" } }, { status: 503 });
    throw new Error(`Unexpected fixture path: ${url.pathname}`);
  });
  await solid.createRoot(async (dispose: () => void) => {
    const home = createHomeLibrary();
    try {
      await settle(); home.setQuery("missing"); await settle(250);
      expect(home.firstPage()?.surfacesFailed).toBe(true);
      expect(home.matches()).toEqual([]);
      expect(home.searchComplete()).toBe(false);
      expect(home.searching()).toBe(false);
      expect(home.home.error).toBeUndefined();
    } finally { dispose(); }
  });
});


test("aborted same-query roundtrips and clearing an initial browse refetch once", async () => {
  const old = deferred();
  let oldReads = 0;
  stub((url) => {
    const q = url.searchParams.get("q");
    if (q === "old" && ++oldReads === 1) return old.promise;
    return Response.json({ apps: [app(q ?? "initial")], ...(q ? { appliedQuery: q } : {}) });
  });
  await solid.createRoot(async (dispose: () => void) => {
    const home = createHomeLibrary();
    try {
      await settle(); home.setQuery("old"); await settle(250);
      home.setQuery("new"); home.setQuery("old");
      expect(home.searching()).toBe(true);
      expect(home.searchComplete()).toBe(false);
      old.resolve(Response.json({ apps: [app("obsolete")], appliedQuery: "old" }));
      await settle(250);
      expect(oldReads).toBe(2);
      expect(home.matches().map((row) => row.id)).toEqual(["old"]);
      expect(home.searchComplete()).toBe(true);
      home.setQuery(" OLD "); await settle(250);
      expect(oldReads).toBe(2);
    } finally { dispose(); }
  });
  const browse = deferred();
  let browseReads = 0;
  stub(() => { browseReads += 1; return browse.promise; });
  await solid.createRoot(async (dispose: () => void) => {
    const home = createHomeLibrary();
    try {
      home.setQuery("new"); home.setQuery("");
      browse.resolve(Response.json({ apps: [app("initial")] }));
      await settle();
      expect(home.matches().map((row) => row.id)).toEqual(["initial"]);
      expect(home.searchComplete()).toBe(true);
      // The immutable browse read is still shared; only its waiter was cancelled.
      expect(browseReads).toBe(1);
    } finally { dispose(); }
  });
});

test("modern search stops at nonempty pages and scrolls through empty candidates", async () => {
  const reads: string[] = [];
  stub((url) => {
    const q = url.searchParams.get("q");
    if (!q) return Response.json({ apps: [app("initial")] });
    const cursor = url.searchParams.get("cursor") ?? "";
    reads.push(cursor);
    return Response.json(cursor === "" ? { apps: [app("match1")], appliedQuery: q, nextCursor: "empty" }
      : cursor === "empty" ? { apps: [], appliedQuery: q, nextCursor: "last" }
      : { apps: [app("match2")], appliedQuery: q });
  });
  await solid.createRoot(async (dispose: () => void) => {
    const home = createHomeLibrary();
    try {
      await settle(); home.setQuery("match"); await settle(250);
      expect(reads).toEqual([""]);
      expect(home.matches().map((row) => row.id)).toEqual(["match1"]);
      expect(home.searching()).toBe(false);
      expect(home.searchComplete()).toBe(false);
      await home.loadNext(); await settle();
      expect(reads).toEqual(["", "empty", "last"]);
      expect(home.matches().map((row) => row.id)).toEqual(["match1", "match2"]);
      expect(home.searchComplete()).toBe(true);
    } finally { dispose(); }
  });
});
