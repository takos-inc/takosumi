import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const componentsCssSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/styles/components.css"),
  "utf8",
);
const componentsAppCssSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/styles/components-app.css"),
  "utf8",
);
const buttonSource = readFileSync(
  resolve(here, "../../../../../dashboard/src/components/ui/Button.tsx"),
  "utf8",
);

describe("dashboard button styles", () => {
  test("keeps primary link buttons on the accent foreground color", () => {
    expect(componentsCssSource).toContain(".tg-btn-primary");
    expect(componentsCssSource).toContain(".tg-btn-primary:visited");
    expect(componentsCssSource).toContain(".tg-btn-primary:focus-visible");
    expect(componentsCssSource).toContain("color: var(--tg-accent-fg);");
    expect(componentsCssSource).toContain(
      "-webkit-text-fill-color: var(--tg-accent-fg);",
    );
  });

  test("gives disabled secondary and danger buttons a high-contrast neutral surface and guards aria-disabled hover", () => {
    expect(componentsCssSource).toMatch(
      /\.tg-btn-secondary:disabled,\s*\.tg-btn-secondary\[aria-disabled="true"\]\s*\{[^}]*background:\s*var\(--tg-bg-subtle\);[^}]*color:\s*var\(--tg-fg-muted\);[^}]*opacity:\s*1;/u,
    );
    expect(componentsAppCssSource).toMatch(
      /\.tg-btn-danger:disabled,\s*\.tg-btn-danger\[aria-disabled="true"\]\s*\{[^}]*background:\s*var\(--tg-bg-subtle\);[^}]*color:\s*var\(--tg-fg-muted\);[^}]*opacity:\s*1;/u,
    );
    expect(componentsAppCssSource).toContain(
      '.tg-btn-danger:hover:not(:disabled):not([aria-disabled="true"])',
    );
  });

  test("preserves vertical button padding in em units at 200% zoom without collapsing ghost variants", () => {
    expect(componentsCssSource).toMatch(
      /\.tg-btn\s*\{[^}]*padding:\s*clamp\(4px,\s*0\.25em,\s*6px\) var\(--tg-s-5\);/u,
    );
    expect(componentsCssSource).toMatch(
      /\.tg-btn\s*\{[^}]*text-wrap:\s*balance;/u,
    );
    expect(componentsCssSource).toMatch(
      /\.tg-btn-sm\s*\{[^}]*padding:\s*clamp\(3px,\s*0\.2em,\s*5px\) var\(--tg-s-3\);/u,
    );
    expect(componentsAppCssSource).toMatch(
      /\.tg-btn-lg\s*\{[^}]*padding:\s*clamp\(5px,\s*0\.3em,\s*8px\) var\(--tg-s-6\);/u,
    );
    expect(componentsAppCssSource).toMatch(/\.tg-btn-ghost\s*\{[^}]*padding-inline:\s*var\(--tg-s-3\);/u);
    expect(componentsAppCssSource).not.toMatch(/\.tg-btn-ghost\s*\{[^}]*padding:\s*0\s+/u);
  });

  // Link-buttons render caller-supplied URLs (the app-handoff return_uri comes
  // from a query parameter), so the anchor must never carry a `javascript:`
  // href. There is no DOM harness for dashboard components, so the guard is
  // pinned at the source that produces the href.
  test("drops a script-capable href instead of rendering it", () => {
    expect(buttonSource).toContain(
      'import { isSafeLinkHref } from "takosumi-contract";',
    );
    expect(buttonSource).toContain("!isSafeLinkHref(local.href)");
  });

  test("preserves keyboard focus while busy by omitting native disabled and blocking clicks via aria-disabled", () => {
    expect(buttonSource).toContain("disabled={local.disabled}");
    expect(buttonSource).not.toContain("disabled={local.disabled || local.busy}");
    expect(buttonSource).toContain("aria-disabled={ariaDisabled()}");
    expect(buttonSource).toContain(
      'local.disabled || local.busy ? "true" : local["aria-disabled"]',
    );
    expect(buttonSource).toContain('aria-busy={local.busy ? "true" : undefined}');
    expect(buttonSource).toContain("event.preventDefault();");
    expect(buttonSource).toContain("event.stopPropagation();");
  });

  test("guards aria-disabled hover styling and preserves AA contrast on disabled/busy ghost buttons", () => {
    expect(componentsAppCssSource).toContain(
      '.tg-btn-ghost:hover:not(:disabled):not([aria-disabled="true"])',
    );
    expect(componentsAppCssSource).not.toContain(
      ".tg-btn-ghost:hover:not(:disabled) {",
    );
    expect(componentsAppCssSource).toMatch(
      /\.tg-btn-ghost:disabled,\s*\.tg-btn-ghost\[aria-disabled="true"\]\s*\{[^}]*opacity:\s*1;[^}]*background:\s*transparent;[^}]*color:\s*var\(--tg-fg-muted\);/u,
    );
  });
});
