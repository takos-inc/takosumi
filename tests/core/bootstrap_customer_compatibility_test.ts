import { expect, test } from "bun:test";
import { createTakosumiService, type TakosumiOperations } from "../../core/bootstrap.ts";
import { D1AppOwnershipStore } from "../../core/domains/app-ownership/store.ts";
import type { CompatibilityCheckManagementContext, OwnedCompatibilityCheck } from "../../core/domains/sources/mod.ts";
import { D1GitInstallPlanStore } from "../../core/domains/install-plans/d1_store.ts";
import { deterministicInitialCapsuleId, deterministicInstallSourceId } from "../../core/domains/install-plans/source-reservation.ts";
import { createCloudflareD1OpenTofuControlStore, ensureD1OpenTofuLedgerSchema } from "../../worker/src/d1_opentofu_store.ts";
import { customerCompatibilityProfiles, seedCustomerCompatibility } from "../helpers/customer_compatibility_fixture.ts";
import { SqliteFakeD1 } from "../helpers/deploy-control/sqlite_fake_d1.ts";

const files = [{ path: "main.tf", text: "terraform {}\n" }];
const check = { runId: "ccr_0011223344556677", reportId: "caprep_0011223344556677",
  workspaceId: "ws_compat", sourceSnapshotId: "snap_compat" };

async function compatibilityFixture(
  start?: (check: OwnedCompatibilityCheck, owner: {
    readonly operations: TakosumiOperations; readonly lease: () => Promise<string>;
  }) => Promise<void>,
  executorComputeProvider: "customer" | "operator" = "customer",
) {
  const db = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(db);
  const store = createCloudflareD1OpenTofuControlStore(db);
  const planStore = new D1GitInstallPlanStore(db);
  const profile = customerCompatibilityProfiles[1];
  const jobs: unknown[] = [];
  let defaultReads = 0;
  const defaultRunner = {
    readCapsuleSourceFiles: async () => {
      defaultReads++;
      return files;
    },
  };
  const runner = {
    computeProvider: executorComputeProvider, customerOwnerAccountId: "owner",
    sourceSync: async () => { throw new Error("not used"); },
    readCapsuleSourceFiles: async (job: unknown, control: unknown) => {
      jobs.push({ job, control });
      return files;
    },
  };
  const lease = async () => (await db.prepare("select lease_token from runs where id=?")
    .bind(check.runId).first<{ lease_token: string }>())!.lease_token;
  const { operations }: { operations: TakosumiOperations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined, role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: store, appOwnershipStore: new D1AppOwnershipStore(db, store),
    gitInstallPlanStore: planStore,
    opentofuRunner: defaultRunner as never,
    runnerProfiles: customerCompatibilityProfiles,
    opentofuRunnerExecutors: new Map([[profile.executorId, runner as never]]),
    ...(start ? { startOwnedCustomerCompatibility: (input) => start(input, { operations, lease }) } : {}),
  });
  const seeded = await seedCustomerCompatibility(db, store);
  return {
    db, store, operations, jobs, lease, defaultReads: () => defaultReads,
    check: (context: Partial<Extract<CompatibilityCheckManagementContext, { kind: "captured" }>> = {}) =>
      operations.createSourceCompatibilityCheck(seeded.sourceId, seeded.request,
        { kind: "captured", authority: seeded.authority, ...context }),
  };
}

async function runCompatibilityFixture(...input: Parameters<typeof compatibilityFixture>) {
  const fixture = await compatibilityFixture(...input);
  return { result: await fixture.check(), jobs: fixture.jobs, defaultReads: fixture.defaultReads() };
}

test("D1 first install passes the newly admitted compatibility Run to the selected executor without a callback", async () => {
  const { result, jobs, defaultReads } = await runCompatibilityFixture();
  const planId = "gip_1234567890abcdef", snapshotId = "snap_compat";
  const capsuleId = deterministicInitialCapsuleId(planId);
  const sourceId = deterministicInstallSourceId(planId);
  const archiveRef = `apps/${capsuleId}/sources/${sourceId}/snapshots/${snapshotId}/source.tar.zst`;
  const suffix = "0011223344556677";
  expect(result.run?.status).toBe("succeeded");
  expect(jobs).toHaveLength(1);
  expect(jobs[0]).toMatchObject({ job: { installPlanId: planId, actorAccountId: "owner",
    sourceSnapshot: { id: snapshotId }, sourceArchiveRef: archiveRef },
    control: { runLease: { runId: `ccr_${suffix}` } } });
  expect(defaultReads).toBe(0);
});

