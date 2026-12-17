import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import * as sessionModule from "../../../../../../../dashboard/src/views/account/lib/session.ts";
import * as preflightModule from "../../../../../../../dashboard/src/lib/shared-auth-session-preflight.ts";
import * as hostedBrowserLoginModule from "../../../../../../../dashboard/src/lib/hosted-browser-login.ts";
import * as signInRedirectModule from "../../../../../../../dashboard/src/lib/sign-in-redirect.ts";
import * as appUrlModule from "../../../../../../../dashboard/src/lib/app-url.ts";

const source = readFileSync(
  new URL(
    "../../../../../../../dashboard/src/views/account/components/auth/AuthGuard.tsx",
    import.meta.url,
  ),
  "utf8",
);

const root = resolve(import.meta.dir, "../../../../../../..");
const dashboardDir = resolve(root, "dashboard");
const realFetch = globalThis.fetch;
const realDateNow = Date.now;
const realLocationDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  "location",
);
const realNavigatorDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  "navigator",
);
const realWindowDescriptor = Object.getOwnPropertyDescriptor(
  globalThis,
  "window",
);

function restoreGlobals(): void {
  globalThis.fetch = realFetch;
  for (const [key, descriptor] of [
    ["location", realLocationDescriptor],
    ["navigator", realNavigatorDescriptor],
    ["window", realWindowDescriptor],
  ] as const) {
    if (descriptor) {
      Object.defineProperty(globalThis, key, descriptor);
    } else {
      Reflect.deleteProperty(globalThis, key);
    }
  }
}

function installBrowserMocks() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const navigations: Array<{ readonly mode: "assign" | "replace"; readonly url: string }> = [];
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(listener);
      },
      removeEventListener: (
        type: string,
        listener: (event: unknown) => void,
      ) => {
        listeners.get(type)?.delete(listener);
      },
      location: {
        assign: (url: string) => navigations.push({ mode: "assign", url }),
        replace: (url: string) => navigations.push({ mode: "replace", url }),
      },
    },
  });
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: {
      pathname: "/apps/cap_1",
      search: "",
      hash: "",
      assign: (url: string) => navigations.push({ mode: "assign", url }),
      replace: (url: string) => navigations.push({ mode: "replace", url }),
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      locks: {
        request: (
          _name: string,
          _options: LockOptions,
          callback: () => Promise<unknown>,
        ) => Promise.resolve().then(callback),
      },
    },
  });
  return {
    navigations,
    dispatch(type: string, event: Record<string, unknown>) {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener(event);
      }
    },
    listenerCount(type: string): number {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

async function flushAsync(turns = 5): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}

function unwrapSolidValue(value: unknown): unknown {
  let current = value;
  while (typeof current === "function") {
    current = (current as () => unknown)();
  }
  return current;
}

