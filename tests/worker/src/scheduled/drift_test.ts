/**
 * Per-app scheduled sweep unit tests (Core Specification §28
 * `scheduled/drift.ts`; §19 drift_check; TASK-0118 stage 9.1). The sweep takes
 * a narrow operations stub, so these assert that each live app is handled on
 * its own (stale auto-plan, drift check), that nothing groups apps by
 * Workspace, that one failing app never aborts the page, and that the page is
 * only reserved while a step is enabled.
 *
 * The flag parsers (TAKOSUMI_AUTO_PLAN_STALE_CAPSULES /
 * TAKOSUMI_DRIFT_CHECK_ENABLED) are covered in the platform worker test.
 */

import { expect, test } from "bun:test";
import type { Run } from "takosumi-contract/runs";
import {
  CAPSULE_SWEEP_PAGE_LIMIT,
  type CapsuleSweepCapsule,
  type CapsuleSweepOperations,
  type CapsuleSweepRun,
  DRIFT_CHECK_MAX_FAILURE_BACKOFF_MS,
  DRIFT_CHECK_MIN_COOLDOWN_MS,
  DRIFT_CHECK_SYSTEM_ACTOR,
  STALE_AUTO_PLAN_SYSTEM_ACTOR,
  driftCheckCooldownMs,
  sweepCapsules,
} from "../../../../worker/src/scheduled/drift.ts";

interface Recorded {
  readonly listCalls: number[];
  readonly planRunReads: {
    capsuleId: string;
    workspaceId: string;
    types: readonly string[];
    limit: number;
  }[];
  readonly plans: {
    capsuleId: string;
    actor: string;
    actorOwnershipEpoch?: number;
    origin: unknown;
  }[];
  readonly driftChecks: { capsuleId: string; actor: string; actorOwnershipEpoch?: number }[];
  readonly activity: string[];
}

type Owner = { ownerAccountId: string; ownershipEpoch: number; managementState: string };

function makeOps(input: {
  readonly capsules: readonly CapsuleSweepCapsule[];
  readonly owners?: Readonly<Record<string, Owner>>;
  readonly runs?: Readonly<Record<string, readonly Pick<Run, "type" | "status">[]>>;
  readonly failOn?: ReadonlySet<string>;
}): { ops: CapsuleSweepOperations; recorded: Recorded } {
  const recorded: Recorded = {
    listCalls: [],
    planRunReads: [],
    plans: [],
    driftChecks: [],
    activity: [],
  };
  const ops: CapsuleSweepOperations = {
    listCapsulesForScheduledSweep: (limit) => {
      recorded.listCalls.push(limit);
      return Promise.resolve(input.capsules.slice(0, limit));
    },
    getOwnership: (capsuleId) => Promise.resolve(input.owners?.[capsuleId]),
    listCapsuleRuns: (capsule, { types, limit }) => {
      recorded.planRunReads.push({
        capsuleId: capsule.id,
        workspaceId: capsule.workspaceId,
        types,
        limit,
      });
      return Promise.resolve(
        (input.runs?.[capsule.id] ?? []).filter((run) =>
          (types as readonly string[]).includes(run.type)
        ),
      );
    },
    createCapsulePlan: (capsuleId, options) => {
      if (input.failOn?.has(capsuleId)) return Promise.reject(new Error("plan failed"));
      recorded.plans.push({
        capsuleId,
        actor: options.actor,
        ...(options.actorOwnershipEpoch !== undefined
          ? { actorOwnershipEpoch: options.actorOwnershipEpoch }
          : {}),
        origin: options.origin,
      });
      return Promise.resolve({});
    },
    createCapsuleDriftCheck: (capsuleId, options) => {
      if (input.failOn?.has(capsuleId)) return Promise.reject(new Error("drift failed"));
      recorded.driftChecks.push({
        capsuleId,
        actor: options.actor,
        ...(options.actorOwnershipEpoch !== undefined
          ? { actorOwnershipEpoch: options.actorOwnershipEpoch }
          : {}),
      });
      return Promise.resolve({});
    },
    recordStaleAutoPlan: (capsule) => {
      recorded.activity.push(capsule.id);
      return Promise.resolve();
    },
  };
  return { ops, recorded };
}

