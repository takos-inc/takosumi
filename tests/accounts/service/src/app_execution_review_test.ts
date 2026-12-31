import { expect, test } from "bun:test";
import { acceptsAppExecutionReview } from "../../../../accounts/service/src/control/app-execution-review.ts";
import { keyedAppPlanRunId } from "../../../../core/domains/deploy-control/app_execution_approval.ts";
import {
  appExecutionFixture as fixture, owner, profile, capsuleId, readyInitialRetry,
} from "../../../helpers/deploy-control/app_execution_review_fixture.ts";

test("approval input is limited to the current app execution actions", () => {
  const app = "/api/v1/capsules/" + capsuleId;
  for (const action of ["plan", "retry-initial-plan", "configuration-plans", "destroy-plan", "uninstall"]) {
    expect(acceptsAppExecutionReview("POST", app + "/" + action)).toBe(true);
    expect(acceptsAppExecutionReview("GET", app + "/" + action)).toBe(false);
  }
  for (const action of ["rollback-plan", "rollback-plan-if-current"]) {
    expect(acceptsAppExecutionReview("POST", "/api/v1/state-versions/sv_current/" + action)).toBe(true);
  }
  expect(acceptsAppExecutionReview("DELETE", app)).toBe(true);
  expect(acceptsAppExecutionReview("POST", app + "/retry-initial-plan-review")).toBe(false);
  expect(acceptsAppExecutionReview("POST", app + "/plan-review")).toBe(false);
  for (const path of [app, app + "/abandon", app + "/force-remove", app + "/members", app + "/plan/other",
    "/api/v1/connections/login", "/extensions/hosted/api/v1/capsules/cap_1/plan", "/api/v1/billing"]) {
    expect(acceptsAppExecutionReview("POST", path)).toBe(false);
  }
});

async function readReview(r: Response, action: string, provider = "operator"): Promise<string> {
  expect(r.status).toBe(409);
  expect(r.headers.get("cache-control")).toContain("no-store");
  const result = await r.json();
  expect(result.error.code).toBe("app_execution_review_required");
  const offer = result.error.details.executionReview;
  expect(offer).toMatchObject({ action, capsuleId, runnerProfileId: profile, computeProvider: provider });
  expect(offer.reviewId).toMatch(/^aer_[0-9]{13}_[a-f0-9]{32}_[a-f0-9]{64}$/u);
  expect(Object.keys(offer).sort()).toEqual(["action", "capsuleId", "computeProvider", "destinationLabel", "reviewId", "runnerProfileId"]);
  return offer.reviewId;
}

test("initial retry binds its cost review to the session, report, key and current price", async () => {
  const f = await fixture(false);
  const retry = "/retry-initial-plan";
  const input = { key: "retry:key", body: { compatibilityReportId: "caprep_selected" } };
  const id = await readReview(await f.call(retry, undefined, input), "retry-initial");
  expect(f.approvals).toHaveLength(0);
  for (const change of [{ key: "another" }, { body: { compatibilityReportId: "other" } },
    { token: "session-review-B" }]) {
    const refused = await f.call(retry, id, { ...input, ...change });
    expect((await refused.json()).error.code).toBe("app_execution_review_changed");
  }
  await f.call("/plan", id, input);
  const price = f.selection.price;
  f.selection.price = "prep_" + "c".repeat(64);
  expect((await (await f.call(retry, id, input)).json()).error.code).toBe("app_execution_review_changed");
  f.selection.price = price;
  expect(f.approvals).toHaveLength(0);
  await f.call(retry, id, input);
  expect(f.approvals).toHaveLength(1);
  expect(f.approvals[0]).toMatchObject({
    actor: owner, action: "retry-initial", operation: "create", computeProvider: "operator",
    priceReviewId: price, reviewId: id, ownershipEpoch: 0, appManagementEpoch: 0,
  });
});

