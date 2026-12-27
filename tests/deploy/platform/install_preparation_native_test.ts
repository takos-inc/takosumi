import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { Miniflare } from "miniflare";

test("workerd keeps install alarms separate from coordination leases and stops without an issuer", async () => {
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "../../../deploy/platform/coordination-object.ts")],
    target: "browser", format: "esm", external: ["cloudflare:workers"],
  });
  expect(build.success, build.logs.map(value => value.message).join("\n")).toBe(true);
  const source = await build.outputs[0]!.text();
  const runtime = new Miniflare({
    cf: false, host: "127.0.0.1", port: 0, compatibilityDate: "2026-04-01",
    compatibilityFlags: ["nodejs_compat"], bindings: { TAKOSUMI_SHARED_AUTH_ORIGIN: "https://app-staging.takosumi.com" },
    durableObjects: { COORDINATION: { className: "CoordinationObject", useSQLite: true } },
    modules: [{ type: "ESModule", path: "install-alarm.mjs", contents: source + `
      export default { async fetch(request, env) {
        const ref = await request.json();
        const ns = env.COORDINATION;
        const existing = ns.getByName("takosumi-control-plane");
        const named = name => ns.get(ns.idFromName("store-install:v1:" + name));
        const app = named(ref.installPlanId);
        if (new URL(request.url).pathname === "/status") {
          return Response.json({ status: await app.readReviewedInstall(ref.installPlanId, ref.subject) ?? "idle" });
        }
        const health = await existing.fetch("https://control.invalid/healthz");
        const blocked = await app.fetch("https://control.invalid/healthz");
        const handle = await existing.fetch("https://control.invalid/acquire-lease", {
          method: "POST", body: JSON.stringify({scope:"one",holderId:"test",ttlMs:30000})
        });
        return Response.json({
          health: health.status, blocked: blocked.status,
          lease: (await handle.json()).result?.acquired,
          other: await named("gip_aaaaaaaaaaaaaaaa").startReviewedInstall(ref),
          legacy: await existing.startReviewedInstall(ref),
          result: await app.startReviewedInstall(ref) ?? "idle",
        });
      }};
    ` }],
  });
  try {
    await runtime.ready;
    const post = { method: "POST", body: JSON.stringify({
      origin: "https://app-staging.takosumi.com", subject: "tsub_test", sid: "hsid_" + "a".repeat(43),
      installPlanId: "gip_0123456789abcdef", requestDigest: "sha256:" + "c".repeat(64),
      createdAt: new Date().toISOString(),
    }) };
    const first = await runtime.dispatchFetch("https://test.invalid/start", post);
    expect(await first.json()).toEqual({ health: 200, blocked: 404, lease: true,
      other: "unknown", legacy: "unknown", result: "active" });
    const deadline = Date.now() + 10_000;
    for (;;) {
      const r = await runtime.dispatchFetch("https://test.invalid/status", post);
      const status = (await r.json() as { status: string }).status;
      if (status === "paused") break;
      expect(status).toBe("active");
      if (Date.now() >= deadline) throw new Error("The native alarm did not release the rejected job");
      await Bun.sleep(30);
    }
    const replay = await runtime.dispatchFetch("https://test.invalid/start", post);
    expect(await replay.json()).toMatchObject({ result: "idle" });
    const same = await runtime.dispatchFetch("https://test.invalid/status", post);
    expect(await same.json()).toEqual({ status: "paused" });
    const other = await runtime.dispatchFetch("https://test.invalid/status", {
      ...post, body: JSON.stringify({ ...JSON.parse(post.body), subject: "tsub_other" }),
    });
    expect(await other.json()).toEqual({ status: "unknown" });
  } finally {
    await runtime.dispose();
  }
}, 120_000);