const both = { autoPlanStale: true, driftCheck: true } as const;

test("each app is handled on its own, never grouped by Workspace", async () => {
  const { ops, recorded } = makeOps({
    capsules: [
      { id: "cap_stale_a", workspaceId: "ws_a", status: "stale" },
      { id: "cap_active_a", workspaceId: "ws_a", status: "active" },
      { id: "cap_stale_b", workspaceId: "ws_b", status: "stale" },
      { id: "cap_active_c", workspaceId: "ws_c", status: "active" },
    ],
    owners: {
      cap_stale_a: { ownerAccountId: "acct_a", ownershipEpoch: 3, managementState: "active" },
      cap_active_a: { ownerAccountId: "acct_a", ownershipEpoch: 1, managementState: "active" },
      cap_stale_b: { ownerAccountId: "acct_b", ownershipEpoch: 0, managementState: "active" },
    },
  });
  const result = await sweepCapsules(ops, both);
  expect(recorded.listCalls).toEqual([CAPSULE_SWEEP_PAGE_LIMIT]);
  // The owner actor carries the ownership epoch it was read at, so a transfer
  // before creation is refused instead of recording the previous owner.
  expect(recorded.plans).toEqual([
    { capsuleId: "cap_stale_a", actor: "acct_a", actorOwnershipEpoch: 3, origin: { kind: "update" } },
    { capsuleId: "cap_stale_b", actor: "acct_b", actorOwnershipEpoch: 0, origin: { kind: "update" } },
  ]);
  // A legacy app without an owner row keeps a system actor (no epoch).
  expect(recorded.driftChecks).toEqual([
    { capsuleId: "cap_active_a", actor: "acct_a", actorOwnershipEpoch: 1 },
    { capsuleId: "cap_active_c", actor: DRIFT_CHECK_SYSTEM_ACTOR },
  ]);
  // Open Runs are read per app (with that app's own Workspace column only):
  // plans for a stale app, drift checks for an active one.
  expect(recorded.planRunReads.map(({ capsuleId, workspaceId, types }) => [capsuleId, workspaceId, types]))
    .toEqual([
      ["cap_stale_a", "ws_a", ["plan"]],
      ["cap_active_a", "ws_a", ["drift_check"]],
      ["cap_stale_b", "ws_b", ["plan"]],
      ["cap_active_c", "ws_c", ["drift_check"]],
    ]);
  expect(recorded.activity).toEqual(["cap_stale_a", "cap_stale_b"]);
  expect(result).toEqual({ scanned: 4, plansCreated: 2, driftChecksCreated: 2 });
});

test("a stale app with an open update plan gets no second plan", async () => {
  const { ops, recorded } = makeOps({
    capsules: [
      { id: "cap_queued", workspaceId: "ws_a", status: "stale" },
      { id: "cap_waiting", workspaceId: "ws_a", status: "stale" },
      { id: "cap_running", workspaceId: "ws_a", status: "stale" },
      { id: "cap_done", workspaceId: "ws_a", status: "stale" },
    ],
    runs: {
      cap_queued: [{ type: "plan", status: "queued" }],
      cap_waiting: [{ type: "plan", status: "waiting_approval" }],
      cap_running: [{ type: "plan", status: "running" }],
      // Finished plans and other Run types do not block a new plan.
      cap_done: [
        { type: "plan", status: "succeeded" },
        { type: "plan", status: "failed" },
        { type: "drift_check", status: "queued" },
      ],
    },
  });
  const result = await sweepCapsules(ops, { autoPlanStale: true, driftCheck: false });
  expect(recorded.plans).toEqual([
    { capsuleId: "cap_done", actor: STALE_AUTO_PLAN_SYSTEM_ACTOR, origin: { kind: "update" } },
  ]);
  expect(result).toEqual({ scanned: 4, plansCreated: 1, driftChecksCreated: 0 });
});