test("initial retry quote is read only and confirms on the existing action", async () => {
  const f = await fixture(false);
  await readyInitialRetry(f);
  const input = { key: "retry:quoted", body: { compatibilityReportId: "caprep_selected" } };
  const quote = await f.call("/retry-initial-plan-review", undefined, input);
  expect(quote.status).toBe(200);
  expect(quote.headers.get("cache-control")).toContain("no-store");
  const offer = (await quote.json()).executionReview;
  expect(offer).toMatchObject({ action: "retry-initial", capsuleId,
    runnerProfileId: profile, computeProvider: "operator", destinationLabel: "Test compute" });
  expect(offer.reviewId).toMatch(/^aer_[0-9]{13}_[a-f0-9]{32}_[a-f0-9]{64}$/u);
  expect(Object.keys(offer).sort()).toEqual([
    "action", "capsuleId", "computeProvider", "destinationLabel", "reviewId", "runnerProfileId",
  ]);
  expect(f.approvals).toHaveLength(0);
  const again = await f.call("/retry-initial-plan-review", undefined, input);
  expect(again.status).toBe(200);
  expect(f.approvals).toHaveLength(0);
  await f.call("/retry-initial-plan", offer.reviewId, input);
  expect(f.approvals).toHaveLength(1);
  expect(f.approvals[0]).toMatchObject({ reviewId: offer.reviewId,
    action: "retry-initial", priceReviewId: f.selection.price });
  expect((await f.call("/retry-initial-plan-review", offer.reviewId, input)).status).toBe(409);
  expect((await f.call("/retry-initial-plan-review", undefined, { ...input,
    body: { compatibilityReportId: "caprep_selected", unexpected: true } })).status).toBe(400);
  expect((await f.call("/retry-initial-plan-review", undefined, { ...input,
    key: "" })).status).toBe(400);
});

test("quoted retry rejects changed report, key, session, actor and price before work", async () => {
  const f = await fixture(false);
  await readyInitialRetry(f);
  const input = { key: "retry:locked", body: { compatibilityReportId: "caprep_selected" } };
  const response = await f.call("/retry-initial-plan-review", undefined, input);
  const id = (await response.json()).executionReview.reviewId as string;
  for (const change of [{ key: "other-key" },
    { body: { compatibilityReportId: "other-report" } },
    { token: "session-review-B" }]) {
    const refused = await f.call("/retry-initial-plan", id, { ...input, ...change });
    expect((await refused.json()).error.code).toBe("app_execution_review_changed");
  }
  f.selection.price = "prep_" + "c".repeat(64);
  expect((await (await f.call("/retry-initial-plan", id, input)).json()).error.code)
    .toBe("app_execution_review_changed");
  const refreshed = await f.call("/retry-initial-plan-review", undefined, input);
  expect(refreshed.status).toBe(200);
  expect((await refreshed.json()).executionReview.reviewId).not.toBe(id);
  expect(f.approvals).toHaveLength(0);
  const now = Date.now();
  f.accounts.saveAccount({ subject: "attacker", createdAt: now, updatedAt: now });
  f.accounts.saveAccountSession({ sessionId: "attacker-session", subject: "attacker",
    createdAt: now, expiresAt: now + 600_000 });
  expect((await f.call("/retry-initial-plan", id, { ...input,
    token: "attacker-session" })).status).toBe(403);
  expect((await f.call("/retry-initial-plan-review", undefined, { ...input,
    token: "attacker-session" })).status).toBe(403);
  expect(f.approvals).toHaveLength(0);
  const capsule = (await f.db.getCapsule(capsuleId))!;
  await f.db.putCapsule({ ...capsule, currentStateGeneration: 1, currentStateVersionId: "state_changed" });
  expect((await f.call("/retry-initial-plan-review", undefined, input)).status).toBe(409);
  f.accounts.deleteAccountSession("session-review-A");
  expect((await f.call("/retry-initial-plan-review", undefined, input)).status).toBe(401);
});

test("free initial retry quote returns null without creating an offer or Plan", async () => {
  const f = await fixture(false);
  await readyInitialRetry(f);
  const originalList = f.operations.listRunnerProfiles.bind(f.operations);
  f.operations.listRunnerProfiles = async (...args) => ({
    ...(await originalList(...args)), operatorRunnerProfileIds: [],
  });
  f.operations.defaultInstallComputeProvider = () => undefined;
  f.operations.customerRunnerApprovalRequired = () => false;
  f.operations.readOperatorInstallExecutionReview = async () => {
    throw new Error("free quote must not read a paid offer");
  };
  const input = { key: "retry:free", body: { compatibilityReportId: "caprep_selected" } };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await f.call("/retry-initial-plan-review", undefined, input);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({ executionReview: null });
  }
  expect(f.approvals).toHaveLength(0);
  const now = Date.now();
  f.accounts.saveAccount({ subject: "attacker", createdAt: now, updatedAt: now });
  f.accounts.saveAccountSession({ sessionId: "free-attacker", subject: "attacker",
    createdAt: now, expiresAt: now + 600_000 });
  expect((await f.call("/retry-initial-plan-review", undefined, { ...input,
    token: "free-attacker" })).status).toBe(403);
});

