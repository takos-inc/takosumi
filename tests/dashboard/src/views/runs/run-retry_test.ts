/**
 * "Try again" plans a failed run again as the same change it was made for,
 * on the run page and the app page alike — never whatever the Source's
 * default ref holds for an installed app.
 */
import { describe, expect, test } from "bun:test";
import { initialRetryScope, readInitialRetryOffer, sameRetryScope } from "../../../../../dashboard/src/lib/initial-retry-offer.ts";
import {
  defaultRetryPlanApi,
  retryChangeForRun,
  retryPlanForRun,
  type RetryPlanApi,
} from "../../../../../dashboard/src/lib/run-retry.ts";
import type { Capsule, PublicStateVersion, Run } from "../../../../../dashboard/src/lib/control-api.ts";
import {
  clearSharedAuthSessionPreflight,
  probeInitialSharedAuthSession,
} from "../../../../../dashboard/src/lib/shared-auth-session-preflight.ts";

function recorder(runs: Readonly<Record<string, Run>> = {}, state?: PublicStateVersion) {
  const calls: string[] = [];
  const api: RetryPlanApi = {
    getRun: async (id) => {
      calls.push(`read ${id}`);
      const found = runs[id];
      if (!found) throw new Error(`no run ${id}`);
      return found;
    },
    getStateVersion: async (id) => {
      calls.push(`read state ${id}`);
      if (!state || state.id !== id) throw new Error(`no state ${id}`);
      return state;
    },
    destroyPlanCapsule: async (id) => { calls.push(`destroy ${id}`); return { run: { id: "run_destroy" } }; },
    planCapsule: async (id, options) => { calls.push(`plan ${id} ${options.compatibilityReportId}`); return { run: { id: "run_plan" } }; },
    planRevision: async (id, ref) => { calls.push(`revision ${id} ${ref}`); return "run_revision"; },
    planRollback: async (stateVersionId, _isCurrent, _currentStateVersionId, requireCurrentState) => {
      calls.push(`rollback${requireCurrentState ? " current" : ""} ${stateVersionId}`);
      return { run: { id: "run_rollback" } };
    },
    planTracked: async (id) => { calls.push(`tracked ${id}`); return { run: { id: "run_tracked" } }; },
  };
  return { api, calls };
}

const capsule = (patch: Partial<Capsule> = {}): Capsule => ({
  id: "cap_a", workspaceId: "ws_a", name: "a", slug: "a", installConfigId: "cfg_a",
  environment: "production", currentStateGeneration: 2, currentStateVersionId: "sv_2",
  status: "error", createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z",
  ...patch,
});
const run = (patch: Partial<Run>): Run => ({
  id: "run_failed", workspaceId: "ws_a", capsuleId: "cap_a", type: "apply", status: "failed",
  createdBy: "sub", createdAt: "2026-10-02T00:00:00Z", baseStateGeneration: 2, ...patch,
});
const plan = (origin: Run["origin"]): Run =>
  run({ id: "run_plan_failed", type: "plan", status: "succeeded", ...(origin ? { origin } : {}) });

