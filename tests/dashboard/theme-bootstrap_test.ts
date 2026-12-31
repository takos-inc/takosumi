import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const dashboardRoot = resolve(import.meta.dir, "../../dashboard");

test("dashboard bootstraps the theme from a same-origin CSP-compatible asset", async () => {
  const [html, themeBootstrap] = await Promise.all([
    readFile(resolve(dashboardRoot, "index.html"), "utf8"),
    readFile(resolve(dashboardRoot, "public/assets/theme-init.js"), "utf8"),
  ]);

  expect(html).toContain('<script src="/assets/theme-init.js"></script>');
  expect(html).not.toMatch(/<script>\s*\(\(\) =>/u);
  expect(themeBootstrap).toContain('localStorage.getItem("tg_theme")');
  expect(themeBootstrap).toContain("document.documentElement.dataset.theme");
});

test("the pre-mount preference matches the dashboard even when storage is unavailable", async () => {
  const source = await readFile(resolve(dashboardRoot, "public/assets/theme-init.js"), "utf8");
  const { runInNewContext } = await import("node:vm");
  for (const [stored, matches, preference, theme] of [
    [null, false, "dark", "dark"],
    ["denied", false, "dark", "dark"],
    ["light", true, "light", "light"],
    ["system", false, "system", "light"],
    ["system", true, "system", "dark"],
  ] as const) {
    const root = { dataset: {}, style: { colorScheme: "" } };
    runInNewContext(source, {
      localStorage: { getItem() {
        if (stored === "denied") throw new Error("blocked storage");
        return stored;
      } },
      matchMedia: () => ({ matches }),
      window: { addEventListener() {} },
      document: { documentElement: root, querySelector: () => null },
    });
    expect(root.dataset).toEqual({ themePreference: preference, theme });
    expect(root.style.colorScheme).toBe(theme);
  }
});

test("a missing hashed entry offers one manual recovery before mount, never on callbacks", async () => {
  const source = await readFile(resolve(dashboardRoot, "public/assets/theme-init.js"), "utf8");
  const { runInNewContext } = await import("node:vm");
  for (const path of ["/new", "/apps/example", "/auth/callback"]) {
    let clicks = 0;
    let button: EventTarget | undefined;
    const status = { textContent: "" };
    const boot = { querySelector: () => status, append(item: EventTarget) { button = item; } };
    class Script extends EventTarget {
      type = "module";
      constructor(readonly src: string) { super(); }
      getAttribute() { return this.src; }
    }
    let onError: ((event: {target: Script}) => void) | undefined;
    runInNewContext(source, {
      window: {
        addEventListener(name: string, cb: typeof onError) { if (name === "error") onError = cb; },
        removeEventListener() { onError = undefined; },
      },
      document: {
        documentElement: { dataset: {}, style: {} },
        readyState: "interactive",
        getElementById: (name: string) => name === "root" ? { childElementCount: 0 } : boot,
        createElement: () => new EventTarget(),
      },
      HTMLScriptElement: Script,
      navigator: { language: "ja" },
      location: { pathname: path, reload: () => clicks++ },
    });
    onError?.({ target: new Script("/assets/preload-session-abcdefgh.js") });
    expect(status.textContent).toBe("");
    onError?.({ target: new Script("/assets/startup-1234_ab-.js") });
    expect(status.textContent).toContain("読み込めません");
    expect(onError).toBeUndefined();
    expect(clicks).toBe(0);
    button?.dispatchEvent(new Event("click"));
    expect(clicks).toBe(path === "/auth/callback" ? 0 : 1);
  }
});
