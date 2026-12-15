import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { openModalDialog } from "../../../../dashboard/src/lib/modal-dialog.ts";

interface FakeElement {
  readonly id: string;
  parentElement: FakeElement | null;
  children: FakeElement[];
  offsetParent: object | null;
  disabled: boolean;
  focusCalls: number;
  readonly attributes: Map<string, string>;
  focus(): void;
  contains(node: FakeElement | null): boolean;
  querySelectorAll(selector: string): FakeElement[];
  closest(selector: string): FakeElement | null;
  hasAttribute(name: string): boolean;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

function installFakeDocument() {
  const listeners = new Map<string, Set<(event: KeyboardEvent) => void>>();
  let activeElement: FakeElement | null = null;

  function makeElement(
    id: string,
    opts: {
      readonly focusable?: boolean;
      readonly visible?: boolean;
      readonly disabled?: boolean;
    } = {},
  ): FakeElement {
    const attributes = new Map<string, string>();
    const el: FakeElement = {
      id,
      parentElement: null,
      children: [],
      offsetParent: opts.visible === false ? null : {},
      disabled: opts.disabled === true,
      focusCalls: 0,
      attributes,
      focus() {
        el.focusCalls += 1;
        activeElement = el;
      },
      contains(node: FakeElement | null): boolean {
        let cursor = node;
        while (cursor) {
          if (cursor === el) return true;
          cursor = cursor.parentElement;
        }
        return false;
      },
      querySelectorAll(_selector: string): FakeElement[] {
        const result: FakeElement[] = [];
        const walk = (node: FakeElement) => {
          for (const child of node.children) {
            if (child.attributes.get("data-focusable") === "true" && !child.disabled) {
              result.push(child);
            }
            walk(child);
          }
        };
        walk(el);
        return result;
      },
      closest(_selector: string): FakeElement | null {
        return null;
      },
      hasAttribute(name: string): boolean {
        return attributes.has(name);
      },
      setAttribute(name: string, value: string): void {
        attributes.set(name, value);
      },
      removeAttribute(name: string): void {
        attributes.delete(name);
      },
    };
    if (opts.focusable) {
      attributes.set("data-focusable", "true");
    }
    return el;
  }

  function append(parent: FakeElement, child: FakeElement): FakeElement {
    child.parentElement = parent;
    parent.children.push(child);
    return child;
  }

  const body = makeElement("body");
  const documentDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "document",
  );
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      body,
      get activeElement() {
        return activeElement;
      },
      set activeElement(next: FakeElement | null) {
        activeElement = next;
      },
      addEventListener(type: string, fn: (event: KeyboardEvent) => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener(type: string, fn: (event: KeyboardEvent) => void) {
        listeners.get(type)?.delete(fn);
      },
    },
  });

  function dispatchKeyDown(key: string, shiftKey = false) {
    let defaultPrevented = false;
    const event = {
      key,
      shiftKey,
      isComposing: false,
      keyCode: 0,
      preventDefault() {
        defaultPrevented = true;
      },
      get defaultPrevented() {
        return defaultPrevented;
      },
    } as unknown as KeyboardEvent;
    for (const listener of listeners.get("keydown") ?? []) {
      listener(event);
    }
    return event;
  }

  return {
    body,
    makeElement,
    append,
    dispatchKeyDown,
    setActive(el: FakeElement | null) {
      activeElement = el;
    },
    getActive() {
      return activeElement;
    },
    restore() {
      if (documentDescriptor) {
        Object.defineProperty(globalThis, "document", documentDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "document");
      }
    },
  };
}

