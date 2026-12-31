import { expect, test } from "bun:test";
import { handleControlRoute } from "../../../../accounts/service/src/control-routes.ts";
import { OpenTofuControllerError } from "../../../../core/domains/deploy-control/errors.ts";
import { keyedAppPlanRunId } from "../../../../core/domains/deploy-control/app_execution_approval.ts";
import { RUN_EXECUTION_EVIDENCE_CONTRACT } from "takosumi-contract/runs";
import { appExecutionFixture, capsuleId, owner, profile } from "../../../helpers/deploy-control/app_execution_review_fixture.ts";
import { FIXTURE_EXECUTION_EVIDENCE_AUTHORITY } from "../../../helpers/deploy-control/model_fixture.ts";

const stateId = "state_partial_retry";
const applyId = "run_failed_first_apply";
const planId = "run_initial_plan";

async function setup() {
  const f = await appExecutionFixture(false);
  const capsule = (await f.db.getCapsule(capsuleId))!;
  const source = (await f.db.getSource(capsule.sourceId!))!;
  const snapshot = (await f.db.getSourceSnapshot("snap_fixture"))!;
  const reportId = "caprep_partial_retry";
  await f.db.putCapsuleCompatibilityReport({
    id: reportId, sourceId: source.id, sourceSnapshotId: snapshot.id,
    modulePath: ".", level: "ready", findings: [], providerPackages: [],
    rootProviderRequirements: [], resources: [], dataSources: [], provisioners: [],
    createdAt: capsule.createdAt,
  });
  await f.db.putCapsule({ ...capsule, status: "error", currentStateGeneration: 1,
    currentStateVersionId: stateId, compatibilityReportId: reportId });
  const state = { id: stateId, workspaceId: capsule.workspaceId, capsuleId,
    environment: capsule.environment, generation: 1, stateRef: "private-state-ref",
    digest: `sha256:${"a".repeat(64)}`, createdByRunId: applyId,
    createdAt: capsule.createdAt };
  const planDigest = `sha256:${"b".repeat(64)}`;
  const artifactDigest = `sha256:${"c".repeat(64)}`;
  const apply = { id: applyId, planRunId: planId, status: "failed", operation: "create",
    workspaceId: capsule.workspaceId, capsuleId, stateVersionId: stateId,
    runnerProfileId: profile,
    executionEvidence: {
      format: RUN_EXECUTION_EVIDENCE_CONTRACT, runId: applyId, planRunId: planId,
      action: "apply", outcome: "provider_failed_state_persisted",
      authority: { ...FIXTURE_EXECUTION_EVIDENCE_AUTHORITY, runnerProfileId: profile,
        executorId: "fixture-executor", providerArtifacts: [] },
      plan: { digest: planDigest, artifactDigest },
      commit: { stateVersionId: stateId },
      receipt: { operationId: applyId, version: 1, fence: 1 },
      committedAt: "2026-12-28T00:00:00.000Z",
    },
  };
  const plan = { id: planId, workspaceId: capsule.workspaceId, capsuleId,
    status: "succeeded", operation: "create", baseStateGeneration: 0,
    appliedApplyRunId: applyId, planDigest,
    planArtifact: { kind: "runner-local", ref: "fixture-plan", digest: artifactDigest },
    capsuleCurrentStateVersionId: null, runnerProfileId: profile,
    compatibilityReportId: reportId, sourceSnapshotId: snapshot.id,
    capsuleContext: { workspaceId: capsule.workspaceId, capsuleId,
      environment: capsule.environment },
    source: { kind: "git", url: snapshot.url, commit: snapshot.resolvedCommit } };
  f.operations.getStateVersion = async () => ({ stateVersion: state });
  f.operations.getApplyRun = async () => ({ applyRun: apply as never });
  f.operations.getPlanRun = async (id) => {
    if (id !== planId) throw new OpenTofuControllerError("not_found", "Plan not found");
    return { planRun: plan as never };
  };
  let starts = 0;
  f.operations.createCurrentStateVersionRollbackPlan = async (_id, options) => {
    starts++;
    f.approvals.push(options?.appExecutionApproval!);
    throw new OpenTofuControllerError("failed_precondition", "Plan entry reached");
  };
  async function call(opts: { key?: string; body?: unknown; wireBytes?: string; approval?: string; token?: string;
    stateVersionId?: string; review?: boolean; unfundedManagement?: boolean } = {}) {
    const url = new URL(`https://app.example.test/api/v1/state-versions/${opts.stateVersionId ?? stateId}/rollback-plan-if-current${opts.review === false ? "" : "-review"}`);
    const response = await handleControlRoute({ request: new Request(url, {
      method: "POST", headers: {
        authorization: `Bearer ${opts.token ?? "session-review-A"}`,
        ...(opts.key === undefined ? {} : { "idempotency-key": opts.key }),
        ...(opts.approval ? { "x-takosumi-execution-approval": `confirm:${opts.approval}` } : {}),
        ...(opts.body === undefined ? {} : { "content-type": "application/json" }),
        ...(opts.wireBytes === undefined ? {} : { "content-length": "0" }),
      },
      ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
      ...(opts.wireBytes === undefined ? {} : { body: new ReadableStream<Uint8Array>({
        start(controller) {
          if (opts.wireBytes) controller.enqueue(new TextEncoder().encode(opts.wireBytes));
          controller.close();
        },
      }) }),
    }), url, store: f.accounts, operations: f.operations,
      ...(opts.unfundedManagement ? { officialManagementAuthorization: async () => false } : {}),
    });
    expect(response).toBeDefined();
    return response!;
  }
  return { ...f, call, state, apply, plan, get starts() { return starts; } };
}