test("keyed initial retry quote reads an existing Plan without resuming queued work", async () => {
  const f = await fixture(false);
  await readyInitialRetry(f);
  const input = { key: "retry:existing", body: { compatibilityReportId: "caprep_selected" } };
  const id = await keyedAppPlanRunId({ actor: owner, workspaceId: "ws_app_review",
    capsuleId, idempotencyKey: input.key, action: "retry-initial" });
  const originalGet = f.operations.getPlanRun.bind(f.operations);
  let actor = owner;
  let snapshot = "snap_fixture";
  f.operations.getPlanRun = async (requested) => requested === id ? { planRun: {
    id, workspaceId: "ws_app_review", capsuleId, createdBy: actor,
    ownershipEpoch: 0, appManagementEpoch: 0, operation: "create",
    baseStateGeneration: 0, capsuleCurrentStateVersionId: null,
    compatibilityReportId: "caprep_selected", sourceSnapshotId: snapshot,
    runnerProfileId: profile, status: "queued",
    source: { kind: "git", url: "https://git.example.com/example/app.git", ref: "main" },
  } as never } : originalGet(requested);
  let resumes = 0;
  f.operations.resumeKeyedAppPlan = async () => {
    resumes += 1;
    throw new Error("quote must not resume a queued Plan");
  };
  const response = await f.call("/retry-initial-plan-review", undefined, input);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.json()).toEqual({ existingPlanRunId: id });
  expect(resumes).toBe(0);
  expect(f.approvals).toHaveLength(0);
  snapshot = "other_snapshot";
  expect((await f.call("/retry-initial-plan-review", undefined, input)).status).toBe(409);
  snapshot = "snap_fixture";
  actor = "other_actor";
  expect((await f.call("/retry-initial-plan-review", undefined, input)).status).toBe(409);
  expect(resumes).toBe(0);
});

test("over-budget initial retry quote refuses without creating a Plan", async () => {
  const f = await fixture(false);
  await readyInitialRetry(f);
  f.selection.exhausted = true;
  const response = await f.call("/retry-initial-plan-review", undefined,
    { key: "retry:budget", body: { compatibilityReportId: "caprep_selected" } });
  expect(response.status).toBe(409);
  expect((await response.json()).error.code).toBe("runner_spending_limit_reached");
  expect(f.approvals).toHaveLength(0);
});

test("customer cloud approval follows its current registration and connection", async () => {
  const f = await fixture(true, "customer");
  const id = await readReview(await f.call("/plan"), "plan", "customer");
  f.selection.generation++;
  expect((await (await f.call("/plan", id)).json()).error.code).toBe("app_execution_review_changed");
  f.selection.generation--;
  f.selection.connection = "sha256:" + "2".repeat(64);
  expect((await (await f.call("/plan", id)).json()).error.code).toBe("app_execution_review_changed");
  expect(f.approvals).toHaveLength(0);
  const fresh = await readReview(await f.call("/plan"), "plan", "customer");
  await f.call("/plan", fresh);
  expect(f.approvals[0]).toMatchObject({ reviewId: fresh, operation: "update", computeProvider: "customer",
    baseStateGeneration: 1, currentStateVersionId: "state-reviewed", registrationId: "reg", connectionRevision: f.selection.connection });
});

test("applied customer Plan review is read-only and binds the same empty Plan request", async () => {
  const f = await fixture(true, "customer");
  const quote = await f.call("/plan-review", undefined, { body: {} });
  expect(quote.status).toBe(200);
  expect(quote.headers.get("cache-control")).toContain("no-store");
  const offer = (await quote.json()).executionReview;
  expect(offer).toMatchObject({ action: "plan", capsuleId, runnerProfileId: profile,
    computeProvider: "customer", destinationLabel: "My Cloud" });
  expect(Object.keys(offer).sort()).toEqual([
    "action", "capsuleId", "computeProvider", "destinationLabel", "reviewId", "runnerProfileId",
  ]);
  expect(f.approvals).toHaveLength(0);
  const normal = await f.call("/plan", offer.reviewId, { body: {} });
  expect(normal.status).toBe(409); // Fixture stops at Plan entry after recording the approval.
  expect(f.approvals).toHaveLength(1);
  expect(f.approvals[0]).toMatchObject({ reviewId: offer.reviewId, action: "plan",
    operation: "update", computeProvider: "customer", registrationId: "reg" });
});