describe("openModalDialog focus trap and rapid-close safety", () => {
  test("traps Tab and Shift+Tab inside the dialog when focus landed on document.body", async () => {
    const dom = installFakeDocument();
    try {
      const appMain = dom.append(dom.body, dom.makeElement("app-main"));
      const trigger = dom.append(
        appMain,
        dom.makeElement("trigger", { focusable: true }),
      );
      const overlay = dom.append(dom.body, dom.makeElement("overlay"));
      const surface = dom.append(overlay, dom.makeElement("surface"));
      const first = dom.append(
        surface,
        dom.makeElement("cancel", { focusable: true }),
      );
      const last = dom.append(
        surface,
        dom.makeElement("confirm", { focusable: true }),
      );

      dom.setActive(trigger);
      const close = openModalDialog({
        overlay: () => overlay as unknown as HTMLElement,
        surface: () => surface as unknown as HTMLElement,
        initialFocus: () => first as unknown as HTMLElement,
        onDismiss: () => {},
      });
      await Promise.resolve();
      expect(dom.getActive()).toBe(first);
      expect(appMain.hasAttribute("inert")).toBe(true);

      // Simulate clicking non-focusable dialog body text -> activeElement drops to body.
      dom.setActive(dom.body);
      const tabEvent = dom.dispatchKeyDown("Tab", false);
      expect(tabEvent.defaultPrevented).toBe(true);
      expect(dom.getActive()).toBe(first);

      dom.setActive(dom.body);
      const shiftTabEvent = dom.dispatchKeyDown("Tab", true);
      expect(shiftTabEvent.defaultPrevented).toBe(true);
      expect(dom.getActive()).toBe(last);

      // Wrapping at edges still works.
      const wrapForward = dom.dispatchKeyDown("Tab", false);
      expect(wrapForward.defaultPrevented).toBe(true);
      expect(dom.getActive()).toBe(first);

      const wrapBackward = dom.dispatchKeyDown("Tab", true);
      expect(wrapBackward.defaultPrevented).toBe(true);
      expect(dom.getActive()).toBe(last);

      close();
      expect(appMain.hasAttribute("inert")).toBe(false);
      expect(dom.getActive()).toBe(trigger);
    } finally {
      dom.restore();
    }
  });

  test("traps Tab when the currently focused dialog button becomes disabled or when no focusables exist", async () => {
    const dom = installFakeDocument();
    try {
      const overlay = dom.append(dom.body, dom.makeElement("overlay"));
      const surface = dom.append(overlay, dom.makeElement("surface"));
      const first = dom.append(
        surface,
        dom.makeElement("first", { focusable: true }),
      );
      const second = dom.append(
        surface,
        dom.makeElement("second", { focusable: true }),
      );
      const last = dom.append(
        surface,
        dom.makeElement("last", { focusable: true }),
      );

      const close = openModalDialog({
        overlay: () => overlay as unknown as HTMLElement,
        surface: () => surface as unknown as HTMLElement,
        initialFocus: () => last as unknown as HTMLElement,
        onDismiss: () => {},
      });
      await Promise.resolve();
      expect(dom.getActive()).toBe(last);

      // Active button becomes disabled while still focused inside surface.
      last.disabled = true;
      const tabAfterDisable = dom.dispatchKeyDown("Tab", false);
      expect(tabAfterDisable.defaultPrevented).toBe(true);
      expect(dom.getActive()).toBe(first);

      dom.setActive(last);
      const shiftTabAfterDisable = dom.dispatchKeyDown("Tab", true);
      expect(shiftTabAfterDisable.defaultPrevented).toBe(true);
      expect(dom.getActive()).toBe(second);

      // All focusables disabled -> falls back to focusing surface.
      first.disabled = true;
      second.disabled = true;
      const tabEmpty = dom.dispatchKeyDown("Tab", false);
      expect(tabEmpty.defaultPrevented).toBe(true);
      expect(dom.getActive()).toBe(surface);

      close();
    } finally {
      dom.restore();
    }
  });

  test("synchronous close right after openModalDialog prevents queued microtask from stealing focus", async () => {
    const dom = installFakeDocument();
    try {
      const appMain = dom.append(dom.body, dom.makeElement("app-main"));
      const previous = dom.append(
        appMain,
        dom.makeElement("previous", { focusable: true }),
      );
      const overlay = dom.append(dom.body, dom.makeElement("overlay"));
      const surface = dom.append(overlay, dom.makeElement("surface"));
      const initial = dom.append(
        surface,
        dom.makeElement("initial", { focusable: true }),
      );

      dom.setActive(previous);
      const close = openModalDialog({
        overlay: () => overlay as unknown as HTMLElement,
        surface: () => surface as unknown as HTMLElement,
        initialFocus: () => initial as unknown as HTMLElement,
        onDismiss: () => {},
      });
      // Immediately close before the open microtask runs.
      close();
      await Promise.resolve();
      await Promise.resolve();

      expect(initial.focusCalls).toBe(0);
      expect(surface.focusCalls).toBe(0);
      expect(previous.focusCalls).toBe(1);
      expect(dom.getActive()).toBe(previous);
      expect(appMain.hasAttribute("inert")).toBe(false);

      // Repeated close is idempotent.
      close();
      expect(previous.focusCalls).toBe(1);
    } finally {
      dom.restore();
    }
  });

  test("ConfirmDialogRenderer card exposes tabindex=-1 so fallback surface focus works", () => {
    const rendererSource = readFileSync(
      new URL(
        "../../../../dashboard/src/components/ConfirmDialogRenderer.tsx",
        import.meta.url,
      ),
      "utf8",
    );
    expect(rendererSource).toContain(
      '<div class="tg-confirm-card" tabindex="-1" ref={cardRef}>',
    );
  });
});
