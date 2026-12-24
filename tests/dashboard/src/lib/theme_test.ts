import { describe, expect, test } from "bun:test";

function installDomStub() {
  const root = {
    dataset: {} as Record<string, string>,
    style: {} as Record<string, string>,
  };
  const meta = { content: "" };
  const documentDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      documentElement: root,
      querySelector: (selector: string) =>
        selector === 'meta[name="theme-color"]' ? meta : null,
    },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      matchMedia: () => ({
        matches: false,
        addEventListener: () => {},
      }),
    },
  });
  return {
    root,
    meta,
    restore() {
      if (documentDescriptor) {
        Object.defineProperty(globalThis, "document", documentDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "document");
      }
      if (windowDescriptor) {
        Object.defineProperty(globalThis, "window", windowDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "window");
      }
    },
  };
}

describe("theme storage-blocked resilience", () => {
  test("boots cleanly and updates in-memory + DOM theme when localStorage getter throws SecurityError", async () => {
    const dom = installDomStub();
    const storageDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "localStorage",
    );
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
    });
    try {
      const mod = await import(
        `../../../../dashboard/src/lib/theme.ts?blocked-getter=${Date.now()}`
      );
      expect(mod.themePreference()).toBe("dark");
      expect(mod.resolvedTheme()).toBe("dark");
      expect(dom.root.dataset.theme).toBe("dark");
      expect(dom.root.dataset.themePreference).toBe("dark");
      expect(dom.root.style.colorScheme).toBe("dark");
      expect(dom.meta.content).toBe("#141416");

      expect(() => mod.setThemePreference("light")).not.toThrow();
      expect(mod.themePreference()).toBe("light");
      expect(mod.resolvedTheme()).toBe("light");
      expect(dom.root.dataset.theme).toBe("light");
      expect(dom.root.dataset.themePreference).toBe("light");
      expect(dom.root.style.colorScheme).toBe("light");
      expect(dom.meta.content).toBe("#f5f5f6");
    } finally {
      if (storageDescriptor) {
        Object.defineProperty(globalThis, "localStorage", storageDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "localStorage");
      }
      dom.restore();
    }
  });

  test("setThemePreference still updates resolved theme and DOM when localStorage.setItem throws", async () => {
    const dom = installDomStub();
    const storageDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "localStorage",
    );
    let setError: unknown = new DOMException(
      "Quota exceeded",
      "QuotaExceededError",
    );
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: () => "dark",
        setItem: () => {
          throw setError;
        },
      },
    });
    try {
      const mod = await import(
        `../../../../dashboard/src/lib/theme.ts?throwing-setitem=${Date.now()}`
      );
      expect(mod.themePreference()).toBe("dark");
      expect(mod.resolvedTheme()).toBe("dark");

      expect(() => mod.setThemePreference("light")).not.toThrow();
      expect(mod.themePreference()).toBe("light");
      expect(mod.resolvedTheme()).toBe("light");
      expect(dom.root.dataset.theme).toBe("light");
      expect(dom.root.dataset.themePreference).toBe("light");
      expect(dom.root.style.colorScheme).toBe("light");
      expect(dom.meta.content).toBe("#f5f5f6");

      setError = new DOMException("Storage denied", "SecurityError");
      expect(() => mod.setThemePreference("dark")).not.toThrow();
      expect(mod.themePreference()).toBe("dark");
      expect(mod.resolvedTheme()).toBe("dark");
      expect(dom.root.dataset.theme).toBe("dark");
      expect(dom.root.dataset.themePreference).toBe("dark");
      expect(dom.root.style.colorScheme).toBe("dark");
      expect(dom.meta.content).toBe("#141416");
    } finally {
      if (storageDescriptor) {
        Object.defineProperty(globalThis, "localStorage", storageDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "localStorage");
      }
      dom.restore();
    }
  });
});
