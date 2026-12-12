import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import { resolve } from "node:path";

// Standalone build of the Takosumi dashboard SPA (account plane + Capsules
// screens). When consumed by the takos product web build, these sources are
// referenced through the `@takosumi/dashboard` vite alias instead; this config
// only governs the standalone `bun run build` / `bun run dev` that ships the
// dashboard inside the Takosumi platform worker (deploy/platform/).
export default defineConfig(({ isSsrBuild }) => ({
  plugins: [solid()],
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
