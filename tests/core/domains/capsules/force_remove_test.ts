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
import {
  D1AppOwnershipStore,
  InMemoryAppOwnershipStore,
  SqlAppOwnershipStore,
  type AppOwnershipStore,
} from "../../../../core/domains/app-ownership/store.ts";
import { CloudflareD1OpenTofuControlStore } from "../../../../worker/src/d1_opentofu_store.ts";
import { seedCapsuleModel } from "../../../helpers/deploy-control/model_fixture.ts";
import { PGliteSqlClient } from "../../../helpers/deploy-control/pglite_sql_client.ts";
import { SqliteFakeD1 } from "../../../helpers/deploy-control/sqlite_fake_d1.ts";

const AT = "2026-12-24T22:40:00.000Z";
const LATER = "2026-12-24T22:45:00.000Z";
const pgClients: PGliteSqlClient[] = [];
const ownershipStores = new WeakMap<OpenTofuControlStore, AppOwnershipStore>();

afterEach(async () => {
  await Promise.all(pgClients.splice(0).map((client) => client.close()));
});

function stores(): ReadonlyArray<readonly [string, () => Promise<OpenTofuControlStore>]> {
  return [
    ["memory", async () => {
      const store = new InMemoryOpenTofuControlStore();
      ownershipStores.set(store, new InMemoryAppOwnershipStore(store));
      return store;
    }],
    [
      "postgres",
      async () => {
        const client = await PGliteSqlClient.create();
        pgClients.push(client);
        const store = new SqlOpenTofuControlStore({ client });
        ownershipStores.set(store, new SqlAppOwnershipStore(client, store));
        return store;
      },
    ],
    ["d1", async () => {
      const db = new SqliteFakeD1();
      const store = new CloudflareD1OpenTofuControlStore(db);
      ownershipStores.set(store, new D1AppOwnershipStore(db, store));
      return store;
    }],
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

      await expect(service.forceRemoveCapsule(applied.id, "retired host", undefined,
        { ...applied, currentStateVersionId: "older" })).rejects.toMatchObject({
        code: "failed_precondition", details: { reason: CAPSULE_LIFECYCLE_BUSY_REASON },
      });
      expect(revoked).toEqual([]);
      expect(activities).toEqual([]);
      const removed = await service.forceRemoveCapsule(applied.id, "retired host", undefined, applied);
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

    test(`${label}: force removal fences reviewed app ownership and current destroy plans`, async () => {
      const store = await createStore();
      const seeded = await seedCapsuleModel(store, {
        now: AT,
        workspaceId: `ws_authority_${label}`,
        capsuleId: `cap_authority_${label}`,
        sourceId: `src_authority_${label}`,
        projectId: `prj_authority_${label}`,
        name: `authority-${label}`,
        withProviderBindingSet: false,
      });
      const ownership = ownershipStores.get(store)!;
      expect(await ownership.putOwnership({
        capsuleId: seeded.capsule.id,
        ownerAccountId: "app_owner_before",
        ownershipEpoch: 1,
        managementState: "active",
        managementEpoch: 7,
        storageRoot: `capsule:${seeded.capsule.id}`,
      }, 0)).toBe(true);
      await store.putCapsule({
        ...seeded.capsule,
        status: "active",
        currentStateVersionId: `state_authority_${label}`,
        currentStateGeneration: 3,
        updatedAt: AT,
      });
      const current = (await store.getCapsule(seeded.capsule.id))!;
      const epoch = (await store.getCapsuleExecutionAuthorityEpoch(current.id)) ?? 1;
      const workspaceAuthority = (await store.getWorkspaceManagement(current.workspaceId))!;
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
          managementEpoch: workspaceAuthority.managementEpoch,
        },
        expectedAppAuthority: {
          ownerAccountId: "app_owner_before",
          ownershipEpoch: 1,
          requireCurrentMembership: false,
        },
        expectedReview: { installConfigId: current.installConfigId, updatedAt: current.updatedAt },
        updatedAt: LATER,
      };
      const destroyPlan = {
        id: `destroy_plan_current_${label}`,
        workspaceId: current.workspaceId,
        capsuleId: current.id,
        capsuleCurrentStateVersionId: current.currentStateVersionId,
        capsuleExecutionAuthorityEpoch: epoch,
        ownershipEpoch: current.ownershipEpoch,
        appManagementEpoch: current.managementEpoch,
        operation: "destroy",
        status: "succeeded",
        source: { kind: "git", url: "https://github.com/a/b.git", ref: "main" },
        sourceDigest: "sha256:" + "1".repeat(64),
        variablesDigest: "sha256:" + "2".repeat(64),
        runnerProfileId: "default",
        requiredProviders: [],
        baseStateGeneration: current.currentStateGeneration,
        policy: { status: "passed", checkedAt: Date.parse(AT), reasons: [] },
        policyDecisionDigest: "sha256:" + "3".repeat(64),
        auditEvents: [],
        createdAt: Date.parse(AT),
        updatedAt: Date.parse(AT),
      } as unknown as Parameters<OpenTofuControlStore["putPlanRun"]>[0];
      await store.putPlanRun(destroyPlan);
      expect(await store.commitCapsuleForceRemoval!(input)).toMatchObject({ kind: "conflict" });

      await store.putPlanRun({ ...destroyPlan, status: "failed", updatedAt: Date.parse(LATER) });
      // Ownership starts at epoch 1 in this fixture; the transfer CAS is 1 -> 2.
      expect(await ownership.putOwnership({
        capsuleId: current.id,
        ownerAccountId: "app_owner_after",
        ownershipEpoch: 2,
        managementState: "active",
        managementEpoch: 8,
        storageRoot: `capsule:${current.id}`,
      }, 1)).toBe(true);
      expect(await store.commitCapsuleForceRemoval!(input)).toMatchObject({ kind: "conflict" });
      const transferred = (await store.getCapsule(current.id))!;
      const transferredEpoch = (await store.getCapsuleExecutionAuthorityEpoch(current.id)) ?? 1;
      expect(await store.commitCapsuleForceRemoval!({
        ...input,
        expected: {
          ...capsuleLifecycleExpected(transferred, transferredEpoch),
          workspaceId: transferred.workspaceId,
          environment: transferred.environment,
        },
        expectedAppAuthority: {
          ownerAccountId: "app_owner_after",
          ownershipEpoch: 2,
          requireCurrentMembership: false,
        },
        expectedReview: { installConfigId: transferred.installConfigId, updatedAt: transferred.updatedAt },
      })).toMatchObject({ kind: "updated" });
    });

    test(`${label}: only an explicit failure before cloud dispatch retires an approved removal`, async () => {
      const store = await createStore();
      const { capsule } = await seedCapsuleModel(store, {
        now: AT, workspaceId: `ws_aborted_${label}`, capsuleId: `app_aborted_${label}`,
        projectId: `prj_aborted_${label}`, sourceId: `src_aborted_${label}`,
        name: `unavailable-${label}`, withProviderBindingSet: true,
      });
      await store.putCapsule({ ...capsule, status: "error", currentStateGeneration: 3,
        currentStateVersionId: "state_still_exists", updatedAt: AT });
      const current = (await store.getCapsule(capsule.id))!;
      const epoch = (await store.getCapsuleExecutionAuthorityEpoch(current.id))!;
      const createdAt = Date.parse(AT);
      const workspaceId = current.workspaceId;
      const planDigest = "sha256:" + "5".repeat(64);
      const plan = {
        id: "remove_plan", capsuleId: current.id, workspaceId, operation: "destroy",
        source: { kind: "git", url: "https://example.test/repo.git", ref: "main" },
        sourceDigest: planDigest, variablesDigest: planDigest, planDigest,
        runnerProfileId: "opentofu-default", requiredProviders: [], baseStateGeneration: 3,
        capsuleCurrentStateVersionId: current.currentStateVersionId, capsuleExecutionAuthorityEpoch: epoch,
        status: "succeeded", auditEvents: [], approval: { approvedBy: "user_test", approvedAt: createdAt },
        createdAt, updatedAt: createdAt,
      } as unknown as Parameters<OpenTofuControlStore["putPlanRun"]>[0];
      await store.putPlanRun(plan);
      const service = new CapsulesService({ store, now: () => new Date(LATER) });
      const reviewed = { ...current, expectedUndispatchedDestroyRunId: "remove_attempt" };
      const remove = () => service.forceRemoveCapsule(current.id, "no longer managed", undefined, reviewed,
        { expectedAppAuthority: null, expectedWorkspaceOwnerId: "user_test" });
      const conflict = { code: "failed_precondition", details: { reason: CAPSULE_LIFECYCLE_BUSY_REASON } };
      expect(await service.canDetachUndispatchedDestroy(current, "remove_attempt")).toBe(false);
      await expect(remove()).rejects.toMatchObject(conflict);
      const failed = (providerDispatched?: boolean) => ({
        id: "remove_attempt", operation: "destroy", status: "failed", runnerProfileId: "opentofu-default",
        diagnostics: [{ severity: "error", code: "runtime_safety_mismatch", message: "Stopped before dispatch" }],
        capsuleId: current.id, workspaceId, planRunId: plan.id,
        expected: { planRunId: plan.id, planDigest, capsuleId: current.id,
          currentStateVersionId: current.currentStateVersionId, capsuleExecutionAuthorityEpoch: epoch },
        createdAt: createdAt + 1, updatedAt: createdAt + 2, finishedAt: createdAt + 2,
        auditEvents: [{ type: "apply.failed", at: createdAt + 2,
          data: providerDispatched === undefined ? {} : { providerDispatched } }],
      }) as unknown as Parameters<OpenTofuControlStore["putApplyRun"]>[0];
      for (const dispatched of [true, undefined]) {
        await store.putApplyRun(failed(dispatched));
        expect(await service.canDetachUndispatchedDestroy(current, "remove_attempt")).toBe(false);
        await expect(remove()).rejects.toMatchObject(conflict);
      }
      for (const diagnostics of [[], [{ severity: "error" as const, code: "runner_mutation_indeterminate", message: "Unverified" }]]) {
        await store.putApplyRun({ ...failed(false), diagnostics });
        expect(await service.canDetachUndispatchedDestroy(current, "remove_attempt")).toBe(false);
        await expect(remove()).rejects.toMatchObject(conflict);
      }
      await store.putApplyRun(failed(false));
      expect(await service.canDetachUndispatchedDestroy(current, "remove_attempt")).toBe(true);
      expect(await service.canDetachUndispatchedDestroy(current, "another_attempt")).toBe(false);
      expect(await service.canDetachUndispatchedDestroy({ ...current, workspaceId: "another_workspace" }, "remove_attempt")).toBe(false);
      expect(await service.canDetachUndispatchedDestroy({ ...current, updatedAt: LATER }, "remove_attempt")).toBe(false);
      expect(await service.canDetachUndispatchedDestroy({ ...current, ownershipEpoch: (current.ownershipEpoch ?? 0) + 1 }, "remove_attempt")).toBe(false);
      expect(await service.canDetachUndispatchedDestroy({ ...current, uninstall: {
        id: "reservation", revision: 1, phase: "scheduled", requestedAt: AT,
        requester: { subject: "user_test" }, scheduledDestroyAt: LATER,
        previousStatus: "error",
      } }, "remove_attempt")).toBe(false);
      await expect(service.forceRemoveCapsule(current.id, "no longer managed", undefined,
        { ...current, expectedUndispatchedDestroyRunId: "another_attempt" },
        { expectedAppAuthority: null, expectedWorkspaceOwnerId: "user_test" })).rejects.toMatchObject(conflict);
      await expect(service.forceRemoveCapsule(current.id, "no longer managed", undefined,
        reviewed)).rejects.toMatchObject(conflict);
      const detached = await remove();
      expect(detached.status).toBe("destroyed");
      expect(detached.currentStateVersionId).toBe(current.currentStateVersionId);
      expect(await store.getCapsuleExecutionAuthorityEpoch(current.id)).toBe(epoch + 1);
      expect((await store.getApplyRun("remove_attempt"))?.status).toBe("failed");
      expect((await store.getPlanRun(plan.id))?.status).toBe("succeeded");
      expect(await service.canDetachUndispatchedDestroy(current, "remove_attempt")).toBe(false);
      await expect(remove()).rejects.toMatchObject(conflict);
    });

    test(`${label}: Workspace-owner fallback and review snapshot are checked at commit`, async () => {
      const store = await createStore();
      const seeded = await seedCapsuleModel(store, {
        now: AT,
        workspaceId: `ws_fallback_${label}`,
        capsuleId: `cap_fallback_${label}`,
        sourceId: `src_fallback_${label}`,
        projectId: `prj_fallback_${label}`,
        name: `fallback-${label}`,
        withProviderBindingSet: false,
      });
      const current = seeded.capsule;
      const epoch = (await store.getCapsuleExecutionAuthorityEpoch(current.id)) ?? 1;
      const workspaceAuthority = (await store.getWorkspaceManagement(current.workspaceId))!;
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
          managementEpoch: workspaceAuthority.managementEpoch,
        },
        expectedAppAuthority: null,
        expectedWorkspaceOwnerId: "user_test",
        expectedReview: { installConfigId: current.installConfigId, updatedAt: current.updatedAt },
        updatedAt: LATER,
      };
      await store.putWorkspace({ ...seeded.workspace, ownerUserId: "new_workspace_owner", updatedAt: AT });
      expect(await store.commitCapsuleForceRemoval!(input)).toMatchObject({ kind: "conflict" });

      await store.putWorkspace({ ...seeded.workspace, updatedAt: AT });
      expect(await store.commitCapsuleForceRemoval!({
        ...input,
        expectedReview: { ...input.expectedReview, updatedAt: LATER },
      })).toMatchObject({ kind: "conflict" });
    });
  }
});
