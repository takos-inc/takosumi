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
