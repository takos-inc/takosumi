import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import * as runErrors from "../../../../../dashboard/src/lib/run-errors.ts";

const dashboard = resolve(import.meta.dir, "../../../../../dashboard");
const read = (path: string) => readFileSync(resolve(dashboard, "src", path), "utf8");

type Rendered = { readonly href?: string; readonly variant?: string; readonly children?: unknown };
type Props = { readonly refusal: runErrors.HostRefusal | undefined; readonly billingReadOnly: boolean };

/** Compiles the real component; only the button, icon, copy and runtime origin are stand-ins. */
async function component(origin: string | undefined): Promise<(props: Props) => Rendered | undefined> {
  const load = async (path: string) => (await import(resolve(dashboard, "node_modules", path))).default;
  const babel = await load("@babel/core/lib/index.js");
  const preset = await load("babel-preset-solid/index.js");
  const source = ts.transpileModule(read("components/run/HostRefusalAction.tsx"), {
    compilerOptions: { jsx: ts.JsxEmit.Preserve, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  }).outputText;
  const { code } = babel.transformSync(source, {
    filename: "HostRefusalAction.jsx", presets: [[preset, { generate: "dom" }]],
  });
  const solid = await import(Bun.resolveSync("solid-js", dashboard));
  const modules: Record<string, unknown> = {
    "solid-js": solid,
    "solid-js/web": { createComponent: (part: (props: unknown) => unknown, props: unknown) => part(props) },
    "lucide-solid": { ExternalLink: () => undefined },
    "../ui/index.ts": { Button: (props: Rendered) => ({ href: props.href, variant: props.variant, children: props.children }) },
    "../../i18n/index.ts": { t: (key: string) => key },
    "../../lib/run-errors.ts": runErrors,
    "../../lib/runtime-capabilities.ts": { runtimeStandaloneAccountOrigin: () => origin },
  };
  const body = (code as string)
    .replaceAll(/^import\s+\{([^}]+)\}\s+from\s+"([^"]+)";$/gmu, (_line, names: string, from: string) => {
      if (!modules[from]) throw new Error(`Unexpected import: ${from}`);
      return `const {${names.replaceAll(/\bas\b/gu, ":")}} = modules[${JSON.stringify(from)}];`;
    })
    .replace("export default function", "return function");
  return new Function("modules", body)(modules);
}

const refusal = (type: string) => runErrors.hostRefusal("apply_failed", [{ message: `host returned HTTP 409 (${type})` }]);
const limit = refusal("https://takoserver.com/problems/resource-limit-reached");
const terms = refusal("https://takoform.com/v1/problems/offering-changed");
const busy = refusal("https://takoform.com/v1/problems/rate-limited");

test("a refusal leads to its explanation, and to the connection when the destination is unknown", async () => {
  const known = await component("https://account.takoserver.com");
  const unknown = await component(undefined);
  const explanation = (code: string, variant: string) =>
    ({ href: `https://takoserver.com/problems/${code}`, variant, children: "runError.hostRefusalCta" });
  expect(known({ refusal: limit, billingReadOnly: false })).toEqual(explanation("resource-limit-reached", "primary"));
  expect(known({ refusal: terms, billingReadOnly: false })).toEqual(explanation("offering-changed", "primary"));
  expect(known({ refusal: busy, billingReadOnly: false })).toEqual(explanation("rate-limited", "secondary"));
  expect(unknown({ refusal: terms, billingReadOnly: false })).toEqual({ href: "/connections", variant: "primary", children: "nav.connections" });
  expect(known({ refusal: undefined, billingReadOnly: false })).toBeFalsy();
});

test("a device that may not show payment changes gets no link to them", async () => {
  const known = await component("https://account.takoserver.com");
  expect(known({ refusal: terms, billingReadOnly: true })).toBeFalsy();
  expect(known({ refusal: limit, billingReadOnly: true })?.href).toBe("https://takoserver.com/problems/resource-limit-reached");
});

test("install, run and app pages read the cause of a failed run and do not lead with a retry", () => {
  const install = read("views/new/InstallExecution.tsx");
  expect(install).toContain('logsOpen() || runLatest()?.status === "failed"');
  expect(install).toContain("<HostRefusalAction refusal={refusal()}");
  // No retry after a failed run keeps a fixed primary style.
  const failedActions = install.slice(install.indexOf("<HostRefusalAction"), install.indexOf("<HostRefusalAction") + 4_000);
  expect(failedActions).not.toMatch(/variant="primary" busy=\{restarting\(\)\}/u);

  expect(read("views/runs/RunView.tsx")).toContain("hostRefusal={runHostRefusal}");
  const panel = read("views/runs/RunApprovalPanel.tsx");
  expect(panel).toContain("<HostRefusalAction refusal={props.hostRefusal()}");
  expect(panel).toContain("secondary={props.hostRefusal()?.retryable === false || props.chooseVersionHref() !== undefined}");

  const app = read("views/app/AppAttentionSection.tsx");
  expect(app).toContain("<HostRefusalAction refusal={refusalFor(problem())}");
  expect(app).toContain("BANNER_OWNED_PRIMARY_ACTIONS.has(action) && !needsChange");
  expect(app).toContain("secondary={needsChange()}");
});