async function compileAuthGuardForTest(
  solid: typeof import("solid-js"),
  options?: {
    readonly loadHostedLogin?: () => Promise<typeof hostedBrowserLoginModule>;
  },
) {
  const babel = (
    await import(resolve(dashboardDir, "node_modules/@babel/core/lib/index.js"))
  ).default;
  const solidPreset = (
    await import(resolve(dashboardDir, "node_modules/babel-preset-solid/index.js"))
  ).default;
  const jsWithJsx = ts.transpileModule(source, {
    compilerOptions: {
      jsx: ts.JsxEmit.Preserve,
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
    },
  }).outputText;
  const compiled = babel.transformSync(jsWithJsx, {
    filename: "AuthGuard.jsx",
    presets: [[solidPreset, { generate: "dom" }]],
  });
  if (!compiled?.code) {
    throw new Error("Failed to compile AuthGuard.tsx with babel-preset-solid");
  }
  const importBindings: Record<string, string> = {
    "solid-js/web": "__solidWeb",
    "solid-js": "__solid",
    "@solidjs/router": "__router",
    "../../lib/session.ts": "__session",
    "../../../../i18n/index.ts": "__i18n",
    "../../../../components/ui/Button.tsx": "__button",
    "../../../../lib/shared-auth-session-preflight.ts": "__preflight",
    "../../../../lib/hosted-browser-login.ts": "__hostedLogin",
    "../../../../lib/sign-in-redirect.ts": "__signInRedirect",
    "../../../../lib/app-url.ts": "__appUrl",
  };
  const rewritten = compiled.code
    .replaceAll(
      /^import\s+\{([^}]+)\}\s+from\s+"([^"]+)";$/gmu,
      (_m: string, names: string, specifier: string) => {
        const binding = importBindings[specifier];
        if (!binding) throw new Error(`Unexpected import: ${specifier}`);
        return `const { ${names.replaceAll(/\bas\b/gu, ":")} } = ${binding};`;
      },
    )
    .replaceAll(
      /^import\s+([A-Za-z0-9_$]+)\s+from\s+"([^"]+)";$/gmu,
      (_m: string, name: string, specifier: string) => {
        const binding = importBindings[specifier];
        if (!binding) throw new Error(`Unexpected default import: ${specifier}`);
        return `const ${name} = ${binding};`;
      },
    )
    .replaceAll(
      /import\("([^"]+)"\)/gu,
      (_m: string, specifier: string) => {
        if (specifier === "../../../../lib/hosted-browser-login.ts") {
          return "__loadHostedLogin()";
        }
        const binding = importBindings[specifier];
        if (!binding) throw new Error(`Unexpected dynamic import: ${specifier}`);
        return `Promise.resolve(${binding})`;
      },
    )
    .replaceAll(/^export default function AuthGuard/gmu, "function AuthGuard");

  const solidWeb = {
    template: (html: string) => () => ({ html }),
    createComponent: <P, R>(comp: (props: P) => R, props: P) => comp(props),
    memo: <T,>(fn: () => T) => solid.createMemo(fn),
    effect: (fn: () => void) => solid.createEffect(fn),
    setAttribute: () => {},
    insert: () => {},
  };
  const router = {
    useLocation: () => ({ pathname: "/apps/cap_1", search: "", hash: "" }),
    useNavigate: () => () => {},
  };
  const i18n = { t: (key: string) => key };
  const Button = () => ({ button: true });

  const loadHostedLogin =
    options?.loadHostedLogin ?? (() => Promise.resolve(hostedBrowserLoginModule));

  return new Function(
    "__solidWeb",
    "__solid",
    "__router",
    "__session",
    "__i18n",
    "__button",
    "__preflight",
    "__hostedLogin",
    "__signInRedirect",
    "__appUrl",
    "__loadHostedLogin",
    `${rewritten}\nreturn AuthGuard;`,
  )(
    solidWeb,
    solid,
    router,
    sessionModule,
    i18n,
    Button,
    preflightModule,
    hostedBrowserLoginModule,
    signInRedirectModule,
    appUrlModule,
    loadHostedLogin,
  ) as (props: {
    children: (session: () => sessionModule.SessionRecord) => unknown;
  }) => unknown;
}

describe("AuthGuard session failure boundary", () => {
  test("the synchronous first read and mount share the initial preflight request", () => {
    expect(source).toContain("  initialSessionOptions,");
    expect(source).toMatch(/const cached = readSessionState\(initialSessionOptions[),]/u);
    const mountBranch = source.slice(
      source.indexOf("onMount(() =>"),
      source.indexOf("const off = onSessionStateChange"),
    );
    expect(mountBranch).toContain("refreshSessionState(initialSessionOptions)");
    const retryBranch = source.slice(
      source.indexOf("const retrySession"),
      source.indexOf("onMount(() =>"),
    );
    expect(retryBranch).toContain("refreshSessionState(initialSessionOptions)");
  });

  test("renders maintenance/error states through the existing auth panel", () => {
    expect(source).toContain("onSessionStateChange");
    expect(source).toContain('state() === "maintenance" || state() === "error"');
    expect(source).toContain('<main class="auth-page">');
    expect(source).toContain('<div class="auth-page">');
    expect(source).toContain("insideMain?: boolean;");
    expect(source).toContain("props.insideMain ?");
    expect(source).toContain('<div class="sign-in-panel notfound-panel">');
    expect(source).toContain('t("auth.sessionMaintenanceTitle")');
    expect(source).toContain('t("errorBoundary.title")');
    expect(source).toContain('{t("common.retry")}');
  });

  test("only unauthenticated state redirects to sign-in", () => {
    const failureBranch = source.slice(
      source.indexOf('setState(next.kind);'),
      source.indexOf('const retrySession'),
    );
    expect(failureBranch).toContain('next.kind === "unauthenticated"');
    expect(failureBranch).toContain("redirectToSignIn(preserveReturn)");
    expect(failureBranch).not.toContain('next.kind === "maintenance"');
    expect(failureBranch).not.toContain('next.kind === "error"');
  });

  test("registers and cleans up a bfcache pageshow handler inside onMount", () => {
    const mountBranch = source.slice(
      source.indexOf("onMount(() =>"),
      source.indexOf("const off = onSessionStateChange"),
    );
    expect(mountBranch).toContain('typeof window !== "undefined"');
    expect(mountBranch).toContain('window.addEventListener("pageshow", onPageShow)');
    expect(mountBranch).toContain('window.removeEventListener("pageshow", onPageShow)');
    expect(mountBranch).toContain("if (!event.persisted || !redirectingToLogin()) return;");
    expect(mountBranch).toContain("setRedirectingToLogin(false);");
    expect(mountBranch).toContain("retrySession();");
  });
});