test("an active app with a queued or running drift check gets no second one", async () => {
  const { ops, recorded } = makeOps({
    capsules: [
      { id: "cap_queued", workspaceId: "ws_a", status: "active" },
      { id: "cap_running", workspaceId: "ws_a", status: "active" },
      { id: "cap_done", workspaceId: "ws_a", status: "active" },
    ],
    runs: {
      cap_queued: [{ type: "drift_check", status: "queued" }],
      cap_running: [{ type: "drift_check", status: "running" }],
      // Finished drift checks and other Run types do not block a new check.
      cap_done: [
        { type: "drift_check", status: "succeeded" },
        { type: "drift_check", status: "failed" },
        { type: "plan", status: "queued" },
      ],
    },
  });
  const result = await sweepCapsules(ops, { autoPlanStale: false, driftCheck: true });
  expect(recorded.driftChecks).toEqual([
    { capsuleId: "cap_done", actor: DRIFT_CHECK_SYSTEM_ACTOR },
  ]);
  expect(result).toEqual({ scanned: 3, plansCreated: 0, driftChecksCreated: 1 });
});

test("an app whose management is not active takes no system work", async () => {
  const { ops, recorded } = makeOps({
    capsules: [
      { id: "cap_stale", workspaceId: "ws_a", status: "stale" },
      { id: "cap_active", workspaceId: "ws_a", status: "active" },
    ],
    owners: {
      cap_stale: { ownerAccountId: "acct_a", ownershipEpoch: 1, managementState: "transferring" },
      cap_active: { ownerAccountId: "acct_a", ownershipEpoch: 1, managementState: "draining" },
    },
  });
  const result = await sweepCapsules(ops, both);
  expect(recorded.plans).toEqual([]);
  expect(recorded.driftChecks).toEqual([]);
  expect(recorded.planRunReads).toEqual([]);
  expect(result).toEqual({ scanned: 2, plansCreated: 0, driftChecksCreated: 0 });
});

test("each flag gates only its own step", async () => {
  const capsules = [
    { id: "cap_stale", workspaceId: "ws_a", status: "stale" },
    { id: "cap_active", workspaceId: "ws_a", status: "active" },
  ] as const;
  const driftOnly = makeOps({ capsules });
  await sweepCapsules(driftOnly.ops, { autoPlanStale: false, driftCheck: true });
  expect(driftOnly.recorded.plans).toEqual([]);
  // Drift checks only active apps: a stale app has a newer Source to plan.
  expect(driftOnly.recorded.driftChecks.map((call) => call.capsuleId)).toEqual(["cap_active"]);

  const planOnly = makeOps({ capsules });
  await sweepCapsules(planOnly.ops, { autoPlanStale: true, driftCheck: false });
  expect(planOnly.recorded.plans.map((call) => call.capsuleId)).toEqual(["cap_stale"]);
  expect(planOnly.recorded.driftChecks).toEqual([]);
});

test("one failing app does not abort the rest of the page", async () => {
  const { ops, recorded } = makeOps({
    capsules: [
      { id: "cap_bad_plan", workspaceId: "ws_a", status: "stale" },
      { id: "cap_bad_drift", workspaceId: "ws_a", status: "active" },
      { id: "cap_good_plan", workspaceId: "ws_a", status: "stale" },
      { id: "cap_good_drift", workspaceId: "ws_a", status: "active" },
    ],
    failOn: new Set(["cap_bad_plan", "cap_bad_drift"]),
  });
  const result = await sweepCapsules(ops, both);
  expect(recorded.plans.map((call) => call.capsuleId)).toEqual(["cap_good_plan"]);
  expect(recorded.driftChecks.map((call) => call.capsuleId)).toEqual(["cap_good_drift"]);
  expect(result).toEqual({ scanned: 4, plansCreated: 1, driftChecksCreated: 1 });
});

