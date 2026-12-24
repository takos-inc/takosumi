import { expect, test } from "bun:test";
import type { MiniflareOptions } from "miniflare";
import { createD1TestDirectory, disposeD1TestDirectory, withD1Cleanup } from "./closed_d1_template.ts";
import { isolatedWorkerRuntime } from "./isolated_workerd.ts";

// Reopening a caller-owned database and creating a fresh one are different
// operations. Verify both via a real Durable Object, including with the
// optional small fixture directory configured by the invoking test runner.
async function nextCount(persistence: Pick<MiniflareOptions, "defaultPersistRoot" | "durableObjectsPersist">) {
  const runtime = await isolatedWorkerRuntime({
    ...persistence,
    compatibilityDate: "2026-04-15",
    durableObjects: { COUNTER: { className: "Counter", useSQLite: true } },
    modules: true,
    script: `
      export class Counter {
        constructor(state) { this.storage = state.storage; }
        async fetch() {
          const n = ((await this.storage.get("n")) ?? 0) + 1;
          await this.storage.put("n", n);
          return Response.json(n);
        }
      }
      export default {
        fetch(request, env) {
          return env.COUNTER.get(env.COUNTER.idFromName("counter")).fetch(request);
        }
      };
    `,
  }, "durable-object");
  return withD1Cleanup(async () => {
    const response = await runtime.dispatchFetch("http://counter.test/");
    expect(response.status).toBe(200);
    return await response.json();
  }, () => runtime.dispose());
}

test("independent workerd fixtures never share Durable Object data", async () => {
  expect(await nextCount({})).toBe(1);
  expect(await nextCount({})).toBe(1);
});

for (const option of ["defaultPersistRoot", "durableObjectsPersist"] as const) {
  test(`workerd fixture honors the caller's ${option} across disposal`, async () => {
    const root = await createD1TestDirectory("caller-owned");
    await withD1Cleanup(async () => {
      expect(await nextCount({ [option]: root })).toBe(1);
      expect(await nextCount({ [option]: root })).toBe(2);
    }, () => disposeD1TestDirectory(root, undefined));
  });
}

// Sharing one explicit path must not make the other binding persistent.
test("a private D1 and Durable Object pair reopens only the caller-owned binding", async () => {
  const root = await createD1TestDirectory("paired-owner");
  const read = async (persistence: Pick<MiniflareOptions, "d1Persist" | "durableObjectsPersist">) => {
    const runtime = await isolatedWorkerRuntime({
      ...persistence,
      compatibilityDate: "2026-04-15",
      durableObjects: { COUNTER: { className: "Counter", useSQLite: true } },
      d1Databases: { DB: "pair" },
      modules: true,
      script: `
        export class Counter {
          constructor(state) { this.storage = state.storage; }
          async fetch() {
            const n = ((await this.storage.get("n")) ?? 0) + 1;
            await this.storage.put("n", n);
            return Response.json(n);
          }
        }
        export default {
          async fetch(request, env) {
            await env.DB.prepare("CREATE TABLE IF NOT EXISTS rows_seen (n INTEGER)").run();
            await env.DB.prepare("INSERT INTO rows_seen VALUES (1)").run();
            const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM rows_seen").first("n");
            const response = await env.COUNTER.get(env.COUNTER.idFromName("counter")).fetch(request);
            return Response.json([count, await response.json()]);
          }
        };
      `,
    }, "database-and-durable-object");
    return withD1Cleanup(async () => {
      const response = await runtime.dispatchFetch("https://paired.test/");
      expect(response.status).toBe(200);
      return await response.json();
    }, () => runtime.dispose());
  };
  await withD1Cleanup(async () => {
    expect(await read({ d1Persist: root })).toEqual([1, 1]);
    expect(await read({ d1Persist: root })).toEqual([2, 1]);
    expect(await read({ durableObjectsPersist: root })).toEqual([1, 1]);
    expect(await read({ durableObjectsPersist: root })).toEqual([1, 2]);
  }, () => disposeD1TestDirectory(root, undefined));
});