describe("AuthGuard bfcache pageshow recovery", () => {
  let disposeGuard: (() => void) | undefined;

  afterEach(() => {
    disposeGuard?.();
    disposeGuard = undefined;
    Date.now = realDateNow;
    globalThis.fetch = (async () => new Response(null, { status: 204 })) as typeof fetch;
    sessionModule.clearSession();
    hostedBrowserLoginModule.resetHostedBrowserLoginForTest();
    preflightModule.clearSharedAuthSessionPreflight();
    restoreGlobals();
  });

  test("persisted pageshow clears redirectingToLogin, re-checks session, recovers out of spinner, and cleans up on unmount", async () => {
    const solid = (await import(
      resolve(dashboardDir, "node_modules/solid-js/dist/solid.js")
    )) as typeof import("solid-js");
    const AuthGuard = await compileAuthGuardForTest(solid);

    const env = installBrowserMocks();
    // Ensure any cached session snapshot from another test file in the same
    // process is treated as expired before AuthGuard's initial read.
    const expiredNow = realDateNow() + 60_000;
    Date.now = () => expiredNow;
    let authenticated = false;
    let sessionChecks = 0;
    let loginHandshakes = 0;
    const ISSUER_URL =
      "https://auth-staging.takos.jp/oauth/authorize?client_id=takosumi-hosted-staging-v1&state=bfcache";

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === "/auth/oidc/session") {
        sessionChecks += 1;
        return Response.json(
          { authenticated },
          { status: authenticated ? 200 : 401 },
        );
      }
      if (path.startsWith("/api/v1/dashboard/bootstrap?")) {
        if (!authenticated) {
          return Response.json({ error: "unauthenticated" }, { status: 401 });
        }
        return Response.json(
          { session: { subject: "tsub_restored" } },
          { headers: { "x-takosumi-shared-auth-read": "1" } },
        );
      }
      if (path === "/auth/oidc/login?return=%2Fapps%2Fcap_1") {
        loginHandshakes += 1;
        return Response.json({
          location: `${ISSUER_URL}&attempt=${loginHandshakes}`,
        });
      }
      throw new Error(`unexpected fetch: ${path}`);
    }) as typeof fetch;

    let rendered: unknown;
    solid.createRoot((dispose) => {
      disposeGuard = dispose;
      rendered = AuthGuard({
        children: (session) => ({ authenticatedSubject: session().subject }),
      });
    });

    await flushAsync();
    expect(sessionChecks).toBe(1);
    expect(loginHandshakes).toBe(1);
    expect(env.navigations).toEqual([
      { mode: "replace", url: `${ISSUER_URL}&attempt=1` },
    ]);
    expect(unwrapSolidValue(rendered)).toEqual({
      html: "<div class=auth-loading role=status><span class=tg-spinner aria-hidden=true>",
    });

    // Non-persisted pageshow must not re-probe or re-redirect.
    env.dispatch("pageshow", { persisted: false });
    await flushAsync();
    expect(sessionChecks).toBe(1);
    expect(loginHandshakes).toBe(1);

    // Persisted bfcache restore while still unauthenticated re-checks session
    // and starts a fresh Hosted login handshake instead of wedging on a spinner.
    env.dispatch("pageshow", { persisted: true });
    await flushAsync();
    expect(sessionChecks).toBe(2);
    expect(loginHandshakes).toBe(2);
    expect(env.navigations).toEqual([
      { mode: "replace", url: `${ISSUER_URL}&attempt=1` },
      { mode: "replace", url: `${ISSUER_URL}&attempt=2` },
    ]);

    // Persisted bfcache restore after authenticating elsewhere recovers cleanly
    // out of the spinner and renders the protected subtree without redirecting.
    authenticated = true;
    env.dispatch("pageshow", { persisted: true });
    await flushAsync();
    expect(sessionChecks).toBe(3);
    expect(loginHandshakes).toBe(2);
    expect(unwrapSolidValue(rendered)).toEqual({
      authenticatedSubject: "tsub_restored",
    });

    // Once authenticated (redirectingToLogin === false), another persisted
    // pageshow does not trigger redundant retries.
    env.dispatch("pageshow", { persisted: true });
    await flushAsync();
    expect(sessionChecks).toBe(3);
    expect(loginHandshakes).toBe(2);

    // Disposing the guard unregisters its pageshow listener cleanly.
    const listenersBeforeDispose = env.listenerCount("pageshow");
    disposeGuard?.();
    disposeGuard = undefined;
    expect(env.listenerCount("pageshow")).toBe(listenersBeforeDispose - 1);
  });

  test("suppresses stale redirect when AuthGuard unmounts while hosted-browser-login chunk is in flight", async () => {
    const solid = (await import(
      resolve(dashboardDir, "node_modules/solid-js/dist/solid.js")
    )) as typeof import("solid-js");

    for (const outcome of ["resolve", "reject"] as const) {
      disposeGuard?.();
      disposeGuard = undefined;
      Date.now = realDateNow;
      globalThis.fetch = (async () => new Response(null, { status: 204 })) as typeof fetch;
      sessionModule.clearSession();
      hostedBrowserLoginModule.resetHostedBrowserLoginForTest();
      preflightModule.clearSharedAuthSessionPreflight();
      restoreGlobals();

      let importRequests = 0;
      const deferredImport =
        Promise.withResolvers<typeof hostedBrowserLoginModule>();
      const AuthGuard = await compileAuthGuardForTest(solid, {
        loadHostedLogin: () => {
          importRequests += 1;
          return deferredImport.promise;
        },
      });

      const env = installBrowserMocks();
      const expiredNow = realDateNow() + 60_000;
      Date.now = () => expiredNow;
      let loginFetches = 0;

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const path = String(input);
        if (path === "/auth/oidc/session") {
          return Response.json({ authenticated: false }, { status: 401 });
        }
        if (path.startsWith("/api/v1/dashboard/bootstrap?")) {
          return Response.json({ error: "unauthenticated" }, { status: 401 });
        }
        if (path.startsWith("/auth/oidc/login")) {
          loginFetches += 1;
          return Response.json({
            location: "https://auth-staging.takos.jp/oauth/authorize?state=unmount",
          });
        }
        throw new Error(`unexpected fetch: ${path}`);
      }) as typeof fetch;

      solid.createRoot((dispose) => {
        disposeGuard = dispose;
        AuthGuard({
          children: (session) => ({ authenticatedSubject: session().subject }),
        });
      });

      await flushAsync();
      expect(importRequests, `${outcome}: chunk import must be in flight`).toBe(1);
      expect(env.navigations, `${outcome}: before settlement`).toEqual([]);

      // Unmount AuthGuard while the lazy hosted-browser-login chunk is still loading.
      disposeGuard?.();
      disposeGuard = undefined;

      if (outcome === "resolve") {
        deferredImport.resolve(hostedBrowserLoginModule);
      } else {
        deferredImport.reject(new Error("chunk load failed"));
      }
      await flushAsync();

      expect(loginFetches, `${outcome}: must not start login after unmount`).toBe(0);
      expect(env.navigations, `${outcome}: must not navigate after unmount`).toEqual([]);
    }
  });

  test("suppresses stale redirect when cross-tab session recovery clears redirectingToLogin while chunk is in flight, and falls back when still active", async () => {
    const solid = (await import(
      resolve(dashboardDir, "node_modules/solid-js/dist/solid.js")
    )) as typeof import("solid-js");

    for (const outcome of ["resolve", "reject"] as const) {
      disposeGuard?.();
      disposeGuard = undefined;
      Date.now = realDateNow;
      globalThis.fetch = (async () => new Response(null, { status: 204 })) as typeof fetch;
      sessionModule.clearSession();
      hostedBrowserLoginModule.resetHostedBrowserLoginForTest();
      preflightModule.clearSharedAuthSessionPreflight();
      restoreGlobals();

      let importRequests = 0;
      const deferredImport =
        Promise.withResolvers<typeof hostedBrowserLoginModule>();
      const AuthGuard = await compileAuthGuardForTest(solid, {
        loadHostedLogin: () => {
          importRequests += 1;
          return deferredImport.promise;
        },
      });

      const env = installBrowserMocks();
      const expiredNow = realDateNow() + 60_000;
      Date.now = () => expiredNow;
      let authenticated = false;
      let loginFetches = 0;

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const path = String(input);
        if (path === "/auth/oidc/session") {
          return Response.json(
            { authenticated },
            { status: authenticated ? 200 : 401 },
          );
        }
        if (path.startsWith("/api/v1/dashboard/bootstrap?")) {
          if (!authenticated) {
            return Response.json({ error: "unauthenticated" }, { status: 401 });
          }
          return Response.json(
            { session: { subject: "tsub_recovered" } },
            { headers: { "x-takosumi-shared-auth-read": "1" } },
          );
        }
        if (path.startsWith("/auth/oidc/login")) {
          loginFetches += 1;
          return Response.json({
            location: "https://auth-staging.takos.jp/oauth/authorize?state=recovered",
          });
        }
        throw new Error(`unexpected fetch: ${path}`);
      }) as typeof fetch;

      let rendered: unknown;
      solid.createRoot((dispose) => {
        disposeGuard = dispose;
        rendered = AuthGuard({
          children: (session) => ({ authenticatedSubject: session().subject }),
        });
      });

      await flushAsync();
      expect(importRequests, `${outcome}: chunk import must be in flight`).toBe(1);
      expect(env.navigations).toEqual([]);

      // Simulate cross-tab/background session recovery delivering an authenticated
      // session before the hosted-browser-login chunk finishes loading.
      authenticated = true;
      await sessionModule.refreshSessionState(sessionModule.initialSessionOptions);
      await flushAsync();
      expect(unwrapSolidValue(rendered)).toEqual({
        authenticatedSubject: "tsub_recovered",
      });

      if (outcome === "resolve") {
        deferredImport.resolve(hostedBrowserLoginModule);
      } else {
        deferredImport.reject(new Error("chunk load failed"));
      }
      await flushAsync();

      expect(loginFetches, `${outcome}: must not start login after recovery`).toBe(0);
      expect(env.navigations, `${outcome}: must not navigate after recovery`).toEqual([]);
    }

    // Contrast: when AuthGuard stays mounted and redirectingToLogin() remains true,
    // a dynamic-import rejection falls back cleanly to window.location.assign(target).
    disposeGuard?.();
    disposeGuard = undefined;
    Date.now = realDateNow;
    globalThis.fetch = (async () => new Response(null, { status: 204 })) as typeof fetch;
    sessionModule.clearSession();
    hostedBrowserLoginModule.resetHostedBrowserLoginForTest();
    preflightModule.clearSharedAuthSessionPreflight();
    restoreGlobals();

    let rejectImportRequests = 0;
    const AuthGuardReject = await compileAuthGuardForTest(solid, {
      loadHostedLogin: () => {
        rejectImportRequests += 1;
        return Promise.reject(new Error("chunk load failed"));
      },
    });
    const env = installBrowserMocks();
    const expiredNow = realDateNow() + 60_000;
    Date.now = () => expiredNow;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === "/auth/oidc/session") {
        return Response.json({ authenticated: false }, { status: 401 });
      }
      if (path.startsWith("/api/v1/dashboard/bootstrap?")) {
        return Response.json({ error: "unauthenticated" }, { status: 401 });
      }
      throw new Error(`unexpected fetch: ${path}`);
    }) as typeof fetch;

    solid.createRoot((dispose) => {
      disposeGuard = dispose;
      AuthGuardReject({
        children: (session) => ({ authenticatedSubject: session().subject }),
      });
    });

    await flushAsync();
    expect(rejectImportRequests).toBe(1);
    expect(env.navigations).toEqual([
      { mode: "assign", url: "/sign-in?return=%2Fapps%2Fcap_1" },
    ]);
  });
});
