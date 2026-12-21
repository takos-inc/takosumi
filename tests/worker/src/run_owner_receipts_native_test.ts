import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { createD1TestDirectory } from "../../helpers/closed_d1_template.ts";
import { Miniflare } from "miniflare";

test("customer Run receipts survive workerd restart without changing dispatch alarms", async () => {
  const source = await Bun.file(new URL("../../../worker/src/run_owner_receipts.ts", import.meta.url)).text();
  const module = new Bun.Transpiler({ loader: "ts" }).transformSync(source);
  const root = await createD1TestDirectory("owner-receipts");
  const start = () => new Miniflare({
    host: "127.0.0.1", port: 0, cf: false, compatibilityDate: "2026-06-01",
    cachePersist: join(root, "cache"), durableObjectsPersist: join(root, "objects"), durableObjects: { OWNER: { className: "Owner", useSQLite: true } },
    modules: true, script: module + `
      export class Owner {
        constructor(state) { this.storage = state.storage; }
        async alarm() {}
        async fetch(request) {
          const storage = this.storage;
          const slot = "runner-mutation-authority";
          if (request.method === "POST") {
            await storage.put("run", { kind:"takosumi.opentofu-run-owner@v1", runId:"one", workspaceId:"test", status:"running" });
            await storage.setAlarm(Date.now() + 600000);
            const ctx = await runOwnerReceiptContext(storage, "test", "one");
            await ctx.storage.transaction(tx => tx.put(slot, { phase:"completed" }));
            await ctx.storage.sync();
          }
          try {
            const ctx = await runOwnerReceiptContext(storage, "test", "one");
            return Response.json({ receipt:await ctx.storage.get(slot), alarm:await storage.getAlarm() });
          } catch { return new Response(null, {status:409}); }
        }
      }
      export default { fetch(request, env) {
        return env.OWNER.getByName(new URL(request.url).pathname).fetch(request);
      } };
    `,
  });
  let runtime: Miniflare | undefined;
  try {
    runtime = start();
    const written = await (await runtime.dispatchFetch("https://local/one", { method: "POST" })).json();
    expect(written).toEqual({ receipt: { phase: "completed" }, alarm: expect.any(Number) });
    await runtime.dispose();
    runtime = start();
    expect(await (await runtime.dispatchFetch("https://local/one")).json()).toEqual(written);
    expect((await runtime.dispatchFetch("https://local/two")).status).toBe(409);
  } finally {
    await runtime?.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
