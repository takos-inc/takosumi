import { defineConfig, type Plugin } from "vite";
import solid from "vite-plugin-solid";
import { resolve } from "node:path";
import { SHELL_ENTRY_PATH } from "./src/lib/shell-entry.ts";

// Fetch only the session module's static dependencies while the SPA entry
// downloads. The small external script works under a self-only script policy.
// It issues no API requests and never evaluates the hinted modules.
function sessionCodePreload(): Plugin {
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
      const source = `if (${SHELL_ENTRY_PATH}.test(location.pathname)) {
  for (const src of ${JSON.stringify(hints)}) {
    const link = document.createElement("link");
    link.rel = "modulepreload";
    link.crossOrigin = "anonymous";
    link.href = src;
    document.head.append(link);
  }
}`;
      const ref = this.emitFile({ type: "asset", name: "preload-session.js", source });
      script = this.getFileName(ref);
    },
    transformIndexHtml() {
      if (!script) return;
      return [{ tag: "script", attrs: { async: true, src: `/${script}` }, injectTo: "head" }];
    },
  };
}

// Standalone build of the Takosumi dashboard SPA (account plane + Capsules
// screens). When consumed by the takos product web build, these sources are
// referenced through the `@takosumi/dashboard` vite alias instead; this config
// only governs the standalone `bun run build` / `bun run dev` that ships the
// dashboard inside the Takosumi platform worker (deploy/platform/).
export default defineConfig(({ isSsrBuild }) => ({
  plugins: [solid(), !isSsrBuild && sessionCodePreload()],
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
    minify: "esbuild",
    // Avoid paying for dozens of tiny shared chunks on the first mobile
    // visit. Keep route entries, locale dictionaries and their dependencies
    // independently lazy. The embedded and SSR builds own their own graph.
    ...(!isSsrBuild && {
      rolldownOptions: {
        output: {
          codeSplitting: {
            includeDependenciesRecursively: false,
            groups: [
              {
                // Merge the entry's static imports into one startup request.
                // Route modules and dictionaries remain dynamic imports.
                name: "startup",
                test: /\/dashboard\/src\/index\.tsx$/,
                includeDependenciesRecursively: true,
              },
              {
                name: "controls",
                test: /\/(?:node_modules\/lucide-solid\/|src\/components\/ui\/)/,
                minShareCount: 3,
              },
              {
                name: "shell-tools",
                test: /\/src\/(?:views\/account\/components\/auth\/(?:Page|AuthGuard)|lib\/(?:workspace-state|workspace-labels|error-copy|modal-dialog|modal-inert|confirm-dialog))\.tsx?$/,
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
