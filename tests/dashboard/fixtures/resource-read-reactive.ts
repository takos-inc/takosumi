import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import {
  createLastGoodValue,
  readyOrUndefined,
  settledOrUndefined,
} from "../../../dashboard/src/lib/resource-read.ts";

// Invoked explicitly by resource-read-reactive_test.ts with --conditions=browser.
// Both this runtime and the production import must resolve to the same build.
const solid = await import(
  resolve(import.meta.dir, "../../../dashboard/node_modules/solid-js/dist/solid.js")
);

type Run = { readonly id: string; readonly status: string };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const settle = () => new Promise((done) => setTimeout(done, 0));

describe("createLastGoodValue", () => {
  test("keeps the last good run of this id when a refetch fails", async () => {
    const pending: ReturnType<typeof deferred<Run>>[] = [];
    await solid.createRoot(async (dispose: () => void) => {
      try {
        const [id] = solid.createSignal("run_a");
        const [run, { refetch }] = solid.createResource(id, () => {
          const next = deferred<Run>();
          pending.push(next);
          return next.promise;
        });
        const latest = createLastGoodValue(run, (r: Run) => r.id === id());
        pending[0]!.resolve({ id: "run_a", status: "running" });
        await settle();
        expect(latest()).toEqual({ id: "run_a", status: "running" });

        refetch();
        pending[1]!.reject(new Error("503"));
        await settle();
        expect(run.error).toBeDefined();
        expect(() => run.latest).toThrow("503");
        expect(latest()).toEqual({ id: "run_a", status: "running" });
      } finally {
        dispose();
      }
    });
  });

  test("never shows another id's value, loading or failed", async () => {
    const pending: ReturnType<typeof deferred<Run>>[] = [];
    await solid.createRoot(async (dispose: () => void) => {
      try {
        const [id, setId] = solid.createSignal("run_a");
        const [run] = solid.createResource(id, () => {
          const next = deferred<Run>();
          pending.push(next);
          return next.promise;
        });
        const latest = createLastGoodValue(run, (r: Run) => r.id === id());
        pending[0]!.resolve({ id: "run_a", status: "succeeded" });
        await settle();
        expect(latest()?.id).toBe("run_a");

        setId("run_b");
        // `run.latest` still holds run_a while run_b loads.
        expect(run.latest?.id).toBe("run_a");
        expect(latest()).toBeUndefined();

        pending[1]!.reject(new Error("404"));
        await settle();
        expect(latest()).toBeUndefined();
      } finally {
        dispose();
      }
    });
  });
});

describe("readyOrUndefined and settledOrUndefined", () => {
  test("avoids Suspense while pending, returns resolved values, and tracks in-place mutate updates", async () => {
    const pending: ReturnType<typeof deferred<string>>[] = [];
    await solid.createRoot(async (dispose: () => void) => {
      try {
        const [resource, { mutate, refetch }] = solid.createResource(() => {
          const next = deferred<string>();
          pending.push(next);
          return next.promise;
        });

        let fallbackCount = 0;
        let ready!: () => string | undefined;
        let settled!: () => string | undefined;

        const Reader = () => {
          ready = solid.createMemo(() => readyOrUndefined(resource));
          settled = solid.createMemo(() => settledOrUndefined(resource));
          return () => `${ready() ?? "none"}|${settled() ?? "none"}`;
        };

        const view = solid.children(() =>
          solid.Suspense({
            get fallback() {
              fallbackCount += 1;
              return "suspended";
            },
            get children() {
              return solid.createComponent(Reader, {});
            },
          }),
        );

        // (a) Pending: both return undefined without triggering a surrounding Suspense fallback.
        expect(resource.state).toBe("pending");
        expect(view()).toBe("none|none");
        expect(ready()).toBeUndefined();
        expect(settled()).toBeUndefined();
        expect(fallbackCount).toBe(0);

        // Control check: an unguarded `.latest` read while pending DOES trigger Suspense.
        solid.createRoot((disposeControl: () => void) => {
          try {
            let controlFallbackCount = 0;
            const ControlReader = () => {
              const raw = solid.createMemo(() => resource.latest);
              return () => raw() ?? "none";
            };
            const controlView = solid.children(() =>
              solid.Suspense({
                get fallback() {
                  controlFallbackCount += 1;
                  return "suspended";
                },
                get children() {
                  return solid.createComponent(ControlReader, {});
                },
              }),
            );
            expect(controlView()).toBe("suspended");
            expect(controlFallbackCount).toBe(1);
          } finally {
            disposeControl();
          }
        });

        // (b) Resolved: both return the resolved value while Suspense stays resolved.
        pending[0]!.resolve("initial");
        await settle();
        expect(resource.state).toBe("ready");
        expect(ready()).toBe("initial");
        expect(settled()).toBe("initial");
        expect(view()).toBe("initial|initial");
        expect(fallbackCount).toBe(0);

        // (c) In-place mutate(next): reactively propagates through createMemo while state stays "ready".
        mutate("mutated");
        expect(resource.state).toBe("ready");
        expect(ready()).toBe("mutated");
        expect(settled()).toBe("mutated");
        expect(view()).toBe("mutated|mutated");
        expect(fallbackCount).toBe(0);

        // Refetch keeps settledOrUndefined reactive without suspending, and clears readyOrUndefined until ready.
        refetch();
        expect(resource.state).toBe("refreshing");
        expect(ready()).toBeUndefined();
        expect(settled()).toBe("mutated");
        expect(view()).toBe("none|mutated");
        expect(fallbackCount).toBe(0);

        mutate("mutated-refreshing");
        expect(resource.state).toBe("refreshing");
        expect(settled()).toBe("mutated-refreshing");
        expect(view()).toBe("none|mutated-refreshing");
        expect(fallbackCount).toBe(0);

        pending[1]!.resolve("refreshed");
        await settle();
        expect(resource.state).toBe("ready");
        expect(ready()).toBe("refreshed");
        expect(settled()).toBe("refreshed");
        expect(view()).toBe("refreshed|refreshed");
        expect(fallbackCount).toBe(0);
      } finally {
        dispose();
      }
    });
  });
});