test("customer Plan review rejects extra input, changed authority and other payers before work", async () => {
  const f = await fixture(true, "customer");
  for (const [suffix, options] of [
    ["/plan-review", {}],
    ["/plan-review", { body: { runnerProfileId: profile } }],
    ["/plan-review?source=other", { body: {} }],
    ["/plan-review", { body: {}, key: "other" }],
  ] as const) {
    const refused = await f.call(suffix, undefined, options);
    expect(refused.status).toBe(400);
    expect(refused.headers.get("cache-control")).toContain("no-store");
  }
  expect((await f.call("/plan-review", "aer_invalid", { body: {} })).status).toBe(400);
  const first = await f.call("/plan-review", undefined, { body: {} });
  expect(first.status).toBe(200);
  const reviewId = (await first.json()).executionReview.reviewId as string;
  expect((await (await f.call("/plan", reviewId, { body: {}, token: "session-review-B" })).json()).error.code)
    .toBe("app_execution_review_changed");
  f.selection.generation++;
  expect((await (await f.call("/plan", reviewId, { body: {} })).json()).error.code)
    .toBe("app_execution_review_changed");
  f.selection.generation--;
  f.selection.connection = "sha256:" + "2".repeat(64);
  expect((await (await f.call("/plan", reviewId, { body: {} })).json()).error.code)
    .toBe("app_execution_review_changed");
  expect((await (await f.call("/plan", reviewId, { body: { requireInitialState: true } })).json()).error.code)
    .toBe("app_execution_review_changed");
  expect(f.approvals).toHaveLength(0);

  const original = (await f.db.getCapsule(capsuleId))!;
  await f.db.putCapsule({ ...original, currentStateGeneration: 2, currentStateVersionId: "state-changed" });
  expect((await (await f.call("/plan", reviewId, { body: {} })).json()).error.code)
    .toBe("app_execution_review_changed");
  expect(f.approvals).toHaveLength(0);

  const now = Date.now();
  f.accounts.saveAccount({ subject: "other-account", createdAt: now, updatedAt: now });
  f.accounts.saveAccountSession({ sessionId: "other-session", subject: "other-account",
    createdAt: now, expiresAt: now + 600_000 });
  expect((await f.call("/plan-review", undefined, { body: {}, token: "other-session" })).status)
    .toBe(403);

  const initial = await fixture(false, "customer");
  expect((await initial.call("/plan-review", undefined, { body: {} })).status).toBe(409);
  const operator = await fixture(true, "operator");
  expect((await operator.call("/plan-review", undefined, { body: {} })).status).toBe(409);
  expect(operator.approvals).toHaveLength(0);
  const unregistered = await fixture(true, "customer");
  unregistered.operations.customerRunnerApprovalRequired = () => false;
  expect((await unregistered.call("/plan-review", undefined, { body: {} })).status).toBe(409);
  expect(unregistered.approvals).toHaveLength(0);
});

test("reservation stays private and cancellation is free when compute is unavailable", async () => {
  const f = await fixture();
  const id = await readReview(await f.call("/uninstall"), "uninstall");
  expect((await f.db.getCapsule(capsuleId))?.uninstall).toBeUndefined();
  expect((await f.call("/destroy-plan", id)).status).toBe(409);
  const scheduled = await f.call("/uninstall", id);
  expect(scheduled.status).toBe(202);
  const view = await scheduled.text();
  expect(view).not.toContain("appExecutionApproval");
  expect(view).not.toContain(id);
  expect((await f.db.getCapsule(capsuleId))?.uninstall?.requester?.appExecutionApproval)
    .toMatchObject({ reviewId: id, operation: "destroy" });
  f.selection.running = false;
  expect((await f.call("/cancel-uninstall")).status).toBe(200);
  expect(f.approvals).toHaveLength(0);
});

test("immediate removal and teardown Plan cannot share an offer or start before review", async () => {
  const f = await fixture();
  const path = "?immediate=true";
  const removal = { method: "DELETE", key: "remove:once" };
  const id = await readReview(await f.call(path, undefined, removal), "remove-now");
  const plan = await readReview(await f.call("/destroy-plan"), "destroy-plan");
  expect((await f.call(path, plan, removal)).status).toBe(409);
  expect((await f.call("/destroy-plan", id)).status).toBe(409);
  expect(f.approvals).toHaveLength(0);
  await f.call(path, id, removal);
  expect(f.approvals[0]).toMatchObject({ reviewId: id, action: "remove-now", operation: "destroy" });
});