test("D1 first install hands only identities to the customer Run's owner and returns its stored result", async () => {
  const calls: unknown[] = [];
  const { result, jobs, defaultReads } = await runCompatibilityFixture(async (input, owner) => {
    calls.push(input);
    await owner.operations.settleOwnedCompatibilityCheck(input, await owner.lease(), async () => files);
  });
  expect(result.run?.status).toBe("succeeded");
  expect(result.report.level).toBe("needs_patch");
  expect(calls).toEqual([check]);
  expect(jobs).toEqual([]);
  expect(defaultReads).toBe(0);
});

test("a caller that polls gets its answer at once and never replaces the admitted lease", async () => {
  const calls: unknown[] = [];
  const f = await compatibilityFixture(async (input) => { calls.push(input); });
  const running = { details: { reason: "compatibility_check_running" } };
  await expect(f.check({ deferToOwner: true })).rejects.toMatchObject(running);
  const lease = await f.lease();
  expect(calls).toEqual([]);
  expect(await f.operations.followOwnedCompatibilityCheck(check, { readOnly: true })).toBe("running");
  expect(calls).toEqual([]);
  expect(await f.operations.followOwnedCompatibilityCheck(check)).toBe("running");
  await expect(f.check({ deferToOwner: true })).rejects.toMatchObject(running);
  expect(await f.lease()).toBe(lease);
  expect(calls).toEqual([check]);
  await f.operations.settleOwnedCompatibilityCheck(check, lease, async () => files);
  expect(await f.operations.followOwnedCompatibilityCheck(check)).toBe("settled");
  expect((await f.check({ deferToOwner: true })).run?.status).toBe("succeeded");
  expect(calls).toHaveLength(1);
});

test("a dead check with its old lease becomes a recorded failure without reading the source", async () => {
  const f = await compatibilityFixture(async () => {});
  await expect(f.check({ deferToOwner: true })).rejects.toThrow();
  const old = Date.now() - 11 * 60_000;
  await f.db.prepare("update runs set heartbeat_at=?,run_json=json_set(run_json,'$.heartbeatAt',?) where id=?")
    .bind(old, old, check.runId).run();
  await f.operations.settleOwnedCompatibilityCheck(check, await f.lease());
  const settled = await f.check({ deferToOwner: true });
  expect(settled.run).toMatchObject({ status: "failed", finishedAt: expect.any(String) });
  expect(settled.report.level).not.toBe("ready");
  expect(f.jobs).toEqual([]);
});

test("a check whose destination was removed still has an owner that can end it", async () => {
  const calls: unknown[] = [];
  const f = await compatibilityFixture(async (input) => { calls.push(input); });
  await expect(f.check({ deferToOwner: true })).rejects.toThrow();
  await f.db.prepare("delete from runner_profiles where id=?").bind(customerCompatibilityProfiles[1].id).run();
  expect(await f.operations.followOwnedCompatibilityCheck(check)).toBe("running");
  expect(calls).toEqual([check]);
});

test("an unavailable customer owner never switches compatibility work to the default Runner", async () => {
  const calls: unknown[] = [];
  const f = await compatibilityFixture(async (input) => {
    calls.push(input);
    throw new Error("owner unavailable");
  });
  await expect(f.check()).rejects.toThrow("owner unavailable");
  // The Run stays with its owner: an unanswered start is no outcome.
  expect((await f.store.getCompatibilityCheckRun(check.runId))?.status).toBe("running");
  expect(await f.operations.followOwnedCompatibilityCheck(check)).toBe("running");
  expect(calls).toHaveLength(2);
  expect(f.jobs).toEqual([]);
  expect(f.defaultReads()).toBe(0);
});

test("an operator executor keeps its existing lease path when the customer owner is configured", async () => {
  const calls: unknown[] = [];
  const { result, jobs, defaultReads } = await runCompatibilityFixture(async (input) => {
    calls.push(input);
    throw new Error("customer owner must not run");
  }, "operator");
  expect(result.run?.status).toBe("succeeded");
  expect(calls).toEqual([]);
  expect(jobs).toHaveLength(1);
  expect(defaultReads).toBe(0);
});