test("a failing Activity write still counts the created plan", async () => {
  const { ops, recorded } = makeOps({
    capsules: [{ id: "cap_stale", workspaceId: "ws_a", status: "stale" }],
  });
  const result = await sweepCapsules(
    { ...ops, recordStaleAutoPlan: () => Promise.reject(new Error("activity down")) },
    { autoPlanStale: true, driftCheck: false },
  );
  expect(recorded.plans.map((call) => call.capsuleId)).toEqual(["cap_stale"]);
  expect(result.plansCreated).toBe(1);
});

test("with both flags off or a non-positive limit no page is reserved", async () => {
  const off = makeOps({ capsules: [{ id: "cap_a", workspaceId: "ws_a", status: "active" }] });
  expect(await sweepCapsules(off.ops, { autoPlanStale: false, driftCheck: false }))
    .toEqual({ scanned: 0, plansCreated: 0, driftChecksCreated: 0 });
  expect(off.recorded.listCalls).toEqual([]);
  for (const limit of [0, -1, Number.NaN]) {
    const empty = makeOps({ capsules: [{ id: "cap_a", workspaceId: "ws_a", status: "active" }] });
    expect(await sweepCapsules(empty.ops, { ...both, limit }))
      .toEqual({ scanned: 0, plansCreated: 0, driftChecksCreated: 0 });
    expect(empty.recorded.listCalls).toEqual([]);
  }
});

test("the given page limit is pushed down to the reservation", async () => {
  const { ops, recorded } = makeOps({
    capsules: [
      { id: "cap_a", workspaceId: "ws_a", status: "active" },
      { id: "cap_b", workspaceId: "ws_b", status: "active" },
      { id: "cap_c", workspaceId: "ws_c", status: "active" },
    ],
  });
  const result = await sweepCapsules(ops, { ...both, limit: 2 });
  expect(recorded.listCalls).toEqual([2]);
  expect(result).toEqual({ scanned: 2, plansCreated: 0, driftChecksCreated: 2 });
});

test("stale_auto_plan deduplicates by (sourceSnapshotId, installConfigId, baseStateGeneration)", async () => {
  const capsules: CapsuleSweepCapsule[] = [
    {
      id: "cap_already_failed",
      workspaceId: "ws_a",
      status: "stale",
      installConfigId: "ic_1",
      currentStateGeneration: 3,
      latestSourceSnapshotId: "snap_v2",
    },
    {
      id: "cap_already_succeeded",
      workspaceId: "ws_a",
      status: "stale",
      installConfigId: "ic_1",
      currentStateGeneration: 3,
      latestSourceSnapshotId: "snap_v2",
    },
    {
      id: "cap_new_snapshot",
      workspaceId: "ws_a",
      status: "stale",
      installConfigId: "ic_1",
      currentStateGeneration: 3,
      latestSourceSnapshotId: "snap_v3",
    },
    {
      id: "cap_new_generation",
      workspaceId: "ws_a",
      status: "stale",
      installConfigId: "ic_1",
      currentStateGeneration: 4,
      latestSourceSnapshotId: "snap_v2",
    },
  ];
  const runs: Record<string, readonly CapsuleSweepRun[]> = {
    cap_already_failed: [
      {
        type: "plan",
        status: "failed",
        sourceSnapshotId: "snap_v2",
        installConfigId: "ic_1",
        baseStateGeneration: 3,
      },
    ],
    cap_already_succeeded: [
      {
        type: "plan",
        status: "succeeded",
        sourceSnapshotId: "snap_v2",
        installConfigId: "ic_1",
        baseStateGeneration: 3,
      },
    ],
    cap_new_snapshot: [
      {
        type: "plan",
        status: "failed",
        sourceSnapshotId: "snap_v2",
        installConfigId: "ic_1",
        baseStateGeneration: 3,
      },
    ],
    cap_new_generation: [
      {
        type: "plan",
        status: "failed",
        sourceSnapshotId: "snap_v2",
        installConfigId: "ic_1",
        baseStateGeneration: 3,
      },
    ],
  };
  const { ops, recorded } = makeOps({ capsules, runs });
  const result = await sweepCapsules(ops, {
    autoPlanStale: true,
    driftCheck: false,
  });
  expect(recorded.plans.map((p) => p.capsuleId)).toEqual([
    "cap_new_snapshot",
    "cap_new_generation",
  ]);
  expect(result).toEqual({ scanned: 4, plansCreated: 2, driftChecksCreated: 0 });
});

