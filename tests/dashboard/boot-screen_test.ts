import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const dashboardRoot = resolve(import.meta.dir, "../../dashboard");

test("dashboard shows an accessible boot status before capability discovery mounts the SPA", async () => {
  const html = await readFile(resolve(dashboardRoot, "index.html"), "utf8");
  const boot = html.match(/<div id="dashboard-boot-loading"[^>]*>[\s\S]*?<\/div>/u)?.[0] ?? "";

  expect(boot).toContain('role="status"');
  expect(boot).toContain('aria-live="polite"');
  expect(boot).toContain("読み込み中…");
  expect(html).toContain('<div id="root"></div>');
});
