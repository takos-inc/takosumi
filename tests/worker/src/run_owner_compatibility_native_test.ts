import { expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Miniflare } from "miniflare";
import { createD1TestDirectory } from "../../helpers/closed_d1_template.ts";

async function bundle(): Promise<string> {
  const path = join(import.meta.dir, "inspection-owner-fixture.ts");
  const source = `
    import { inspectOnRunOwner } from "../../../worker/src/run_owner_compatibility.ts";
    import { runOwnerReceiptContext } from "../../../worker/src/run_owner_receipts.ts";
    const input = { runId: "ccr_1234567812345678", sourceSnapshotId: "snap_original",
      workspaceId: "ws_fixture", leaseToken: "a".repeat(32) };
    // What a Web Worker that predates the alarm path sends.
    const customerCompatibilityReader = (env) => async (job) => {
      const response = await env.RUN_OWNER.get(env.RUN_OWNER.idFromName(job.runId)).fetch(
        "https://opentofu-run-owner/inspect-source", { method: "POST",
          headers: { "content-type": "application/json" }, body: JSON.stringify(job) });
      if (response.status !== 200) throw new Error("unavailable");
      return response.json();
    };
    export class Owner {
      constructor(state, env) { this.state = state; this.env = env; }
      async fetch(request) {
        const storage = this.state.storage;
        if (new URL(request.url).pathname === "/evidence") {
          const owner = await storage.get("run");
          let receiptOpen = true;
          try { await runOwnerReceiptContext(storage, input.workspaceId, input.runId); }
          catch { receiptOpen = false; }
          return Response.json({ owner, receiptOpen, count: await storage.get("count"), alarm: await storage.getAlarm() });
        }
        return inspectOnRunOwner(request, this.env, this.state, async () => ({
          async inspectOwnedSource(job, claim) {
            if (job.workspaceId !== input.workspaceId || job.leaseToken !== input.leaseToken) throw new Error("stale");
            await claim();
            await runOwnerReceiptContext(storage, job.workspaceId, job.runId);
            await storage.put("count", (await storage.get("count") ?? 0) + 1);
            if (job.runId === "ccr_lost_ack") throw new Error("private error");
            return [{ path: "main.tf", text: "output {}", privateField: true }];
          },
        }));
      }
    }
    export default { async fetch(request, env) {
      const operation = new URL(request.url).pathname;
      const id = operation.includes("lost") ? "ccr_lost_ack" : input.runId;
      const ns = env.RUN_OWNER;
      const stub = ns.get(ns.idFromName(id));
      if (operation.endsWith("evidence")) return stub.fetch("https://fixture/evidence");
      if (operation === "/wrong-owner" || operation === "/extra-input") {
        const newJob = operation === "/wrong-owner" ? { ...input, runId: "ccr_other" } : { ...input, image: "wrong" };
        return stub.fetch("https://opentofu-run-owner/inspect-source", { method: "POST",
          headers: { "content-type": "application/json" }, body: JSON.stringify(newJob) });
      }
      try {
        const files = await customerCompatibilityReader(env)({
          ...input, runId: id, ...(operation === "/stale" ? { leaseToken: "b".repeat(32) } : {}),
        });
        return Response.json(files);
      } catch { return new Response(null, { status: 409 }); }
    } };
  `;
  const built = await Bun.build({ entrypoints: [path], files: { [path]: source }, target: "browser",
    format: "esm", external: ["cloudflare:workers"], write: false });
  if (!built.success || built.outputs.length !== 1) throw new Error("Source inspection fixture build failed");
  return built.outputs[0]!.text();
}

test("private compatibility owner binds one Run and cannot restart it after exit or a lost reply", async () => {
  const script = await bundle();
  const root = await createD1TestDirectory("inspection-owner");
  const start = () => new Miniflare({
    host: "127.0.0.1", port: 0, cf: false, compatibilityDate: "2026-06-01",
    durableObjectsPersist: join(root, "objects"), cachePersist: join(root, "cache"),
    durableObjects: { RUN_OWNER: { className: "Owner", useSQLite: true } },
    modules: [{ type: "ESModule", path: "compatibility-owner.mjs", contents: script }],
  });
  let runtime = start();
  const get = (path: string) => runtime.dispatchFetch("https://fixture/" + path);
  try {
    for (const path of ["wrong-owner", "extra-input", "stale"]) {
      const result = await get(path);
      expect(result.status).toBe(409);
      await result.body?.cancel();
    }
    expect(await (await get("evidence")).json()).toEqual({ receiptOpen: false, alarm: null });
    const replies = await Promise.all([get("start"), get("start")]);
    expect(replies.map(r => r.status).sort()).toEqual([200, 409]);
    expect(await replies.find(r => r.status === 200)!.json()).toEqual([{ path: "main.tf", text: "output {}" }]);
    expect((await get("lost")).status).toBe(409);
    await runtime.dispose();
    runtime = start();
    for (const [path, runId] of [["start", "ccr_1234567812345678"], ["lost", "ccr_lost_ack"]] as const) {
      expect((await get(path)).status).toBe(409);
      expect(await (await get(path + "-evidence")).json()).toEqual({
        count: 1, receiptOpen: false, alarm: null,
        owner: { kind: "takosumi.opentofu-run-owner@v1", workspaceId: "ws_fixture", runId,
          action: "compatibility_check", status: "closed" },
      });
    }
  } finally {
    await runtime.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