test("drift_check enforces 6h + deterministic 0-20% hash jitter cooldown and exponential failure backoff capped at 7d", async () => {
  const nowMs = Date.parse("2026-12-09T12:00:00.000Z");
  const cooldownNormal = driftCheckCooldownMs("cap_cool_ok", 0);
  expect(cooldownNormal).toBeGreaterThanOrEqual(DRIFT_CHECK_MIN_COOLDOWN_MS);
  expect(cooldownNormal).toBeLessThanOrEqual(
    Math.round(DRIFT_CHECK_MIN_COOLDOWN_MS * 1.2),
  );
  // Deterministic across calls for the same capsuleId.
  expect(driftCheckCooldownMs("cap_cool_ok", 0)).toBe(cooldownNormal);
  // Exponential failure backoff caps at 7d.
  expect(driftCheckCooldownMs("cap_cool_ok", 10)).toBe(
    DRIFT_CHECK_MAX_FAILURE_BACKOFF_MS,
  );
  expect(driftCheckCooldownMs("cap_cool_fail", 2)).toBeGreaterThanOrEqual(
    12 * 60 * 60 * 1000,
  );

  const runs: Record<string, readonly CapsuleSweepRun[]> = {
    cap_recent_ok: [
      {
        type: "drift_check",
        status: "succeeded",
        finishedAt: new Date(nowMs - 2 * 60 * 60 * 1000).toISOString(),
      },
    ],
    cap_due_ok: [
      {
        type: "drift_check",
        status: "succeeded",
        finishedAt: new Date(nowMs - 8 * 60 * 60 * 1000).toISOString(),
      },
    ],
    cap_failing_backed_off: [
      {
        type: "drift_check",
        status: "failed",
        finishedAt: new Date(nowMs - 10 * 60 * 60 * 1000).toISOString(),
      },
      {
        type: "drift_check",
        status: "failed",
        finishedAt: new Date(nowMs - 20 * 60 * 60 * 1000).toISOString(),
      },
    ],
  };
  const { ops, recorded } = makeOps({
    capsules: [
      { id: "cap_recent_ok", workspaceId: "ws_a", status: "active" },
      { id: "cap_due_ok", workspaceId: "ws_a", status: "active" },
      { id: "cap_failing_backed_off", workspaceId: "ws_a", status: "active" },
    ],
    runs,
  });
  const result = await sweepCapsules(ops, {
    autoPlanStale: false,
    driftCheck: true,
    now: () => nowMs,
  });
  expect(recorded.driftChecks.map((d) => d.capsuleId)).toEqual(["cap_due_ok"]);
  expect(result).toEqual({ scanned: 3, plansCreated: 0, driftChecksCreated: 1 });
});

test("sweep circuit breaker short-circuits remaining tick after 3 consecutive infra/capacity failures", async () => {
  const attempted: string[] = [];
  const ops: CapsuleSweepOperations = {
    listCapsulesForScheduledSweep: async () => [
      { id: "cap_1", workspaceId: "ws_a", status: "active" },
      { id: "cap_2", workspaceId: "ws_a", status: "active" },
      { id: "cap_3", workspaceId: "ws_a", status: "active" },
      { id: "cap_4_never_reached", workspaceId: "ws_a", status: "active" },
      { id: "cap_5_never_reached", workspaceId: "ws_a", status: "active" },
    ],
    listCapsuleRuns: async () => [],
    createCapsulePlan: async () => ({}),
    createCapsuleDriftCheck: async (capsuleId) => {
      attempted.push(capsuleId);
      throw new Error("capacity_exhausted: container pool saturated");
    },
  };
  const result = await sweepCapsules(ops, {
    autoPlanStale: false,
    driftCheck: true,
  });
  expect(attempted).toEqual(["cap_1", "cap_2", "cap_3"]);
  expect(result).toEqual({
    scanned: 5,
    plansCreated: 0,
    driftChecksCreated: 0,
    circuitBroken: true,
  });
});