async function retryChain(f: Awaited<ReturnType<typeof setup>>) {
  const saved = new Map<string, Record<string, unknown>>();
  const originalGetPlan = f.operations.getPlanRun.bind(f.operations);
  const originalGetRun = f.operations.getRun.bind(f.operations);
  f.operations.getPlanRun = async (id) => saved.has(id)
    ? { planRun: saved.get(id) as never } : originalGetPlan(id);
  f.operations.getRun = async (id) => saved.has(id)
    ? { ...saved.get(id), type: "plan" } as never : originalGetRun(id);
  const save = async (key: string, status: string) => {
    const id = await keyedAppPlanRunId({ actor: owner, workspaceId: f.state.workspaceId,
      capsuleId, idempotencyKey: key, action: "rollback", stateVersionId: stateId,
      requireCurrentState: true });
    const cancelledAt = Date.parse("2026-12-28T09:00:00.000Z");
    const row = { ...f.plan, id, status, operation: "update", createdBy: owner,
      ownershipEpoch: 0, appManagementEpoch: 0, appliedApplyRunId: undefined,
      ...(status === "cancelled" ? { finishedAt: cancelledAt,
        auditEvents: [{ id: `${id}:plan.cancelled:${cancelledAt}`, type: "plan.cancelled", at: cancelledAt }] } : {}),
      baseStateGeneration: 1, capsuleCurrentStateVersionId: stateId,
      origin: { kind: "rollback", stateVersionId: stateId } };
    saved.set(id, row);
    return { id, row };
  };
  const cancel = (row: Record<string, unknown>) => {
    const id = row.id as string;
    const at = Date.parse("2026-12-28T09:00:00.000Z");
    row.status = "cancelled";
    row.finishedAt = at;
    row.auditEvents = [{ id: `${id}:plan.cancelled:${at}`, type: "plan.cancelled", at }];
  };
  const rejectByRunner = (row: Record<string, unknown>) => {
    const id = row.id as string;
    const at = Date.parse("2026-12-28T09:01:00.000Z");
    const message = "runner failure (runner_rejected)";
    row.status = "failed";
    delete row.planDigest;
    delete row.planArtifact;
    delete row.planResourceChanges;
    row.finishedAt = at;
    row.diagnostics = [{ code: "runner_rejected", severity: "error", message }];
    row.auditEvents = [{ id: `${id}:plan.failed:${at}`, type: "plan.failed", at,
      data: { message } }];
  };
  return { saved, save, cancel, rejectByRunner };
}

test("current failed first Apply quotes rollback without work and confirms on the existing route", async () => {
  const f = await setup();
  const key = `install-retry:${applyId}`;
  const quote = await f.call({ key, unfundedManagement: true });
  expect(quote.status).toBe(200);
  expect(quote.headers.get("cache-control")).toContain("no-store");
  const review = (await quote.json()).executionReview;
  expect(review).toMatchObject({ action: "rollback", capsuleId, runnerProfileId: profile,
    computeProvider: "operator", destinationLabel: "Test compute" });
  expect(f.starts).toBe(0);
  expect(f.approvals).toHaveLength(0);
  expect((await f.call({ key, approval: review.reviewId })).status).toBe(400);
  const confirmed = await f.call({ key, approval: review.reviewId, review: false });
  expect(confirmed.status).toBe(409);
  expect(f.starts).toBe(1);
  expect(f.approvals[0]).toMatchObject({ reviewId: review.reviewId, action: "rollback",
    operation: "update", priceReviewId: f.selection.price, actor: owner });
});

