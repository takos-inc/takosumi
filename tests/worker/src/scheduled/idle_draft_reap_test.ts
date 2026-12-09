import { expect, test } from "bun:test";
import type { ApplyRun, PlanRun } from "@takosumi/internal/deploy-control-api";
import type { Capsule } from "takosumi-contract/capsules";
import { InMemoryOpenTofuControlStore } from "../../../../core/domains/deploy-control/store.ts";
import {
  createCloudflareD1OpenTofuControlStore,
  ensureD1OpenTofuLedgerSchema,
} from "../../../../core/adapters/storage/control-d1/store.ts";
import { CapsulesService } from "../../../../core/domains/capsules/mod.ts";
import {
  IDLE_DRAFT_REAP_AGE_MS,
  IDLE_DRAFT_REAP_REASON,
  reapIdleDraftCapsules,
} from "../../../../worker/src/scheduled/idle_draft_reap.ts";
import { SqliteFakeD1 } from "../../../helpers/deploy-control/sqlite_fake_d1.ts";

function draftCapsule(
  id: string,
  overrides: Partial<Capsule> = {},
): Capsule {
  return {
    id,
    workspaceId: "ws_reap",
    projectId: "proj_reap",
    installConfigId: "ic_reap",
    name: id,
    slug: id,
    environment: "production",
    status: "pending",
    currentStateGeneration: 0,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

test("reapIdleDraftCapsules abandons only untouched unapplied drafts older than 24h across InMemory and D1", async () => {
  const nowMs = Date.parse("2026-12-09T12:00:00.000Z");
  const oldIso = new Date(nowMs - IDLE_DRAFT_REAP_AGE_MS - 60_000).toISOString();
  const freshIso = new Date(nowMs - 60 * 60 * 1000).toISOString();

  const db = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(db);
  const d1Store = createCloudflareD1OpenTofuControlStore(db);
  const memStore = new InMemoryOpenTofuControlStore();

  for (const [label, store] of [
    ["memory", memStore],
    ["d1", d1Store],
  ] as const) {
    await store.putWorkspace({
      id: "ws_reap",
      handle: "reap-ws",
      displayName: "Reap WS",
      type: "personal",
      ownerUserId: "tsub_reap",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    await store.putProject({
      id: "proj_reap",
      workspaceId: "ws_reap",
      name: "P",
      slug: "p",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });

    // 1. Old untouched draft (only a plan run -> MUST be reaped)
    await store.putCapsule(draftCapsule("cap_old_untouched", { updatedAt: oldIso }));
    await store.putPlanRun({
      id: "plan_only_1",
      workspaceId: "ws_reap",
      capsuleId: "cap_old_untouched",
      operation: "create",
      status: "failed",
      source: { kind: "git", url: "https://github.com/a/b.git", ref: "main" },
      sourceDigest: "sha256:" + "1".repeat(64),
      variablesDigest: "sha256:" + "2".repeat(64),
      runnerProfileId: "default",
      requiredProviders: [],
      baseStateGeneration: 0,
      policy: { status: "passed", checkedAt: 1000, reasons: [] },
      policyDecisionDigest: "sha256:" + "3".repeat(64),
      auditEvents: [],
      createdAt: 1000,
      updatedAt: 1000,
    } as unknown as PlanRun);

    // 2. Fresh untouched draft (< 24h old -> MUST NOT be reaped)
    await store.putCapsule(draftCapsule("cap_fresh_draft", { updatedAt: freshIso }));

    // 3. Old draft with a failed ApplyRun -> MUST NEVER be reaped!
    await store.putCapsule(draftCapsule("cap_apply_failed", { updatedAt: oldIso }));
    await store.putApplyRun({
      id: "apply_failed_1",
      workspaceId: "ws_reap",
      capsuleId: "cap_apply_failed",
      planRunId: "plan_af_1",
      operation: "create",
      status: "failed",
      expected: {
        planDigest: "sha256:" + "4".repeat(64),
        baseStateGeneration: 0,
      },
      auditEvents: [],
      createdAt: 1000,
      updatedAt: 1000,
    } as unknown as ApplyRun);

    // 4. Old active applied capsule -> MUST NOT be reaped!
    await store.putCapsule(
      draftCapsule("cap_applied_active", {
        status: "active",
        currentStateVersionId: "sv_1",
        currentStateGeneration: 1,
        updatedAt: oldIso,
      }),
    );

    const activities: Array<{ action: string; targetId: string; metadata?: Record<string, unknown> }> = [];
    const capsulesService = new CapsulesService({
      store,
      now: () => new Date(nowMs),
      activity: {
        record: async (event) => {
          activities.push({
            action: event.action,
            targetId: event.targetId,
            metadata: event.metadata as Record<string, unknown> | undefined,
          });
        },
      },
    });

    const result = await reapIdleDraftCapsules(
      {
        listIdleDraftCapsulesForReap: (cutoffIso, limit) =>
          store.listIdleDraftCapsulesForReap(cutoffIso, limit),
        abandonUnappliedCapsule: (capsuleId, reason) =>
          capsulesService.abandonUnappliedCapsule(capsuleId, reason),
      },
      { now: () => nowMs, limit: 10 },
    );

    expect(result, label).toEqual({ scanned: 1, abandoned: 1, skipped: 0 });
    expect((await store.getCapsule("cap_old_untouched"))?.status, label).toBe(
      "destroyed",
    );
    expect((await store.getCapsule("cap_fresh_draft"))?.status, label).toBe(
      "pending",
    );
    expect((await store.getCapsule("cap_apply_failed"))?.status, label).toBe(
      "pending",
    );
    expect((await store.getCapsule("cap_applied_active"))?.status, label).toBe(
      "active",
    );
    expect(activities, label).toContainEqual(
      expect.objectContaining({
        action: "capsule.abandoned",
        targetId: "cap_old_untouched",
        metadata: expect.objectContaining({ reason: IDLE_DRAFT_REAP_REASON }),
      }),
    );
  }
});
