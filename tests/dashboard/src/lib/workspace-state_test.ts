import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  selectAvailableWorkspaceId,
} from "../../../../dashboard/src/lib/workspace-state.ts";

const here = dirname(fileURLToPath(import.meta.url));
const workspaceStateSource = readFileSync(
  resolve(here, "../../../../dashboard/src/lib/workspace-state.ts"),
  "utf8",
);

test("selectAvailableWorkspaceId keeps an accessible Workspace id", () => {
  expect(
    selectAvailableWorkspaceId("ws_b", [{ id: "ws_a" }, { id: "ws_b" }]),
  ).toBe("ws_b");
});

test("selectAvailableWorkspaceId replaces stale persisted Workspace ids", () => {
  expect(
    selectAvailableWorkspaceId("ws_old", [
      { id: "ws_new" },
      { id: "ws_other" },
    ]),
  ).toBe("ws_new");
});

test("selectAvailableWorkspaceId clears when no Workspaces are accessible", () => {
  expect(selectAvailableWorkspaceId("ws_old", [])).toBe("");
});

test("current Workspace storage uses one canonical key", () => {
  expect(workspaceStateSource).toContain(
    'const STORAGE_KEY = "takosumi.currentWorkspaceId"',
  );
  expect(workspaceStateSource).not.toContain("LEGACY_STORAGE_KEYS");
  expect(workspaceStateSource).not.toContain("tg_apps_space_id");
});

test("workspace-state boots and updates in-memory state when localStorage getter throws SecurityError", async () => {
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
      `../../../../dashboard/src/lib/workspace-state.ts?blocked-getter=${Date.now()}`
    );
    expect(mod.currentWorkspaceId()).toBe("");
    expect(() => mod.setCurrentWorkspaceId(" ws_safe ")).not.toThrow();
    expect(mod.currentWorkspaceId()).toBe("ws_safe");
    expect(() => mod.clearStoredWorkspaceId()).not.toThrow();
    expect(() => mod.setCurrentWorkspaceId("")).not.toThrow();
    expect(mod.currentWorkspaceId()).toBe("");
  } finally {
    if (storageDescriptor) {
      Object.defineProperty(globalThis, "localStorage", storageDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "localStorage");
    }
  }
});

test("workspace-state tolerates throwing localStorage.setItem and removeItem", async () => {
  const storageDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "localStorage",
  );
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: () => {
        throw new DOMException("Blocked", "SecurityError");
      },
      setItem: () => {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      },
      removeItem: () => {
        throw new DOMException("Blocked", "SecurityError");
      },
    },
  });
  try {
    const mod = await import(
      `../../../../dashboard/src/lib/workspace-state.ts?throwing-methods=${Date.now()}`
    );
    expect(mod.currentWorkspaceId()).toBe("");
    expect(() => mod.setCurrentWorkspaceId("ws_mem")).not.toThrow();
    expect(mod.currentWorkspaceId()).toBe("ws_mem");
    expect(() => mod.clearStoredWorkspaceId()).not.toThrow();
    expect(mod.currentWorkspaceId()).toBe("ws_mem");
    expect(() => mod.setCurrentWorkspaceId("")).not.toThrow();
    expect(mod.currentWorkspaceId()).toBe("");
  } finally {
    if (storageDescriptor) {
      Object.defineProperty(globalThis, "localStorage", storageDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "localStorage");
    }
  }
});
