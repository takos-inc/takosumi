import { afterEach, describe, expect, test } from "bun:test";

import {
  CAPSULE_LIFECYCLE_BUSY_REASON,
  CapsulesService,
} from "../../../../core/domains/capsules/mod.ts";
import {
  InMemoryOpenTofuControlStore,
  type OpenTofuControlStore,
  capsuleLifecycleExpected,
} from "../../../../core/domains/deploy-control/store.ts";
import { SqlOpenTofuControlStore } from "../../../../core/domains/deploy-control/store_sql.ts";
import { CloudflareD1OpenTofuControlStore } from "../../../../worker/src/d1_opentofu_store.ts";
import { seedCapsuleModel } from "../../../helpers/deploy-control/model_fixture.ts";
import { PGliteSqlClient } from "../../../helpers/deploy-control/pglite_sql_client.ts";
import { SqliteFakeD1 } from "../../../helpers/deploy-control/sqlite_fake_d1.ts";

const AT = "2026-12-24T22:40:00.000Z";
const LATER = "2026-12-24T22:45:00.000Z";
const pgClients: PGliteSqlClient[] = [];

afterEach(async () => {
  await Promise.all(pgClients.splice(0).map((client) => client.close()));
});

function stores(): ReadonlyArray<readonly [string, () => Promise<OpenTofuControlStore>]> {
  return [
    ["memory", async () => new InMemoryOpenTofuControlStore()],
    [
      "postgres",
      async () => {
        const client = await PGliteSqlClient.create();
        pgClients.push(client);
        return new SqlOpenTofuControlStore({ client });
      },
    ],
    ["d1", async () => new CloudflareD1OpenTofuControlStore(new SqliteFakeD1())],
  ];
}

describe("CapsulesService.forceRemoveCapsule", () => {
  for (const [label, createStore] of stores()) {
    test(`${label}: removes applied capsule without remote destroy, clears binding/output/uninstall, and refuses in-flight apply`, async () => {
      const store = await createStore();
      const seeded = await seedCapsuleModel(store, {
        now: AT,
        workspaceId: `ws_force_${label}`,
        capsuleId: `cap_force_${label}`,
        sourceId: `src_force_${label}`,
        projectId: `prj_force_${label}`,
        name: `stuck-${label}`,
        withProviderBindingSet: true,
      });
      const base = seeded.capsule;
      await store.putCapsule({
        ...base,
        status: "active",
        currentStateVersionId: `state_v1_${label}`,
        currentStateGeneration: 1,
        currentOutputId: `out_v1_${label}`,
        uninstall: {
          id: `uninstall_${label}`,
          revision: 1,
          phase: "cancelled",
          requestedAt: AT,
          requester: { subject: "tsub_owner" },
          scheduledDestroyAt: LATER,
          previousStatus: "active",
          cancelledAt: AT,
        },
        updatedAt: AT,
      });
      const applied = (await store.getCapsule(base.id))!;

      // In-flight destroy_apply must block force removal.
      const inFlight = {
        id: `apply_inflight_${label}`,
        workspaceId: applied.workspaceId,
        capsuleId: applied.id,
        planRunId: `plan_${label}`,
        operation: "destroy",
        runnerProfileId: "opentofu-default",
        status: "running",
        expected: { planDigest: "sha256:" + "a".repeat(64), baseStateGeneration: 1 },
        auditEvents: [],
        createdBy: "tsub_owner",
        createdAt: Date.parse(AT),
        updatedAt: Date.parse(AT),
      } as unknown as Parameters<OpenTofuControlStore["putApplyRun"]>[0];
      await store.putApplyRun(inFlight);

      const activities: Array<{ action: string; metadata?: Record<string, unknown> }> = [];
      const revoked: string[] = [];
      const service = new CapsulesService({
        store,
        activity: {
          record: async (event) => {
            activities.push({
              action: event.action,
              ...(event.metadata ? { metadata: event.metadata } : {}),
            });
          },
        },
        revokeCapsuleInterfaceLinks: async (_ws, capId) => {
          revoked.push(capId);
        },
        now: () => new Date(LATER),
      });

      await expect(service.forceRemoveCapsule(applied.id, "retired host")).rejects.toMatchObject({
        code: "failed_precondition",
        details: { reason: CAPSULE_LIFECYCLE_BUSY_REASON },
      });

      // Mark run failed so force removal can proceed.
      await store.putApplyRun({ ...inFlight, status: "failed", updatedAt: Date.parse(LATER) });

      const removed = await service.forceRemoveCapsule(applied.id, "retired host");
      expect(removed.status).toBe("destroyed");
      expect(removed.currentStateVersionId).toBe(`state_v1_${label}`);
      expect(removed.currentStateGeneration).toBe(1);
      expect(removed.currentOutputId).toBeUndefined();
      expect(removed.uninstall).toBeUndefined();
      expect(
        await store.getProviderBindingSetByCapsule(applied.id, applied.environment),
      ).toBeUndefined();
      expect(revoked).toEqual([applied.id]);
      expect(activities).toEqual([
        {
          action: "capsule.force_removed",
          metadata: {
            name: applied.name,
            environment: applied.environment,
            reason: "retired host",
            remoteDestroySkipped: true,
          },
        },
      ]);

      // Replay on already-destroyed capsule is idempotent.
      const again = await service.forceRemoveCapsule(applied.id, "retired host");
      expect(again.status).toBe("destroyed");
      expect(activities).toHaveLength(1);
    });

    test(`${label}: exact replay returns unchanged when binding is gone`, async () => {
      const store = await createStore();
      const seeded = await seedCapsuleModel(store, {
        now: AT,
        workspaceId: `ws_replay_${label}`,
        capsuleId: `cap_replay_${label}`,
        sourceId: `src_replay_${label}`,
        projectId: `prj_replay_${label}`,
        name: `replay-${label}`,
        withProviderBindingSet: false,
      });
      await store.putCapsule({
        ...seeded.capsule,
        status: "active",
        currentStateVersionId: `state_r_${label}`,
        currentStateGeneration: 2,
        updatedAt: AT,
      });
      const current = (await store.getCapsule(seeded.capsule.id))!;
      const epoch = (await store.getCapsuleExecutionAuthorityEpoch(current.id)) ?? 1;
      const authority = (await store.getWorkspaceManagement(current.workspaceId))!;
      const input = {
        capsuleId: current.id,
        expected: {
          ...capsuleLifecycleExpected(current, epoch),
          workspaceId: current.workspaceId,
          environment: current.environment,
        },
        expectedWorkspaceManagementAuthority: {
          workspaceId: current.workspaceId,
          managementState: "active" as const,
          managementEpoch: authority.managementEpoch,
        },
        updatedAt: LATER,
      };
      const first = await store.commitCapsuleForceRemoval!(input);
      expect(first.kind).toBe("updated");
      const second = await store.commitCapsuleForceRemoval!(input);
      expect(second.kind).toBe("unchanged");
    });
  }
});
