/**
 * Wire shapes of the install attempt routes (TASK-0115 Phase 3b). The client
 * only starts, reads, answers, advances and discards attempts; approval and
 * apply stay on the Run routes.
 */
import { afterEach, expect, jest, test } from "bun:test";
import {
  answerGitInstallAttempt,
  createGitInstallAttempt,
  discardGitInstallAttempt,
  getGitInstallPlan,
  legacyInstallWorkspaceId,
  listOpenGitInstallAttempts,
  reconcileGitInstallPlan,
  resetAppOwnershipCache,
} from "../../../../dashboard/src/lib/control-api.ts";
import { readInstallRunnerSettings } from "../../../../dashboard/src/lib/control-api-install-profiles.ts";
import { attemptCreateRequest } from "../../../../dashboard/src/views/new/install-attempt.ts";

const ID = "gip_0123456789abcdef";
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

type Call = { url: string; method: string; key: string | null; body: unknown; keepalive?: true };

function record(reply: (call: Call) => unknown = () => ({
  installPlan: { id: ID, workspaceId: "ws_one", createdBy: "user_one", generation: 2 },
  nextAction: "none",
  userAction: { kind: "none" },
})): Call[] {
  resetAppOwnershipCache();
  const calls: Call[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = {
      url: String(input),
      method: init?.method ?? "GET",
      ...(init?.keepalive ? { keepalive: true as const } : {}),
      key: new Headers(init?.headers).get("idempotency-key"),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const body = call.url === "/api/v1/apps?projection=home"
      ? { projection: "home", apps: [] }
      : call.url === "/api/v1/apps" ? { apps: [] } : reply(call);
    return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

test("starting sends the value-free attempt body with the caller's key", async () => {
  const calls = record();
  await createGitInstallAttempt(
    "ws_one",
    { mode: "attempt", source: { url: "https://github.com/example/office.git" } },
    "key_one",
  );
  expect(calls).toEqual([{ url: "/api/v1/apps?projection=home", method: "GET", key: null, body: undefined }, {
    url: "/api/v1/install-plans",
    method: "POST",
    key: "key_one",
    body: { mode: "attempt", source: { url: "https://github.com/example/office.git" } },
  }]);
});

test("one explicit installer MCP choice reaches POST and prepared PATCH without broadening other requests", async () => {
  const calls = record();
  const candidate = { url: "https://github.com/takos-inc/takos-storage", ref: "a".repeat(40),
    sourcePath: ".", modulePath: "deploy/takoform-edge-v2", runnerProfileId: "paid" };
  const review = { runnerProfileId: "paid", runnerPreferenceRevision: 2, payer: "operator" as const,
    priceReviewId: "quoted", totalInstallMaximumMicros: 200_000 as const,
    createWhenReady: true as const, completeInBackground: true as const,
    acknowledged: true as const };
  await createGitInstallAttempt(undefined, attemptCreateRequest({ ...candidate,
    executionReview: { ...review, allowInstallerMcp: true } }), "with-consent");
  await createGitInstallAttempt(undefined, attemptCreateRequest({ ...candidate,
    executionReview: review }), "without-consent");
  await answerGitInstallAttempt(ID, { generation: 2, continue: true, installWhenReady: true,
    preparedCreateReviewId: `pcr_${"a".repeat(64)}`, allowInstallerMcp: true });
  await answerGitInstallAttempt(ID, { generation: 2, continue: true, installWhenReady: true,
    preparedCreateReviewId: `pcr_${"b".repeat(64)}` });
  expect(calls.filter(({ method }) => method === "POST").map(({ body }) => body)).toEqual([
    expect.objectContaining({ executionReview: { ...review, allowInstallerMcp: true } }),
    expect.objectContaining({ executionReview: review }),
  ]);
  expect(calls.filter(({ method }) => method === "PATCH").map(({ body }) => body)).toEqual([
    { generation: 2, continue: true, installWhenReady: true,
      preparedCreateReviewId: `pcr_${"a".repeat(64)}`, allowInstallerMcp: true },
    { generation: 2, continue: true, installWhenReady: true,
      preparedCreateReviewId: `pcr_${"b".repeat(64)}` },
  ]);
});

test.each([
  [201, { status: 0, code: "request_timeout" }],
  [403, { status: 403 }],
] as const)("install start bounds a stalled HTTP %i body and keeps one dispatch", async (status, expected) => {
  jest.useFakeTimers();
  const decoding = Promise.withResolvers<void>();
  const body = Promise.withResolvers<unknown>();
  const writes: RequestInit[] = [];
  let retained = 0;
  try {
    resetAppOwnershipCache();
    globalThis.fetch = (async (input, init) => {
      if (String(input) === "/api/v1/apps?projection=home") return Response.json({ projection: "home", apps: [] });
      writes.push(init ?? {});
      return {
        status,
        ok: status === 201,
        headers: new Headers({ "content-type": "application/json" }),
        json: () => {
          decoding.resolve();
          return body.promise;
        },
      } as Response;
    }) as typeof fetch;
    const result = createGitInstallAttempt(
      undefined,
      { mode: "attempt", source: { url: "https://github.com/example/office.git" } },
      "key_one",
      { beforeDispatch: () => { retained += 1; } },
    );
    void result.catch(() => undefined);
    await decoding.promise;
    expect(writes[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(retained).toBe(1);
    jest.advanceTimersByTime(30_000);
    await expect(result).rejects.toMatchObject(expected);
    expect(writes.map(({ method, signal, headers }) => [method, signal?.aborted, new Headers(headers).get("idempotency-key")]))
      .toEqual([["POST", true, "key_one"]]);
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    body.resolve({});
    jest.clearAllTimers();
    jest.useRealTimers();
  }
});

test("a retired install cannot dispatch its create after account discovery", async () => {
  resetAppOwnershipCache();
  const requested = Promise.withResolvers<void>();
  const discovery = Promise.withResolvers<Response>();
  const calls: string[] = [];
  let current = true;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${String(input)}`);
    if (String(input) !== "/api/v1/apps?projection=home") throw new Error("unexpected create");
    requested.resolve();
    return await discovery.promise;
  }) as typeof fetch;
  const result = createGitInstallAttempt(
    undefined,
    { mode: "attempt", source: { url: "https://github.com/example/office.git" } },
    "key_one",
    { isCurrent: () => current },
  );
  await requested.promise;
  current = false;
  discovery.resolve(Response.json({ apps: [] }));
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toEqual(["GET /api/v1/apps?projection=home"]);
});

test("a current legacy install can use a workspace created before its first caller left", async () => {
  resetAppOwnershipCache();
  const dispatched = Promise.withResolvers<void>();
  const secondList = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<Response>();
  let firstCurrent = true;
  let listings = 0;
  let creates = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path === "/api/v1/apps?projection=home") return Response.json({ error: { code: "route_not_found" } }, { status: 404 });
    if (path.startsWith("/api/v1/workspaces?")) {
      listings += 1;
      if (listings === 2) secondList.resolve();
      return Response.json({ workspaces: [] });
    }
    expect([path, init?.method]).toEqual(["/api/v1/workspaces", "POST"]);
    creates += 1;
    dispatched.resolve();
    return await reply.promise;
  }) as typeof fetch;
  const first = legacyInstallWorkspaceId(undefined, { isCurrent: () => firstCurrent });
  await dispatched.promise;
  firstCurrent = false;
  const second = legacyInstallWorkspaceId(undefined, { isCurrent: () => true });
  await secondList.promise;
  reply.resolve(Response.json({ workspace: { id: "ws_shared" } }, { status: 201 }));
  await expect(first).rejects.toMatchObject({ name: "AbortError" });
  expect(await second).toBe("ws_shared");
  expect(creates).toBe(1);
});

test("reading is one GET; advancing is the explicit reconcile command", async () => {
  const calls = record();
  await getGitInstallPlan(ID);
  await reconcileGitInstallPlan(ID);
  expect(calls.map(({ method, url }) => `${method} ${url}`)).toEqual([
    `GET /api/v1/install-plans/${ID}`,
    `POST /api/v1/install-plans/${ID}/reconcile`,
  ]);
});

test("only a small explicit handoff can outlive the view, and the activity read requests no summary", async () => {
  const calls = record();
  let dispatches = 0;
  const options = { beforeDispatch: () => { dispatches++; } };
  const answer = { expectedGeneration: 2, continue: true, installWhenReady: true } as const;
  await expect(answerGitInstallAttempt(ID, answer, { ...options, isCurrent: () => false }))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toHaveLength(0);
  expect(dispatches).toBe(0);
  await answerGitInstallAttempt(ID, answer, options);
  await getGitInstallPlan(ID, { omitReviewSummary: true });
  await answerGitInstallAttempt(ID, { expectedGeneration: 2, continue: true }, options);
  // The transport budget is in UTF-8 bytes, not JavaScript string units.
  await answerGitInstallAttempt(ID, { ...answer, variables: { note: "あ".repeat(21_000) } }, options);
  expect(dispatches).toBe(3);
  expect(calls.map(({ method, keepalive }) => [method, keepalive])).toEqual([
    ["PATCH", true], ["GET", undefined], ["PATCH", undefined], ["PATCH", undefined],
  ]);
  expect(calls[0]!.body).toEqual(answer);
  expect(calls[1]!.url).toBe("/api/v1/install-plans/" + ID + "?summary=0");
});

test("an answer is a generation-fenced PATCH; discarding sends the generation in the body", async () => {
  const calls = record();
  await answerGitInstallAttempt(ID, { expectedGeneration: 2, capsuleName: "office" });
  await discardGitInstallAttempt(ID, 3);
  expect(calls.map(({ method, url, body }) => ({ method, url, body }))).toEqual([
    { method: "PATCH", url: `/api/v1/install-plans/${ID}`, body: { expectedGeneration: 2, capsuleName: "office" } },
    { method: "DELETE", url: `/api/v1/install-plans/${ID}`, body: { expectedGeneration: 3 } },
  ]);
});

test.each([
  [200, { status: 0, code: "request_timeout" }],
  [403, { status: 403 }],
] as const)("discard bounds a stalled HTTP %i body without resending DELETE", async (status, expected) => {
  jest.useFakeTimers();
  const decoding = Promise.withResolvers<void>();
  const body = Promise.withResolvers<unknown>();
  const requests: RequestInit[] = [];
  try {
    globalThis.fetch = (async (_input, init) => {
      requests.push(init ?? {});
      return {
        status,
        ok: status === 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: () => {
          decoding.resolve();
          return body.promise;
        },
      } as Response;
    }) as typeof fetch;
    const result = discardGitInstallAttempt(ID, 3);
    await decoding.promise;
    jest.advanceTimersByTime(30_000);
    await expect(result).rejects.toMatchObject(expected);
    expect(requests.map(({ method, signal }) => [method, signal?.aborted])).toEqual([["DELETE", true]]);
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    body.resolve({});
    jest.clearAllTimers();
    jest.useRealTimers();
  }
});

test("the open list asks only for open attempts and keeps this workspace's", async () => {
  const calls = record(() => ({
    installPlans: [
      { installPlan: { id: ID, workspaceId: "ws_one" } },
      { installPlan: { id: "gip_ffffffffffffffff", workspaceId: "ws_other" } },
    ],
  }));
  const open = await listOpenGitInstallAttempts("ws_one");
  expect(calls.map(({ method, url }) => `${method} ${url}`)).toEqual([
    "GET /api/v1/workspaces/ws_one/install-plans?open=1",
  ]);
  expect(open.map((entry) => entry.installPlan.id)).toEqual([ID]);
});

test("none of the attempt routes approves or applies", async () => {
  const calls = record();
  await createGitInstallAttempt("ws_one", { mode: "attempt", source: { url: "https://x.example/r.git" } }, "k");
  await getGitInstallPlan(ID);
  await reconcileGitInstallPlan(ID);
  await answerGitInstallAttempt(ID, { expectedGeneration: 2, continue: true });
  await discardGitInstallAttempt(ID, 3);
  await listOpenGitInstallAttempts("ws_one");
  expect(calls.some(({ url }) => /\/(approve|apply)$/u.test(url))).toBe(false);
});

test("Runner choices use only the settings route and never accept URLs, malformed IDs or internal profile objects", async () => {
  const calls = record(() => ({ installPlans: [], runnerConnectionNames: { "team-1": "Tokyo", missing: "Other" }, runnerProfileIds: [
    "team-1", "https://example.org", "team-1", "other.local_2", "a".repeat(129), "", null, { id: "not-a-string" },
  ] }));
  expect((await readInstallRunnerSettings("ws_one")).profiles).toEqual([{ id: "team-1", connectionName: "Tokyo" }, { id: "other.local_2" }]);
  expect(calls.map(({ method, url }) => [method, url])).toEqual([
    ["GET", "/api/v1/install-plans/runner-preference"],
  ]);
  record(() => ({ installPlans: [] }));
  expect((await readInstallRunnerSettings(undefined)).profiles).toEqual([]);
});

test("the install page asks for the current choice without sending a profile or caching a quote", async () => {
  const calls = record(() => ({ runnerPreference: { revision: 1, runnerProfileId: "choice" },
    runnerProfileIds: ["choice"], runnerConnectionNames: { choice: "Cloud" } }));
  for (const _ of [1, 2]) {
    const settings = await readInstallRunnerSettings(undefined, {}, "current");
    expect(settings.profiles.map(profile => profile.id)).toEqual(["choice"]);
  }
  expect(calls.map(call => call.url)).toEqual([
    "/api/v1/install-plans/runner-preference?selection=current",
    "/api/v1/install-plans/runner-preference?selection=current",
  ]);
});

test("account settings accept only the selected, revision-bound customer registration", async () => {
  const registration = { runnerProfileId: "cloud", runnerPreferenceRevision: 7,
    registrationId: "registration_1", registrationRevision: 3, connectionId: "connection_1",
    connectionRevision: `sha256:${"a".repeat(64)}` };
  const response = { runnerProfileIds: ["cloud"], runnerConnectionNames: { cloud: "My cloud" },
    customerApprovalRequiredProfileIds: ["cloud"], runnerPreference: { revision: 7, runnerProfileId: "cloud" },
    customerExecutionRegistration: registration };
  const calls = record(() => response);
  expect((await readInstallRunnerSettings(undefined, {}, "current")).customerExecutionRegistration).toEqual(registration);
  expect(calls.map(call => call.url)).toEqual(["/api/v1/install-plans/runner-preference?selection=current"]);
  record(() => ({ ...response, customerExecutionRegistration: null }));
  expect((await readInstallRunnerSettings(undefined, {}, "current")).customerExecutionRegistration).toBeNull();
  record(() => ({ ...response, customerExecutionRegistration: undefined }));
  expect((await readInstallRunnerSettings(undefined, {}, "current")).customerExecutionRegistration).toBeUndefined();
  for (const bad of [
    { ...registration, runnerPreferenceRevision: 6 },
    { ...registration, runnerProfileId: "other" },
    { ...registration, connectionRevision: "not-a-digest" },
    { ...registration, registrationRevision: 0 },
    { ...registration, acceptedCustomerComputeCost: true },
  ]) {
    record(() => ({ ...response, customerExecutionRegistration: bad }));
    await expect(readInstallRunnerSettings(undefined, {}, "current")).rejects.toThrow("Invalid Runner registration");
  }
});

test("collapsed account settings never guess a legacy Workspace or enumerate memberships", async () => {
  const calls: string[] = [];
  globalThis.fetch = (async input => {
    calls.push(String(input));
    return Response.json({ error: { code: "route_not_found" } }, { status: 404 });
  }) as typeof fetch;
  await expect(readInstallRunnerSettings(undefined, {}, "account-summary")).rejects.toThrow();
  expect(calls).toEqual(["/api/v1/install-plans/runner-preference?selection=current"]);
});

test("legacy Runner discovery reads only the selected Workspace and never creates one", async () => {
  resetAppOwnershipCache();
  const calls: string[] = [];
  globalThis.fetch = (async (input, init) => {
    calls.push(`${init?.method ?? "GET"} ${input}`);
    if (String(input) === "/api/v1/install-plans/runner-preference") {
      return Response.json({ error: { code: "route_not_found" } }, { status: 404 });
    }
    return Response.json({ installPlans: [], runnerProfileIds: ["workspace-runner"] });
  }) as typeof fetch;
  expect((await readInstallRunnerSettings("ws_one")).profiles).toEqual([{ id: "workspace-runner" }]);
  expect(calls).toEqual([
    "GET /api/v1/install-plans/runner-preference",
    "GET /api/v1/workspaces/ws_one/install-plans/runner-preference",
  ]);
});

test.each([
  [401, "unauthorized"],
  [403, "forbidden"],
  [404, "not_found"],
] as const)("Runner settings %i never fall back to another Workspace", async (status, code) => {
  resetAppOwnershipCache();
  const calls: string[] = [];
  globalThis.fetch = (async (input) => {
    calls.push(String(input));
    return Response.json({ error: { code } }, { status });
  }) as typeof fetch;
  await expect(readInstallRunnerSettings("ws_one")).rejects.toThrow();
  expect(calls).toEqual(["/api/v1/install-plans/runner-preference"]);
});

test("Runner settings save only the chosen ID with the observed revision and check the response", async () => {
  const calls = record(({ method }) => method === "PUT"
    ? { runnerPreference: { revision: 4, runnerProfileId: "team" } }
    : { runnerProfileIds: ["team"], runnerPreference: { revision: 3, runnerProfileId: null } });
  const settings = await readInstallRunnerSettings(undefined);
  expect(await settings.save!("team", settings.preference!.revision, {})).toEqual({ revision: 4, runnerProfileId: "team" });
  expect(calls.at(-1)).toMatchObject({
    method: "PUT", url: "/api/v1/install-plans/runner-preference",
    body: { expectedRevision: 3, runnerProfileId: "team" },
  });
  await expect(settings.save!(null, 3, {})).rejects.toThrow("not confirmed");
});

test("malformed synchronized preferences never become a browser-only selection", async () => {
  record(() => ({ runnerPreference: { runnerProfileId: "team", revision: -1 } }));
  await expect(readInstallRunnerSettings(undefined)).rejects.toThrow("Invalid Runner preference");
});

test("only eligible operator reviews carry an opaque current price ID", async () => {
  record(() => ({ installPlans: [], runnerProfileIds: ["paid", "mine"],
    operatorRunnerProfileIds: ["paid"], runnerConnectionNames: { mine: "My cloud" },
    runnerPreference: { revision: 5, runnerProfileId: "paid" },
    runnerExecutionReviews: { paid: { status: "ready", priceReviewId: "review-5" },
      mine: { status: "ready", priceReviewId: "not-an-operator" },
      malformed: { status: "ready", priceReviewId: "" } } }));
  const settings = await readInstallRunnerSettings(undefined);
  expect(settings.executionReviews).toEqual({ paid: { status: "ready", priceReviewId: "review-5" } });
  expect(settings.profiles.find((item) => item.id === "mine")?.operatorCompute).toBeUndefined();
});
