import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { waitForAppAnswer } from "../../../../dashboard/src/lib/app-answer.ts";

const surface = { url: "https://shop.apps.example.test/home", icon: "https://shop.apps.example.test/icon.svg?v=2" };

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

/** Lets the pending promises run between two timer steps. */
const settle = async () => { for (let turn = 0; turn < 8; turn += 1) await Promise.resolve(); };
const advance = async (ms: number) => {
  for (let passed = 0; passed < ms; passed += 500) { jest.advanceTimersByTime(500); await settle(); }
};

function start(target: { readonly url: string; readonly icon?: string }, answers: (attempt: number) => boolean | Promise<boolean>) {
  const controller = new AbortController();
  const seen = { loads: [] as string[], starting: 0, done: false };
  void waitForAppAnswer(target, {
    signal: controller.signal,
    onStarting: () => { seen.starting += 1; },
    load: async (src) => { seen.loads.push(src); return answers(seen.loads.length); },
  }).then(() => { seen.done = true; });
  return { controller, seen };
}

test("an app that already answers is offered at once, without a word about starting", async () => {
  const { seen } = start(surface, () => true);
  await settle();
  expect(seen).toMatchObject({ starting: 0, done: true });
  expect(seen.loads).toHaveLength(1);
});

test("the wait ends with the first answer, and no try can be served from a remembered page", async () => {
  const { seen } = start(surface, (attempt) => attempt === 3);
  await settle();
  expect(seen).toMatchObject({ starting: 1, done: false });
  await advance(3_500);
  expect(seen.done).toBe(false);
  await advance(1_000);
  expect(seen).toMatchObject({ starting: 1, done: true });
  expect(new Set(seen.loads).size).toBe(3);
  for (const src of seen.loads) {
    const url = new URL(src);
    expect([url.origin, url.pathname, url.searchParams.get("v")]).toEqual(["https://shop.apps.example.test", "/icon.svg", "2"]);
  }
});

test("the wait is bounded and never fails", async () => {
  const { seen } = start(surface, () => false);
  await settle();
  await advance(29_500);
  expect(seen.done).toBe(false);
  await advance(500);
  expect(seen.done).toBe(true);
  const loads = seen.loads.length;
  await advance(30_000);
  expect(seen.loads).toHaveLength(loads);
});

test("leaving the page stops the tries", async () => {
  const { controller, seen } = start(surface, () => false);
  await settle();
  controller.abort();
  await settle();
  expect(seen).toMatchObject({ done: true });
  await advance(30_000);
  expect(seen.loads).toHaveLength(1);
});

test("nothing is requested when no icon of the app itself can tell", async () => {
  for (const icon of [
    undefined, "📦", "not a url",
    "https://cdn.example.test/icon.svg", "https://apps.example.test/icon.svg", "http://shop.apps.example.test/icon.svg",
    "https://shop.apps.example.test:8443/icon.svg", "data:image/svg+xml,<svg/>", "javascript:alert(1)",
  ]) {
    const { seen } = start({ url: surface.url, ...(icon ? { icon } : {}) }, () => true);
    await settle();
    expect(seen, icon ?? "no icon").toEqual({ loads: [], starting: 0, done: true });
  }
  const { seen } = start({ url: "http://127.0.0.1:8787/", icon: "http://127.0.0.1:8787/icon.svg" }, () => true);
  await settle();
  expect(seen.loads).toEqual([]);
});
