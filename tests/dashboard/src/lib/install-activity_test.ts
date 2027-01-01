import { afterEach, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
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
const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
const originalFetch = globalThis.fetch;
const originalNow = Date.now;

function installWindow() {
  const target = new EventTarget() as EventTarget & {
    localStorage: Storage;
    history: { length: number; state: unknown; replaceState: (next: unknown) => void };
    location: URL;
  };
  target.localStorage = memoryStorage();
  target.history = {
    length: 1,
    state: { _depth: 0 },
    replaceState(next) { this.state = next; },
  };
  target.location = new URL("https://dashboard.test/");
  Object.defineProperty(globalThis, "window", { configurable: true, value: target });
  return target;
}

function installDocument() {
  const doc = Object.assign(new EventTarget(), { hidden: false, documentElement: { lang: "" } });
  Object.defineProperty(globalThis, "document", { configurable: true, value: doc });
  return doc;
}

afterEach(() => {
  Date.now = originalNow;
  globalThis.fetch = originalFetch;
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
  if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
  else Reflect.deleteProperty(globalThis, "document");
});

if (Bun.env.TAKOSUMI_INSTALL_ACTIVITY_CLIENT !== "1") {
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

  test("failed background receipts verify live Capsule state under Solid reactivity (Wave 6 E#4)", async () => {
    const child = Bun.spawn(
      [process.execPath, "test", "--conditions=browser", import.meta.path],
      {
        env: { ...process.env, TAKOSUMI_INSTALL_ACTIVITY_CLIENT: "1" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 8_000,
        killSignal: "SIGKILL",
      },
    );
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ code, stdout, stderr }).toMatchObject({ code: 0 });
    expect(stderr).toContain("10 pass");
    expect(stderr).toContain("0 fail");
  }, 10_000);
});
} else {
  installWindow();
  installDocument();
  const solid = await import(
    resolve(import.meta.dir, "../../../../dashboard/node_modules/solid-js/dist/solid.js")
  );
  const { followInstallActivity } = await import(
    "../../../../dashboard/src/lib/install-activity-reader.ts"
  );
  const { resetAppOwnershipCache } = await import(
    "../../../../dashboard/src/lib/control-api.ts"
  );

  const settle = (ms = 20) => new Promise((done) => setTimeout(done, ms));
  const ATTEMPT_ID = "gip_0000000000000042";
  const CAPSULE_ID = "cap-retry-1";
  const PLAN_RUN_ID = "run-plan-1";

  function failedPlanResponse() {
    return {
      installPlan: {
        id: ATTEMPT_ID,
        mode: "attempt",
        createdBy: owner.principalId,
        workspaceId: owner.workspaceId,
        capsuleId: CAPSULE_ID,
        planRunId: PLAN_RUN_ID,
        operation: "install",
        generation: 3,
        phase: "reviewable",
        options: {},
        requestDigest: "digest",
        capsule: { name: "notes", environment: "production" },
        source: { name: "notes", url: "https://example.test/team/notes.git", path: ".", ref: "HEAD" },
        createdAt: "2026-01-12T00:00:00Z",
        updatedAt: "2026-01-12T00:00:00Z",
      },
      userAction: { kind: "review_run", capsuleId: CAPSULE_ID, planRunId: PLAN_RUN_ID },
      nextAction: "review_run",
      backgroundInstall: { stage: "failed", applyRunId: "run-apply-failed-1" },
    };
  }

  function capsuleAppResponse(overrides: Record<string, unknown>) {
    return {
      app: {
        kind: "takosumi.capsule-app@v1",
        capsuleId: CAPSULE_ID,
        workspaceId: owner.workspaceId,
        name: "notes",
        status: "active",
        applied: false,
        state: "needs_attention",
        primaryAction: "manage",
        problems: [],
        screens: [],
        version: {},
        progress: {},
        uninstall: {},
        ...overrides,
      },
    };
  }

  function stubReaderFetch(capsuleAppReply: () => Response) {
    resetAppOwnershipCache();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "https://dashboard.test");
      if (url.pathname.endsWith("/apps")) {
        return Response.json({ projection: "home", apps: [] });
      }
      if (url.pathname.includes(`/install-plans/${ATTEMPT_ID}`)) {
        return Response.json(failedPlanResponse());
      }
      if (url.pathname.endsWith(`/capsules/${CAPSULE_ID}/app`)) {
        return capsuleAppReply();
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
  }

  afterEach(() => {
    resetAppOwnershipCache();
  });

  test("the Store follows the original paid setup through tab closure, handoff and manual recovery", async () => {
    for (const [phase, status, stage] of [
      ["syncing_source", "active", "preparing"],
      ["awaiting_input", "active", "preparing"],
      ["analyzing_compatibility", "unknown", "checking"],
      ["compiling_install", undefined, "setup"],
      ["awaiting_input", undefined, "setup"],
    ] as const) {
      installWindow();
      installDocument();
      resetAppOwnershipCache();
      const at = originalNow();
      Date.now = () => at;
      rememberInstallActivity(owner, ATTEMPT_ID);
      // A later visit cannot infer that the earlier work failed just
      // because the original fast acceptance-polling window has elapsed.
      Date.now = () => at + 120_000;
      const commands: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "https://dashboard.test");
        if (init?.method && init.method !== "GET") commands.push(init.method);
        if (url.pathname.endsWith("/apps")) return Response.json({ projection: "home", apps: [] });
        if (url.pathname.includes("/install-plans/" + ATTEMPT_ID)) {
          return Response.json({
            installPlan: { ...failedPlanResponse().installPlan, phase, capsuleId: undefined,
              planRunId: undefined, runnerComputeProvider: "operator" },
            backgroundPreparation: status, totalInstallMaximumMicros: 200_000,
            nextAction: phase === "awaiting_input" ? "none" : "reconcile",
            userAction: { kind: phase === "awaiting_input" ? "provide_inputs" : "wait" },
          });
        }
        return new Response(null, { status: 404 });
      }) as typeof fetch;
      await solid.createRoot(async (dispose: () => void) => {
        const reader = followInstallActivity(() => owner, () => () => true);
        try {
          await settle(50);
          expect(reader.activities()[0]).toMatchObject({ attemptId: ATTEMPT_ID, stage });
          expect(readInstallActivityIds(owner)).toEqual([ATTEMPT_ID]);
          expect(commands).toEqual([]);
        } finally {
          dispose();
        }
      });
    }
  });

  test("clears superseded failed receipt and notifies inventory when retry installed the app", async () => {
    installWindow();
    installDocument();
    rememberInstallActivity(owner, ATTEMPT_ID);
    stubReaderFetch(() => Response.json(capsuleAppResponse({ applied: true, state: "installed" })));
    await solid.createRoot(async (dispose: () => void) => {
      const reader = followInstallActivity(() => owner, () => () => true);
      try {
        await settle(50);
        expect(reader.activities()).toEqual([]);
        expect(readInstallActivityIds(owner)).toEqual([]);
        expect(reader.inventoryChange()).toEqual({
          capsuleIds: [CAPSULE_ID],
          verifiedCompleted: true,
          completion: {
            attemptId: ATTEMPT_ID, workspaceId: owner.workspaceId, capsuleId: CAPSULE_ID,
            source: { url: "https://example.test/team/notes.git", path: ".", ref: "HEAD" },
            label: "notes", stage: "refreshing", href: `/new?installPlan=${ATTEMPT_ID}`,
          },
        });
      } finally {
        dispose();
      }
    });
  });

  test("clears superseded failed receipt without inventory notification when app was destroyed", async () => {
    installWindow();
    installDocument();
    rememberInstallActivity(owner, ATTEMPT_ID);
    stubReaderFetch(() => Response.json(capsuleAppResponse({ status: "destroyed", state: "uninstalled" })));
    await solid.createRoot(async (dispose: () => void) => {
      const reader = followInstallActivity(() => owner, () => () => true);
      try {
        await settle(50);
        expect(reader.activities()).toEqual([]);
        expect(readInstallActivityIds(owner)).toEqual([]);
        expect(reader.inventoryChange()).toBeUndefined();
      } finally {
        dispose();
      }
    });
  });

  test("reflects installing stage when failed receipt has an active retry run on the same Capsule", async () => {
    installWindow();
    installDocument();
    rememberInstallActivity(owner, ATTEMPT_ID);
    stubReaderFetch(() => Response.json(capsuleAppResponse({ state: "installing" })));
    await solid.createRoot(async (dispose: () => void) => {
      const reader = followInstallActivity(() => owner, () => () => true);
      try {
        await settle(50);
        expect(reader.activities()).toHaveLength(1);
        expect(reader.activities()[0]!.stage).toBe("installing");
        expect(readInstallActivityIds(owner)).toEqual([ATTEMPT_ID]);
      } finally {
        dispose();
      }
    });
  });

  test.each([["needs_attention", "failed"], ["installing", "running"]])(
    "a setup resumed from the app page does not leave the original attempt unresolved (%s)", async (state, status) => {
      installWindow();
      installDocument();
      rememberInstallActivity(owner, ATTEMPT_ID);
      // The app page reviews the rest under a new Plan, so the latest Apply
      // names that Plan. The server reports no background receipt here.
      const resumed = { id: "run-apply-2", type: "apply", status, capsuleId: CAPSULE_ID,
        workspaceId: owner.workspaceId, planRunId: "run-plan-2" };
      resetAppOwnershipCache();
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const { pathname } = new URL(String(input), "https://dashboard.test");
        if (pathname.endsWith("/apps")) return Response.json({ projection: "home", apps: [] });
        if (pathname.includes(`/install-plans/${ATTEMPT_ID}`)) {
          return Response.json({ ...failedPlanResponse(), backgroundInstall: undefined });
        }
        if (pathname.endsWith(`/capsules/${CAPSULE_ID}/app`)) {
          return Response.json(capsuleAppResponse({ applied: true, state, latestRun: resumed }));
        }
        if (pathname.endsWith("/runs/run-apply-2")) return Response.json({ run: resumed });
        return new Response("not found", { status: 404 });
      }) as typeof fetch;
      await solid.createRoot(async (dispose: () => void) => {
        const reader = followInstallActivity(() => owner, () => () => true);
        try {
          await settle(50);
          expect(reader.unavailable()).toBe(false);
          expect(reader.activities().map((activity) => activity.stage))
            .toEqual(state === "installing" ? ["installing"] : []);
          expect(readInstallActivityIds(owner)).toEqual(state === "installing" ? [ATTEMPT_ID] : []);
        } finally {
          dispose();
        }
      });
    });

  test("removes failed receipt when getCapsuleApp fails transiently", async () => {
    installWindow();
    installDocument();
    rememberInstallActivity(owner, ATTEMPT_ID);
    stubReaderFetch(() => new Response("unavailable", { status: 503 }));
    await solid.createRoot(async (dispose: () => void) => {
      const reader = followInstallActivity(() => owner, () => () => true);
      try {
        await settle(50);
        expect(reader.activities()).toEqual([]);
        expect(readInstallActivityIds(owner)).toEqual([]);
      } finally {
        dispose();
      }
    });
  });

  test("removes failed receipt immediately when getCapsuleApp confirms unapplied needs_attention", async () => {
    installWindow();
    installDocument();
    rememberInstallActivity(owner, ATTEMPT_ID);
    stubReaderFetch(() => Response.json(capsuleAppResponse({ applied: false, state: "needs_attention" })));
    await solid.createRoot(async (dispose: () => void) => {
      const reader = followInstallActivity(() => owner, () => () => true);
      try {
        await settle(50);
        expect(reader.activities()).toEqual([]);
        expect(readInstallActivityIds(owner)).toEqual([]);
        expect(reader.inventoryChange()).toBeUndefined();
      } finally {
        dispose();
      }
    });
  });

  test("removes failed receipt without inventory notification when getCapsuleApp returns 403", async () => {
    installWindow();
    installDocument();
    rememberInstallActivity(owner, ATTEMPT_ID);
    stubReaderFetch(() => new Response("forbidden", { status: 403 }));
    await solid.createRoot(async (dispose: () => void) => {
      const reader = followInstallActivity(() => owner, () => () => true);
      try {
        await settle(50);
        expect(reader.activities()).toEqual([]);
        expect(readInstallActivityIds(owner)).toEqual([]);
        expect(reader.inventoryChange()).toBeUndefined();
      } finally {
        dispose();
      }
    });
  });

  test("removes stale failed receipt without inventory notification when getCapsuleApp returns 404 after acceptance window", async () => {
    installWindow();
    installDocument();
    let now = 1_000_000;
    Date.now = () => now;
    rememberInstallActivity(owner, ATTEMPT_ID);
    now += 61_000;
    stubReaderFetch(() => new Response("not found", { status: 404 }));
    await solid.createRoot(async (dispose: () => void) => {
      const reader = followInstallActivity(() => owner, () => () => true);
      try {
        await settle(50);
        expect(reader.activities()).toEqual([]);
        expect(readInstallActivityIds(owner)).toEqual([]);
        expect(reader.inventoryChange()).toBeUndefined();
      } finally {
        dispose();
      }
    });
  });
}
