import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Resource } from "solid-js";
import { latestOrUndefined } from "../../../../dashboard/src/lib/resource-read.ts";

const root = resolve(import.meta.dir, "../../../../dashboard/src");

/** A resource double with solid-js 1.9's `latest` semantics. */
function fakeResource<T>(state: {
  readonly value?: T;
  readonly error?: unknown;
  readonly loading?: boolean;
}): Resource<T> {
  const read = () => {
    if (state.error !== undefined && !state.loading) throw state.error;
    return state.value as T;
  };
  return Object.defineProperties(read, {
    error: { get: () => state.error },
    loading: { get: () => state.loading ?? false },
    latest: { get: read },
  }) as unknown as Resource<T>;
}

describe("latestOrUndefined", () => {
  test("returns the value of a healthy resource", () => {
    expect(latestOrUndefined(fakeResource({ value: 7 }))).toBe(7);
  });

  test("returns undefined where `latest` would throw", () => {
    const failed = fakeResource<number>({
      value: 7,
      error: new Error("503"),
    });
    expect(() => failed.latest).toThrow("503");
    expect(latestOrUndefined(failed)).toBeUndefined();
  });

  test("keeps the previous value while a refetch after a failure is in flight", () => {
    expect(
      latestOrUndefined(
        fakeResource({ value: 7, error: new Error("503"), loading: true }),
      ),
    ).toBe(7);
  });
});

describe("page errors stay inside the page", () => {
  const read = (path: string) => readFileSync(resolve(root, path), "utf8");

  test("the shell wraps page content, not the chrome, in the route boundary", () => {
    const shell = read("views/account/components/shell/AppShell.tsx");
    const content = shell.slice(shell.indexOf("<RouteErrorBoundary>"));
    expect(content.indexOf("{props.children}")).toBeGreaterThan(0);
    expect(content.indexOf("</RouteErrorBoundary>")).toBeGreaterThan(
      content.indexOf("{props.children}"),
    );
    expect(shell.indexOf("<Sidebar />")).toBeLessThan(
      shell.indexOf("<RouteErrorBoundary>"),
    );
  });

  test("unexpected install readiness errors still fail closed by throwing", () => {
    // The readiness fetcher maps ordinary read failures to `read-failed` and
    // rethrows anything else ON PURPOSE, so the page boundary — not an Open
    // link — handles an install whose readiness is unknown.
    const source = read("views/new/InstallExecution.tsx");
    expect(source).toContain("const result = readiness.latest;");
    expect(source).not.toContain("latestOrUndefined(readiness)");
  });

  test("the route boundary resets on navigation and recovers stale chunks", () => {
    const boundary = read("components/RouteErrorBoundary.tsx");
    expect(boundary).toContain("() => `${location.pathname}${location.search}`");
    expect(boundary).toContain("props.reset()");
    // Only the outer route may opt into a verified replacement build. A
    // navigation away must cancel that check before it can reload the page.
    expect(boundary).toContain("reloadForStaleAsset(props.error, replacementEntryAvailable)");
    expect(boundary).toContain('from "../lib/retired-route-entry.ts"');
    expect(boundary).toContain("cancelDashboardRecovery(props.error)");
    const rootBoundary = read("components/ErrorBoundary.tsx");
    expect(rootBoundary).toContain("reloadForStaleAsset(err)");
    expect(rootBoundary).not.toContain("replacementEntryAvailable");
    expect(rootBoundary).toContain("createOfflineState()");
    expect(rootBoundary).toContain("props.err instanceof OfflineRouteError");
    expect(rootBoundary).toContain("cancelDashboardRecovery(props.err)");
    expect(rootBoundary).toContain('t(offline() ? "common.startupOffline" : "errorBoundary.body")');
    expect(rootBoundary).toContain('t("errorBoundary.tryAgain")');
    expect(rootBoundary).toContain("props.reset()");
    expect(rootBoundary).toContain("disabled={offline()}");
    expect(rootBoundary).toContain(
      'aria-disabled={offline() || checkingDashboardAsset(props.err) ? "true" : undefined}',
    );
    expect(rootBoundary).toContain(
      'aria-busy={checkingDashboardAsset(props.err) ? "true" : undefined}',
    );
    expect(rootBoundary).toContain("if (!offline() && !checkingDashboardAsset(props.err))");
  });

  test("DeferredSettings resets its error fallback when reopened across open cycles", async () => {
    const deferred = read("components/DeferredSettings.tsx");
    expect(deferred).toContain("() => Boolean(props.open)");
    expect(deferred).toContain("if (open && !staleAsset && !offline()) props.retry();");
    expect(deferred).toContain("{ defer: true }");

    // Exercise the exact SolidJS ErrorBoundary + deferred open-cycle reset
    // contract against Solid's browser reactive runtime: closing while errored
    // does not retry in a loop, and reopening resets the boundary so a
    // recovered child renders.
    const solid = await import(
      resolve(import.meta.dir, "../../../../dashboard/node_modules/solid-js/dist/solid.js")
    );
    let attempts = 0;
    let shouldFail = true;
    const { view, setOpen, dispose } = solid.createRoot((cleanup: () => void) => {
      const [open, setOpen] = solid.createSignal(true);
      const view = solid.ErrorBoundary({
        fallback: (_error: unknown, retry: () => void) => {
          solid.createEffect(
            solid.on(
              () => Boolean(open()),
              (isOpen: boolean) => {
                if (isOpen) retry();
              },
              { defer: true },
            ),
          );
          return "fallback";
        },
        get children() {
          attempts++;
          if (shouldFail) throw new Error("offline");
          return "recovered";
        },
      }) as () => unknown;
      return { view, setOpen, dispose: cleanup };
    });

    try {
      expect(view()).toBe("fallback");
      expect(attempts).toBe(1);

      // Closing while errored stays idle (no background retry loop).
      setOpen(false);
      expect(view()).toBe("fallback");
      expect(attempts).toBe(1);

      // Reopening while still offline fails once without looping.
      setOpen(true);
      expect(view()).toBe("fallback");
      expect(attempts).toBe(2);

      // Closing and reopening after recovery resets the boundary and renders.
      setOpen(false);
      expect(attempts).toBe(2);
      shouldFail = false;
      setOpen(true);
      expect(view()).toBe("recovered");
      expect(attempts).toBe(3);
    } finally {
      dispose();
    }
  });

  test("detail views read their primary resource without throwing", () => {
    // Raw `x.latest` / `x()` reads rethrow once a load fails, which skipped
    // these views' own not-found / retry states. Mentions inside backticks
    // (comments) are fine.
    const cases: readonly (readonly [string, string])[] = [
      ["views/runs/RunView.tsx", "run"],
      ["views/runs/RunView.tsx", "capsule"],
      ["views/new/InstallExecution.tsx", "run"],
      ["views/app/app-management-reads.ts", "context"],
      ["views/app/app-management-reads.ts", "appView"],
      ["views/app/AppManagePage.tsx", "context"],
      ["views/app/AppManagePage.tsx", "appView"],
    ];
    for (const [file, name] of cases) {
      const source = read(file);
      const raw = new RegExp(`(?<![\\w.\`])${name}(?:\\.latest\\b|\\(\\))(?!\`)`, "u");
      expect({ file, name, raw: raw.exec(source)?.[0] }).toEqual({
        file,
        name,
        raw: undefined,
      });
    }
  });
});
