/**
 * Browser-conditioned SolidJS reactive unit tests for <Select> in Form.tsx.
 * Compiles the real Form.tsx via TypeScript + babel-preset-solid against a
 * spec-faithful <select>/<option> DOM double so setting `select.value` before
 * <option> children mount fails just as it does in real browsers.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

if (Bun.env.TAKOSUMI_SELECT_SYNC_TEST_CLIENT !== "1") {
  test("Select keeps select.value synchronized across static <For>, async options, <Show>, and ref forwarding", async () => {
    const child = Bun.spawn(
      [process.execPath, "test", "--conditions=browser", import.meta.path],
      {
        env: { ...process.env, TAKOSUMI_SELECT_SYNC_TEST_CLIENT: "1" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 10_000,
        killSignal: "SIGKILL",
      },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ code, stdout, stderr }).toMatchObject({ code: 0 });
    expect(stderr).toContain("5 pass");
  });
} else {
  const root = resolve(import.meta.dir, "../../../../..");
  const dashboardDir = resolve(root, "dashboard");
  const ts = (await import("typescript")).default;
  const babel = (await import(resolve(dashboardDir, "node_modules/@babel/core/lib/index.js"))).default;
  const solidPreset = (await import(resolve(dashboardDir, "node_modules/babel-preset-solid/index.js"))).default;
  const solid = await import(resolve(dashboardDir, "node_modules/solid-js/dist/solid.js"));
  const solidWeb = await import(resolve(dashboardDir, "node_modules/solid-js/web/dist/web.js"));

  // Minimal DOM with spec-faithful HTMLSelectElement / HTMLOptionElement
  // selection behavior:
  // - Assigning `select.value = v` when no <option> matches clears selection.
  // - Appending the first <option> to a <select> with no selected option
  //   automatically selects that first <option> (matching real browsers).
  class FakeNode {
    nodeType = 1;
    parentNode: FakeNode | null = null;
    childNodes: FakeNode[] = [];

    get firstChild(): FakeNode | null {
      return this.childNodes[0] ?? null;
    }

    get nextSibling(): FakeNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }

    appendChild<T extends FakeNode>(child: T): T {
      return this.insertBefore(child, null);
    }

    insertBefore<T extends FakeNode>(child: T, reference: FakeNode | null): T {
      if (child.parentNode) child.parentNode.removeChild(child);
      if (reference === null) {
        this.childNodes.push(child);
      } else {
        const idx = this.childNodes.indexOf(reference);
        if (idx < 0) this.childNodes.push(child);
        else this.childNodes.splice(idx, 0, child);
      }
      child.parentNode = this;
      this.onChildrenMutated();
      return child;
    }

    removeChild<T extends FakeNode>(child: T): T {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) {
        this.childNodes.splice(idx, 1);
        child.parentNode = null;
        this.onChildrenMutated();
      }
      return child;
    }

    protected onChildrenMutated(): void {}

    cloneNode(_deep?: boolean): FakeNode {
      return new FakeNode();
    }
  }

  class FakeText extends FakeNode {
    override nodeType = 3;
    readonly nodeName = "#text";
    data: string;
    constructor(data: string) {
      super();
      this.data = data;
    }
    override cloneNode(): FakeText {
      return new FakeText(this.data);
    }
  }

  class FakeElement extends FakeNode {
    readonly tagName: string;
    readonly attributes = new Map<string, string>();
    className = "";
    id = "";

    constructor(tagName: string) {
      super();
      this.tagName = tagName.toUpperCase();
    }

    get nodeName(): string {
      return this.tagName;
    }

    get textContent(): string {
      return this.childNodes
        .map((child) => (child instanceof FakeText ? child.data : child instanceof FakeElement ? child.textContent : ""))
        .join("");
    }

    set textContent(next: string) {
      for (const child of [...this.childNodes]) this.removeChild(child);
      if (next) this.appendChild(new FakeText(next));
    }

    setAttribute(name: string, value: string): void {
      if (name === "class") this.className = value;
      if (name === "id") this.id = value;
      this.attributes.set(name, String(value));
    }

    getAttribute(name: string): string | null {
      return this.attributes.get(name) ?? null;
    }

    removeAttribute(name: string): void {
      this.attributes.delete(name);
    }

    override cloneNode(deep = false): FakeElement {
      const copy = createFakeElement(this.tagName.toLowerCase());
      copy.className = this.className;
      copy.id = this.id;
      for (const [k, v] of this.attributes) copy.attributes.set(k, v);
      if (deep) {
        for (const child of this.childNodes) {
          copy.appendChild(child.cloneNode(true));
        }
      }
      return copy;
    }
  }

  class FakeOptionElement extends FakeElement {
    private _value: string | undefined;
    private _selected = false;

    constructor() {
      super("option");
    }

    get value(): string {
      if (this._value !== undefined) return this._value;
      return this.childNodes
        .filter((n): n is FakeText => n instanceof FakeText)
        .map((n) => n.data)
        .join("");
    }

    set value(next: string | number) {
      this._value = String(next);
      this.attributes.set("value", this._value);
    }

    get selected(): boolean {
      return this._selected;
    }

    set selected(next: boolean) {
      const flag = Boolean(next);
      if (flag && this.parentNode instanceof FakeSelectElement) {
        for (const opt of this.parentNode.options) opt._selected = false;
      }
      this._selected = flag;
    }

    setSelectedInternal(next: boolean): void {
      this._selected = next;
    }

    override cloneNode(deep = false): FakeOptionElement {
      const copy = super.cloneNode(deep) as FakeOptionElement;
      copy._value = this._value;
      copy._selected = this._selected;
      return copy;
    }
  }

  class FakeSelectElement extends FakeElement {
    constructor() {
      super("select");
    }

    get options(): FakeOptionElement[] {
      return this.childNodes.filter(
        (node): node is FakeOptionElement => node instanceof FakeOptionElement,
      );
    }

    get selectedIndex(): number {
      return this.options.findIndex((opt) => opt.selected);
    }

    get value(): string {
      const selected = this.options.find((opt) => opt.selected);
      return selected ? selected.value : "";
    }

    set value(next: string) {
      const target = String(next);
      let matched = false;
      for (const opt of this.options) {
        if (!matched && opt.value === target) {
          opt.setSelectedInternal(true);
          matched = true;
        } else {
          opt.setSelectedInternal(false);
        }
      }
    }

    override insertBefore<T extends FakeNode>(child: T, reference: FakeNode | null): T {
      if (child instanceof FakeOptionElement && child.selected) {
        for (const opt of this.options) {
          if (opt !== child) opt.setSelectedInternal(false);
        }
      }
      return super.insertBefore(child, reference);
    }

    protected override onChildrenMutated(): void {
      const opts = this.options;
      if (opts.length > 0 && !opts.some((opt) => opt.selected)) {
        opts[0]!.setSelectedInternal(true);
      }
    }
  }

  function createFakeElement(tag: string): FakeElement {
    const lower = tag.toLowerCase();
    if (lower === "select") return new FakeSelectElement();
    if (lower === "option") return new FakeOptionElement();
    return new FakeElement(lower);
  }

  function parseSimpleTemplate(html: string): FakeElement {
    const match = /^<([a-z0-9-]+)([^>]*)>/iu.exec(html.trim());
    if (!match) return new FakeElement("div");
    const el = createFakeElement(match[1]!);
    const attrs = match[2] ?? "";
    for (const attr of attrs.matchAll(/([a-z0-9-]+)=(?:"([^"]*)"|([^\s>]+))/giu)) {
      el.setAttribute(attr[1]!, attr[2] ?? attr[3] ?? "");
    }
    return el;
  }

  const fakeDocument = {
    createElement(tag: string) {
      if (tag === "template") {
        let inner = "";
        return {
          get innerHTML() {
            return inner;
          },
          set innerHTML(val: string) {
            inner = val;
          },
          get content() {
            return {
              get firstChild() {
                return parseSimpleTemplate(inner);
              },
            };
          },
        };
      }
      return createFakeElement(tag);
    },
    createTextNode(text: string) {
      return new FakeText(text);
    },
    importNode(node: FakeNode, deep = false) {
      return node.cloneNode(deep);
    },
  };

  Object.defineProperty(globalThis, "document", {
    value: fakeDocument,
    configurable: true,
    writable: true,
  });

  // Compile dashboard/src/components/ui/Form.tsx with babel-preset-solid (dom)
  // so this test executes the real Select component implementation.
  const formSource = readFileSync(
    resolve(dashboardDir, "src/components/ui/Form.tsx"),
    "utf8",
  );
  const jsWithJsx = ts.transpileModule(formSource, {
    compilerOptions: {
      jsx: ts.JsxEmit.Preserve,
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
    },
  }).outputText;
  const compiled = babel.transformSync(jsWithJsx, {
    filename: "Form.jsx",
    presets: [[solidPreset, { generate: "dom" }]],
  });
  if (!compiled?.code) {
    throw new Error("Failed to compile Form.tsx with babel-preset-solid");
  }

  const rewritten = compiled.code
    .replaceAll(
      /^import\s+\{([^}]+)\}\s+from\s+"solid-js\/web";$/gmu,
      (_m: string, names: string) =>
        `const { ${names.replaceAll(/\bas\b/gu, ":")} } = __solidWeb;`,
    )
    .replaceAll(
      /^import\s+\{([^}]+)\}\s+from\s+"solid-js";$/gmu,
      (_m: string, names: string) =>
        `const { ${names.replaceAll(/\bas\b/gu, ":")} } = __solid;`,
    )
    .replaceAll(/^export function /gmu, "function ");

  const { Select } = new Function(
    "__solid",
    "__solidWeb",
    `${rewritten}\nreturn { Select };`,
  )(solid, solidWeb) as {
    Select: (props: Record<string, unknown>) => FakeSelectElement;
  };

  function makeOption(value: string | number, label: string, selected = false): FakeOptionElement {
    const opt = new FakeOptionElement();
    opt.value = value;
    if (selected) opt.selected = true;
    opt.appendChild(new FakeText(label));
    return opt;
  }

  describe("Select value synchronization", () => {
    test("static <For> with numeric value={90} selects 90 instead of falling back to 30", () => {
      const h = solid.createRoot((dispose: () => void) => {
        const [days, setDays] = solid.createSignal(90);
        const selectEl = solidWeb.createComponent(Select, {
          name: "apiKeyExpiration",
          get value() {
            return days();
          },
          get children() {
            return solidWeb.createComponent(solid.For, {
              each: [30, 90, 365],
              children: (d: number) => makeOption(d, `${d} days`),
            });
          },
        });
        return { selectEl, setDays, dispose };
      });
      try {
        expect(h.selectEl.options.map((o) => o.value)).toEqual(["30", "90", "365"]);
        expect(h.selectEl.value).toBe("90");

        h.setDays(365);
        expect(h.selectEl.value).toBe("365");

        h.setDays(30);
        expect(h.selectEl.value).toBe("30");
      } finally {
        h.dispose();
      }
    });

    test("async options [] -> ['ws-1', 'ws-2'] synchronizes controlled value='ws-2' once options mount", () => {
      const h = solid.createRoot((dispose: () => void) => {
        const [workspaceId, setWorkspaceId] = solid.createSignal("ws-2");
        const [workspaces, setWorkspaces] = solid.createSignal<readonly string[]>([]);
        const selectEl = solidWeb.createComponent(Select, {
          class: "workspace-switcher",
          get value() {
            return workspaceId();
          },
          get children() {
            return solidWeb.createComponent(solid.For, {
              get each() {
                return workspaces();
              },
              children: (id: string) => makeOption(id, id),
            });
          },
        });
        return { selectEl, setWorkspaceId, setWorkspaces, dispose };
      });
      try {
        expect(h.selectEl.options).toHaveLength(0);
        expect(h.selectEl.value).toBe("");

        // Async fetch resolves: options appear after initial mount.
        h.setWorkspaces(["ws-1", "ws-2", "ws-3"]);
        expect(h.selectEl.options.map((o) => o.value)).toEqual(["ws-1", "ws-2", "ws-3"]);
        expect(h.selectEl.value).toBe("ws-2");

        // Subsequent controlled update stays synchronized.
        h.setWorkspaceId("ws-3");
        expect(h.selectEl.value).toBe("ws-3");
      } finally {
        h.dispose();
      }
    });

    test("mixed static placeholder <option> + <Show> child synchronizes once <Show> mounts", () => {
      const h = solid.createRoot((dispose: () => void) => {
        const [choice] = solid.createSignal("if-2");
        const [ready, setReady] = solid.createSignal(false);
        const selectEl = solidWeb.createComponent(Select, {
          get value() {
            return choice();
          },
          get children() {
            return [
              makeOption("", "Choose..."),
              solidWeb.createComponent(solid.Show, {
                get when() {
                  return ready();
                },
                get children() {
                  return [
                    makeOption("if-1", "First"),
                    makeOption("if-2", "Second"),
                  ];
                },
              }),
            ];
          },
        });
        return { selectEl, setReady, dispose };
      });
      try {
        expect(h.selectEl.options.map((o) => o.value)).toEqual([""]);
        h.setReady(true);
        expect(h.selectEl.options.map((o) => o.value)).toEqual(["", "if-1", "if-2"]);
        expect(h.selectEl.value).toBe("if-2");
      } finally {
        h.dispose();
      }
    });

    test("forwards function ref (e.g. ConnectionCreateForm signal setter) while syncing value", () => {
      const h = solid.createRoot((dispose: () => void) => {
        const [captured, setCaptured] = solid.createSignal<FakeSelectElement | undefined>(undefined);
        const [provider] = solid.createSignal("cloudflare");
        const [providers, setProviders] = solid.createSignal<readonly string[]>([]);

        const selectEl = solidWeb.createComponent(Select, {
          id: "connection-provider",
          name: "provider",
          ref: setCaptured,
          get value() {
            return provider();
          },
          get children() {
            return solidWeb.createComponent(solid.For, {
              get each() {
                return providers();
              },
              children: (id: string) => makeOption(id, id),
            });
          },
        });
        return { selectEl, captured, setProviders, dispose };
      });
      try {
        expect(h.captured()).toBe(h.selectEl);
        h.setProviders(["aws", "cloudflare"]);
        expect(h.selectEl.value).toBe("cloudflare");
      } finally {
        h.dispose();
      }
    });

    test("leaves uncontrolled <Select> without value prop untouched when options use selected", () => {
      const h = solid.createRoot((dispose: () => void) => {
        const selectEl = solidWeb.createComponent(Select, {
          name: "theme",
          get children() {
            return solidWeb.createComponent(solid.For, {
              each: ["system", "light", "dark"],
              children: (theme: string) => makeOption(theme, theme, theme === "dark"),
            });
          },
        });
        return { selectEl, dispose };
      });
      try {
        expect(h.selectEl.value).toBe("dark");
      } finally {
        h.dispose();
      }
    });
  });
}