test("scheduled uninstall quote is read only and signs the actual DELETE with current grace", async () => {
  const f = await fixture();
  const graceDays = f.operations.capsules.uninstallGraceDays;
  expect(typeof graceDays).toBe("number");
  const body = { action: "uninstall", expectedStateVersionId: "state-reviewed",
    expectedStateGeneration: 1, graceDays };
  const quote = await f.call("/uninstall-review", undefined, { body });
  expect(quote.status).toBe(200);
  expect(quote.headers.get("cache-control")).toContain("no-store");
  const offer = (await quote.json()).executionReview;
  expect(offer).toMatchObject({ action: "uninstall", capsuleId });
  expect(f.approvals).toHaveLength(0);
  expect((await f.db.getCapsule(capsuleId))?.uninstall).toBeUndefined();
  expect((await f.call("", undefined, { method: "DELETE" })).status).toBe(409);
  expect((await f.db.getCapsule(capsuleId))?.uninstall).toBeUndefined();
  const scheduled = await f.call("", offer.reviewId, { method: "DELETE" });
  expect(scheduled.status).toBe(202);
  expect((await f.db.getCapsule(capsuleId))?.uninstall?.requester?.appExecutionApproval)
    .toMatchObject({ reviewId: offer.reviewId, action: "uninstall" });
  expect(f.approvals).toHaveLength(0);
});

test("immediate uninstall preview binds state, key, session and current price without creating a Plan", async () => {
  const f = await fixture();
  const body = { action: "remove-now", expectedStateVersionId: "state-reviewed",
    expectedStateGeneration: 1 };
  const preview = { body, key: "remove:prequoted" };
  expect((await f.call("/uninstall-review", undefined, { body })).status).toBe(400);
  const quote = await f.call("/uninstall-review", undefined, preview);
  expect(quote.status).toBe(200);
  const offer = (await quote.json()).executionReview;
  expect(offer).toMatchObject({ action: "remove-now", capsuleId });
  expect(f.approvals).toHaveLength(0);
  expect((await f.call("?immediate=true", offer.reviewId,
    { method: "DELETE", key: "remove:other" })).status).toBe(409);
  expect((await f.call("?immediate=true", offer.reviewId,
    { method: "DELETE", key: "remove:prequoted", token: "session-review-B" })).status).toBe(409);
  f.selection.price = "prep_" + "c".repeat(64);
  expect((await f.call("?immediate=true", offer.reviewId,
    { method: "DELETE", key: "remove:prequoted" })).status).toBe(409);
  f.selection.price = "prep_" + "b".repeat(64);
  await f.call("?immediate=true", offer.reviewId,
    { method: "DELETE", key: "remove:prequoted" });
  expect(f.approvals).toHaveLength(1);
  expect(f.approvals[0]).toMatchObject({ reviewId: offer.reviewId, action: "remove-now" });
});

test("immediate uninstall preview observes an existing keyed Plan without resuming it", async () => {
  const f = await fixture();
  const key = "remove:existing-preview";
  const id = await keyedAppPlanRunId({ actor: owner, workspaceId: "ws_app_review",
    capsuleId, idempotencyKey: key, action: "remove-now" });
  const originalGet = f.operations.getPlanRun.bind(f.operations);
  let savedActor = owner;
  f.operations.getPlanRun = async (requested) => requested === id ? { planRun: {
    id, workspaceId: "ws_app_review", capsuleId, createdBy: savedActor,
    ownershipEpoch: 0, appManagementEpoch: 0, operation: "destroy",
    baseStateGeneration: 1, capsuleCurrentStateVersionId: "state-reviewed",
    runnerProfileId: profile, status: "queued",
  } as never } : originalGet(requested);
  let resumes = 0;
  f.operations.resumeKeyedAppPlan = async () => {
    resumes++;
    throw new Error("preview must not resume work");
  };
  const input = { key, body: { action: "remove-now", expectedStateVersionId: "state-reviewed",
    expectedStateGeneration: 1 } };
  const quote = await f.call("/uninstall-review", undefined, input);
  expect(quote.status).toBe(200);
  expect(await quote.json()).toEqual({ existingPlanRunId: id });
  expect(resumes).toBe(0);
  expect(f.approvals).toHaveLength(0);
  savedActor = "other";
  expect((await f.call("/uninstall-review", undefined, input)).status).toBe(409);
  expect(resumes).toBe(0);
});

