import { defineConfig, type Plugin } from "vite";
import solid from "vite-plugin-solid";
import { resolve } from "node:path";
import { DISCOVERY_OPTIONS, DISCOVERY_TIMEOUT_MS, PUBLIC_DISCOVERY_PATH } from "./src/lib/public-discovery.ts";
import { SHELL_ENTRY_PATH } from "./src/lib/shell-entry.ts";

// When a lazy route also needs CSS, Vite starts link downloads in parallel
// and waits only for styles. A failed JS preload can then be fetched again
// by import(), bypassing the route's single recheck and cancellation logic.
// Keep Vite's own links, CSP nonces, CSS handling and preload error path.
function waitForRoutePreloads(): Plugin {
  const enqueue = "promise = allSettled(deps.map(";
  const append = "document.head.appendChild(link);";
  let applied = false;
  return {
    name: "dashboard-route-preload",
    apply: "build",
    enforce: "pre",
    transform: {
      filter: { id: /vite\/preload-helper\.js$/u },
      handler(code, id) {
        if (id !== "\0vite/preload-helper.js") return;
        // The pinned Vite 8 helper exposes no option for waiting on JS links.
        // Fail the build if an upgrade invalidates either insertion point.
        if (code.split(enqueue).length !== 2 || code.split(append).length !== 2) {
          this.error("Review the dashboard route preload hook for this Vite version");
        }
        applied = true;
        return code.replace(enqueue, `
          const waitForScripts = deps.some(file => file.endsWith(".css"));
          ${enqueue}`).replace(append, `
          if (waitForScripts && !isCss && link.rel === "modulepreload" &&
              link.relList.supports?.("modulepreload")) {
            return new Promise((resolve, reject) => {
              const events = new AbortController();
              const finish = event => {
                events.abort();
                if (event.type === "load") resolve();
                else reject(new Error("Unable to preload module for " + link.href));
              };
              link.addEventListener("load", finish, { signal: events.signal });
              link.addEventListener("error", finish, { signal: events.signal });
              document.head.appendChild(link);
            });
          }
          ${append}`);
      },
    },
    generateBundle() {
      if (!applied) this.error("Dashboard build lacks the route preload hook");
    },
  };
}

// The optional script starts the public discovery read and hints at session
// code on signed-in routes. It never evaluates the session code or requests
// account data. The app can start independently if the script is unavailable.
function startupHints(): Plugin {
  let script: string | undefined;
  return {
    name: "dashboard-session-preload",
    apply: "build",
    enforce: "pre",
    generateBundle(_, bundle) {
      script = undefined;
      const chunks = Object.values(bundle).filter((file) => file.type === "chunk");
      const entry = chunks.find((chunk) => chunk.facadeModuleId?.endsWith("/index.html"));
      const session = chunks.find((chunk) =>
        chunk.moduleIds.some((id) => id.endsWith("/src/views/account/lib/session.ts"))
      );
      if (!entry || !session) return;

      // Vite already requests the entry's static graph on every page.
      const seen = new Set<string>();
      function collect(file: string): string[] {
        const chunk = bundle[file];
        if (chunk?.type !== "chunk" || seen.has(file)) return [];
        seen.add(file);
        return [`/${file}`, ...chunk.imports.flatMap(collect)];
      }
      collect(entry.fileName);
      const hints = collect(session.fileName);
      if (!hints.length) return;
      const source = `const hint = document.head.querySelector("script[data-takosumi-discovery]");
if (hint) {
  const signal = AbortSignal.timeout(${DISCOVERY_TIMEOUT_MS});
  const response = fetch(new URL(${JSON.stringify(PUBLIC_DISCOVERY_PATH)}, location.origin), {
    ...${JSON.stringify(DISCOVERY_OPTIONS)}, signal
  });
  hint.takosumiDiscovery = { signal, response };
  response.catch(() => {});
}
if (${SHELL_ENTRY_PATH}.test(location.pathname)) {
  for (const src of ${JSON.stringify(hints)}) {
    const link = document.createElement("link");
    link.rel = "modulepreload";
    link.crossOrigin = "anonymous";
    link.href = src;
    link.addEventListener("error", () => { link.takosumiFailedHint = src; }, { once: true });
    document.head.append(link);
  }
}`;
      const ref = this.emitFile({ type: "asset", name: "preload-session.js", source });
      script = this.getFileName(ref);
    },
    transformIndexHtml() {
      if (!script) return;
      return [{
        tag: "script",
        attrs: { type: "module", async: true, "data-takosumi-discovery": true, src: `/${script}` },
        injectTo: "head",
      }];
    },
  };
}

