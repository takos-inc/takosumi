import { expect, test } from "bun:test";
import { createD1TestDirectory, disposeD1TestDirectory } from "../closed_d1_template.ts";
import { isolatedD1Runtime } from "./d1_runtime.ts";
import { workerdD1Database, workerdD1Module } from "./workerd_d1.ts";

test("workerd fixtures using one binding identity have separate D1 data and idempotent disposal", async () => {
  const open = () => isolatedD1Runtime({
    compatibilityDate: "2026-07-17",
    cf: false,
    modules: [workerdD1Module("isolated-control.mjs")],
    d1Databases: { CONTROL: "same-logical-name" },
  });
  const left = await open();
  try {
    const right = await open();
    try {
      const a = workerdD1Database(left);
      const b = workerdD1Database(right);
      for (const [db, value] of [[a, "first"], [b, "second"]] as const) {
        await db.prepare("CREATE TABLE probe(id INTEGER PRIMARY KEY, value TEXT)").run();
        await db.prepare("INSERT INTO probe VALUES (1, ?)").bind(value).run();
      }
      expect(await a.prepare("SELECT value FROM probe WHERE id=1").first("value")).toBe("first");
      expect(await b.prepare("SELECT value FROM probe WHERE id=1").first("value")).toBe("second");
    } finally {
      await Promise.all([right.dispose(), right.dispose()]);
    }
    expect(await workerdD1Database(left).prepare("SELECT count(*) AS n FROM probe").first("n")).toBe(1);
  } finally {
    await left.dispose();
  }
});

test("a retained D1 path does not transfer temporary Worker cache state", async () => {
  const directory = await createD1TestDirectory("retained-d1");
  const open = () => isolatedD1Runtime({
    compatibilityDate: "2026-07-17",
    cf: false,
    d1Databases: { CONTROL: "retained" },
    d1Persist: directory,
    modules: [{
      type: "ESModule", path: "worker-cache.mjs",
      contents: `export default {
        async fetch(request, env) {
          const key = new Request("https://cache.example.test/key");
          const previous = await caches.default.match(key);
          if (request.method === "PUT") {
            await env.CONTROL.prepare("CREATE TABLE marker (n INTEGER)").run();
            await env.CONTROL.prepare("INSERT INTO marker VALUES (1)").run();
            await caches.default.put(key, new Response("cached", { headers: { "cache-control": "max-age=600" } }));
          }
          const n = await env.CONTROL.prepare("SELECT n FROM marker").first("n");
          return Response.json([n, previous ? await previous.text() : null]);
        }
      }`,
    }],
  });
  const url = "https://fixture.test/";
  try {
    const first = await open();
    try {
      expect(await (await first.dispatchFetch(url, { method: "PUT" })).json()).toEqual([1, null]);
      expect(await (await first.dispatchFetch(url)).json()).toEqual([1, "cached"]);
    } finally {
      await first.dispose();
    }
    const next = await open();
    try {
      expect(await (await next.dispatchFetch(url)).json()).toEqual([1, null]);
    } finally {
      await next.dispose();
    }
  } finally {
    await disposeD1TestDirectory(directory, undefined);
  }
});

function openBucket(r2Persist?: string) {
  return isolatedD1Runtime({
    compatibilityDate: "2026-07-17",
    cf: false,
    modules: [{
      type: "ESModule", path: "isolated-bucket.mjs",
      contents: `export default {
        async fetch(request, env) {
          if (request.method === "PUT") await env.FILES.put("key", await request.text());
          const value = await env.FILES.get("key");
          return value ? new Response(value.body) : new Response(null, { status: 404 });
        }
      }`,
    }],
    d1Databases: { CONTROL: "test-d1" },
    r2Buckets: { FILES: "test-bucket" },
    ...(r2Persist ? { r2Persist } : {}),
  }, "database-and-bucket");
}

for (const persistent of [false, true]) {
  test(persistent ? "D1 cleanup preserves caller-owned R2 data" : "temporary R2 fixtures never share data", async () => {
    const url = "https://fixture.test/";
    const directory = persistent ? await createD1TestDirectory("explicit-bucket") : undefined;
    try {
      const first = await openBucket(directory);
      try {
        expect((await first.dispatchFetch(url)).status).toBe(404);
        const result = await first.dispatchFetch(url, { method: "PUT", body: "value" });
        expect(await result.text()).toBe("value");
      } finally {
        await first.dispose();
      }
      const second = await openBucket(directory);
      try {
        const result = await second.dispatchFetch(url);
        if (persistent) expect(await result.text()).toBe("value");
        else expect(result.status).toBe(404);
      } finally {
        await second.dispose();
      }
    } finally {
      await disposeD1TestDirectory(directory, undefined);
    }
  });
}
