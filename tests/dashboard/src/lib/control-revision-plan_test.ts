import { afterEach, expect, test } from "bun:test";
import {
  advanceGitRevisionPlan,
  createReviewableGitRevisionPlan,
  isRevisionAlreadyCurrent,
  requireReviewableRevisionPlan,
} from "../../../../dashboard/src/lib/control-api.ts";
import {
  getOrCreateRevisionPlanAttempt,
  observeRevisionPlanAttempt,
  releaseObservedRevisionPlanAttempt,
} from "../../../../dashboard/src/lib/revision-plan-attempt.ts";

import { queuedRevisionQuery, RevisionPlanPreparingError } from "../../../../dashboard/src/lib/git-revision-plan.ts";
import { readRevisionRunnerDestination } from "../../../../dashboard/src/lib/control-api-revision-runner.ts";
import { defaultRetryPlanApi, retryPlanForRun } from "../../../../dashboard/src/lib/run-retry.ts";
import type { Capsule, Run } from "../../../../dashboard/src/lib/control-api.ts";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

test("update destination read requires the app-saved current registered customer evidence", async () => {
  const calls: string[] = [];
  let body: unknown = { runnerProfileId: "local", customerApprovalRequired: false };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${String(input)}`);
    return json(body);
  }) as typeof fetch;
  expect(await readRevisionRunnerDestination("cap_1")).toEqual(body);
  body = { runnerProfileId: "cloud", customerApprovalRequired: true,
    customerExecutionDestination: { registrationId: "reg_1", registrationRevision: 3,
      connectionId: "conn_1", connectionRevision: `sha256:${"a".repeat(64)}`,
      destinationLabel: "My cloud Containers" } };
  expect(await readRevisionRunnerDestination("cap_1")).toEqual(body);
  body = { runnerProfileId: "takoserver", customerApprovalRequired: false,
    operatorExecutionReview: { status: "ready", runnerProfileId: "takoserver",
      capsuleId: "cap_1", priceReviewId: "review-update-1" } };
  expect(await readRevisionRunnerDestination("cap_1")).toEqual(body);
  expect(calls).toEqual([
    "GET /api/v1/capsules/cap_1/revision-plans",
    "GET /api/v1/capsules/cap_1/revision-plans",
    "GET /api/v1/capsules/cap_1/revision-plans",
  ]);
  body = { runnerProfileId: "cloud", customerApprovalRequired: true };
  await expect(readRevisionRunnerDestination("cap_1")).rejects.toThrow();
  const destination = { registrationId: "reg_1", registrationRevision: 3,
    connectionId: "conn_1", connectionRevision: `sha256:${"a".repeat(64)}`, destinationLabel: "My cloud" };
  for (const invalid of [{ registrationId: undefined }, { connectionId: null }, { destinationLabel: "A\nB" },
    { connectionRevision: [destination.connectionRevision] }]) {
    body = { runnerProfileId: "cloud", customerApprovalRequired: true,
      customerExecutionDestination: { ...destination, ...invalid } };
    await expect(readRevisionRunnerDestination("cap_1")).rejects.toThrow();
  }
  body = { runnerProfileId: "takoserver", customerApprovalRequired: false,
    operatorExecutionReview: { status: "ready", runnerProfileId: "takoserver",
      capsuleId: "cap_1", priceReviewId: ["review-update-1"] } };
  await expect(readRevisionRunnerDestination("cap_1")).rejects.toThrow();
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function revisionResponse(
  nextAction: "reconcile" | "review_run",
): unknown {
  return {
    revisionPlan: {
      id: "revision_plan_1",
      capsuleId: "capsule_1",
      operation: "revision",
      revision: { targetRef: "release/v2" },
      phase: nextAction === "review_run" ? "reviewable" : "syncing_source",
      ...(nextAction === "review_run" ? { planRunId: "plan_run_1" } : {}),
    },
    nextAction,
    links: {
      self: "/api/v1/revision-plans/revision_plan_1",
      ...(nextAction === "reconcile"
        ? {
            reconcile:
              "/api/v1/revision-plans/revision_plan_1/reconcile",
          }
        : { run: "/api/v1/runs/plan_run_1" }),
    },
  };
}

test("explicit revision action carries only its current execution consent", async () => {
  const bodies: unknown[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== "/api/v1/capsules/cap_1/revision-plans" || init?.method !== "POST") {
      throw new Error(`unexpected request: ${String(input)}`);
    }
    bodies.push(JSON.parse(String(init.body)));
    return json(revisionResponse("review_run"), 201);
  }) as typeof fetch;
  const api = defaultRetryPlanApi();
  const operatorRevisionReview = { runnerProfileId: "takoserver", capsuleId: "cap_1",
    priceReviewId: "review-1", payer: "operator" as const, acknowledged: true as const };
  expect(await api.planRevision("cap_1", "v2", () => true, undefined, operatorRevisionReview)).toBe("plan_run_1");
  const customerExecutionConsent = { runnerProfileId: "customer", registrationId: "reg_1",
    registrationRevision: 2, connectionId: "conn_1",
    connectionRevision: `sha256:${"a".repeat(64)}` as const, acceptedCustomerComputeCost: true as const };
  expect(await api.planRevision("cap_1", "v3", () => true, customerExecutionConsent)).toBe("plan_run_1");
  expect(bodies).toEqual([
    { ref: "v2", operatorRevisionReview, prepareInBackground: true },
    { ref: "v3", customerExecutionConsent },
  ]);
});

test("a revision retry with an inline offer stops if its freshly read target changed", async () => {
  const run = {
    id: "apply_1", type: "apply", status: "failed", capsuleId: "cap_1", workspaceId: "ws_1",
    planRunId: "plan_1", baseStateGeneration: 1,
  } as Run;
  const plan = {
    id: "plan_1", type: "plan", status: "succeeded", capsuleId: "cap_1", workspaceId: "ws_1",
    baseStateGeneration: 1, origin: { kind: "revision", ref: "release-b" },
  } as Run;
  const capsule = {
    id: "cap_1", workspaceId: "ws_1", sourceId: "source_1", installConfigId: "config_1",
    status: "installed", environment: "production", currentStateGeneration: 1,
    currentStateVersionId: "state_1",
  } as Capsule;
  let writes = 0;
  const api = {
    getRun: async () => plan,
    getStateVersion: async () => undefined,
    planRevision: async () => { writes += 1; return "plan_run_2"; },
  } as never;
  await expect(retryPlanForRun(run, capsule, api, undefined, undefined, { kind: "revision", ref: "release-a" }))
    .rejects.toMatchObject({ code: "retry_plan_review_mismatch" });
  expect(writes).toBe(0);
});

test("background revision follows the same review with GET only, even if the owner pauses", async () => {
  for (const outcome of ["ready", "unknown", "paused", "lost", "changed"] as const) {
    const methods: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      methods.push(method);
      const pending = revisionResponse("reconcile") as { revisionPlan: object };
      if (methods.length === 1) {
        expect(JSON.parse(String(init?.body)).prepareInBackground).toBe(true);
        return json({ ...pending, backgroundPreparation: "active" }, 201);
      }
      expect(method).toBe("GET");
      expect(String(input)).toBe("/api/v1/revision-plans/revision_plan_1");
      if (methods.length === 2) return json({ ...pending, backgroundPreparation: "active" });
      if (outcome === "ready") return json(revisionResponse("review_run"));
      if (outcome === "changed") return json({ ...pending, revisionPlan: { ...pending.revisionPlan, capsuleId: "other" } });
      return json({ ...pending, ...(outcome !== "lost" ? { backgroundPreparation: outcome } : {}) });
    }) as typeof fetch;
    const attempt = createReviewableGitRevisionPlan("capsule_1", {
      ref: "release/v2",
      operatorRevisionReview: { runnerProfileId: "cloud", capsuleId: "capsule_1",
        priceReviewId: "quote-1", payer: "operator", acknowledged: true },
    }, { pollCadence: { wait: async () => {} } });
    if (outcome === "ready") await expect(attempt).resolves.toMatchObject({ nextAction: "review_run" });
    else await expect(attempt).rejects.toMatchObject({
      code: outcome === "changed" ? "revision_identity_changed" : "revision_plan_preparing",
    });
    expect(methods).toEqual(["POST", "GET", "GET"]);
  }
});

test("revision coordinator sends one ref, reconciles, and stops at review_run", async () => {
  const calls: Array<{
    readonly url: string;
    readonly method: string;
    readonly idempotencyKey: string | null;
    readonly body: unknown;
  }> = [];
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({
      url,
      method,
      idempotencyKey: new Headers(init?.headers).get("idempotency-key"),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    if (url === "/api/v1/capsules/capsule_1/revision-plans") {
      return json(revisionResponse("reconcile"), 201);
    }
    if (url === "/api/v1/revision-plans/revision_plan_1/reconcile") {
      return json(revisionResponse("review_run"));
    }
    throw new Error(`unexpected request: ${method} ${url}`);
  }) as typeof fetch;

  await expect(
    createReviewableGitRevisionPlan(
      "capsule_1",
      { ref: "refs/heads/release/v2" },
      { idempotencyKey: "revision-idem-1" },
    ),
  ).resolves.toMatchObject({
    nextAction: "review_run",
    revisionPlan: { planRunId: "plan_run_1" },
  });

  expect(calls).toEqual([
    {
      url: "/api/v1/capsules/capsule_1/revision-plans",
      method: "POST",
      idempotencyKey: "revision-idem-1",
      body: { ref: "refs/heads/release/v2" },
    },
    {
      url: "/api/v1/revision-plans/revision_plan_1/reconcile",
      method: "POST",
      idempotencyKey: null,
      body: undefined,
    },
  ]);
  expect(calls.some(({ url }) => url.endsWith("/approve"))).toBe(false);
  expect(calls.some(({ url }) => url.endsWith("/apply"))).toBe(false);
});

test("retiring the creator leaves the accepted revision for explicit continuation", async () => {
  let current = true;
  const calls: string[] = [];
  const isCurrent = () => current;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input);
    calls.push(path);
    if (path === "/api/v1/capsules/capsule_1/revision-plans") {
      current = false;
      return json(revisionResponse("reconcile"), 201);
    }
    return json(revisionResponse("review_run"));
  }) as typeof fetch;

  await expect(createReviewableGitRevisionPlan(
    "capsule_1", { ref: "release/v2" }, { isCurrent },
  )).rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toEqual(["/api/v1/capsules/capsule_1/revision-plans"]);

  current = true;
  await expect(advanceGitRevisionPlan("revision_plan_1", { isCurrent }))
    .resolves.toMatchObject({ nextAction: "review_run", revisionPlan: { planRunId: "plan_run_1" } });
  expect(calls).toEqual([
    "/api/v1/capsules/capsule_1/revision-plans",
    "/api/v1/revision-plans/revision_plan_1/reconcile",
  ]);
});

test.each([
  { start: "create", status: 502, code: "bad_gateway" },
  { start: "continue", status: 409, code: "reconcile_in_progress" },
  { start: "continue", status: 409, code: "reconcile_conflict" },
  { start: "continue", status: 0, code: "transport_error" },
  { start: "create", status: 200, code: "truncated_body" },
] as const)("a $status $code from revision reconcile reads the stored review", async ({ start, status, code }) => {
  const calls: string[] = [];
  const createPath = "/api/v1/capsules/capsule_1/revision-plans";
  const revisionPath = "/api/v1/revision-plans/revision_plan_1";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    calls.push(`${method} ${path}`);
    if (method === "POST" && path === createPath) return json(revisionResponse("reconcile"), 201);
    if (method === "POST" && path === `${revisionPath}/reconcile`) {
      if (status === 0) throw new TypeError("Failed to fetch");
      if (status === 200) return new Response('{"revisionPlan":', { headers: { "content-type": "application/json" } });
      return json({ error: { code } }, status);
    }
    if (method === "GET" && path === revisionPath) {
      expect(init?.cache).toBe("no-store");
      return json(revisionResponse("review_run"));
    }
    throw new Error(`unexpected request: ${method} ${path}`);
  }) as typeof fetch;

  const request = start === "create"
    ? createReviewableGitRevisionPlan("capsule_1", { ref: "release/v2" })
    : advanceGitRevisionPlan("revision_plan_1");
  await expect(request).resolves.toMatchObject({
    nextAction: "review_run",
    revisionPlan: { id: "revision_plan_1", planRunId: "plan_run_1" },
  });
  expect(calls).toEqual([
    ...(start === "create" ? [`POST ${createPath}`] : []),
    `POST ${revisionPath}/reconcile`,
    `GET ${revisionPath}`,
  ]);
});

test.each(["unfinished", "wrong revision", "wrong app", "continuing wrong app", "missing Plan", "retired"] as const)(
  "revision readback stops without another POST when %s",
  async (result) => {
    const calls: string[] = [];
    const continuing = result === "continuing wrong app";
    let current = true;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? "GET";
      calls.push(`${method} ${path}`);
      if (path === "/api/v1/capsules/capsule_1/revision-plans") {
        return json(revisionResponse("reconcile"), 201);
      }
      if (method === "POST") return json({ error: { code: "bad_gateway" } }, 502);
      if (result === "retired") current = false;
      if (result === "unfinished") return json(revisionResponse("reconcile"));
      return json({
        nextAction: "review_run",
        revisionPlan: {
          id: result === "wrong revision" ? "revision_other" : "revision_plan_1",
          capsuleId: continuing || result === "wrong app" ? "capsule_other" : "capsule_1",
          phase: "reviewable",
          operation: "revision",
          ...(result !== "missing Plan" ? { planRunId: "plan_run_1" } : {}),
        },
      });
    }) as typeof fetch;
    const isCurrent = () => current;
    const request = continuing
      ? advanceGitRevisionPlan("revision_plan_1", { isCurrent, expectedCapsuleId: "capsule_1" })
      : createReviewableGitRevisionPlan("capsule_1", { ref: "release/v2" }, { isCurrent });
    await expect(request).rejects.toMatchObject(result === "retired" ? { name: "AbortError" } :
      result === "unfinished" ? { code: "revision_plan_preparing", revisionPlanId: "revision_plan_1" } : { status: 502 });
    expect(calls).toEqual([
      ...(continuing ? [] : ["POST /api/v1/capsules/capsule_1/revision-plans"]),
      "POST /api/v1/revision-plans/revision_plan_1/reconcile",
      "GET /api/v1/revision-plans/revision_plan_1",
    ]);
  },
);

test.each(["start", "continue"] as const)(
  "%s keeps an exact unfinished update readable without another reconcile POST",
  async (mode) => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const method = init?.method ?? "GET";
      calls.push(`${method} ${path}`);
      if (path === "/api/v1/capsules/capsule_1/revision-plans") return json({
        nextAction: "reconcile",
        revisionPlan: { id: "revision_plan_1", capsuleId: "capsule_1", operation: "revision",
          phase: "analyzing_compatibility", revision: { targetRef: "release/v2" } },
      }, 201);
      if (method === "POST") return json({ error: { code: "bad_gateway" } }, 502);
      return json({ nextAction: "reconcile", revisionPlan: {
        id: "revision_plan_1", capsuleId: "capsule_1", operation: "revision",
        phase: "analyzing_compatibility", revision: { targetRef: "release/v2" },
      } });
    }) as typeof fetch;
    const result = mode === "start"
      ? createReviewableGitRevisionPlan("capsule_1", { ref: "release/v2" })
      : advanceGitRevisionPlan("revision_plan_1", { expectedCapsuleId: "capsule_1" });
    await expect(result).rejects.toBeInstanceOf(RevisionPlanPreparingError);
    await expect(result).rejects.toMatchObject({ revisionPlanId: "revision_plan_1", capsuleId: "capsule_1" });
    expect(calls).toEqual([
      ...(mode === "start" ? ["POST /api/v1/capsules/capsule_1/revision-plans"] : []),
      "POST /api/v1/revision-plans/revision_plan_1/reconcile",
      "GET /api/v1/revision-plans/revision_plan_1",
    ]);
  },
);

test("a pending read for another ref cannot suppress the failed update response", async () => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path.endsWith("/reconcile")) return json({ error: { code: "bad_gateway" } }, 502);
    return json({ nextAction: "reconcile", revisionPlan: {
      id: "revision_plan_1", capsuleId: "capsule_1", operation: "revision",
      phase: "analyzing_compatibility", revision: { targetRef: "release/other" },
    } }, init?.method === "POST" ? 201 : 200);
  }) as typeof fetch;
  await expect(createReviewableGitRevisionPlan("capsule_1", { ref: "release/v2" }))
    .rejects.toMatchObject({ status: 502 });
});

test.each(["start", "continue"] as const)("%s revision reads the stored review through temporary read failures", async (mode) => {
  const calls: string[] = [];
  const createPath = "/api/v1/capsules/capsule_1/revision-plans";
  const revisionPath = "/api/v1/revision-plans/revision_plan_1";
  let reads = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    calls.push(`${method} ${path}`);
    if (method === "POST" && path === createPath) return json(revisionResponse("reconcile"), 201);
    if (method === "POST" && path === `${revisionPath}/reconcile`) return json({ error: { code: "bad_gateway" } }, 502);
    expect([method, path, init?.cache]).toEqual(["GET", revisionPath, "no-store"]);
    reads++;
    if (reads === 1) return json({ error: { code: "unavailable" } }, 503);
    if (reads === 2) return new Response('{"revisionPlan":', { headers: { "content-type": "application/json" } });
    return json(revisionResponse("review_run"));
  }) as typeof fetch;

  const pollCadence = { wait: async () => {} };
  const result = mode === "start"
    ? createReviewableGitRevisionPlan("capsule_1", { ref: "release/v2" }, { pollCadence })
    : advanceGitRevisionPlan("revision_plan_1", { expectedCapsuleId: "capsule_1", pollCadence });
  await expect(result).resolves.toMatchObject({
    nextAction: "review_run",
    revisionPlan: { id: "revision_plan_1", planRunId: "plan_run_1" },
  });
  expect(calls).toEqual([
    ...(mode === "start" ? [`POST ${createPath}`] : []),
    `POST ${revisionPath}/reconcile`,
    ...Array(3).fill(`GET ${revisionPath}`),
  ]);
});

test.each([
  { name: "read budget exhausted", refusal: false, retire: false, reads: 4, error: { status: 503 } },
  { name: "access refused", refusal: true, retire: false, reads: 2, error: { status: 403 } },
  { name: "app no longer current", refusal: false, retire: true, reads: 1, error: { name: "AbortError" } },
])("revision read recovery makes no further command when $name", async ({ refusal, retire, reads, error }) => {
  let current = true;
  const methods: string[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    methods.push(method);
    if (method === "POST") return json({ error: { code: "bad_gateway" } }, 502);
    return json({ error: { code: "not_available" } }, refusal && methods.length === 3 ? 403 : 503);
  }) as typeof fetch;

  await expect(advanceGitRevisionPlan("revision_plan_1", {
    isCurrent: () => current,
    expectedCapsuleId: "capsule_1",
    pollCadence: { wait: async () => { if (retire) current = false; } },
  })).rejects.toMatchObject(error);
  expect(methods).toEqual(["POST", ...Array(reads).fill("GET")]);
});

test("retiring the owner during the reconcile delay prevents the next command", async () => {
  let current = true;
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return json(revisionResponse(calls.length <= 2 ? "reconcile" : "review_run"));
  }) as typeof fetch;

  await expect(advanceGitRevisionPlan("revision_plan_1", {
    isCurrent: () => current,
    pollCadence: { wait: async () => { current = false; } },
  })).rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toEqual([
    "/api/v1/revision-plans/revision_plan_1/reconcile",
    "/api/v1/revision-plans/revision_plan_1/reconcile",
  ]);
});

test("a version check that finds the applied version ends with its own answer, also when continued", async () => {
  const alreadyCurrent = {
    revisionPlan: {
      id: "revision_plan_1",
      capsuleId: "capsule_1",
      operation: "revision",
      phase: "failed",
      diagnostic: {
        code: "revision_already_current",
        message: "This app already runs this version.",
      },
    },
    nextAction: "none",
    links: { self: "/api/v1/revision-plans/revision_plan_1" },
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/v1/capsules/capsule_1/revision-plans") {
      return json(revisionResponse("reconcile"), 201);
    }
    if (url === "/api/v1/revision-plans/revision_plan_1/reconcile") {
      return json(alreadyCurrent);
    }
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch;

  const created = await createReviewableGitRevisionPlan(
    "capsule_1",
    { ref: "a".repeat(40) },
    { idempotencyKey: "check-pinned" },
  ).then(() => undefined, (error: unknown) => error);
  expect(isRevisionAlreadyCurrent(created)).toBe(true);

  // "Continue" on a stopped check reaches the same answer instead of a
  // generic "could not start".
  const continued = await advanceGitRevisionPlan("revision_plan_1");
  let thrown: unknown;
  try {
    requireReviewableRevisionPlan(continued);
  } catch (error) {
    thrown = error;
  }
  expect(isRevisionAlreadyCurrent(thrown)).toBe(true);
  expect(isRevisionAlreadyCurrent(new Error("revision_already_current"))).toBe(false);
});

test("a lost create acknowledgement is recoverable only with the same key", async () => {
  const posts: Array<{ readonly key: string | null; readonly body: unknown }> =
    [];
  let createAttempts = 0;
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const url = String(input);
    if (!url.endsWith("/revision-plans")) {
      throw new Error(`unexpected request: ${url}`);
    }
    createAttempts += 1;
    posts.push({
      key: new Headers(init?.headers).get("idempotency-key"),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    if (createAttempts === 1) throw new Error("lost acknowledgement");
    return json(revisionResponse("review_run"), 200);
  }) as typeof fetch;

  await expect(
    createReviewableGitRevisionPlan(
      "capsule_1",
      { ref: "release/v2" },
      { idempotencyKey: "revision-replay-key" },
    ),
  ).rejects.toThrow("lost acknowledgement");

  await expect(
    createReviewableGitRevisionPlan(
      "capsule_1",
      { ref: "release/v2" },
      { idempotencyKey: "revision-replay-key" },
    ),
  ).resolves.toMatchObject({ revisionPlan: { planRunId: "plan_run_1" } });

  expect(posts).toEqual([
    { key: "revision-replay-key", body: { ref: "release/v2" } },
    { key: "revision-replay-key", body: { ref: "release/v2" } },
  ]);
});

test("a reconcile 4xx can resume the same coordinator with the same key", async () => {
  const calls: Array<{ readonly url: string; readonly key: string | null }> =
    [];
  let createAttempts = 0;
  let reconcileAttempts = 0;
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const url = String(input);
    const key = new Headers(init?.headers).get("idempotency-key");
    calls.push({ url, key });
    if (url.endsWith("/revision-plans")) {
      createAttempts += 1;
      return json(
        revisionResponse("reconcile"),
        createAttempts === 1 ? 201 : 200,
      );
    }
    if (url.endsWith("/reconcile")) {
      reconcileAttempts += 1;
      if (reconcileAttempts === 1) {
        return json(
          {
            error: {
              code: "revision_plan_retryable",
              message: "reconcile is temporarily unavailable",
            },
          },
          409,
        );
      }
      return json(revisionResponse("review_run"));
    }
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch;

  const options = { idempotencyKey: "revision-reconcile-retry-key" } as const;
  await expect(
    createReviewableGitRevisionPlan(
      "capsule_1",
      { ref: "release/v2" },
      options,
    ),
  ).rejects.toMatchObject({ status: 409 });

  await expect(
    createReviewableGitRevisionPlan(
      "capsule_1",
      { ref: "release/v2" },
      options,
    ),
  ).resolves.toMatchObject({ revisionPlan: { planRunId: "plan_run_1" } });

  expect(calls).toEqual([
    {
      url: "/api/v1/capsules/capsule_1/revision-plans",
      key: "revision-reconcile-retry-key",
    },
    {
      url: "/api/v1/revision-plans/revision_plan_1/reconcile",
      key: null,
    },
    {
      url: "/api/v1/capsules/capsule_1/revision-plans",
      key: "revision-reconcile-retry-key",
    },
    {
      url: "/api/v1/revision-plans/revision_plan_1/reconcile",
      key: null,
    },
  ]);
});

test("a changed ref is a distinct request and gets a distinct key", async () => {
  const posts: Array<{ readonly key: string | null; readonly body: unknown }> =
    [];
  let createAttempts = 0;
  globalThis.fetch = (async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const url = String(input);
    if (!url.endsWith("/revision-plans")) {
      throw new Error(`unexpected request: ${url}`);
    }
    createAttempts += 1;
    posts.push({
      key: new Headers(init?.headers).get("idempotency-key"),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    if (createAttempts === 1) {
      return json(
        {
          error: {
            code: "invalid_request",
            message: "The revision ref is invalid.",
          },
        },
        400,
      );
    }
    return json(revisionResponse("review_run"));
  }) as typeof fetch;

  await expect(
    createReviewableGitRevisionPlan("capsule_1", { ref: "release/v2" }),
  ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
  await expect(
    createReviewableGitRevisionPlan("capsule_1", { ref: "release/v3" }),
  ).resolves.toMatchObject({ revisionPlan: { planRunId: "plan_run_1" } });

  expect(posts).toHaveLength(2);
  expect(posts[0]?.body).toEqual({ ref: "release/v2" });
  expect(posts[1]?.body).toEqual({ ref: "release/v3" });
  expect(posts[0]?.key).toBeString();
  expect(posts[1]?.key).toBeString();
  expect(posts[0]?.key).not.toBe(posts[1]?.key);
});

test("only a received create ACK binds the attempt for later coordinator completion", async () => {
  for (const loseCreateAck of [false, true]) {
    const attempts = new Map();
    const request = { ref: "release/recovery" };
    const requestJson = JSON.stringify(request);
    const attempt = getOrCreateRevisionPlanAttempt(attempts, "capsule_1", requestJson);
    const calls: string[] = [];
    let observed = 0;
    let ready = false;
    const response = () => ({
      revisionPlan: {
        id: "revision_recovery", capsuleId: "capsule_1", operation: "revision",
        revision: { targetRef: request.ref },
        ...(ready ? { planRunId: "run_recovered" } : {}),
      },
      nextAction: ready ? "review_run" : "reconcile",
      links: { self: "/api/v1/revision-plans/revision_recovery" },
    });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      calls.push(path);
      if (path === "/api/v1/capsules/capsule_1/revision-plans") {
        expect(new Headers(init?.headers).get("idempotency-key")).toBe(attempt.idempotencyKey);
        if (loseCreateAck) throw new Error("fixture lost create ACK");
        return json(response(), 201);
      }
      if (path === "/api/v1/revision-plans/revision_recovery/reconcile") {
        if (!ready) {
          ready = true;
          if (!loseCreateAck) throw new Error("fixture lost reconcile ACK");
        }
        return json(response());
      }
      throw new Error(`unexpected fixture request: ${path}`);
    }) as typeof fetch;
    await expect(createReviewableGitRevisionPlan("capsule_1", request, {
      idempotencyKey: attempt.idempotencyKey,
      onCreated: (created) => {
        observed += 1;
        observeRevisionPlanAttempt(attempts, "capsule_1", requestJson, attempt, created.revisionPlan);
      },
    })).rejects.toThrow(loseCreateAck ? "fixture lost create ACK" : "fixture lost reconcile ACK");
    expect(observed).toBe(loseCreateAck ? 0 : 1);
    // This explicit continuation may find a Plan even when the initial ACK
    // was lost. Only the observed request/ID association permits release.
    const recovered = requireReviewableRevisionPlan(await advanceGitRevisionPlan("revision_recovery"));
    expect(recovered.revisionPlan.planRunId).toBe("run_recovered");
    releaseObservedRevisionPlanAttempt(attempts, "capsule_1", requestJson, recovered.revisionPlan.id);
    const next = getOrCreateRevisionPlanAttempt(attempts, "capsule_1", requestJson);
    if (loseCreateAck) expect(next.idempotencyKey).toBe(attempt.idempotencyKey);
    else expect(next.idempotencyKey).not.toBe(attempt.idempotencyKey);
    expect(calls.filter(path => path.endsWith("/revision-plans"))).toHaveLength(1);
    expect(calls.some(path => /\/(apply|approve)$/.test(path))).toBe(false);
  }
});

test("revision progress exposes only the requested pending Plan and never replays the create", async () => {
  const pending = {
    id: "revision_plan_1", capsuleId: "capsule_1", workspaceId: "ws", operation: "revision",
    phase: "planning", revision: { targetRef: "v2" }, planRunId: "plan_run_1",
  };
  const steps = [
    pending,
    { ...pending, operation: "install" },
    { ...pending, capsuleId: "other" },
    { ...pending, id: "other" },
    { ...pending, revision: { targetRef: "v3" } },
    { ...pending, planRunId: "other" },
    { ...pending, runnerComputeProvider: "customer" },
  ];
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    const revisionPlan = steps.shift();
    return json(revisionPlan ? { revisionPlan, nextAction: "reconcile" } : revisionResponse("review_run"));
  }) as typeof fetch;
  const seen: Array<string | undefined> = [];
  await createReviewableGitRevisionPlan("capsule_1", { ref: "v2" }, {
    onProgress: plan => seen.push(plan?.planRunId),
    pollCadence: { wait: async () => {} },
  });
  expect(seen).toEqual(["plan_run_1", ...Array(7).fill(undefined)]);
  expect(calls).toEqual(["/api/v1/capsules/capsule_1/revision-plans",
    ...Array(7).fill("/api/v1/revision-plans/revision_plan_1/reconcile")]);
});

test("continuing a revision observes its queued Plan and retires the hint at review", async () => {
  let calls = 0;
  globalThis.fetch = (async () => json(++calls === 1 ? {
    revisionPlan: {
      id: "revision_plan_1", capsuleId: "capsule_1", workspaceId: "ws", operation: "revision",
      phase: "planning", revision: { targetRef: "v2" }, planRunId: "plan_run_1",
    },
    nextAction: "reconcile",
  } : revisionResponse("review_run"))) as typeof fetch;
  const seen: Array<string | undefined> = [];
  await advanceGitRevisionPlan("revision_plan_1", {
    expectedCapsuleId: "capsule_1",
    onProgress: plan => seen.push(plan?.planRunId),
  });
  expect(seen).toEqual(["plan_run_1", undefined]);
  expect(calls).toBe(2);
});

test("only the queued revision Run for this workspace, app and ref can open fee review", () => {
  const plan = { planRunId: "p", workspaceId: "w", capsuleId: "c", revision: { targetRef: "v2" } };
  const run = {
    id: "p", type: "plan", status: "queued", workspaceId: "w", capsuleId: "c",
    origin: { kind: "revision", ref: "v2" },
  } as const;
  expect(queuedRevisionQuery(plan, run)).toBe("workspaceId=w&runnerPlanId=p");
  for (const change of [
    { workspaceId: "other" }, { capsuleId: "other" }, { id: "other" }, { type: "apply" },
    { status: "running" }, { status: "waiting_approval" }, { origin: { kind: "update" } },
    { origin: { kind: "revision", ref: "v3" } },
  ] as const) expect(queuedRevisionQuery(plan, { ...run, ...change })).toBeUndefined();
});