test("uninstall preview refuses changed state and grace before any mutation", async () => {
  const f = await fixture();
  const graceDays = f.operations.capsules.uninstallGraceDays;
  const base = { action: "uninstall", expectedStateVersionId: "state-reviewed",
    expectedStateGeneration: 1, graceDays };
  for (const body of [
    { ...base, expectedStateVersionId: "other" },
    { ...base, expectedStateGeneration: 2 },
    { ...base, graceDays: (graceDays ?? 0) + 1 },
  ]) {
    const response = await f.call("/uninstall-review", undefined, { body });
    expect(response.status).toBe(409);
  }
  const now = Date.now();
  f.accounts.saveAccount({ subject: "other_account", createdAt: now, updatedAt: now });
  f.accounts.saveAccountSession({ sessionId: "other-session", subject: "other_account",
    createdAt: now, expiresAt: now + 60_000 });
  expect((await f.call("/uninstall-review", undefined,
    { body: base, token: "other-session" })).status).toBe(403);
  expect((await f.db.getCapsule(capsuleId))?.uninstall).toBeUndefined();
  expect(f.approvals).toHaveLength(0);
});

test("free uninstall preview is a read and malformed previews never schedule deletion", async () => {
  const f = await fixture(true, "customer");
  f.operations.customerRunnerApprovalRequired = () => false;
  f.operations.readOperatorInstallExecutionReview = async () => {
    throw new Error("free preview must not quote paid compute");
  };
  const body = { action: "uninstall", expectedStateVersionId: "state-reviewed",
    expectedStateGeneration: 1, graceDays: f.operations.capsules.uninstallGraceDays };
  const result = await f.call("/uninstall-review", undefined, { body });
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ executionReview: null });
  expect((await f.call("/uninstall-review?unused=1", undefined, { body })).status).toBe(400);
  expect((await f.call("/uninstall-review", undefined, { body: { ...body, extra: true } })).status).toBe(400);
  expect((await f.call("/uninstall-review", undefined, { body: { ...body, action: "remove-now" },
    key: "remove:wrong-shape" })).status).toBe(400);
  expect((await f.db.getCapsule(capsuleId))?.uninstall).toBeUndefined();
  expect(f.approvals).toHaveLength(0);
});

test("unfunded uninstall preview refuses before scheduling or creating a Plan", async () => {
  const f = await fixture();
  f.selection.exhausted = true;
  const response = await f.call("/uninstall-review", undefined, { body: {
    action: "uninstall", expectedStateVersionId: "state-reviewed",
    expectedStateGeneration: 1, graceDays: f.operations.capsules.uninstallGraceDays,
  } });
  expect([response.status, (await response.json()).error.code])
    .toEqual([409, "runner_spending_limit_reached"]);
  expect((await f.db.getCapsule(capsuleId))?.uninstall).toBeUndefined();
  expect(f.approvals).toHaveLength(0);
});

test("an applied deletion review cannot turn into draft abandonment after state changes", async () => {
  for (const action of ["uninstall", "remove-now"] as const) {
    const f = await fixture();
    const key = action === "remove-now" ? "remove:state-drift" : undefined;
    const body = { action, expectedStateVersionId: "state-reviewed",
      expectedStateGeneration: 1,
      ...(action === "uninstall" ? { graceDays: f.operations.capsules.uninstallGraceDays } : {}) };
    const quote = await f.call("/uninstall-review", undefined, { body, key });
    expect(quote.status).toBe(200);
    const reviewId = (await quote.json()).executionReview.reviewId as string;
    const applied = (await f.db.getCapsule(capsuleId))!;
    await f.db.putCapsule({ ...applied, status: "pending", currentStateGeneration: 0,
      currentStateVersionId: undefined });
    const result = await f.call(action === "remove-now" ? "?immediate=true" : "", reviewId,
      { method: "DELETE", key });
    expect([result.status, (await result.json()).error.code])
      .toEqual([409, "app_execution_review_changed"]);
    expect((await f.db.getCapsule(capsuleId))?.status).toBe("pending");
    expect(f.approvals).toHaveLength(0);
  }
});

test("retired, expired and over-budget compute do not start paid work", async () => {
  const f = await fixture();
  const id = await readReview(await f.call("/plan"), "plan");
  const expired = id.replace(/^aer_[0-9]{13}/, "aer_" + (Date.now() - 301_000));
  expect((await f.call("/plan", expired)).status).toBe(409);
  f.selection.running = false;
  expect((await f.call("/plan", id)).status).toBe(503);
  f.selection.running = true;
  f.selection.exhausted = true;
  expect((await (await f.call("/plan", id)).json()).error.code).toBe("runner_spending_limit_reached");
  expect(f.approvals).toHaveLength(0);
});
