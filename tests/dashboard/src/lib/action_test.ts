/**
 * Client-mode SolidJS behavioral tests for createAction:
 * - Invocation-token guard prevents stale settled/rejected promises from
 *   overwriting state after reset() or a newer invocation
 * - reset() immediately clears busy, result, error, and errorDetail
 * - onCleanup invalidates in-flight invocations when the owner disposes
 */
import { expect, mock, test } from "bun:test";
import { resolve } from "node:path";

if (Bun.env.TAKOSUMI_ACTION_TEST_CLIENT !== "1") {
  test("createAction invocation token, reset(), and cleanup guard behave deterministically under Solid client reactivity", async () => {
    const child = Bun.spawn(
      [process.execPath, "test", "--conditions=browser", import.meta.path],
      {
        env: { ...process.env, TAKOSUMI_ACTION_TEST_CLIENT: "1" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 8_000,
        killSignal: "SIGKILL",
      },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ code, stdout, stderr }).toMatchObject({ code: 0 });
    expect(stderr).toContain("4 pass");
    expect(stderr).toContain("0 fail");
  });
} else {
  mock.module("react/jsx-dev-runtime", () => ({
    Fragment: () => null,
    jsxDEV: () => null,
  }));
  const { createRoot } = await import(
    resolve(import.meta.dir, "../../../../dashboard/node_modules/solid-js/dist/solid.js")
  );
  const { createAction } = await import(
    "../../../../dashboard/src/views/account/lib/action.tsx"
  );
  const { ControlApiError } = await import(
    "../../../../dashboard/src/lib/control-api.ts"
  );

  function deferred<T>() {
    let resolveFn!: (value: T) => void;
    let rejectFn!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolveFn = res;
      rejectFn = rej;
    });
    return { promise, resolve: resolveFn, reject: rejectFn };
  }

  const flush = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };

  test("reset() clears busy/result/error and ignores stale resolved or rejected promises", async () => {
    let dispose!: () => void;
    const first = deferred<string>();
    const second = deferred<string>();
    let call = 0;

    const action = createRoot((d) => {
      dispose = d;
      return createAction(async () => {
        call += 1;
        return call === 1 ? await first.promise : await second.promise;
      });
    });

    const p1 = action.run();
    expect(action.busy()).toBe(true);

    action.reset();
    expect(action.busy()).toBe(false);
    expect(action.result()).toBeUndefined();
    expect(action.error()).toBeNull();
    expect(action.errorDetail()).toBeNull();

    // Start a second invocation while the first is still pending.
    const p2 = action.run();
    expect(action.busy()).toBe(true);

    // Late rejection from the first invocation must not overwrite the second.
    first.reject(new Error("stale failure"));
    await p1;
    await flush();
    expect(action.busy()).toBe(true);
    expect(action.error()).toBeNull();
    expect(action.result()).toBeUndefined();

    // Second invocation succeeds cleanly.
    second.resolve("fresh");
    expect(await p2).toBe("fresh");
    expect(action.busy()).toBe(false);
    expect(action.result()).toBe("fresh");
    expect(action.error()).toBeNull();
    dispose();
  });

  test("reset() after a completed action clears result and error", async () => {
    let dispose!: () => void;
    const action = createRoot((d) => {
      dispose = d;
      return createAction(async (shouldFail: boolean) => {
        if (shouldFail) {
          throw new ControlApiError(500, "internal_error", "HTTP 500 Internal Server Error");
        }
        return "ok";
      });
    });

    await action.run(false);
    expect(action.result()).toBe("ok");
    action.reset();
    expect(action.result()).toBeUndefined();

    await action.run(true);
    expect(action.error()).toBeTruthy();
    expect(action.errorDetail()).not.toBeNull();
    action.reset();
    expect(action.error()).toBeNull();
    expect(action.errorDetail()).toBeNull();
    dispose();
  });

  test("stale resolution after reset() does not populate result", async () => {
    let dispose!: () => void;
    const slow = deferred<string>();
    const action = createRoot((d) => {
      dispose = d;
      return createAction(async () => await slow.promise);
    });

    const pending = action.run();
    expect(action.busy()).toBe(true);
    action.reset();
    expect(action.busy()).toBe(false);

    slow.resolve("stale-value");
    expect(await pending).toBeUndefined();
    expect(action.result()).toBeUndefined();
    expect(action.busy()).toBe(false);
    dispose();
  });

  test("disposing the owning Solid root invalidates in-flight invocations", async () => {
    let dispose!: () => void;
    const pendingReq = deferred<string>();
    const action = createRoot((d) => {
      dispose = d;
      return createAction(async () => await pendingReq.promise);
    });

    const pending = action.run();
    expect(action.busy()).toBe(true);
    dispose();

    pendingReq.reject(new Error("after unmount"));
    await pending;
    await flush();
    expect(action.error()).toBeNull();
  });
}
