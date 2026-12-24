import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const source = readFileSync(
  new URL(
    "../../../../dashboard/src/components/ConfirmDialogRenderer.tsx",
    import.meta.url,
  ),
  "utf8",
);
const confirmDialogCss = readFileSync(
  new URL(
    "../../../../dashboard/src/components/ConfirmDialogRenderer.css",
    import.meta.url,
  ),
  "utf8",
);

describe("ConfirmDialogRenderer accessibility", () => {
  test("wires the h2 heading as aria-labelledby and the message body as aria-describedby", () => {
    expect(source).toContain("const titleId = createUniqueId();");
    expect(source).toContain("aria-labelledby={titleId}");
    expect(source).toContain('<h2 id={titleId} class="tg-confirm-title">');
    expect(source).not.toContain("<h3");
    expect(source).toContain('aria-describedby="tg-confirm-message"');
    expect(source).toContain('id="tg-confirm-message"');
  });

  test("cancels open dialogs on unmount and route navigation and wraps narrow action rows", () => {
    expect(source).toContain("try {\n    location = useLocation();\n  } catch {");
    expect(source).toContain("onCleanup(() => {\n    cancelConfirmDialog();\n  });");
    expect(source).toContain("() => `${route.pathname}${route.search}${route.hash}`");
    expect(source).toContain("if (state().isOpen) cancelConfirmDialog();");
    expect(source).toContain("{ defer: true }");
    expect(confirmDialogCss).toMatch(/\.tg-confirm-actions\s*\{[^}]*flex-wrap:\s*wrap;/u);
  });
});