test("a zero-byte POST may carry an empty stream but a false zero length never admits data", async () => {
  const f = await setup();
  const key = `install-retry:${applyId}`;
  const empty = await f.call({ key, wireBytes: "" });
  expect(empty.status).toBe(200);
  expect((await empty.json()).executionReview.action).toBe("rollback");
  for (const wireBytes of [" ", "{}", "\u0000"]) {
    const invalid = await f.call({ key, wireBytes });
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get("cache-control")).toContain("no-store");
  }
  expect(f.starts).toBe(0);
});

test("current-state quote refuses stale, foreign and mismatched failed Apply evidence", async () => {
  const f = await setup();
  const key = `install-retry:${applyId}`;
  expect((await f.call({ key: `install-retry:another_apply` })).status).toBe(409);
  expect((await f.call({ key, stateVersionId: "state_other" })).status).toBe(404);
  expect((await f.call({ key, body: {} })).status).toBe(400);
  expect((await f.call({ key, body: { unexpected: true } })).status).toBe(400);
  expect((await f.call({ key: "wrong-key" })).status).toBe(400);
  const workspace = f.plan.workspaceId;
  f.plan.workspaceId = "other-workspace";
  expect((await f.call({ key })).status).toBe(409);
  f.plan.workspaceId = workspace;
  f.apply.status = "succeeded";
  expect((await f.call({ key })).status).toBe(409);
  f.apply.status = "failed";
  f.apply.executionEvidence.outcome = "committed";
  expect((await f.call({ key })).status).toBe(409);
  f.apply.executionEvidence.outcome = "provider_failed_state_persisted";
  f.apply.executionEvidence.receipt.operationId = "other_apply";
  expect((await f.call({ key })).status).toBe(409);
  f.apply.executionEvidence.receipt.operationId = applyId;
  f.state.createdByRunId = "state_recovery_run";
  expect((await f.call({ key })).status).toBe(409);
  f.state.createdByRunId = applyId;
  f.plan.sourceSnapshotId = "other_snapshot";
  expect((await f.call({ key })).status).toBe(409);
  f.plan.sourceSnapshotId = "snap_fixture";
  const capsule = (await f.db.getCapsule(capsuleId))!;
  await f.db.putCapsule({ ...capsule, currentStateGeneration: 2 });
  expect((await f.call({ key })).status).toBe(409);
  await f.db.putCapsule(capsule);
  const now = Date.now();
  f.accounts.saveAccount({ subject: "other_user", createdAt: now, updatedAt: now });
  f.accounts.saveAccountSession({ sessionId: "other-session", subject: "other_user",
    createdAt: now, expiresAt: now + 600_000 });
  expect((await f.call({ key, token: "other-session" })).status).toBe(403);
  f.accounts.deleteAccountSession("session-review-A");
  expect((await f.call({ key })).status).toBe(401);
  expect(f.starts).toBe(0);
});

test("current-state recovery rechecks the price, session, ownership and state after quoting", async () => {
  const f = await setup();
  const key = `install-retry:${applyId}`;
  const quote = await f.call({ key });
  expect(quote.status).toBe(200);
  const approval = (await quote.json()).executionReview.reviewId;
  const confirm = { key, approval, review: false };
  const before = f.selection.price;
  f.selection.price = "prep_" + "c".repeat(64);
  expect((await f.call(confirm)).status).toBe(409);
  f.selection.price = before;
  expect((await f.call({ ...confirm, key: "install-retry:different" })).status).toBe(409);
  expect((await f.call({ ...confirm, token: "session-review-B" })).status).toBe(409);
  const capsule = (await f.db.getCapsule(capsuleId))!;
  await f.db.putCapsule({ ...capsule, currentStateVersionId: "sv_later", currentStateGeneration: 2 });
  expect((await f.call(confirm)).status).toBe(409);
  await f.db.putCapsule(capsule);
  const capture = f.operations.workspaces.captureManagementAuthority.bind(f.operations.workspaces);
  f.operations.workspaces.captureManagementAuthority = async (ws) => {
    const current = await capture(ws);
    return { ...current, managementEpoch: current.managementEpoch + 1 };
  };
  expect((await f.call(confirm)).status).toBe(409);
  expect(f.starts).toBe(0);
  expect(f.approvals).toHaveLength(0);
});

