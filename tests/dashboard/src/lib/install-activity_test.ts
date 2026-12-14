import { afterEach, describe, expect, test } from "bun:test";
import {
  forgetInstallActivity,
  installRepository,
  readInstallRepository,
  rememberInstallRepository,
  type InstallRepositories,
  readInstallActivityIds,
  rememberInstallActivity,
  type InstallActivityOwner,
} from "../../../../dashboard/src/lib/install-activity.ts";

import { hasInstallActivity } from "../../../../dashboard/src/lib/install-activity-key.ts";

const owner: InstallActivityOwner = {
  principalId: "principal-1",
  accountId: "account-1",
  workspaceId: "workspace-1",
};

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => { values.set(key, String(value)); },
  };
}

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const originalNow = Date.now;

function installWindow() {
  const target = new EventTarget() as EventTarget & { localStorage: Storage };
  target.localStorage = memoryStorage();
  Object.defineProperty(globalThis, "window", { configurable: true, value: target });
  return target;
}

afterEach(() => {
  Date.now = originalNow;
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
});

describe("install activity pointers", () => {
  test("keeps only bounded opaque ids and separates principal, account and workspace scopes", () => {
    const win = installWindow();
    Date.now = () => 1_000_000;
    for (let index = 0; index < 6; index++) rememberInstallActivity(owner, `gip_${index.toString(16).padStart(16, "0")}`);

    expect(readInstallActivityIds(owner)).toEqual(["gip_0000000000000005", "gip_0000000000000004", "gip_0000000000000003", "gip_0000000000000002"]);
    expect(readInstallActivityIds({ ...owner, accountId: "account-2" })).toEqual([]);
    expect(readInstallActivityIds({ ...owner, workspaceId: "workspace-2" })).toEqual([]);
    expect(readInstallActivityIds({ ...owner, principalId: "principal-2" })).toEqual([]);
    expect(Array.from({ length: win.localStorage.length }, (_, index) => win.localStorage.key(index)!)[0])
      .not.toContain(owner.principalId);

    const values = Array.from({ length: win.localStorage.length }, (_, index) => {
      const key = win.localStorage.key(index)!;
      return win.localStorage.getItem(key)!;
    }).join(" ");
    expect(values).toContain('"attemptId":"gip_0000000000000005"');
    expect(values).not.toMatch(/https?:|displayName|credential|secret/iu);
  });

  test("only a matching live tab and verified install can rule out another repository", () => {
    const { localStorage } = installWindow();
    Date.now = () => 1_000_000;
    const record = rememberInstallActivity(owner, "gip_0000000000000001")!;
    const known: InstallRepositories = new Map();
    const plan = {
      id: record.attemptId, mode: "attempt", createdBy: owner.principalId, workspaceId: owner.workspaceId!,
      operation: "install", generation: 2, phase: "awaiting_input", options: {}, requestDigest: "digest",
      capsule: { name: "notes", environment: "production" },
      source: { name: "notes", url: "https://example.test/Team/Notes.git", path: ".", ref: "HEAD" },
      createdAt: "2026-01-12T00:00:00Z", updatedAt: "2026-01-12T00:00:00Z",
    } as const;
    let current = true;
    const remember = () => rememberInstallRepository(known, owner, record, plan, () => current);
    remember();
    expect(readInstallRepository(known, owner, record)).toBe(installRepository("https://example.test/team/notes/"));
    expect(readInstallRepository(known, owner, record)).not.toBe(installRepository("https://example.test/team/music"));
    expect(readInstallRepository(new Map(), owner, record)).toBeUndefined();
    expect(readInstallRepository(known, owner, { ...record, at: record.at - 1 })).toBeUndefined();
    for (const other of [{ workspaceId: "ws-other" }, { principalId: "someone" }, { accountId: "else" }]) {
      expect(readInstallRepository(known, { ...owner, ...other }, record)).toBeUndefined();
    }
    expect(JSON.parse(localStorage.getItem(localStorage.key(0)!)!)).toEqual([record]);
    expect(Object.keys(record).sort()).toEqual(["at", "attemptId"]);
    for (const change of [
      { id: "gip_0000000000000002" }, { createdBy: "someone" }, { operation: "revision" }, { mode: undefined },
      { source: { ...plan.source, url: "ssh://example.test/team/notes" } },
    ] as const) {
      rememberInstallRepository(known, owner, record, { ...plan, ...change }, () => current);
      expect(readInstallRepository(known, owner, record)).toBeUndefined();
      remember();
    }
    current = false;
    expect(readInstallRepository(known, owner, record)).toBeUndefined();
    current = true;
    Date.now = () => record.at + 7 * 24 * 60 * 60 * 1000;
    expect(readInstallRepository(known, owner, record)).toBeUndefined();
  });

  test("ambiguous repository text does not distinguish two installs", () => {
    for (const url of ["", "not a URL", "https://example.test/%61", "https://example.test/team?ref=1",
      "https://test@example.test/team/a", "https://example.test/", "https://example.test/team#main"]) {
      expect(installRepository(url)).toBeUndefined();
    }
  });

  test("expires old pointers and forgets only the requested attempt", () => {
    installWindow();
    let now = 1_000_000;
    Date.now = () => now;
    rememberInstallActivity(owner, "gip_0000000000000001");
    now += 7 * 24 * 60 * 60 * 1000;
    expect(readInstallActivityIds(owner)).toEqual([]);
    rememberInstallActivity(owner, "gip_0000000000000002");
    rememberInstallActivity(owner, "gip_0000000000000003");
    forgetInstallActivity(owner, "gip_0000000000000003");
    expect(readInstallActivityIds(owner)).toEqual(["gip_0000000000000002"]);
  });

  test("an idle Home needs no reader, and duplicate pointers represent one job", () => {
    const { localStorage } = installWindow();
    localStorage.setItem("unrelated", "elsewhere");
    expect(hasInstallActivity()).toBe(false);
    const id = "gip_0000000000000003";
    rememberInstallActivity(owner, id);
    expect(hasInstallActivity()).toBe(true);
    const key = localStorage.key(1)!;
    const [entry] = JSON.parse(localStorage.getItem(key)!);
    localStorage.setItem(key, JSON.stringify([entry, entry]));
    expect(readInstallActivityIds(owner)).toEqual([id]);
    forgetInstallActivity(owner, id);
    expect(hasInstallActivity()).toBe(false);
    expect(localStorage.length).toBe(1);
  });

  test("supports a selected-context key with no Workspace id", () => {
    installWindow();
    const personal = { principalId: owner.principalId, accountId: owner.accountId };
    rememberInstallActivity(personal, "gip_0000000000000005");
    expect(readInstallActivityIds(personal)).toEqual(["gip_0000000000000005"]);
    expect(readInstallActivityIds(owner)).toEqual([]);
  });

  test("ignores malformed ids and unavailable browser storage", () => {
    const win = installWindow();
    rememberInstallActivity(owner, "https://private.example/repo?token=secret");
    expect(readInstallActivityIds(owner)).toEqual([]);
    Object.defineProperty(globalThis, "window", { configurable: true, get: () => { throw new Error("blocked"); } });
    expect(() => rememberInstallActivity(owner, "gip_0000000000000004")).not.toThrow();
    expect(readInstallActivityIds(owner)).toEqual([]);
    void win;
  });
});
