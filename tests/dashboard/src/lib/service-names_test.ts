import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";

if (process.env.SERVICE_NAMES_BROWSER_RUNNER !== "1") {
  test("createServiceNames abort and retirement recovery (browser Solid runtime)", async () => {
    const child = Bun.spawn(
      [process.execPath, "test", "--conditions=browser", import.meta.path],
      {
        env: { ...process.env, SERVICE_NAMES_BROWSER_RUNNER: "1" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
        killSignal: "SIGKILL",
      },
    );
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ exitCode, stdout, stderr }).toMatchObject({ exitCode: 0 });
    expect(stderr).toContain("4 pass");
    expect(stderr).toContain("0 fail");
  }, 15_000);
} else {
  const solid = await import(
    resolve(
      import.meta.dir,
      "../../../../dashboard/node_modules/solid-js/dist/solid.js",
    )
  );
  const { createServiceNames } = await import(
    "../../../../dashboard/src/lib/service-names.ts"
  );
  const { resetAppOwnershipCache } = await import(
    "../../../../dashboard/src/lib/control-api.ts"
  );

  describe("createServiceNames abort and retirement recovery", () => {
    test("aborting an in-flight include releases loading so a subsequent live scope resolves names", async () => {
      const realFetch = globalThis.fetch;
      let dispose: (() => void) | undefined;
      try {
        resetAppOwnershipCache();
        let calls = 0;
        const serviceNames = solid.createRoot((d: () => void) => {
          dispose = d;
          return createServiceNames(
            () => "ws_1",
            () => "ja",
          );
        });

        const controllerA = new AbortController();
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const path = String(input);
          if (!path.startsWith("/api/v1/apps")) {
            throw new Error(`unexpected ${path}`);
          }
          calls += 1;
          if (calls === 1) {
            return await new Promise<Response>((_resolve, reject) => {
              const onAbort = () =>
                reject(new DOMException("Aborted", "AbortError"));
              if (init?.signal?.aborted) {
                onAbort();
                return;
              }
              init?.signal?.addEventListener("abort", onAbort, { once: true });
            });
          }
          return Response.json({
            apps: [
              {
                capsuleId: "cap_1",
                role: "owner",
                name: "notes",
                displayName: { ja: "朝のノート", en: "Morning Notes" },
              },
            ],
          });
        }) as typeof fetch;

        const first = serviceNames.include(["cap_1"], {
          signal: controllerA.signal,
          isCurrent: () => true,
          temporary: () => true,
        });
        expect(serviceNames.loading()).toBe(true);
        controllerA.abort();
        await first;

        expect(serviceNames.loading()).toBe(false);
        expect(serviceNames.names().size).toBe(0);

        const controllerB = new AbortController();
        await serviceNames.include(["cap_1"], {
          signal: controllerB.signal,
          isCurrent: () => true,
          temporary: () => true,
        });
        expect(serviceNames.loading()).toBe(false);
        expect(serviceNames.names().get("cap_1")).toBe("朝のノート");
        expect(calls).toBe(2);
      } finally {
        dispose?.();
        resetAppOwnershipCache();
        globalThis.fetch = realFetch;
      }
    });

    test("retiring scopeA via isCurrent() releases loading even if the in-flight request resolves", async () => {
      const realFetch = globalThis.fetch;
      let dispose: (() => void) | undefined;
      try {
        resetAppOwnershipCache();
        let calls = 0;
        let releaseFirst!: () => void;
        const serviceNames = solid.createRoot((d: () => void) => {
          dispose = d;
          return createServiceNames(
            () => "ws_1",
            () => "en",
          );
        });

        globalThis.fetch = (async (input: RequestInfo | URL) => {
          const path = String(input);
          if (!path.startsWith("/api/v1/apps")) {
            throw new Error(`unexpected ${path}`);
          }
          calls += 1;
          if (calls === 1) {
            await new Promise<void>((resolve) => {
              releaseFirst = resolve;
            });
          }
          return Response.json({
            apps: [
              {
                capsuleId: "cap_1",
                role: "owner",
                name: "notes",
                displayName: { ja: "朝のノート", en: "Morning Notes" },
              },
            ],
          });
        }) as typeof fetch;

        let scopeACurrent = true;
        const first = serviceNames.include(["cap_1"], {
          signal: new AbortController().signal,
          isCurrent: () => scopeACurrent,
          temporary: () => true,
        });
        expect(serviceNames.loading()).toBe(true);
        scopeACurrent = false;
        releaseFirst();
        await first;

        expect(serviceNames.loading()).toBe(false);
        expect(serviceNames.names().size).toBe(0);

        await serviceNames.include(["cap_1"], {
          signal: new AbortController().signal,
          isCurrent: () => true,
          temporary: () => true,
        });
        expect(serviceNames.loading()).toBe(false);
        expect(serviceNames.names().get("cap_1")).toBe("Morning Notes");
        expect(calls).toBe(2);
      } finally {
        dispose?.();
        resetAppOwnershipCache();
        globalThis.fetch = realFetch;
      }
    });

    test("aborting a retry restores retryable failed phase instead of locking in retrying", async () => {
      const realFetch = globalThis.fetch;
      let dispose: (() => void) | undefined;
      try {
        resetAppOwnershipCache();
        let calls = 0;
        const serviceNames = solid.createRoot((d: () => void) => {
          dispose = d;
          return createServiceNames(
            () => "ws_1",
            () => "en",
          );
        });

        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const path = String(input);
          if (!path.startsWith("/api/v1/apps")) {
            throw new Error(`unexpected ${path}`);
          }
          calls += 1;
          if (calls === 1) {
            return Response.json(
              { error: { code: "service_unavailable", message: "try later" } },
              { status: 503 },
            );
          }
          if (calls === 2) {
            return await new Promise<Response>((_resolve, reject) => {
              const onAbort = () =>
                reject(new DOMException("Aborted", "AbortError"));
              if (init?.signal?.aborted) {
                onAbort();
                return;
              }
              init?.signal?.addEventListener("abort", onAbort, { once: true });
            });
          }
          return Response.json({
            apps: [
              {
                capsuleId: "cap_1",
                role: "owner",
                name: "notes",
                displayName: { ja: "朝のノート", en: "Morning Notes" },
              },
            ],
          });
        }) as typeof fetch;

        await serviceNames.include(["cap_1"], {
          signal: new AbortController().signal,
          isCurrent: () => true,
          temporary: () => true,
        });
        expect(serviceNames.loading()).toBe(false);
        expect(serviceNames.retryable()).toBe(true);

        const retryController = new AbortController();
        const abortedRetry = serviceNames.include(
          ["cap_1"],
          {
            signal: retryController.signal,
            isCurrent: () => true,
            temporary: () => true,
          },
          true,
        );
        expect(serviceNames.loading()).toBe(true);
        retryController.abort();
        await abortedRetry;

        expect(serviceNames.loading()).toBe(false);
        expect(serviceNames.retryable()).toBe(true);

        await serviceNames.include(
          ["cap_1"],
          {
            signal: new AbortController().signal,
            isCurrent: () => true,
            temporary: () => true,
          },
          true,
        );
        expect(serviceNames.loading()).toBe(false);
        expect(serviceNames.retryable()).toBe(false);
        expect(serviceNames.names().get("cap_1")).toBe("Morning Notes");
        expect(calls).toBe(3);
      } finally {
        dispose?.();
        resetAppOwnershipCache();
        globalThis.fetch = realFetch;
      }
    });

    test("stale generation unwinding after clear() does not overwrite the new generation's loading state", async () => {
      const realFetch = globalThis.fetch;
      let dispose: (() => void) | undefined;
      try {
        resetAppOwnershipCache();
        let calls = 0;
        let releaseSecond!: () => void;
        const serviceNames = solid.createRoot((d: () => void) => {
          dispose = d;
          return createServiceNames(
            () => "ws_1",
            () => "en",
          );
        });

        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const path = String(input);
          if (!path.startsWith("/api/v1/apps")) {
            throw new Error(`unexpected ${path}`);
          }
          calls += 1;
          if (calls === 1) {
            return await new Promise<Response>((_resolve, reject) => {
              const onAbort = () =>
                reject(new DOMException("Aborted", "AbortError"));
              if (init?.signal?.aborted) {
                onAbort();
                return;
              }
              init?.signal?.addEventListener("abort", onAbort, { once: true });
            });
          }
          await new Promise<void>((resolve) => {
            releaseSecond = resolve;
          });
          return Response.json({
            apps: [
              {
                capsuleId: "cap_2",
                role: "owner",
                name: "mail",
                displayName: { ja: "メール", en: "Mail" },
              },
            ],
          });
        }) as typeof fetch;

        const controllerA = new AbortController();
        const first = serviceNames.include(["cap_1"], {
          signal: controllerA.signal,
          isCurrent: () => true,
          temporary: () => true,
        });
        expect(serviceNames.loading()).toBe(true);

        serviceNames.clear();
        const second = serviceNames.include(["cap_2"], {
          signal: new AbortController().signal,
          isCurrent: () => true,
          temporary: () => true,
        });
        expect(serviceNames.loading()).toBe(true);

        controllerA.abort();
        await first;
        // The retired generation must not clear the active second generation's loading flag.
        expect(serviceNames.loading()).toBe(true);

        releaseSecond();
        await second;
        expect(serviceNames.loading()).toBe(false);
        expect(serviceNames.names().get("cap_2")).toBe("Mail");
      } finally {
        dispose?.();
        resetAppOwnershipCache();
        globalThis.fetch = realFetch;
      }
    });
  });
}