test("current-state quote reads a keyed Plan without resuming its queued work", async () => {
  const f = await setup();
  const key = `install-retry:${applyId}`;
  const id = await keyedAppPlanRunId({ actor: owner, workspaceId: f.state.workspaceId,
    capsuleId, idempotencyKey: key, action: "rollback", stateVersionId: stateId,
    requireCurrentState: true });
  const originalGet = f.operations.getPlanRun;
  f.operations.getPlanRun = async (requested) => requested === id ? { planRun: {
    id, workspaceId: f.state.workspaceId, capsuleId, createdBy: owner,
    ownershipEpoch: 0, appManagementEpoch: 0, operation: "update",
    origin: { kind: "rollback", stateVersionId: stateId },
    baseStateGeneration: 1, capsuleCurrentStateVersionId: stateId,
    runnerProfileId: profile, status: "queued",
  } as never } : originalGet(requested);
  let resumes = 0;
  f.operations.resumeKeyedAppPlan = async () => {
    resumes++;
    throw new Error("quote must not resume work");
  };
  const result = await f.call({ key });
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ existingPlanRunId: id });
  expect(resumes).toBe(0);
  expect(f.starts).toBe(0);
});

test("free current-state quote needs no execution offer or paid price", async () => {
  const f = await setup();
  const originalList = f.operations.listRunnerProfiles.bind(f.operations);
  f.operations.listRunnerProfiles = async (...args) => ({
    ...(await originalList(...args)), operatorRunnerProfileIds: [],
  });
  f.operations.defaultInstallComputeProvider = () => undefined;
  f.operations.customerRunnerApprovalRequired = () => false;
  f.operations.readOperatorInstallExecutionReview = async () => {
    throw new Error("free quote must not read paid price");
  };
  const result = await f.call({ key: `install-retry:${applyId}` });
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect(await result.json()).toEqual({ executionReview: null });
  expect(f.starts).toBe(0);
});

test("a cancelled current-state Plan permits one newly reviewed successor without changing legacy replay", async () => {
  const f = await setup();
  const chain = await retryChain(f);
  const firstKey = `install-retry:${applyId}`;
  const oldQuote = await f.call({ key: firstKey });
  const oldApproval = (await oldQuote.json()).executionReview.reviewId;
  const first = await chain.save(firstKey, "cancelled");
  expect(await (await f.call({ key: firstKey })).json()).toEqual({ existingPlanRunId: first.id });
  const nextKey = `${firstKey}:after:${first.id}`;
  const quote = await f.call({ key: nextKey });
  expect(quote.status).toBe(200);
  expect(quote.headers.get("cache-control")).toContain("no-store");
  const approval = (await quote.json()).executionReview.reviewId;
  expect(approval).not.toBe(oldApproval);
  expect(f.starts).toBe(0);
  expect((await f.call({ key: nextKey, review: false, approval: oldApproval })).status).toBe(409);
  expect(f.starts).toBe(0);
  const confirmed = await f.call({ key: nextKey, review: false, approval });
  expect(confirmed.status).toBe(409); // fixture stops at the Plan entry
  expect(f.starts).toBe(1);
  expect(f.approvals[0]).toMatchObject({ reviewId: approval, actor: owner,
    action: "rollback", operation: "update" });
  const next = await chain.save(nextKey, "waiting_approval");
  expect(await (await f.call({ key: nextKey })).json()).toEqual({ existingPlanRunId: next.id });
  const replay = await f.call({ key: nextKey, review: false, approval });
  expect(replay.status).toBe(201);
  expect((await replay.json()).run.id).toBe(next.id);
  expect(f.starts).toBe(1);
});

