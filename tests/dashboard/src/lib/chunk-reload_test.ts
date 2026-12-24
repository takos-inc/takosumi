import { describe, expect, test } from "bun:test";
import { routeModule } from "../../../../dashboard/src/lib/route-module.ts";
import { isLikelyStaleAssetError } from "../../../../dashboard/src/lib/chunk-reload.ts";

describe("stale asset reload detection", () => {
  test("detects Vite dynamic import failures", () => {
    expect(
      isLikelyStaleAssetError(
        new TypeError(
          "Failed to fetch dynamically imported module: https://app.takosumi.com/assets/NewAppView-old.js",
        ),
      ),
    ).toBe(true);
  });

  test("detects stale module responses served as HTML", () => {
    expect(
      isLikelyStaleAssetError(
        'Failed to load module script: Expected a JavaScript-or-Wasm module script but the server responded with a MIME type of "text/html".',
      ),
    ).toBe(true);
  });

  test("ignores ordinary application errors", () => {
    expect(isLikelyStaleAssetError(new Error("Select a Workspace."))).toBe(
      false,
    );
  });
});

describe("concurrent route loads", () => {
  test("an independent preparation failure does not restart a pending import", async () => {
    const view = Promise.withResolvers<string>();
    let imports = 0, preparations = 0;
    const load = routeModule(
      () => ++imports === 1 ? view.promise : Promise.resolve("next"),
      async () => {
        if (++preparations === 1) throw new Error("dictionary unavailable");
      },
    );
    await expect(load()).rejects.toThrow("dictionary unavailable");
    const mounting = load();
    view.resolve("styled");
    expect(await mounting).toBe("styled");
    expect({ imports, preparations }).toEqual({ imports: 1, preparations: 2 });
    expect(await load()).toBe("next");
  });

  test("a failed import rejects both callers and can be retried", async () => {
    const view = Promise.withResolvers<string>();
    let imports = 0;
    const load = routeModule(() => ++imports === 1 ? view.promise : Promise.resolve("retry"));
    const waiting = Promise.allSettled([load(), load()]);
    const error = new Error("missing stylesheet");
    view.reject(error);
    expect(await waiting).toEqual([
      { status: "rejected", reason: error },
      { status: "rejected", reason: error },
    ]);
    expect(await load()).toBe("retry");
    expect(imports).toBe(2);
  });
});
