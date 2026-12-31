import { describe, expect, test } from "bun:test";
import { routeModule } from "../../../../dashboard/src/lib/route-module.ts";
import { isLikelyStaleAssetError, safeSavedInstallRecovery } from "../../../../dashboard/src/lib/chunk-reload.ts";

test("saved-attempt recovery never includes another query, fragment or mounted input", () => {
  const base = "https://app.example.test/new?installPlan=gip_0123456789abcdef";
  const allowed = new URL(base);
  expect(safeSavedInstallRecovery(allowed, base, false)).toBe(true);
  for (const href of [
    base + "&git=https%3A%2F%2Fexample.test%2Fapp.git",
    base + "#settings",
    base.replace("/new?", "/sign-in?"),
    base.replace("gip_0123456789abcdef", "gip_0123456789abcdef&installPlan=gip_aaaaaaaaaaaaaaaa"),
    base.replace("?installPlan=", "?callback=ok&installPlan="),
  ]) expect(safeSavedInstallRecovery(new URL(href), href, false), href).toBe(false);
  expect(safeSavedInstallRecovery(allowed, base, true)).toBe(false);
  expect(safeSavedInstallRecovery(allowed, "https://other.example.test/new?installPlan=gip_0123456789abcdef", false)).toBe(false);
});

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
