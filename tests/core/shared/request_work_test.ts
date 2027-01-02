import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { keepRequestWork } from "../../../core/shared/request_work.ts";
import platformWorker from "../../../deploy/platform/worker.ts";
import type { CloudflareWorkerEnv } from "../../../worker/src/bindings.ts";
import { createCloudflareWorker } from "../../../worker/src/handler.ts";
import { cachedServiceAttempt } from "../../../worker/src/deploy_control_seam.ts";
import { isolatedWorkerRuntime } from "../../helpers/isolated_workerd.ts";

const pending = (work: Promise<unknown>) =>
  Promise.race([work.then(() => false, () => false), new Promise<boolean>((done) => setTimeout(done, 20, true))]);

test("work that requests share goes on after the client that began it has left", async () => {
  const build = await Bun.build({
    entrypoints: [resolve(import.meta.dir, "../../fixtures/shared-request-work-worker.ts")],
    target: "browser", format: "esm", external: ["cloudflare:workers"],
  });
  expect(build.success).toBe(true);
  const runtime = await isolatedWorkerRuntime({
    name: "shared-work", modules: true, script: await build.outputs[0]!.text(), compatibilityDate: "2026-07-01",
    durableObjects: { SLOW: "Slow" },
    serviceBindings: { APP: { name: "shared-work", entrypoint: "App" } },
  }, "durable-object");
  try {
    const leave = async (kept: boolean) =>
      await (await runtime.dispatchFetch(`https://app.example.test/?kept=${kept}`)).json() as { left: boolean; next: string };
    expect(await leave(true)).toEqual({ left: true, next: "ready" });
    // The fault that this prevents: nobody gets an answer any more.
    const dropped = await leave(false);
    expect(dropped.left).toBe(true);
    expect(dropped.next).not.toBe("ready");
  } finally {
    await runtime.dispose();
  }
}, 30_000);

test("the platform and the control Worker keep a request until it has an answer", async () => {
  const kept: Promise<unknown>[] = [];
  const context = { waitUntil(work: Promise<unknown>) { kept.push(work); }, passThroughOnException() {}, props: {} };
  const answer = platformWorker.fetch(new Request("https://app.example.test/readyz"), {} as CloudflareWorkerEnv, context);
  expect(kept).toHaveLength(1);
  await answer.catch(() => {});
  await kept[0];

  let start: (() => void) | undefined;
  const control = createCloudflareWorker({
    createServiceApp: async () => {
      await new Promise<void>((resolve) => { start = resolve; });
      return { app: { fetch: async () => new Response("ok") } };
    },
  });
  const visit = control.fetch(new Request("https://app.example.test/capabilities"), {} as CloudflareWorkerEnv, context);
  expect(kept).toHaveLength(2);
  expect(await pending(kept[1]!)).toBe(true);
  start!();
  expect(await (await visit).text()).toBe("ok");
  expect(await pending(kept[1]!)).toBe(false);
});

test("a failed answer stays with its caller", async () => {
  const kept: Promise<unknown>[] = [];
  const answer = keepRequestWork({ waitUntil: (work) => { kept.push(work); } }, Promise.reject(new Error("refused")));
  await expect(answer).rejects.toThrow("refused");
  await expect(kept[0]).resolves.toBeUndefined();
  await expect(keepRequestWork(undefined, Promise.resolve(1))).resolves.toBe(1);
  await expect(cachedServiceAttempt(new WeakMap(), {}, async () => 2)).resolves.toBe(2);
});
