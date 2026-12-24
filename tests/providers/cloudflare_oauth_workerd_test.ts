import { afterEach, beforeAll, expect, test } from "bun:test";
import type { Miniflare } from "miniflare";
import { isolatedWorkerRuntime } from "../helpers/isolated_workerd.ts";

let workerContents: string | undefined;

interface ActiveRuntime {
  readonly runtime: Promise<Miniflare>;
  aborted: boolean;
  disposing?: Promise<void>;
}

const activeRuntimes = new Set<ActiveRuntime>();

function disposeRuntime(handle: ActiveRuntime): Promise<void> {
  return handle.disposing ??= handle.runtime.then((runtime) => runtime.dispose(), () => {});
}

async function loadWorkerContents(): Promise<string> {
  if (workerContents !== undefined) return workerContents;
  const bundle = await Bun.build({
    entrypoints: [new URL("../helpers/providers/cloudflare_oauth_worker.ts", import.meta.url).pathname],
    target: "browser", format: "esm", external: ["cloudflare:workers"],
  });
  if (!bundle.success) throw new AggregateError(bundle.logs, "OAuth workerd fixture build failed");
  workerContents = await bundle.outputs[0]!.text();
  return workerContents;
}

beforeAll(async () => {
  await loadWorkerContents();
}, 30_000);

async function waitBounded(promise: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

afterEach(async () => {
  const handles = [...activeRuntimes];
  activeRuntimes.clear();
  for (const handle of handles) handle.aborted = true;
  await Promise.all(
    handles.map((handle) =>
      waitBounded(disposeRuntime(handle).catch(() => {}), 10_000),
    ),
  );
}, 15_000);

interface Result {
  result?: { status: string };
  error?: { reason: string; message: string };
  status?: string;
  refreshes: number;
  calls: { path: string; redirect: string }[];
}

function oauthCase(scenario: string, assert: (result: Result) => void) {
  return async () => {
    const contents = await loadWorkerContents();
    const handle: ActiveRuntime = {
      // Register the pending setup as well, so a timed-out case still
      // disposes workerd if the fixture directory becomes ready later.
      runtime: isolatedWorkerRuntime({
        compatibilityDate: "2026-04-01",
        compatibilityFlags: ["nodejs_compat", "enable_request_signal"],
        modules: [{ type: "ESModule", path: "oauth-native.mjs", contents }],
      }),
      aborted: false,
    };
    activeRuntimes.add(handle);
    let primaryError: unknown;
    let hasPrimaryError = false;
    try {
      try {
        const runtime = await handle.runtime;
        if (handle.aborted) return;
        const response = await runtime.dispatchFetch(`https://fixture.test/${scenario}`);
        const result = await response.json() as Result;
        if (handle.aborted) return;
        assert(result);
      } catch (error) {
        if (handle.aborted) {
          await disposeRuntime(handle).catch(() => {});
          return;
        }
        hasPrimaryError = true;
        primaryError = error;
      }
      if (handle.aborted) {
        await disposeRuntime(handle).catch(() => {});
        return;
      }
      try {
        await disposeRuntime(handle);
      } catch (cleanup) {
        if (handle.aborted) return;
        if (hasPrimaryError) {
          throw new AggregateError(
            [primaryError, cleanup],
            "OAuth workerd fixture operation and cleanup both failed",
            { cause: primaryError },
          );
        }
        throw cleanup;
      }
      if (handle.aborted) return;
      if (hasPrimaryError) throw primaryError;
    } finally {
      activeRuntimes.delete(handle);
    }
  };
}

test("OAuth account discovery verifies through the real workerd Request API", oauthCase("verify", (result) => {
  expect(result.error).toBeUndefined();
  expect(result.result?.status).toBe("verified");
  expect(result.calls[0]).toEqual({ path: "/client/v4/accounts", redirect: "manual" });
}), 10_000);

test("OAuth renewal uses the real workerd Request API before verification", oauthCase("refresh", (result) => {
  expect(result.error).toBeUndefined();
  expect(result.result?.status).toBe("verified");
  expect(result.refreshes).toBe(1);
  expect(result.calls.find((call) => call.path === "/oauth2/token")?.redirect).toBe("manual");
}), 10_000);

test("OAuth discovery rejects redirects without following their destination", oauthCase("account-redirect", (result) => {
  expect(result.error).toBeUndefined();
  expect(result.result?.status).toBe("pending");
  expect(result.calls).toEqual([{ path: "/client/v4/accounts", redirect: "manual" }]);
}), 10_000);

test("OAuth renewal rejects redirects and never sends a second token request", oauthCase("refresh-redirect", (result) => {
  expect(result.error?.reason).toBe("provider_connection_setup_required");
  expect(result.status).toBe("pending");
  expect(result.refreshes).toBe(1);
  expect(result.calls.filter((call) => call.path === "/oauth2/token"))
    .toEqual([{ path: "/oauth2/token", redirect: "manual" }]);
}), 10_000);