describe("retryPlanForRun", () => {
  test("an inline retry is bound to the unapplied app, failed attempt and payer", async () => {
    const app = capsule({ currentStateGeneration: 0, currentStateVersionId: undefined,
      compatibilityReportId: "r1", operatorApprovalRequired: true });
    const prior = run({ type: "apply", planRunId: "plan_before", baseStateGeneration: undefined,
      sourceSnapshotId: "source1", compatibilityReportId: "r1", errorCode: "runner_mutation_not_dispatched" });
    const scope = initialRetryScope(prior, app)!;
    expect(scope).toMatchObject({ runId: prior.id, reviewedPlanId: "plan_before", computeProvider: "operator" });
    expect(sameRetryScope(scope, initialRetryScope({ ...prior }, { ...app }))).toBe(true);
    for (const change of [
      { currentStateGeneration: 1 }, { currentStateVersionId: "saved" }, { workspaceId: "other" },
      { compatibilityReportId: "r2" }, { customerApprovalRequired: true as const },
      { operatorApprovalRequired: "unavailable" as const },
    ]) expect(initialRetryScope(prior, { ...app, ...change })).toBeUndefined();
    expect(initialRetryScope({ ...prior, planRunId: undefined }, app)).toBeUndefined();
    expect(initialRetryScope({ ...prior, errorCode: "runner_mutation_indeterminate" }, app)).toBeUndefined();
    const customer = { ...app, operatorApprovalRequired: false as const, customerApprovalRequired: true as const };
    expect(sameRetryScope(scope, initialRetryScope(prior, customer))).toBe(false);
    const p = run({ id: "plan_before", type: "plan", status: "succeeded", baseStateGeneration: 0,
      sourceSnapshotId: "source1", compatibilityReportId: "r1" });
    const { calls, api } = recorder({ plan_before: p });
    const earlier = { ...scope, kind: "existing" as const, existingPlanRunId: "plan_accepted" };
    await expect(retryPlanForRun(prior, customer, api, undefined, undefined, earlier))
      .rejects.toMatchObject({ code: "app_execution_review_changed" });
    expect(await retryPlanForRun(prior, app, api, undefined, undefined, earlier)).toBe("plan_accepted");
    expect(calls).toEqual(["read plan_before", "read plan_before"]);
  });

  test("keeps a rollback attempt until the active view receives a Plan id", async () => {
    const realFetch = globalThis.fetch;
    const prior = run({ type: "plan", origin: { kind: "rollback", stateVersionId: "sv_1" } });
    const api = defaultRetryPlanApi();
    const keys: (string | null)[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("/api/v1/state-versions/sv_1/rollback-plan");
      expect(init?.method).toBe("POST");
      keys.push(new Headers(init?.headers).get("idempotency-key"));
      return Response.json(keys.length === 1 ? {} : { run: { id: `plan_${keys.length}` } });
    }) as typeof fetch;
    try {
      expect(await api.planRollback("sv_1", () => false)).toBeUndefined();
      expect(keys).toEqual([]);
      await expect(retryPlanForRun(prior, capsule(), api)).rejects.toMatchObject({
        operation: "rollback_plan",
        isIndeterminate: true,
      });
      expect(await retryPlanForRun(prior, capsule(), api)).toBe("plan_2");
      expect(await retryPlanForRun(prior, capsule(), api)).toBe("plan_3");
      expect(keys[0]).toBeTruthy();
      expect(keys[1]).toBe(keys[0]);
      expect(keys[2]).toBeTruthy();
      expect(keys[2]).not.toBe(keys[0]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("restores a failed Run's attempt only for the same account, Run, and state after reload", async () => {
    const realFetch = globalThis.fetch;
    const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const storage = new Map<string, string>();
    let storageAvailable = true;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { sessionStorage: {
        getItem: (key: string) => {
          if (!storageAvailable) throw new Error("storage unavailable");
          return storage.get(key) ?? null;
        },
        setItem: (key: string, value: string) => {
          if (!storageAvailable) throw new Error("storage unavailable");
          storage.set(key, value);
        },
        removeItem: (key: string) => storage.delete(key),
      } },
    });
    const prior = run({ type: "plan", origin: { kind: "rollback", stateVersionId: "sv_1" } });
    const api = (subject = "sub_a", account = "acc_a", runId = prior.id) =>
      defaultRetryPlanApi(undefined, undefined, () => [subject, account, runId]);
    const keys: (string | null)[] = [];
    const plans = new Map<string | null, string>();
    let loseAck = true;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const key = new Headers(init?.headers).get("idempotency-key");
      keys.push(key);
      const id = plans.get(key) ?? `plan_${plans.size + 1}`;
      plans.set(key, id);
      if (loseAck) {
        loseAck = false;
        return Response.json({}, { status: 502 });
      }
      return Response.json({ run: { id } }, { status: 201 });
    }) as typeof fetch;
    try {
      await expect(retryPlanForRun(prior, capsule(), api())).rejects.toMatchObject({ status: 502 });
      expect(keys[0]).toBeTruthy();
      expect(storage.size).toBe(1);
      expect(await retryPlanForRun(prior, capsule(), api("sub_b"))).toBe("plan_2");
      expect(await retryPlanForRun(prior, capsule(), api("sub_a", "acc_b"))).toBe("plan_3");
      expect(await retryPlanForRun(prior, capsule(), api("sub_a", "acc_a", "run_other"))).toBe("plan_4");
      expect(await retryPlanForRun(prior, capsule({ currentStateVersionId: "sv_3" }), api())).toBe("plan_5");
      expect(storage.size).toBe(1);
      expect(await retryPlanForRun(prior, capsule(), api())).toBe("plan_1");
      expect(keys.at(-1)).toBe(keys[0]);
      expect(storage.size).toBe(0);
      expect(await retryPlanForRun(prior, capsule(), api())).toBe("plan_6");

      // If storage recovers, the attempt already sent by this view still owns
      // the retry, even if a previous view left a different key in storage.
      loseAck = true;
      await expect(retryPlanForRun(prior, capsule(), api())).rejects.toMatchObject({ status: 502 });
      expect(storage.size).toBe(1);
      storageAvailable = false;
      const mounted = api();
      loseAck = true;
      await expect(retryPlanForRun(prior, capsule(), mounted)).rejects.toMatchObject({ status: 502 });
      const activeKey = keys.at(-1);
      expect(activeKey).not.toBe([...storage.values()][0]);
      storageAvailable = true;
      expect(await retryPlanForRun(prior, capsule(), mounted)).toBe("plan_8");
      expect(keys.at(-1)).toBe(activeKey);
      expect(storage.size).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
      if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
      else Reflect.deleteProperty(globalThis, "window");
    }
  });

  test("reuses the exact revision request after its create response is lost", async () => {
    const realFetch = globalThis.fetch;
    const prior = run({ type: "plan", origin: { kind: "revision", ref: "release/v3" } });
    const api = defaultRetryPlanApi();
    const requests: { key: string | null; body: unknown }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe("/api/v1/capsules/cap_a/revision-plans");
      const key = new Headers(init?.headers).get("idempotency-key");
      requests.push({ key, body: JSON.parse(String(init?.body)) });
      if (requests.length === 1) throw new Error("create response was lost");
      if (requests.length === 2 && key !== requests[0]?.key) {
        return Response.json({ error: { code: "failed_precondition", message: "revision_in_progress" } }, { status: 409 });
      }
      return Response.json({
        revisionPlan: {
          id: "grp_recovered", capsuleId: "cap_a", revision: { targetRef: "release/v3" },
          phase: "reviewable", planRunId: "plan_recovered",
        },
        nextAction: "review_run", links: { self: "/api/v1/revision-plans/grp_recovered" },
      });
    }) as typeof fetch;
    try {
      await expect(retryPlanForRun(prior, capsule(), api)).rejects.toThrow("create response was lost");
      expect(await retryPlanForRun(prior, capsule(), api)).toBe("plan_recovered");
      expect(requests[0]?.key).toBeTruthy();
      expect(requests[1]).toEqual(requests[0]);
      expect(requests[1]?.body).toEqual({ ref: "release/v3" });
      await retryPlanForRun(prior, capsule(), api);
      expect(requests[2]?.key).not.toBe(requests[0]?.key);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("starts a new revision attempt after the acknowledged coordinator fails", async () => {
    const realFetch = globalThis.fetch;
    const prior = run({ type: "plan", origin: { kind: "revision", ref: "release/v3" } });
    const api = defaultRetryPlanApi();
    const keys: (string | null)[] = [];
    const created = { id: "grp_failed", capsuleId: "cap_a", revision: { targetRef: "release/v3" }, phase: "planning" };
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/v1/revision-plans/grp_failed/reconcile") {
        return Response.json({
          revisionPlan: { ...created, phase: "failed", diagnostic: { code: "revision_plan_failed" } },
          nextAction: "none", links: { self: "/api/v1/revision-plans/grp_failed" },
        });
      }
      expect(String(input)).toBe("/api/v1/capsules/cap_a/revision-plans");
      keys.push(new Headers(init?.headers).get("idempotency-key"));
      if (keys.length === 1) return Response.json({ revisionPlan: created, nextAction: "reconcile", links: {} });
      return Response.json({
        revisionPlan: { ...created, id: "grp_new", phase: "reviewable", planRunId: "plan_new" },
        nextAction: "review_run", links: {},
      });
    }) as typeof fetch;
    try {
      await expect(retryPlanForRun(prior, capsule(), api)).rejects.toMatchObject({ code: "revision_plan_failed" });
      expect(await retryPlanForRun(prior, capsule(), api)).toBe("plan_new");
      expect(keys[0]).toBeTruthy();
      expect(keys[1]).toBeTruthy();
      expect(keys[1]).not.toBe(keys[0]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test("a retry whose Run page has retired stops after reading the original Plan", async () => {
    const { api, calls } = recorder({ run_plan_failed: plan({ kind: "revision", ref: "v2" }) });
    expect(await retryPlanForRun(run({ planRunId: "run_plan_failed" }), capsule(), api, () => false)).toBeUndefined();
    expect(calls).toEqual(["read run_plan_failed"]);
  });

  test.each([
    ["removal", run({ type: "destroy_plan" }), capsule(), "destroy-plan", undefined],
    ["first install", run({ type: "plan", baseStateGeneration: 0, sourceSnapshotId: "snap_initial", compatibilityReportId: "rep_initial" }),
      capsule({ currentStateGeneration: 0, currentStateVersionId: undefined, status: "pending", compatibilityReportId: "rep_initial" }),
      "retry-initial-plan", '{"compatibilityReportId":"rep_initial"}'],
    ["tracked update", run({ type: "plan", origin: { kind: "update" } }), capsule(), "plan", "{}"],
  ] as const)(
    "a %s retry checks its view after the Hosted session probe",
    async (_kind, prior, target, action, body) => {
      const realFetch = globalThis.fetch;
      const healthPath = "/auth/oidc/session";
      const planPath = `/api/v1/capsules/cap_a/${action}`;
      const calls: string[] = [];
      let current = true;
      let leaveDuringProbe = false;
      globalThis.fetch = (async (input, init) => {
        const path = String(input);
        calls.push(`${init?.method ?? "GET"} ${path}`);
        if (path === healthPath) {
          if (leaveDuringProbe) current = false;
          return Response.json({ authenticated: true });
        }
        expect(path).toBe(planPath);
        expect(init?.body).toBe(body);
        if (action === "retry-initial-plan") {
          expect(new Headers(init?.headers).get("idempotency-key")).toBe(`install-retry:${prior.id}`);
        }
        return Response.json({ run: { id: "plan_new" } }, { status: 201 });
      }) as typeof fetch;
      try {
        await probeInitialSharedAuthSession();
        calls.length = 0;
        const api = defaultRetryPlanApi();
        await expect(retryPlanForRun(prior, target, api, () => current)).resolves.toBe("plan_new");
        expect(calls).toEqual([`GET ${healthPath}`, `POST ${planPath}`]);
        calls.length = 0;
        leaveDuringProbe = true;
        await expect(retryPlanForRun(prior, target, api, () => current))
          .rejects.toMatchObject({ name: "AbortError" });
        expect(calls).toEqual([`GET ${healthPath}`]);
      } finally {
        globalThis.fetch = realFetch;
        clearSharedAuthSessionPreflight();
      }
    },
  );

  test("a failed initial Plan echoes the exact operator review once and preserves its retry key and body", async () => {
    const realFetch = globalThis.fetch;
    const prior = run({ type: "plan", baseStateGeneration: 0, sourceSnapshotId: "snap_initial",
      compatibilityReportId: "rep_initial" });
    const target = capsule({ currentStateGeneration: 0, currentStateVersionId: undefined,
      status: "pending", compatibilityReportId: "rep_initial" });
    const reviewId = `aer_1766800000000_${"a".repeat(32)}_${"b".repeat(64)}`;
    const requests: { body: unknown; key: string | null; approval: string | null }[] = [];
    globalThis.fetch = (async (input, init) => {
      if (String(input) === "/auth/oidc/session") return Response.json({ authenticated: true });
      expect(String(input)).toBe("/api/v1/capsules/cap_a/retry-initial-plan");
      const headers = new Headers(init?.headers);
      requests.push({ body: init?.body, key: headers.get("idempotency-key"),
        approval: headers.get("x-takosumi-execution-approval") });
      return requests.length === 1
        ? Response.json({ error: { code: "app_execution_review_required", details: { executionReview: {
            reviewId, action: "retry-initial", capsuleId: "cap_a", runnerProfileId: "runner_1",
            computeProvider: "operator", destinationLabel: "Takoserver",
          } } } }, { status: 409 })
        : Response.json({ run: { id: "run_approved" } }, { status: 201 });
    }) as typeof fetch;
    try {
      await probeInitialSharedAuthSession();
      let confirmations = 0;
      const result = await retryPlanForRun(prior, target, defaultRetryPlanApi(), () => true, {
        confirm: async () => { confirmations++; return true; },
      });
      expect(result).toBe("run_approved");
      expect(confirmations).toBe(0);
      expect(requests).toEqual([
        { body: '{"compatibilityReportId":"rep_initial"}', key: `install-retry:${prior.id}`, approval: null },
        { body: '{"compatibilityReportId":"rep_initial"}', key: `install-retry:${prior.id}`,
          approval: `confirm:${reviewId}` },
      ]);
    } finally {
      globalThis.fetch = realFetch;
      clearSharedAuthSessionPreflight();
    }
  });

  test.each(["apply", "destroy_apply"] as const)(
    "an indeterminate %s cannot start a replacement Plan",
    async type => {
      const { api, calls } = recorder();
      const failure = run({ type, errorCode: "runner_mutation_indeterminate" });
      await expect(retryPlanForRun(failure, capsule(), api)).rejects.toMatchObject({
        code: "runner_mutation_indeterminate",
      });
      expect(calls).toEqual([]);
    },
  );

  test("an Apply with unpublished outputs requires state recovery before retry", async () => {
    const { api, calls } = recorder();
    const failure = run({ type: "apply", errorCode: "apply_output_projection_failed" });
    await expect(retryPlanForRun(failure, capsule(), api)).rejects.toMatchObject({
      code: "apply_output_projection_failed",
    });
    expect(calls).toEqual([]);
  });

  test("a failed removal is retried as a removal", async () => {
    for (const type of ["destroy_plan", "destroy_apply"] as const) {
      const { api, calls } = recorder();
      expect(await retryPlanForRun(run({ type }), capsule(), api)).toBe("run_destroy");
      expect(calls).toEqual(["destroy cap_a"]);
    }
  });

  test("only a removal refused before dispatch may be planned again after a safety refusal", async () => {
    const { api, calls } = recorder();
    const refused = { status: "failed", errorCode: "runtime_safety_mismatch" } as const;
    expect(await retryPlanForRun(run({ type: "destroy_apply", ...refused }), capsule(), api)).toBe("run_destroy");
    await expect(retryPlanForRun(run({ type: "apply", ...refused }), capsule(), api))
      .rejects.toMatchObject({ code: "runtime_safety_mismatch" });
    expect(calls).toEqual(["destroy cap_a"]);
  });

  test("a failed version change plans the same ref again, never the default ref", async () => {
    const { api, calls } = recorder({ run_plan_failed: plan({ kind: "revision", ref: "v2" }) });
    expect(await retryPlanForRun(run({ planRunId: "run_plan_failed" }), capsule(), api)).toBe("run_revision");
    expect(calls).toEqual(["read run_plan_failed", "revision cap_a v2"]);
  });

  test("a failed rollback goes back to the same version again", async () => {
    const { api, calls } = recorder({ run_plan_failed: plan({ kind: "rollback", stateVersionId: "sv_1" }) });
    expect(await retryPlanForRun(run({ planRunId: "run_plan_failed" }), capsule(), api)).toBe("run_rollback");
    expect(calls).toEqual(["read run_plan_failed", "rollback sv_1"]);
  });

  test.each([
    { id: "run_other" },
    { capsuleId: "cap_other" },
    { workspaceId: "ws_other" },
    { type: "destroy_plan" as const },
  ])("rejects a mismatched original Plan before retrying a failed Apply (%j)", async (mismatch) => {
    const { api, calls } = recorder({
      run_plan_failed: { ...plan({ kind: "rollback", stateVersionId: "sv_1" }), ...mismatch },
    });
    await expect(retryPlanForRun(run({ planRunId: "run_plan_failed" }), capsule(), api))
      .rejects.toMatchObject({ code: "retry_plan_identity_mismatch" });
    expect(calls).toEqual(["read run_plan_failed"]);
  });

  test("a failed Workspace update plans the tracked ref again", async () => {
    const { api, calls } = recorder({ run_plan_failed: plan({ kind: "update" }) });
    expect(await retryPlanForRun(run({ planRunId: "run_plan_failed" }), capsule(), api)).toBe("run_tracked");
    expect(calls).toEqual(["read run_plan_failed", "tracked cap_a"]);
  });

  test("a policy-blocked plan repeats its own change", async () => {
    const { api, calls } = recorder();
    await retryPlanForRun(run({ type: "plan", status: "succeeded", origin: { kind: "revision", ref: "release/v3" } }), capsule(), api);
    expect(calls).toEqual(["revision cap_a release/v3"]);
  });

  test("a failed settings change, or a plan with no recorded origin, re-plans the installed version as configured", async () => {
    const { api, calls } = recorder({
      run_settings: { ...plan({ kind: "configuration" }), id: "run_settings" },
      run_legacy: { ...plan(undefined), id: "run_legacy" },
    });
    await retryPlanForRun(run({ planRunId: "run_settings" }), capsule(), api);
    await retryPlanForRun(run({ planRunId: "run_legacy" }), capsule(), api);
    await retryPlanForRun(run({}), capsule(), api);
    expect(calls).toEqual(["read run_settings", "rollback sv_2", "read run_legacy", "rollback sv_2", "rollback sv_2"]);
    // Only a recorded configuration change is a retry of that change; a plan
    // without an origin is a re-plan of the installed version, labelled so.
    expect(retryChangeForRun({ run: run({}), plan: { ...plan({ kind: "configuration" }) }, capsule: capsule() }))
      .toEqual({ kind: "installed", stateVersionId: "sv_2", recorded: true });
    expect(retryChangeForRun({ run: run({}), plan: plan(undefined), capsule: capsule() }))
      .toEqual({ kind: "installed", stateVersionId: "sv_2", recorded: false });
  });

  test("a first install keeps its exact reviewed report", async () => {
    const { api, calls } = recorder();
    await retryPlanForRun(
      run({ type: "apply", baseStateGeneration: 0, compatibilityReportId: "rep_initial" }),
      capsule({ currentStateGeneration: 0, currentStateVersionId: undefined, status: "pending" }),
      api,
    );
    expect(calls).toEqual(["plan cap_a rep_initial"]);
  });

  const firstInstallPlan = run({
    id: "plan_first_install", type: "plan", status: "succeeded", baseStateGeneration: 0,
    sourceSnapshotId: "snap_initial", compatibilityReportId: "rep_initial",
  });
  const failedFirstApply = run({
    planRunId: firstInstallPlan.id, baseStateGeneration: undefined, compatibilityReportId: "rep_initial",
  });
  const pendingFirstInstall = capsule({
    currentStateGeneration: 0, currentStateVersionId: undefined, status: "pending",
    compatibilityReportId: "rep_initial",
  });

  test("a failed initial Apply retries its original Plan while the same review is current", async () => {
    const { api, calls } = recorder({ [firstInstallPlan.id]: firstInstallPlan });
    await expect(retryPlanForRun(
      { ...failedFirstApply, compatibilityReportId: undefined }, pendingFirstInstall, api,
    )).resolves.toBe("run_plan");
    expect(calls).toEqual(["read plan_first_install", "plan cap_a rep_initial"]);
  });

  test.each([
    ["another Apply installed the app", capsule({ status: "active" })],
    ["the app now has a different review", { ...pendingFirstInstall, compatibilityReportId: "rep_new" }],
  ] as const)("refuses a first-install Apply retry when %s", async (_case, current) => {
    const { api, calls } = recorder({ [firstInstallPlan.id]: firstInstallPlan });
    await expect(retryPlanForRun(failedFirstApply, current, api))
      .rejects.toMatchObject({ code: "retry_plan_review_mismatch" });
    expect(calls).toEqual(["read plan_first_install"]);
  });

  const firstApplyState: PublicStateVersion = {
    id: "sv_partial", workspaceId: "ws_a", capsuleId: "cap_a",
    environment: "production", generation: 1, createdByRunId: failedFirstApply.id,
    createdAt: failedFirstApply.createdAt,
  };
  const firstInstallWithPartialState = capsule({
    currentStateGeneration: 1, currentStateVersionId: firstApplyState.id,
  });

  const partialApp = {
    ...firstInstallWithPartialState, compatibilityReportId: firstInstallPlan.compatibilityReportId,
    operatorApprovalRequired: true as const,
  };
  const digest = `sha256:${"a".repeat(64)}` as const;
  const artifact = { digest, immutable: true as const };
  const partialApply = run({
    ...failedFirstApply, sourceSnapshotId: firstInstallPlan.sourceSnapshotId,
    executionEvidence: {
      format: "takosumi.run-execution-evidence/v1", action: "apply", outcome: "provider_failed_state_persisted",
      runId: failedFirstApply.id, planRunId: firstInstallPlan.id, plan: { digest, artifactDigest: digest },
      authority: { runnerProfileId: "runner_a", executorId: "executor_a", controllerArtifact: artifact,
        executorArtifact: artifact, runnerArtifact: artifact, providerArtifacts: [] },
      receipt: { operationId: failedFirstApply.id, version: 1, fence: 1 },
      commit: { stateVersionId: firstApplyState.id }, committedAt: failedFirstApply.createdAt,
    },
  });

  test("a partial install quote needs the current receipt and cannot follow a new owner, version or source", async () => {
    const scope = initialRetryScope(partialApply, partialApp)!;
    expect(scope.partialStateVersionId).toBe(firstApplyState.id);
    const noTerms = recorder({ [firstInstallPlan.id]: firstInstallPlan }, firstApplyState);
    await expect(retryPlanForRun({ ...partialApply, sourceSnapshotId: undefined }, partialApp, noTerms.api))
      .rejects.toMatchObject({ code: "app_execution_review_changed" });
    expect(noTerms.calls).toEqual([]);
    const evidence = partialApply.executionEvidence!;
    for (const change of [
      { executionEvidence: undefined }, { errorCode: "runner_mutation_indeterminate" },
      { errorCode: "runner_mutation_not_dispatched" }, { workspaceId: "another" },
      { executionEvidence: { ...evidence, receipt: { ...evidence.receipt, operationId: "unrelated" } } },
      { executionEvidence: { ...evidence, planRunId: "another_plan" } },
      { executionEvidence: { ...evidence, outcome: "committed" as const } },
    ]) expect(initialRetryScope({ ...partialApply, ...change }, partialApp)).toBeUndefined();
    for (const change of [
      { currentStateGeneration: 2 }, { currentStateVersionId: "other" }, { id: "second_app" },
      { status: "active" as const }, { compatibilityReportId: "moved" },
    ]) expect(initialRetryScope(partialApply, { ...partialApp, ...change })).toBeUndefined();
    expect(sameRetryScope(scope, { ...scope, partialStateVersionId: "sv_2" })).toBe(false);
    const existing = { ...scope, kind: "existing" as const, existingPlanRunId: "plan_accepted" };
    for (const changed of [
      { sourceSnapshotId: "later" }, { baseStateGeneration: 1 }, { compatibilityReportId: "changed" },
    ]) {
      const { api, calls } = recorder({ [firstInstallPlan.id]: { ...firstInstallPlan, ...changed } }, firstApplyState);
      await expect(retryPlanForRun(partialApply, partialApp, api, undefined, undefined, existing))
        .rejects.toMatchObject({ code: "retry_plan_identity_mismatch" });
      expect(calls).toEqual(["read plan_first_install"]);
    }
    const { api, calls } = recorder({ [firstInstallPlan.id]: firstInstallPlan }, firstApplyState);
    expect(await retryPlanForRun(partialApply, partialApp, api, undefined, undefined, existing)).toBe("plan_accepted");
    expect(calls).toEqual(["read plan_first_install", "read state sv_partial"]);
  });

  test("preview never starts recovery, a click binds one key, and a stale price cannot fall back", async () => {
    const scope = initialRetryScope(partialApply, partialApp)!;
    const realFetch = globalThis.fetch;
    const reviewId = `aer_1766800000000_${"a".repeat(32)}_${"b".repeat(64)}`;
    const calls: string[] = [];
    let action = "rollback";
    globalThis.fetch = (async (input, init) => {
      const path = String(input);
      if (path === "/auth/oidc/session") return Response.json({ authenticated: true });
      const headers = new Headers(init?.headers);
      calls.push(path);
      expect(init?.method).toBe("POST");
      expect(init?.body).toBeUndefined();
      expect(headers.get("idempotency-key")).toBe("install-retry:run_failed");
      if (path.endsWith("-review")) {
        expect(headers.has("x-takosumi-execution-approval")).toBe(false);
        return Response.json({ executionReview: {
          reviewId, action, capsuleId: partialApp.id, runnerProfileId: "runner_a",
          computeProvider: "operator", destinationLabel: "Takoserver",
        } });
      }
      expect(headers.get("x-takosumi-execution-approval")).toBe(`confirm:${reviewId}`);
      return Response.json({ run: { id: "plan_remaining" } }, { status: 201 });
    }) as typeof fetch;
    try {
      await probeInitialSharedAuthSession();
      const { api } = recorder({ [firstInstallPlan.id]: firstInstallPlan }, firstApplyState);
      const actions = { ...api, planRollback: defaultRetryPlanApi().planRollback };
      const path = "/api/v1/state-versions/sv_partial/rollback-plan-if-current";
      const signal = new AbortController().signal;
      const offer = await readInitialRetryOffer(scope, signal);
      if (offer.kind !== "quote") throw new Error("Expected a fresh quote");
      expect(calls).toEqual([path + "-review"]);
      const noDialog = { confirm: async (): Promise<boolean> => { throw new Error("extra dialog"); } };
      for (const changed of [
        { ...offer, validUntil: 0 },
        { ...offer, partialStateVersionId: "sv_wrong" },
        { ...offer, review: { ...offer.review, action: "retry-initial" as const } },
        { ...offer, computeProvider: "customer" as const },
      ]) {
        await expect(retryPlanForRun(partialApply, partialApp, actions, undefined, noDialog, changed))
          .rejects.toMatchObject({ code: "app_execution_review_changed" });
      }
      expect(calls).toEqual([path + "-review"]);
      expect(await retryPlanForRun(partialApply, partialApp, actions, undefined, noDialog, offer)).toBe("plan_remaining");
      expect(calls).toEqual([path + "-review", path]);
      action = "retry-initial";
      await expect(readInitialRetryOffer(scope, signal)).rejects.toMatchObject({ code: "app_execution_review_changed" });
      expect(calls).toEqual([path + "-review", path, path + "-review"]);
    } finally {
      globalThis.fetch = realFetch;
      clearSharedAuthSessionPreflight();
    }
  });

  test("a cancelled partial retry follows exact Runs and confirms with only the successor key", async () => {
    const scope = initialRetryScope(partialApply, partialApp)!;
    const realFetch = globalThis.fetch;
    const first = `plan_${"a".repeat(64)}`;
    const second = `plan_${"b".repeat(64)}`;
    const baseKey = `install-retry:${partialApply.id}`;
    const afterFirst = `${baseKey}:after:${first}`;
    const afterSecond = `${baseKey}:after:${second}`;
    const reviewId = `aer_1766800000000_${"c".repeat(32)}_${"d".repeat(64)}`;
    const reads: string[] = [];
    const cancelled = (id: string): Run => run({ id, type: "plan", status: "cancelled",
      workspaceId: scope.workspaceId, capsuleId: scope.capsuleId,
      origin: { kind: "rollback", stateVersionId: scope.partialStateVersionId! },
      baseStateGeneration: 1, sourceSnapshotId: scope.sourceSnapshotId,
      compatibilityReportId: scope.compatibilityReportId, createdBy: "current_owner",
      finishedAt: "2026-12-28T09:00:00.000Z" });
    globalThis.fetch = (async (input, init) => {
      const path = String(input);
      if (path === "/auth/oidc/session") return Response.json({ authenticated: true });
      if (path.startsWith("/api/v1/runs/")) {
        reads.push(`GET ${path}`);
        const id = path.split("/").at(-1);
        return Response.json({ run: cancelled(id ?? "") });
      }
      const key = new Headers(init?.headers).get("idempotency-key");
      reads.push(`${init?.method} ${key}`);
      if (path.endsWith("-review")) {
        if (key === baseKey) return Response.json({ existingPlanRunId: first });
        if (key === afterFirst) return Response.json({ existingPlanRunId: second });
        if (key === afterSecond) return Response.json({ executionReview: {
          reviewId, action: "rollback", capsuleId: scope.capsuleId,
          runnerProfileId: "runner_a", computeProvider: "operator", destinationLabel: "Takoserver",
        } });
      }
      expect(key).toBe(afterSecond);
      expect(new Headers(init?.headers).get("x-takosumi-execution-approval")).toBe(`confirm:${reviewId}`);
      return Response.json({ run: { id: "plan_recomputed" } }, { status: 201 });
    }) as typeof fetch;
    try {
      await probeInitialSharedAuthSession();
      const offer = await readInitialRetryOffer(scope, new AbortController().signal);
      expect(offer.kind).toBe("quote");
      expect(offer.idempotencyKey).toBe(afterSecond);
      expect(reads).toEqual([
        `POST ${baseKey}`, `GET /api/v1/runs/${first}`,
        `POST ${afterFirst}`, `GET /api/v1/runs/${second}`, `POST ${afterSecond}`,
      ]);
      const { api } = recorder({ [firstInstallPlan.id]: firstInstallPlan }, firstApplyState);
      const actions = { ...api, planRollback: defaultRetryPlanApi().planRollback };
      const noDialog = { confirm: async (): Promise<boolean> => { throw new Error("extra dialog"); } };
      expect(await retryPlanForRun(partialApply, partialApp, actions, undefined, noDialog, offer))
        .toBe("plan_recomputed");
      expect(reads.at(-1)).toBe(`POST ${afterSecond}`);
    } finally {
      globalThis.fetch = realFetch;
      clearSharedAuthSessionPreflight();
    }
  });

  test("a cancelled Plan in the current app view starts its fresh review at the successor key", async () => {
    const cancelledId = `plan_${"e".repeat(64)}`;
    const hintedScope = initialRetryScope(partialApply, partialApp, {
      id: cancelledId, type: "plan", status: "cancelled",
    })!;
    const scope = initialRetryScope(partialApply, partialApp)!;
    expect(hintedScope.afterPlanRunId).toBe(cancelledId);
    expect(sameRetryScope(scope, hintedScope)).toBe(false);

    const realFetch = globalThis.fetch;
    const calls: Array<{ path: string; key: string | null }> = [];
    const reviewId = `aer_1766800000000_${"e".repeat(32)}_${"f".repeat(64)}`;
    let rejectHint = false;
    globalThis.fetch = (async (input, init) => {
      const path = String(input);
      if (path === "/auth/oidc/session") return Response.json({ authenticated: true });
      const headers = new Headers(init?.headers);
      calls.push({ path, key: headers.get("idempotency-key") });
      expect(init?.method).toBe("POST");
      expect(init?.body).toBeUndefined();
      expect(headers.has("x-takosumi-execution-approval")).toBe(false);
      if (rejectHint) return Response.json({ error: { code: "failed_precondition", message: "Changed state" } }, { status: 409 });
      return Response.json({ executionReview: {
        reviewId, action: "rollback", capsuleId: hintedScope.capsuleId,
        runnerProfileId: "runner_a", computeProvider: "operator", destinationLabel: "Takoserver",
      } });
    }) as typeof fetch;
    try {
      await probeInitialSharedAuthSession();
      const offer = await readInitialRetryOffer(hintedScope, new AbortController().signal);
      expect(offer.kind).toBe("quote");
      expect(offer.idempotencyKey).toBe(`install-retry:${partialApply.id}:after:${cancelledId}`);
      expect(calls).toEqual([{
        path: "/api/v1/state-versions/sv_partial/rollback-plan-if-current-review",
        key: `install-retry:${partialApply.id}:after:${cancelledId}`,
      }]);
      expect(offer).not.toHaveProperty("afterPlanRunId");
      const { api } = recorder({ [firstInstallPlan.id]: firstInstallPlan }, firstApplyState);
      let submittedKey: string | undefined;
      let submittedApproval: string | undefined;
      const retryApi = {
        ...api,
        planRollback: async (_stateId: string, _isCurrent?: () => boolean, _current?: string,
          _requireCurrent?: true, approval?: string, key?: string) => {
          submittedKey = key;
          submittedApproval = approval;
          return { run: { id: "plan_resumed" } };
        },
      };
      expect(await retryPlanForRun(partialApply, partialApp, retryApi, undefined, undefined, offer))
        .toBe("plan_resumed");
      expect(submittedKey).toBe(`install-retry:${partialApply.id}:after:${cancelledId}`);
      expect(submittedApproval).toBe(`confirm:${reviewId}`);
      rejectHint = true;
      await expect(readInitialRetryOffer(hintedScope, new AbortController().signal)).rejects.toThrow();
      expect(calls).toHaveLength(2);
      expect(calls[1]?.key).toBe(`install-retry:${partialApply.id}:after:${cancelledId}`);
    } finally {
      globalThis.fetch = realFetch;
      clearSharedAuthSessionPreflight();
    }
  });

  test("a failed read-only rollback follows only runner_rejected to a new review key", async () => {
    const failedId = `plan_${"d".repeat(64)}`;
    const base = initialRetryScope(partialApply, partialApp)!;
    const failed = run({ id: failedId, type: "plan", status: "failed",
      errorCode: "runner_rejected", finishedAt: "2026-12-28T09:01:00.000Z",
      workspaceId: base.workspaceId, capsuleId: base.capsuleId,
      origin: { kind: "rollback", stateVersionId: base.partialStateVersionId! },
      baseStateGeneration: 1, sourceSnapshotId: base.sourceSnapshotId,
      compatibilityReportId: base.compatibilityReportId });
    const hinted = initialRetryScope(partialApply, partialApp, failed)!;
    expect(hinted.afterPlanRunId).toBe(failedId);
    for (const change of [
      { status: "running" as const }, { status: "succeeded" as const },
      { errorCode: "plan_failed" }, { finishedAt: undefined },
    ]) expect(initialRetryScope(partialApply, partialApp, { ...failed, ...change })?.afterPlanRunId)
      .toBeUndefined();
    const realFetch = globalThis.fetch;
    const keys: string[] = [];
    const baseKey = `install-retry:${partialApply.id}`;
    const successor = `${baseKey}:after:${failedId}`;
    const reviewId = `aer_1766800000000_${"b".repeat(32)}_${"c".repeat(64)}`;
    globalThis.fetch = (async (input, init) => {
      const path = String(input);
      if (path === "/auth/oidc/session") return Response.json({ authenticated: true });
      if (path === `/api/v1/runs/${failedId}`) return Response.json({ run: failed });
      const key = new Headers(init?.headers).get("idempotency-key") ?? "";
      keys.push(key);
      if (key === baseKey) return Response.json({ existingPlanRunId: failedId });
      if (key === successor) return Response.json({ executionReview: {
        reviewId, action: "rollback", capsuleId: base.capsuleId,
        runnerProfileId: "runner_a", computeProvider: "operator", destinationLabel: "Takoserver",
      } });
      throw new Error("unexpected retry key");
    }) as typeof fetch;
    try {
      await probeInitialSharedAuthSession();
      const offer = await readInitialRetryOffer(base, new AbortController().signal);
      expect(offer).toMatchObject({ kind: "quote", idempotencyKey: successor });
      expect(keys).toEqual([baseKey, successor]);
      keys.length = 0;
      const direct = await readInitialRetryOffer(hinted, new AbortController().signal);
      expect(direct).toMatchObject({ kind: "quote", idempotencyKey: successor });
      expect(keys).toEqual([successor]);
    } finally {
      globalThis.fetch = realFetch;
      clearSharedAuthSessionPreflight();
    }
  });

  test("a cancelled retry never follows a foreign or unfinished Run", async () => {
    const scope = initialRetryScope(partialApply, partialApp)!;
    const realFetch = globalThis.fetch;
    const id = `plan_${"a".repeat(64)}`;
    const base = `install-retry:${scope.runId}`;
    const valid = run({ id, type: "plan", status: "cancelled",
      workspaceId: scope.workspaceId, capsuleId: scope.capsuleId,
      origin: { kind: "rollback", stateVersionId: scope.partialStateVersionId! },
      baseStateGeneration: 1, sourceSnapshotId: scope.sourceSnapshotId,
      compatibilityReportId: scope.compatibilityReportId, createdBy: "current_owner",
      finishedAt: "2026-12-28T09:00:00.000Z" });
    let candidate = valid;
    let reviewCalls = 0;
    globalThis.fetch = (async (input, init) => {
      const path = String(input);
      if (path === "/auth/oidc/session") return Response.json({ authenticated: true });
      if (path === `/api/v1/runs/${id}`) return Response.json({ run: candidate });
      reviewCalls++;
      expect(new Headers(init?.headers).get("idempotency-key")).toBe(base);
      return Response.json({ existingPlanRunId: id });
    }) as typeof fetch;
    try {
      await probeInitialSharedAuthSession();
      for (const changed of [
        { capsuleId: "cap_other" }, { workspaceId: "ws_other" },
        { origin: { kind: "rollback" as const, stateVersionId: "state_other" } },
        { sourceSnapshotId: "source_other" }, { compatibilityReportId: "report_other" },
        { finishedAt: undefined },
      ]) {
        candidate = { ...valid, ...changed };
        await expect(readInitialRetryOffer(scope, new AbortController().signal))
          .rejects.toMatchObject({ code: "app_execution_review_changed" });
      }
      candidate = { ...valid, status: "waiting_approval" };
      const existing = await readInitialRetryOffer(scope, new AbortController().signal);
      expect(existing).toMatchObject({ kind: "existing", existingPlanRunId: id,
        idempotencyKey: base });
      expect(reviewCalls).toBe(7);
    } finally {
      globalThis.fetch = realFetch;
      clearSharedAuthSessionPreflight();
    }
  });

  test("preserves recovery from the exact partial state retained by the failed Apply", async () => {
    const { api, calls } = recorder({ [firstInstallPlan.id]: firstInstallPlan }, firstApplyState);
    await expect(retryPlanForRun(failedFirstApply, firstInstallWithPartialState, api)).resolves.toBe("run_rollback");
    expect(calls).toEqual(["read plan_first_install", "read state sv_partial", "rollback current sv_partial"]);
  });

  test("refuses a failed initial Apply when the current partial state belongs to another Run", async () => {
    const { api, calls } = recorder({ [firstInstallPlan.id]: firstInstallPlan }, {
      ...firstApplyState, createdByRunId: "run_other_apply",
    });
    await expect(retryPlanForRun(failedFirstApply, firstInstallWithPartialState, api))
      .rejects.toMatchObject({ code: "retry_plan_review_mismatch" });
    expect(calls).toEqual(["read plan_first_install", "read state sv_partial"]);
  });

  test("refuses a run from another app or workspace, a stale first-install plan, and an app with no installed version", async () => {
    const { api, calls } = recorder();
    await expect(retryPlanForRun(run({ capsuleId: "cap_b" }), capsule(), api)).rejects.toMatchObject({ code: "retry_plan_identity_mismatch" });
    await expect(retryPlanForRun(run({ workspaceId: "ws_b" }), capsule(), api)).rejects.toMatchObject({ code: "retry_plan_identity_mismatch" });
    await expect(
      retryPlanForRun(run({ type: "plan", baseStateGeneration: 0 }), capsule(), api),
    ).rejects.toMatchObject({ code: "retry_plan_review_mismatch" });
    expect(() =>
      retryChangeForRun({ run: run({}), capsule: capsule({ currentStateVersionId: undefined }) }),
    ).toThrow();
    expect(calls).toEqual([]);
  });
});
