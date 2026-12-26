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
    expect(stderr).toContain("10 pass");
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
      createGitInstallAttempt: async () => {
        const response = respond(readyInputs, 1);
        // Only the explicitly clicked customer-funded path may use this shortcut.
        return { ...response, installPlan: { ...response.installPlan, runnerComputeProvider: "customer" } };
      },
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

  test("a server-selected Runner cannot inherit a browser fast-path approval", async () => {
    calls.length = 0;
    const response = respond(readyInputs, 1);
    handlers = {
      createGitInstallAttempt: async () => ({
        ...response,
        installPlan: { ...response.installPlan, options: { runnerProfileId: "team" } },
      }),
    };
    let dispose!: () => void;
    const attempt = solid.createRoot((d: () => void) => {
      dispose = d;
      const [attemptId, setAttemptId] = solid.createSignal<string | undefined>(undefined);
      return useInstallAttempt({
        principalId: "sub_me", accountId: "ws_alpha", attemptId,
        onStarted: (id) => setAttemptId(id), onLeft: () => setAttemptId(undefined), settleMs: 10_000,
      });
    });
    try {
      await attempt.start(candidate, { fromStore: false, autoApply: true });
      await flush();
      expect(attempt.autoApplyArmed()).toBe(false);
      expect(calls.map((call) => call.name)).toEqual(["createGitInstallAttempt"]);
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

  test("submitInstall with a pending version draft triggers replan immediately instead of confirming the stale version", async () => {
    calls.length = 0;
    let creates = 0;
    const backgroundReady = (id: string, ref: string, generation: number): GitInstallPlanResponse => ({
      ...respond(readyInputs, generation),
      canInstallInBackground: true,
      installPlan: {
        ...respond(readyInputs, generation).installPlan,
        id,
        source: { name: "office", url: URL_, ref, path: "." },
      },
    });
    handlers = {
      createGitInstallAttempt: async (_ws: unknown, body: { source: { ref?: string } }) => {
        creates += 1;
        return backgroundReady(creates === 1 ? ID : "gip_fastpath_00000002", body.source.ref ?? "HEAD", 1);
      },
      discardGitInstallAttempt: async (id: string, expectedGeneration: number) => ({
        ...respond({ kind: "none" }, expectedGeneration + 1, "discarded"),
        installPlan: {
          ...respond({ kind: "none" }, expectedGeneration + 1, "discarded").installPlan,
          id,
        },
      }),
      answerGitInstallAttempt: async () => {
        throw new Error("stale version must never be confirmed");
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
      await attempt.start(candidate, { fromStore: false });
      await flush();
      expect(attempt.view().stage).toBe("provide_inputs");
      expect(attempt.view().readyToConfirm).toBe(true);
      attempt.setVersionDraft("v2.0.0");
      await attempt.submitInstall();
      await flush();
      expect(calls.filter((c) => c.name === "answerGitInstallAttempt")).toHaveLength(0);
      expect(calls.filter((c) => c.name === "discardGitInstallAttempt")).toHaveLength(1);
      const createCalls = calls.filter((c) => c.name === "createGitInstallAttempt");
      expect(createCalls).toHaveLength(2);
      expect(createCalls[1]!.args[1]).toMatchObject({ source: { url: URL_, ref: "v2.0.0" } });
      expect(attempt.autoApplyArmed()).toBe(false);
      expect(attempt.replanning()).toBe(false);
      expect(attempt.response()?.installPlan.source.ref).toBe("v2.0.0");
      expect(attempt.view().applyBlock).toBeUndefined();
    } finally {
      dispose();
    }
  });

  test("submitInstall while outdated from a committed version edit triggers replan immediately", async () => {
    calls.length = 0;
    let creates = 0;
    handlers = {
      createGitInstallAttempt: async (_ws: unknown, body: { source: { ref?: string } }) => {
        creates += 1;
        return {
          ...respond(readyInputs, 1),
          canInstallInBackground: true,
          installPlan: {
            ...respond(readyInputs, 1).installPlan,
            id: creates === 1 ? ID : "gip_fastpath_00000003",
            source: { name: "office", url: URL_, ref: body.source.ref ?? "HEAD", path: "." },
          },
        };
      },
      discardGitInstallAttempt: async (id: string, expectedGeneration: number) => ({
        ...respond({ kind: "none" }, expectedGeneration + 1, "discarded"),
        installPlan: {
          ...respond({ kind: "none" }, expectedGeneration + 1, "discarded").installPlan,
          id,
        },
      }),
      answerGitInstallAttempt: async () => {
        throw new Error("outdated attempt must never be confirmed");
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
      await attempt.start(candidate, { fromStore: false });
      await flush();
      attempt.setVersionDraft("v3.0.0");
      attempt.commitVersion();
      expect(attempt.outdated()).toBe(true);
      await attempt.submitInstall();
      await flush();
      expect(calls.filter((c) => c.name === "answerGitInstallAttempt")).toHaveLength(0);
      expect(calls.filter((c) => c.name === "discardGitInstallAttempt")).toHaveLength(1);
      const createCalls = calls.filter((c) => c.name === "createGitInstallAttempt");
      expect(createCalls).toHaveLength(2);
      expect(createCalls[1]!.args[1]).toMatchObject({ source: { url: URL_, ref: "v3.0.0" } });
    } finally {
      dispose();
    }
  });

  test("submitInstall with an invalid app name blocks both replan and confirmation", async () => {
    calls.length = 0;
    handlers = {
      createGitInstallAttempt: async () => ({
        ...respond(readyInputs, 1),
        canInstallInBackground: true,
      }),
      discardGitInstallAttempt: async () => {
        throw new Error("invalid name must not trigger replan");
      },
      answerGitInstallAttempt: async () => {
        throw new Error("invalid name must not confirm");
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
      await attempt.start(candidate, { fromStore: false });
      await flush();
      attempt.setNameDraft("Bad Name");
      attempt.setVersionDraft("v4.0.0");
      await attempt.submitInstall();
      await flush();
      expect(calls.map((c) => c.name)).toEqual(["createGitInstallAttempt"]);
      expect(attempt.outdated()).toBe(true);
      expect(attempt.view().applyBlock).toBe("invalid");
    } finally {
      dispose();
    }
  });

  test("non-background replan clears replanning when confirm fails and stays resumable", async () => {
    calls.length = 0;
    let creates = 0;
    let answers = 0;
    const replacementId = "gip_fastpath_00000004";
    const replacementReady = (): GitInstallPlanResponse => ({
      ...respond(readyInputs, 1),
      installPlan: {
        ...respond(readyInputs, 1).installPlan,
        id: replacementId,
        source: { name: "office", url: URL_, ref: "v2.0.0", path: "." },
      },
    });
    const replacementReview = (): GitInstallPlanResponse => ({
      ...respond(reviewRun, 2),
      installPlan: {
        ...respond(reviewRun, 2).installPlan,
        id: replacementId,
        source: { name: "office", url: URL_, ref: "v2.0.0", path: "." },
      },
    });
    handlers = {
      createGitInstallAttempt: async () => {
        creates += 1;
        return creates === 1 ? respond(readyInputs, 1) : replacementReady();
      },
      discardGitInstallAttempt: async (id: string, expectedGeneration: number) => ({
        ...respond({ kind: "none" }, expectedGeneration + 1, "discarded"),
        installPlan: {
          ...respond({ kind: "none" }, expectedGeneration + 1, "discarded").installPlan,
          id,
        },
      }),
      answerGitInstallAttempt: async () => {
        answers += 1;
        if (answers === 1) return respond(reviewRun, 2);
        if (answers === 2) throw new Error("confirm rejected");
        return replacementReview();
      },
      getGitInstallPlan: async () => replacementReady(),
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
        settleMs: 10,
      });
    });
    try {
      await attempt.start(candidate, { fromStore: false });
      await flush(12);
      expect(attempt.view().stage).toBe("review");

      attempt.changeVersion("v2.0.0");
      await flush(20);
      expect(creates).toBe(2);
      expect(answers).toBe(2);
      expect(attempt.response()?.installPlan.id).toBe(replacementId);
      expect(attempt.replanning()).toBe(false);
      expect(attempt.error()).toBeDefined();
      expect(attempt.view()).toMatchObject({
        stage: "provide_inputs",
        readyToConfirm: true,
        applyBlock: "paused",
        progress: "paused",
      });

      attempt.resume();
      await flush(12);
      expect(answers).toBe(3);
      expect(attempt.replanning()).toBe(false);
      expect(attempt.view().stage).toBe("review");
    } finally {
      dispose();
    }
  });

  test("replan stalls cleanly on foreign createdBy replacement and retries updated inputs on resume without re-discarding", async () => {
    calls.length = 0;
    let creates = 0;
    let answers = 0;
    const replacementId = "gip_fastpath_00000005";
    const foreignReplacement = (ref: string): GitInstallPlanResponse => ({
      ...respond(readyInputs, 1),
      installPlan: {
        ...respond(readyInputs, 1).installPlan,
        id: "gip_fastpath_foreign_0001",
        createdBy: "sub_other",
        source: { name: "office", url: URL_, ref, path: "." },
      },
    });
    const ownedReplacementReady = (ref: string, name: string): GitInstallPlanResponse => ({
      ...respond({ ...readyInputs, name: { current: name, proposed: name, conflict: false } }, 1),
      installPlan: {
        ...respond(readyInputs, 1).installPlan,
        id: replacementId,
        source: { name: "office", url: URL_, ref, path: "." },
        capsule: { name, environment: "production" },
      },
    });
    const ownedReplacementReview = (ref: string, name: string): GitInstallPlanResponse => ({
      ...respond(reviewRun, 2),
      installPlan: {
        ...respond(reviewRun, 2).installPlan,
        id: replacementId,
        source: { name: "office", url: URL_, ref, path: "." },
        capsule: { name, environment: "production" },
      },
    });
    handlers = {
      createGitInstallAttempt: async (
        _ws: unknown,
        body: { source: { ref?: string }; capsule?: { name?: string } },
      ) => {
        creates += 1;
        if (creates === 1) return respond(readyInputs, 1);
        if (creates === 2) return foreignReplacement(body.source.ref ?? "HEAD");
        return ownedReplacementReady(body.source.ref ?? "HEAD", body.capsule?.name ?? "office");
      },
      discardGitInstallAttempt: async (id: string, expectedGeneration: number) => ({
        ...respond({ kind: "none" }, expectedGeneration + 1, "discarded"),
        installPlan: {
          ...respond({ kind: "none" }, expectedGeneration + 1, "discarded").installPlan,
          id,
        },
      }),
      answerGitInstallAttempt: async () => {
        answers += 1;
        if (answers === 1) return respond(reviewRun, 2);
        return ownedReplacementReview("v3.0.0", "office-retry");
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
        settleMs: 10,
      });
    });
    try {
      await attempt.start(candidate, { fromStore: false });
      await flush(12);
      expect(attempt.view().stage).toBe("review");

      attempt.changeVersion("v2.0.0");
      await flush(20);
      expect(creates).toBe(2);
      expect(calls.filter((c) => c.name === "discardGitInstallAttempt")).toHaveLength(1);
      expect(attempt.response()?.installPlan.id).toBe(ID);
      expect(attempt.replanning()).toBe(false);
      expect(attempt.error()).toBeDefined();
      expect(attempt.view()).toMatchObject({
        applyBlock: "paused",
        progress: "replanPaused",
      });

      attempt.changeVersion("v3.0.0");
      attempt.setNameDraft("office-retry");
      await attempt.saveName();
      await flush(8);
      expect(creates).toBe(2);

      attempt.resume();
      await flush(20);
      expect(calls.filter((c) => c.name === "discardGitInstallAttempt")).toHaveLength(1);
      const createCalls = calls.filter((c) => c.name === "createGitInstallAttempt");
      expect(createCalls).toHaveLength(3);
      expect(createCalls[2]!.args[1]).toMatchObject({
        source: { url: URL_, ref: "v3.0.0" },
        capsule: { name: "office-retry" },
      });
      expect(attempt.response()?.installPlan.id).toBe(replacementId);
      expect(attempt.replanning()).toBe(false);
      expect(attempt.error()).toBeUndefined();
      expect(attempt.view().stage).toBe("review");
    } finally {
      dispose();
    }
  });
}