test("a definitively runner-rejected rollback Plan follows cancelled predecessors with a fresh review", async () => {
  const f = await setup();
  const chain = await retryChain(f);
  const base = `install-retry:${applyId}`;
  const originalApproval = (await (await f.call({ key: base })).json()).executionReview.reviewId;
  const first = await chain.save(base, "cancelled");
  const secondKey = `${base}:after:${first.id}`;
  const second = await chain.save(secondKey, "cancelled");
  const failedKey = `${base}:after:${second.id}`;
  const failed = await chain.save(failedKey, "running");
  chain.rejectByRunner(failed.row);
  const successorKey = `${base}:after:${failed.id}`;
  expect((await f.call({ key: failedKey })).status).toBe(200);
  expect(await (await f.call({ key: failedKey })).json()).toEqual({ existingPlanRunId: failed.id });
  const quote = await f.call({ key: successorKey });
  expect(quote.status).toBe(200);
  const approval = (await quote.json()).executionReview.reviewId;
  expect(approval).not.toBe(originalApproval);
  const old = await f.call({ key: secondKey });
  expect(await old.json()).toEqual({ existingPlanRunId: second.id });
  expect(f.starts).toBe(0);
  const submitted = await f.call({ key: successorKey, review: false, approval });
  expect(submitted.status).toBe(409); // fixture stops at new Plan entry
  expect(f.starts).toBe(1);
  expect(f.approvals[0]).toMatchObject({ reviewId: approval, action: "rollback", actor: owner });
  const successor = await chain.save(successorKey, "waiting_approval");
  expect(await (await f.call({ key: successorKey })).json()).toEqual({ existingPlanRunId: successor.id });
});

test("a read-only retry quote overlaps bounded Plan ancestry reads with the current price review", async () => {
  const f = await setup();
  const chain = await retryChain(f);
  const base = `install-retry:${applyId}`;
  const first = await chain.save(base, "cancelled");
  const second = await chain.save(`${base}:after:${first.id}`, "cancelled");
  const third = await chain.save(`${base}:after:${second.id}`, "cancelled");
  const old = new Set([first.id, second.id, third.id]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let allReadsStarted!: () => void;
  const readsStarted = new Promise<void>((resolve) => { allReadsStarted = resolve; });
  let priceStarted!: () => void;
  const priceReadStarted = new Promise<void>((resolve) => { priceStarted = resolve; });
  const seen = new Set<string>();
  const originalGet = f.operations.getPlanRun.bind(f.operations);
  f.operations.getPlanRun = async (id) => {
    if (old.has(id)) {
      seen.add(id);
      if (seen.size === old.size) allReadsStarted();
      await gate;
    }
    return originalGet(id);
  };
  const originalPrice = f.operations.readOperatorInstallExecutionReview!.bind(f.operations);
  f.operations.readOperatorInstallExecutionReview = async (input) => {
    priceStarted();
    await gate;
    return originalPrice(input);
  };
  const pending = f.call({ key: `${base}:after:${third.id}` });
  const overlapped = await Promise.race([
    Promise.all([readsStarted, priceReadStarted]).then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 1_000)),
  ]);
  release();
  expect(overlapped).toBe(true);
  expect(seen.size).toBe(3);
  expect((await pending).status).toBe(200);
  expect(f.starts).toBe(0);
});

test("a forged deep retry key cannot fan out an unbounded D1 ancestry read", async () => {
  const f = await setup();
  const originalGet = f.operations.getPlanRun.bind(f.operations);
  let ancestorReads = 0;
  f.operations.getPlanRun = async (id) => {
    if (id !== planId) ancestorReads++;
    return originalGet(id);
  };
  const scope = { actor: owner, workspaceId: f.state.workspaceId, capsuleId,
    action: "rollback" as const, stateVersionId: stateId, requireCurrentState: true };
  let key = `install-retry:${applyId}`;
  let target = "";
  for (let depth = 0; depth < 20; depth++) {
    target = await keyedAppPlanRunId({ ...scope, idempotencyKey: key });
    key = `install-retry:${applyId}:after:${target}`;
  }
  expect((await f.call({ key: `install-retry:${applyId}:after:${target}` })).status).toBe(409);
  expect(ancestorReads).toBeLessThanOrEqual(5); // Four predecessors and one preview replay lookup.
  expect(f.starts).toBe(0);
});

