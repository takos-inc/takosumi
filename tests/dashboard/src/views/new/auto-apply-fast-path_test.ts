import { expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { GitInstallPlanResponse, GitInstallPlanUserAction } from "takosumi-contract";

const root = resolve(import.meta.dir, "../../../../..");
const dashboard = resolve(root, "dashboard");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

if (process.env.TAKOSUMI_BROWSER_SUBTEST !== "1") {
  test("1-tap auto-apply flags remain strictly in-memory and guarded on plan safety", () => {
    const controller = read("dashboard/src/views/new/use-install-attempt.ts");
    const execution = read("dashboard/src/views/new/InstallExecution.tsx");
    const view = read("dashboard/src/views/new/InstallView.tsx");

    expect(controller).not.toMatch(/(?:localStorage|sessionStorage|history\.replaceState|searchParams)[^\n]*autoApply/u);
    expect(view).not.toMatch(/(?:localStorage|sessionStorage|history\.replaceState|searchParams)[^\n]*pendingStoreDirectInstall/u);
    expect(execution).toContain("props.autoApplyArmed &&");
    expect(execution).toContain("!destructive() &&");
    expect(execution).toContain("!hasReplace() &&");
    expect(execution).toContain("costSafeForAutoApply()");
    expect(execution).toContain("props.onAutoApplyDisarm?.()");
  });

  test("click-armed 1-tap fast path behavior runs cleanly under browser reactive Solid", async () => {
    const child = Bun.spawn(
      [process.execPath, "test", "--conditions=browser", import.meta.path],
      {
        env: { ...process.env, TAKOSUMI_BROWSER_SUBTEST: "1" },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
        killSignal: "SIGKILL",
      },
    );
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect({ exitCode, stdout, stderr }).toMatchObject({ exitCode: 0 });
    expect(stderr).toContain("4 pass");
    expect(stderr).toContain("0 fail");
  }, 90_000);
} else {
  const solid = await import(resolve(dashboard, "node_modules/solid-js/dist/solid.js"));
  const apiPath = resolve(dashboard, "src/lib/control-api.ts");
  const api = await import(apiPath);

  type Call = { readonly name: string; readonly args: readonly unknown[] };
  const calls: Call[] = [];
  let handlers: Record<string, (...args: never[]) => Promise<unknown>> = {};

  function scripted(name: string) {
    return async (...args: unknown[]) => {
      calls.push({ name, args });
      const handler = handlers[name];
      if (!handler) throw new Error(`unexpected request: ${name}`);
      return await (handler as (...values: unknown[]) => Promise<unknown>)(...args);
    };
  }

  mock.module(apiPath, () => ({
    ...api,
    createGitInstallAttempt: scripted("createGitInstallAttempt"),
    getGitInstallPlan: scripted("getGitInstallPlan"),
    reconcileGitInstallPlan: scripted("reconcileGitInstallPlan"),
    answerGitInstallAttempt: scripted("answerGitInstallAttempt"),
    discardGitInstallAttempt: scripted("discardGitInstallAttempt"),
    resolveStableSourceTag: scripted("resolveStableSourceTag"),
    appOwnershipAvailable: async () => false,
    legacyInstallWorkspaceId: async (workspaceId?: string) => workspaceId,
  }));

  const { setCurrentWorkspaceId } = await import(resolve(dashboard, "src/lib/workspace-state.ts"));
  const { useInstallAttempt } = await import(resolve(dashboard, "src/views/new/use-install-attempt.ts"));
  setCurrentWorkspaceId("ws_alpha");

  const ID = "gip_fastpath_00000001";
  const URL_ = "https://github.com/example/office.git";

  function respond(
    userAction: GitInstallPlanUserAction,
    generation: number,
    phase: string = userAction.kind === "review_run" ? "reviewable" : "awaiting_input",
  ): GitInstallPlanResponse {
    return {
      installPlan: {
        id: ID,
        workspaceId: "ws_alpha",
        createdBy: "sub_me",
        operation: "install",
        mode: "attempt",
        requestDigest: "sha256:fast",
        source: { name: "office", url: URL_, ref: "HEAD", path: "." },
        capsule: { name: "office", environment: "production" },
        options: {},
        phase: phase as GitInstallPlanResponse["installPlan"]["phase"],
        generation,
        createdAt: "2026-10-28T00:00:00.000Z",
        updatedAt: "2026-10-28T00:00:00.000Z",
      },
      nextAction: "none",
      userAction,
      links: { self: `/api/v1/install-plans/${ID}` },
    };
  }

  const readyInputs: GitInstallPlanUserAction = {
    kind: "provide_inputs",
    modulePath: ".",
    name: { current: "office", proposed: "office", conflict: false },
    connections: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        moduleLocalName: "cloudflare",
        selectedConnectionId: "pc_cf_1",
        autoSelected: true,
        candidates: [{ id: "pc_cf_1", displayName: "Cloudflare", status: "verified", scope: "workspace" }],
      },
    ],
    interfaces: [],
    variables: [],
    resources: [],
    missing: [],
  };

  const missingConnectionInputs: GitInstallPlanUserAction = {
    ...readyInputs,
    connections: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        moduleLocalName: "cloudflare",
        autoSelected: false,
        candidates: [],
      },
    ],
    missing: ["connections"],
  };

  const reviewRun: GitInstallPlanUserAction = {
    kind: "review_run",
    runId: "run_plan_fast_1",
    capsuleId: "cap_fast_1",
    review: {
      modulePath: ".",
      connections: [],
      settings: [],
    },
  };

  async function flush(turns = 8) {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve();
      await new Promise((resolveTimer) => setTimeout(resolveTimer, 5));
    }
  }

  const candidate = { url: URL_, ref: "HEAD", sourcePath: ".", modulePath: "." } as const;

  test("click-armed start confirms immediately without waiting for settleMs", async () => {
    calls.length = 0;
    handlers = {
      createGitInstallAttempt: async () => respond(readyInputs, 1),
      answerGitInstallAttempt: async () => respond(reviewRun, 2),
    };
    let dispose!: () => void;
    const attempt = solid.createRoot((d: () => void) => {
      dispose = d;
      const [attemptId, setAttemptId] = solid.createSignal<string | undefined>(undefined);
      return useInstallAttempt({
        principalId: "sub_me",
        accountId: "ws_alpha",
        attemptId,
        onStarted: (id) => setAttemptId(id),
        onLeft: () => setAttemptId(undefined),
        settleMs: 10_000,
      });
    });
    try {
      await attempt.start(candidate, { fromStore: false, autoApply: true });
      await flush();
      expect(attempt.autoApplyArmed()).toBe(true);
      expect(attempt.isFreshSession()).toBe(true);
      expect(calls.map((c) => c.name)).toEqual([
        "createGitInstallAttempt",
        "answerGitInstallAttempt",
      ]);
      expect(attempt.view().stage).toBe("review");
    } finally {
      dispose();
    }
  });

  test("missing required connections disarm autoApplyArmed automatically", async () => {
    calls.length = 0;
    handlers = {
      createGitInstallAttempt: async () => respond(missingConnectionInputs, 1),
    };
    let dispose!: () => void;
    const attempt = solid.createRoot((d: () => void) => {
      dispose = d;
      const [attemptId, setAttemptId] = solid.createSignal<string | undefined>(undefined);
      return useInstallAttempt({
        principalId: "sub_me",
        accountId: "ws_alpha",
        attemptId,
        onStarted: (id) => setAttemptId(id),
        onLeft: () => setAttemptId(undefined),
        settleMs: 10_000,
      });
    });
    try {
      await attempt.start(candidate, { fromStore: false, autoApply: true });
      await flush();
      expect(attempt.autoApplyArmed()).toBe(false);
      expect(calls.map((c) => c.name)).toEqual(["createGitInstallAttempt"]);
    } finally {
      dispose();
    }
  });

  test("submitInstall re-arms autoApplyArmed and confirms immediately", async () => {
    calls.length = 0;
    let answerCount = 0;
    handlers = {
      createGitInstallAttempt: async () => respond(missingConnectionInputs, 1),
      answerGitInstallAttempt: async () => {
        answerCount += 1;
        return answerCount === 1 ? respond(readyInputs, 2) : respond(reviewRun, 3);
      },
    };
    let dispose!: () => void;
    const attempt = solid.createRoot((d: () => void) => {
      dispose = d;
      const [attemptId, setAttemptId] = solid.createSignal<string | undefined>(undefined);
      return useInstallAttempt({
        principalId: "sub_me",
        accountId: "ws_alpha",
        attemptId,
        onStarted: (id) => setAttemptId(id),
        onLeft: () => setAttemptId(undefined),
        settleMs: 10_000,
      });
    });
    try {
      await attempt.start(candidate, { fromStore: false, autoApply: true });
      await flush();
      expect(attempt.autoApplyArmed()).toBe(false);
      await attempt.chooseConnection(missingConnectionInputs.connections[0]!, "pc_cf_1");
      await flush();
      expect(attempt.view().readyToConfirm).toBe(true);
      expect(calls.filter((c) => c.name === "answerGitInstallAttempt")).toHaveLength(1);
      await attempt.submitInstall();
      await flush();
      expect(attempt.autoApplyArmed()).toBe(true);
      expect(calls.filter((c) => c.name === "answerGitInstallAttempt")).toHaveLength(2);
      expect(attempt.view().stage).toBe("review");
    } finally {
      dispose();
    }
  });

  test("reopening an attempt from the URL stays read-only with autoApplyArmed=false and isFreshSession=false", async () => {
    calls.length = 0;
    handlers = {
      getGitInstallPlan: async () => respond(readyInputs, 1),
    };
    let dispose!: () => void;
    const attempt = solid.createRoot((d: () => void) => {
      dispose = d;
      return useInstallAttempt({
        principalId: "sub_me",
        accountId: "ws_alpha",
        attemptId: () => ID,
        onStarted: () => {},
        onLeft: () => {},
        settleMs: 10,
      });
    });
    try {
      await flush();
      expect(attempt.autoApplyArmed()).toBe(false);
      expect(attempt.isFreshSession()).toBe(false);
      expect(calls.map((c) => c.name)).toEqual(["getGitInstallPlan"]);
    } finally {
      dispose();
    }
  });
}