// Standalone build of the Takosumi dashboard SPA (account plane + Capsules
// screens). When consumed by the takos product web build, these sources are
// referenced through the `@takosumi/dashboard` vite alias instead; this config
// only governs the standalone `bun run build` / `bun run dev` that ships the
// dashboard inside the Takosumi platform worker (deploy/platform/).
export default defineConfig(({ isSsrBuild }) => ({
  plugins: [solid(), !isSsrBuild && startupHints(), !isSsrBuild && waitForRoutePreloads()],
  root: resolve(__dirname),
  resolve: {
    alias: [
      // The source entry stays synchronous for Bun/SSR and embedded consumers;
      // the standalone browser shell loads only its selected locale chunk.
      ...(!isSsrBuild
        ? [{
            find: /\/i18n\/index\.ts$/u,
            replacement: "/i18n/index.browser.ts",
          }]
        : []),
      // Account-plane contract (path builders and DTO/enum types). Imported
      // in-process via the same specifier
      // the worker uses; const/type imports are browser-safe.
      {
        find: "@takosjp/takosumi-accounts-contract",
        replacement: resolve(__dirname, "../accounts/contract/src/mod.ts"),
      },
      {
        find: "takosumi-contract/provider-env-rules",
        replacement: resolve(__dirname, "../contract/provider-env-rules.ts"),
      },
      {
        find: "takosumi-contract/redaction",
        replacement: resolve(__dirname, "../contract/redaction.ts"),
      },
      {
        find: "takosumi-contract",
        replacement: resolve(__dirname, "../contract/index.ts"),
      },
    ],
  },
  build: {
    outDir: resolve(__dirname, "dist"),
    emptyOutDir: true,
    sourcemap: false,
    // Use the bundled Vite minifier for the browser. This leaves room for
    // initial navigation recovery within the existing startup byte budget.
    minify: isSsrBuild ? "esbuild" : "oxc",
    modulePreload: {
      polyfill: false,
      // InstallView imports chunks that also use the running entry module.
      // Firefox can reject a duplicate modulepreload of that entry. Keep the
      // actual imports and all route dependencies, including their CSS.
      resolveDependencies: (_file, deps, { hostType }) =>
        hostType === "js" && !isSsrBuild
          ? deps.filter(dep => !/^assets\/startup-[\w-]{8}\.js$/u.test(dep))
          : deps,
    },
    // Avoid paying for dozens of tiny shared chunks on the first mobile
    // visit. Keep route entries, locale dictionaries and their dependencies
    // independently lazy. The embedded and SSR builds own their own graph.
    ...(!isSsrBuild && {
      rolldownOptions: {
        // The backward-compatible `control-api.ts` / `control-api-apps.ts` /
        // `control-api-connections.ts` / `control-api-runs.ts` / `app-links.ts`
        // barrels, their domain siblings (other than `control-api-core.ts`,
        // which registers the session reset callback), and the pure
        // `contract/*.ts` modules have no module-evaluation side effects, so
        // routes never pull unrelated API domains or server-only contract
        // parsers.
        treeshake: {
          moduleSideEffects: (id) =>
            !/\/dashboard\/src\/lib\/(?:control-api(?:-(?:apps(?:-(?:read|transfers|manage))?|app-view|source-read|installed-apps(?:-legacy)?|connections(?:-(?:read|manage))?|runs(?:-(?:read|manage))?|usage|notifications|write|install))?|tcs-detail|tcs-listing-identity|tcs-servers-manage|app-links|state-version-readiness|sign-in-redirect)\.ts$/u.test(id) &&
            !/\/contract\/[^/]+\.ts$/u.test(id),
        },
        output: {
          // Give every i18n slice chunk a unique `ja-<slice>` / `en-<slice>`
          // prefix so Rolldown never appends a 9th disambiguator digit onto
          // the 8-char hash (required by DASHBOARD_HASHED_ASSET_REQUEST_PATTERN)
          // while keeping `/assets/ja-*.js` and `/assets/en-*.js` patterns intact.
          chunkFileNames(chunkInfo) {
            const i18nMatch = chunkInfo.facadeModuleId?.match(
              /\/dashboard\/src\/i18n\/([a-z0-9-]+)\/(ja|en)\.ts$/u,
            );
            if (i18nMatch) {
              return `assets/${i18nMatch[2]}-${i18nMatch[1]}-[hash].js`;
            }
            return "assets/[name]-[hash].js";
          },
          codeSplitting: {
            includeDependenciesRecursively: false,
            groups: [
              {
                // Merge the entry's static imports plus universal zero-dep
                // micro-leaves (`LogoMark`, `safe-link`, `ime`,
                // `app-handoff-constants`) into one startup request so neither
                // public `/sign-in` / `/legal/*` nor signed-in routes pay extra
                // HTTP requests or drag `shell-tools` / `control-api-core` /
                // `session` / `provider-env-rules` onto public routes.
                name: "startup",
                test: /(?:\/dashboard\/src\/index\.tsx$|\/dashboard\/src\/lib\/ime\.ts$|\/dashboard\/src\/views\/account\/components\/brand\/LogoMark\.tsx$|\/contract\/(?:app-handoff-constants|safe-link)\.ts$|vite\/preload-helper)/,
                includeDependenciesRecursively: true,
              },
              {
                // Lightweight Hosted login preflight, sign-in redirect helper,
                // and session-reset registry shared by public `/sign-in` and
                // signed-in `session`. Keeping it ahead of `session` stops
                // `/sign-in` from pulling the full signed-in bootstrap/transport
                // chunk, while `hosted-browser-login.ts` stays lazy on signed-in routes.
                name: "hosted-login",
                test: /\/src\/lib\/(?:shared-auth-session-preflight|sign-in-redirect|session-reset|oauth-return-to)\.ts$/,
              },
              {
                // The signed-in bootstrap loads this entire dependency tree.
                // Keep it separate from the public entry and lazy screens.
                name: "session",
                test: /(?:\/dashboard\/src\/views\/account\/lib\/session\.ts$|\/contract\/api-surface\.ts$)/,
                includeDependenciesRecursively: true,
              },
              {
                // Split control-plane API clients by domain so Shell, Account,
                // Notifications, Connections, Home, and Runs load only what
                // their screens call. Co-locate tiny zero-dep signed-in leaves
                // (including `contract/credential-query.ts`) here with higher
                // priority than `startup` so `startup`'s recursive capture of
                // `contract/safe-link.ts` never pulls the credential denylist
                // onto public routes.
                name: "control-api-core",
                priority: 10,
                test: /(?:\/dashboard\/src\/lib\/(?:control-api-core|random-uuid|capsule-list-reset|install-config-list-reset|safe-app-icon)\.ts$|\/dashboard\/src\/views\/app\/app-history-reset\.ts$|\/contract\/credential-query\.ts$)/,
              },
              {
                name: "usage-quota",
                test: /\/dashboard\/src\/(?:lib\/control-api-usage|views\/account\/lib\/run-quota)\.ts$/,
              },
              {
                name: "usage-format",
                test: /\/dashboard\/src\/(?:views\/workspace\/connections\/visible-usage|lib\/(?:billing-format|connection-usage-summary))\.ts$/,
              },
              {
                name: "control-api-write",
                test: /\/dashboard\/src\/lib\/control-api-write\.ts$/,
              },
              {
                name: "app-overview-core",
                test: /\/dashboard\/src\/(?:lib\/(?:app-page|control-api-app-view|app-access)|views\/app\/(?:app-ui|app-management-reads))\.tsx?$/,
              },
              {
                name: "control-api-source-read",
                test: /\/dashboard\/src\/lib\/control-api-source-read\.ts$/,
              },
              {
                name: "control-api-installed-apps",
                test: /(?:\/dashboard\/src\/lib\/control-api-installed-apps\.ts$|\/contract\/installed-apps\.ts$)/,
              },
              {
                name: "control-api-installed-apps-legacy",
                test: /\/dashboard\/src\/lib\/control-api-installed-apps-legacy\.ts$/,
              },
              {
                name: "control-api-apps-read",
                test: /\/dashboard\/src\/lib\/control-api-apps-read\.ts$/,
              },
              {
                name: "control-api-apps-transfers",
                test: /\/dashboard\/src\/lib\/control-api-apps-transfers\.ts$/,
              },
              {
                name: "control-api-apps-manage",
                test: /(?:\/dashboard\/src\/lib\/control-api-apps-manage\.ts$|\/contract\/current-resource-inventory\.ts$)/,
              },
              {
                name: "control-api-connections-read",
                test: /(?:\/dashboard\/src\/lib\/(?:control-api-connections-read|list-return-cache)\.ts$|\/dashboard\/src\/views\/account\/lib\/recipe-presentation-text\.ts$)/,
              },
              {
                name: "control-api-connections-manage",
                test: /\/dashboard\/src\/lib\/control-api-connections-manage\.ts$/,
              },
              {
                name: "control-api-runs-read",
                test: /\/dashboard\/src\/lib\/(?:control-api-runs-read|run-cancel|initial-plan-retry|run-group-links|run-approval)\.ts$/,
              },
              {
                name: "control-api-runs-manage",
                test: /\/dashboard\/src\/lib\/control-api-runs-manage\.ts$/,
              },
              {
                name: "control-api-install",
                test: /\/dashboard\/src\/lib\/control-api-install\.ts$/,
              },
              {
                // Keep lucide-solid's tiny Icon primitive (plus `log-in` and
                // `arrow-right` shared with public `/sign-in` /
                // `StandaloneSignInMethods`) separate from `controls` so public
                // `/sign-in` never pulls shared UI controls or pays extra
                // micro-chunks for individual icons.
                name: "lucide-icon",
                test: /\/node_modules\/lucide-solid\/dist\/(?:source|esm)\/(?:Icon|defaultAttributes|icons\/(?:log-in|arrow-right))\.jsx?$/,
              },
              {
                // Shared signed-in shell helpers, workspace-list, and small
                // navigation icons. Keep `LogoMark` and full `error-copy.ts`
                // out so public `/legal/*`, `/sign-in`, and cold signed-in
                // routes stay free of heavy error-mapping tables.
                name: "shell-tools",
                test: /(?:\/node_modules\/lucide-solid\/dist\/(?:source|esm)\/icons\/(?:search|triangle-alert|users|trash-2|circle-user-round)\.jsx?$|\/src\/(?:views\/account\/components\/auth\/(?:Page|AuthGuard)|lib\/(?:app-url|chunk-error|lazy-chunk-error|workspace-list|workspace-state|workspace-labels|error-copy-core|confirm-dialog|tab-browse|list-return|account-api-error|resource-read|provider-labels|live-attention))\.tsx?$)/,
              },
              {
                name: "error-copy",
                test: /\/dashboard\/src\/lib\/error-copy\.ts$/,
              },
              {
                name: "controls",
                test: /\/(?:node_modules\/lucide-solid\/(?!.*icons\/(?:log-in|arrow-right)|.*icons\/key-round)|src\/components\/ui\/(?!DataTable\.(?:tsx|css)$|KVList\.(?:tsx|css)$)|src\/views\/account\/components\/RelativeTime\.tsx$)/,
                minShareCount: 2,
              },
              {
                // Pure URL/handoff helpers shared by /sign-in, /connections,
                // Home and Store. Keep separate from install-navigation so
                // /sign-in and /connections never pull control-api-apps or
                // git-plan-reconcile.
                name: "install-return-context",
                test: /(?:\/dashboard\/src\/lib\/(?:install-return-context|install-link|app-handoff)|\/contract\/app-handoff)\.ts$/,
              },
              {
                // Home and Store share these tiny navigation helpers. The
                // authenticated status reader stays a separate lazy import.
                name: "install-navigation",
                test: /(?:\/src\/(?:lib\/install-activity-(?:feed|key|link)|views\/new\/install-attempt-url)\.ts$|\/contract\/install-configs\.ts$)/,
              },
              {
                // Shared lightweight Store-identity and lazy-loader helpers for
                // `/new`, `/new?git=...`, and `/new?tcsBase=...` without pulling
                // `store-catalogue`, `StorePage`, `AppInstallStoreMeta`, or `tcs-detail`.
                name: "new-shared",
                test: /\/dashboard\/src\/(?:lib\/tcs-listing-identity|views\/new\/install-store-loaders)\.ts$/,
              },
              {
                // Co-locate `/new?...` install flow helpers so plain Git and TCS
                // installs avoid 4 extra micro-chunks without touching `/new` Store.
                name: "install-flow-helpers",
                test: /\/dashboard\/src\/views\/new\/(?:(?:install-draft-history|install-screen|install-runner(?:-review)?|install-labels)\.ts|InstallProgressCard\.tsx)$/,
              },
              {
                // Store startup reads its directory, sources, labels and client together.
                name: "store-catalogue",
                test: /\/src\/(?:lib\/tcs-(?:aggregate|client|servers|listing-source|labels)|views\/store\/store-labels)\.ts$/,
              },
              {
                // Home, Store and management choose and render app links together.
                name: "open-routing",
                test: /(?:\/dashboard\/src\/lib\/(?:app-launch-link|open-routing|phone-platform|open-choice-state|app-screens)|\/contract\/interface-client-constants)\.ts$/,
              },
              {
                name: "app-identity",
                test: /\/src\/(?:components\/AppFace\.tsx|lib\/(?:app-face|capsules-ui|state-version-readiness)\.ts)$/,
              },
            ],
          },
        },
      },
    }),
  },
  server: {
    host: true,
  },
}));