test("only exact terminal runner rejection without an Apply can open the next review", async () => {
  const f = await setup();
  const chain = await retryChain(f);
  const base = `install-retry:${applyId}`;
  const failed = await chain.save(base, "running");
  chain.rejectByRunner(failed.row);
  const key = `${base}:after:${failed.id}`;
  const exact = { ...failed.row, diagnostics: structuredClone(failed.row.diagnostics),
    auditEvents: structuredClone(failed.row.auditEvents) };
  const reject = async (patch: Record<string, unknown>) => {
    for (const field of Object.keys(failed.row)) delete failed.row[field];
    Object.assign(failed.row, exact, patch);
    expect((await f.call({ key })).status).toBe(409);
  };
  await reject({ status: "running" });
  await reject({ status: "succeeded" });
  await reject({ status: "expired" });
  await reject({ autoApplyRequested: true });
  await reject({ pendingAutoApplyRunId: "apply_pending" });
  await reject({ appliedApplyRunId: "apply_accepted" });
  await reject({ planDigest: `sha256:${"d".repeat(64)}` });
  await reject({ planArtifact: { digest: `sha256:${"d".repeat(64)}` } });
  await reject({ diagnostics: [{ code: "runner_rejected", severity: "error", message: "different" }] });
  await reject({ diagnostics: [{ code: "runner_failed", severity: "error",
    message: "runner failure (runner_rejected)" }] });
  await reject({ auditEvents: [] });
  await reject({ auditEvents: [{ id: `${failed.id}:plan.failed:1`, type: "plan.failed", at: 1,
    data: { message: "runner failure (runner_rejected)" } }] });
  await reject({ ownershipEpoch: 99 });
  await reject({ baseStateGeneration: 2 });
  for (const field of Object.keys(failed.row)) delete failed.row[field];
  Object.assign(failed.row, exact);
  expect((await f.call({ key })).status).toBe(200);
  expect(f.starts).toBe(0);
});

test("only the cancelled tail of the same failed Apply and State may start another review", async () => {
  const f = await setup();
  const chain = await retryChain(f);
  const base = `install-retry:${applyId}`;
  const first = await chain.save(base, "waiting_approval");
  const afterFirst = `${base}:after:${first.id}`;
  expect((await f.call({ key: afterFirst })).status).toBe(409);
  expect((await f.call({ key: afterFirst, review: false })).status).toBe(409);
  first.row.status = "cancelled";
  expect((await f.call({ key: afterFirst })).status).toBe(409);
  chain.cancel(first.row);
  expect((await f.call({ key: `${base}:after:plan_${"f".repeat(64)}` })).status).toBe(409);
  expect((await f.call({ key: `${base}:after:invalid` })).status).toBe(400);
  const generic = await f.call({ key: "ordinary:after:unrelated", review: false });
  expect(generic.status).toBe(409);
  expect((await generic.json()).error.code).toBe("app_execution_review_required");
  const second = await chain.save(afterFirst, "waiting_approval");
  const afterSecond = `${base}:after:${second.id}`;
  second.row.sourceSnapshotId = "foreign-snapshot";
  expect((await f.call({ key: afterFirst })).status).toBe(409);
  second.row.sourceSnapshotId = first.row.sourceSnapshotId;
  expect(await (await f.call({ key: afterFirst })).json()).toEqual({ existingPlanRunId: second.id });
  expect((await f.call({ key: afterSecond })).status).toBe(409);
  chain.cancel(second.row);
  expect((await f.call({ key: afterSecond })).status).toBe(200);
  expect(f.starts).toBe(0);
  second.row.sourceSnapshotId = "other-snapshot";
  expect((await f.call({ key: afterSecond })).status).toBe(409);
});

test("cancelled retry keeps owner, state, price and session approval fenced", async () => {
  const f = await setup();
  const chain = await retryChain(f);
  const base = `install-retry:${applyId}`;
  const first = await chain.save(base, "cancelled");
  const key = `${base}:after:${first.id}`;
  first.row.ownershipEpoch = 1;
  expect((await f.call({ key })).status).toBe(409);
  first.row.ownershipEpoch = 0;
  const quote = await f.call({ key });
  expect(quote.status).toBe(200);
  const reviewId = (await quote.json()).executionReview.reviewId;
  const before = f.selection.price;
  f.selection.price = "prep_" + "c".repeat(64);
  expect((await f.call({ key, review: false, approval: reviewId })).status).toBe(409);
  f.selection.price = before;
  expect((await f.call({ key, review: false, approval: reviewId,
    token: "session-review-B" })).status).toBe(409);
  const capsule = (await f.db.getCapsule(capsuleId))!;
  await f.db.putCapsule({ ...capsule, currentStateGeneration: 2,
    currentStateVersionId: "state_new" });
  expect((await f.call({ key, review: false, approval: reviewId })).status).toBe(409);
  expect(f.starts).toBe(0);
});