test("[P1-1] stale_auto_plan retries once on first platform-fault failure, rejects legacy undefined false-matches, and excludes destroy plans in listCapsuleSweepRuns", async () => {
  // 1. Transient failure retry (1st platform-fault failure -> retry once; 2nd failure -> stop;
  //    permanent failure -> stop immediately; manual plan platform-fault -> stop;
  //    legacy run missing installConfigId or baseStateGeneration -> does NOT falsely deduplicate!).
  const capsules: CapsuleSweepCapsule[] = [
    {
      id: "cap_first_platform_fault",
      workspaceId: "ws_a",
      status: "stale",
      installConfigId: "ic_1",
      currentStateGeneration: 3,
      latestSourceSnapshotId: "snap_v2",
    },
    {
      id: "cap_second_platform_fault",
      workspaceId: "ws_a",
      status: "stale",
      installConfigId: "ic_1",
      currentStateGeneration: 3,
      latestSourceSnapshotId: "snap_v2",
    },
    {
      id: "cap_permanent_failure",
      workspaceId: "ws_a",
      status: "stale",
      installConfigId: "ic_1",
      currentStateGeneration: 3,
      latestSourceSnapshotId: "snap_v2",
    },
    {
      id: "cap_manual_plan_platform_fault",
      workspaceId: "ws_a",
      status: "stale",
      installConfigId: "ic_1",
      currentStateGeneration: 3,
      latestSourceSnapshotId: "snap_v2",
    },
    {
      id: "cap_legacy_missing_ic",
      workspaceId: "ws_a",
      status: "stale",
      installConfigId: "ic_new",
      currentStateGeneration: 3,
      latestSourceSnapshotId: "snap_v2",
    },
    {
      id: "cap_legacy_missing_gen",
      workspaceId: "ws_a",
      status: "stale",
      installConfigId: "ic_1",
      currentStateGeneration: 5,
      latestSourceSnapshotId: "snap_v2",
    },
  ];
  const runs: Record<string, readonly CapsuleSweepRun[]> = {
    cap_first_platform_fault: [
      {
        type: "plan",
        status: "failed",
        sourceSnapshotId: "snap_v2",
        installConfigId: "ic_1",
        baseStateGeneration: 3,
        errorCode: "container_unavailable",
        staleAutoPlan: true,
      },
    ],
    cap_second_platform_fault: [
      {
        type: "plan",
        status: "failed",
        sourceSnapshotId: "snap_v2",
        installConfigId: "ic_1",
        baseStateGeneration: 3,
        errorCode: "container_unavailable",
        staleAutoPlan: true,
      },
      {
        type: "plan",
        status: "failed",
        sourceSnapshotId: "snap_v2",
        installConfigId: "ic_1",
        baseStateGeneration: 3,
        errorCode: "container_unavailable",
        staleAutoPlan: true,
      },
    ],
    cap_permanent_failure: [
      {
        type: "plan",
        status: "failed",
        sourceSnapshotId: "snap_v2",
        installConfigId: "ic_1",
        baseStateGeneration: 3,
        errorCode: "opentofu_plan_failed",
        staleAutoPlan: true,
      },
    ],
    cap_manual_plan_platform_fault: [
      {
        type: "plan",
        status: "failed",
        sourceSnapshotId: "snap_v2",
        installConfigId: "ic_1",
        baseStateGeneration: 3,
        errorCode: "container_unavailable",
        staleAutoPlan: false,
      },
    ],
    cap_legacy_missing_ic: [
      {
        type: "plan",
        status: "failed",
        sourceSnapshotId: "snap_v2",
        baseStateGeneration: 3,
      },
    ],
    cap_legacy_missing_gen: [
      {
        type: "plan",
        status: "failed",
        sourceSnapshotId: "snap_v2",
        installConfigId: "ic_1",
      },
    ],
  };
  const { ops, recorded } = makeOps({ capsules, runs });
  const result = await sweepCapsules(ops, {
    autoPlanStale: true,
    driftCheck: false,
  });
  expect(recorded.plans.map((p) => p.capsuleId)).toEqual([
    "cap_first_platform_fault",
    "cap_legacy_missing_ic",
    "cap_legacy_missing_gen",
  ]);
  expect(result).toEqual({ scanned: 6, plansCreated: 3, driftChecksCreated: 0 });

  // 2. Controller `listCapsuleSweepRuns` excludes destroy plans so they never
  //    leak as `type: "plan"` and suppress a stale auto-plan!
  const { OpenTofuController } = await import(
    "../../../../core/domains/deploy-control/mod.ts"
  );
  const { InMemoryOpenTofuControlStore } = await import(
    "../../../../core/domains/deploy-control/store.ts"
  );
  const store = new InMemoryOpenTofuControlStore();
  await store.putPlanRun({
    id: "plan_destroy_1",
    workspaceId: "ws_a",
    createdBy: "usr_a",
    capsuleId: "cap_destroy_leak",
    operation: "destroy",
    status: "waiting_approval",
    source: { kind: "git", url: "https://github.com/a/b.git", ref: "main" },
    sourceDigest: "sha256:" + "1".repeat(64),
    variablesDigest: "sha256:" + "2".repeat(64),
    runnerProfileId: "default",
    requiredProviders: [],
    sourceSnapshotId: "snap_v2",
    baseStateGeneration: 3,
    policy: { status: "passed", checkedAt: 1000, reasons: [] },
    policyDecisionDigest: "sha256:" + "3".repeat(64),
    auditEvents: [
      {
        id: "ev_1",
        at: 1000,
        type: "plan.requested",
        data: { installConfigId: "ic_1" },
      },
    ],
    createdAt: 1000,
    updatedAt: 1000,
  } as never);
  await store.putPlanRun({
    id: "plan_update_1",
    workspaceId: "ws_a",
    createdBy: "usr_a",
    capsuleId: "cap_destroy_leak",
    operation: "update",
    status: "failed",
    diagnostics: [
      {
        severity: "error",
        code: "container_unavailable",
        message: "cold start failed",
      },
    ],
    source: { kind: "git", url: "https://github.com/a/b.git", ref: "main" },
    sourceDigest: "sha256:" + "1".repeat(64),
    variablesDigest: "sha256:" + "2".repeat(64),
    runnerProfileId: "default",
    requiredProviders: [],
    sourceSnapshotId: "snap_v2",
    baseStateGeneration: 3,
    policy: { status: "passed", checkedAt: 2000, reasons: [] },
    policyDecisionDigest: "sha256:" + "3".repeat(64),
    auditEvents: [
      {
        id: "ev_2",
        at: 2000,
        type: "plan.requested",
        data: { installConfigId: "ic_1", staleAutoPlan: true },
      },
    ],
    createdAt: 2000,
    updatedAt: 2000,
  } as never);
  const controller = new OpenTofuController({ store });
  const projected = await controller.listCapsuleSweepRuns("cap_destroy_leak", {
    workspaceId: "ws_a",
    types: ["plan"],
    limit: 20,
  });
  expect(projected.map((r) => r.id)).toEqual(["plan_update_1"]);
  expect(projected[0]).toMatchObject({
    type: "plan",
    status: "failed",
    sourceSnapshotId: "snap_v2",
    installConfigId: "ic_1",
    baseStateGeneration: 3,
    errorCode: "container_unavailable",
    staleAutoPlan: true,
  });
});
