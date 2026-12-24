import { expect, test } from "bun:test";
import { handleUsage } from "../../../../accounts/service/src/control/usage.ts";
import type { ControlDispatchContext } from "../../../../accounts/service/src/control/shared.ts";
import {
  enforceAccountRunQuota,
  readRunQuotaUsageSummary,
  runQuotaCountWindow,
  type RunQuotaStoreReader,
} from "../../../../core/domains/deploy-control/run_quota.ts";
import { InMemoryOpenTofuControlStore, type OpenTofuControlStore } from "../../../../core/domains/deploy-control/store.ts";
import { SqlOpenTofuControlStore } from "../../../../core/domains/deploy-control/store_sql.ts";
import { CloudflareD1OpenTofuControlStore } from "../../../../worker/src/d1_opentofu_store.ts";
import { seedCapsuleModel } from "../../../helpers/deploy-control/model_fixture.ts";
import { PGliteSqlClient } from "../../../helpers/deploy-control/pglite_sql_client.ts";
import { SqliteFakeD1 } from "../../../helpers/deploy-control/sqlite_fake_d1.ts";

const now = Date.parse("2026-12-14T12:00:00.000Z");
const owner = "account_reader";
const account = { accountId: owner, includeRollingEstimate: true };
const limits = { maxPerDay: 2, maxPerMonth: 3 };

async function exercise(store: OpenTofuControlStore) {
  const createdAt = "2026-10-01T00:00:00.000Z";
  for (const [id, user] of [["ws_a", owner], ["ws_b", owner], ["ws_other", "someone_else"]] as const) {
    await store.putWorkspace({ id, handle: id, displayName: id, type: "personal", ownerUserId: user, createdAt, updatedAt: createdAt });
  }
  const add = (id: string, workspaceId: string, time: string, createdBy = owner, fault = false) =>
    store.putCompatibilityCheckRun({
      id, workspaceId, createdBy, type: "compatibility_check", createdAt: time,
      startedAt: time, finishedAt: time,
      ...(fault ? { status: "failed" as const, errorCode: "capacity_exhausted" } : { status: "succeeded" as const }),
    });
  await add("other", "ws_other", "2026-12-13T13:00:00.000Z", "someone_else");
  await add("exempt", "ws_a", "2026-12-13T14:00:00.000Z", "system", true);
  await add("older", "ws_b", "2026-11-20T16:10:14.900Z");
  await add("recent", "ws_a", String(Date.parse("2026-12-13T17:04:00.000Z")));
  await add("last", "ws_b", "2026-12-14T11:00:00.000Z");
  const counts = { active: 0, lastDay: 2, lastMonth: 3 };
  const expected = { active: 0, usedToday: 2, usedMonth: 3, ...limits };
  const read = (config = limits, time = now) => readRunQuotaUsageSummary(store, account, config, time);
  expect(await store.countAccountRunQuotaUsage!(owner, runQuotaCountWindow(now, limits))).toEqual(counts);
  expect(await readRunQuotaUsageSummary(store, { accountId: owner }, limits, now)).toEqual(expected);
  expect(await readRunQuotaUsageSummary(store, { ...account, workspaceId: "ws_a" }, limits, now)).toEqual(expected);
  expect(await read()).toEqual({ ...expected, rollingSlotEstimateAt: "2026-12-20T16:11:00.000Z" });
  // The cutoff is inclusive even when the oldest run falls on a whole minute.
  const daily = { ...limits, maxPerMonth: 4 };
  expect((await read(daily))?.rollingSlotEstimateAt).toBe("2026-12-14T17:05:00.000Z");
  const cutoff = Date.parse("2026-12-14T17:04:00.000Z");
  await expect(enforceAccountRunQuota(store, owner, daily, cutoff)).rejects.toMatchObject({ quotaCode: "run_quota_daily_exceeded" });
  await expect(enforceAccountRunQuota(store, owner, daily, cutoff + 1)).resolves.toBeUndefined();
  expect(await read(daily, cutoff + 1)).not.toHaveProperty("rollingSlotEstimateAt");
  expect(await read({ ...limits, maxPerDay: 1 })).not.toHaveProperty("rollingSlotEstimateAt");
  const newPolicy = { ...limits, effectiveAtMs: Date.parse("2026-12-12T00:00:00Z") };
  expect((await read(newPolicy))?.rollingSlotEstimateAt).toBe("2026-12-14T17:05:00.000Z");
  // A member's count is still included, but no timing for a mixed window.
  await add("member", "ws_a", "2026-12-14T11:30:00.000Z", "someone_else");
  expect(await read({ maxPerDay: 3, maxPerMonth: 4 })).toEqual({
    active: 0, usedToday: 3, maxPerDay: 3, usedMonth: 4, maxPerMonth: 4,
  });
}

test("personal rolling quota estimates use the same counted runs in memory", async () => {
  await exercise(new InMemoryOpenTofuControlStore());
});

test("personal rolling quota estimates use the same counted runs in D1", async () => {
  await exercise(new CloudflareD1OpenTofuControlStore(new SqliteFakeD1()));
});

test("personal rolling quota estimates use the same counted runs in PostgreSQL", async () => {
  const client = await PGliteSqlClient.create();
  try {
    const store = new SqlOpenTofuControlStore({ client });
    await exercise(store);
    // The PostgreSQL proxy must also keep the draft, app, source and
    // connection columns distinct when they are all aggregate expressions.
    const { workspace, capsule } = await seedCapsuleModel(store, { withoutSnapshot: true });
    const scope = { ownerAccountId: workspace.ownerUserId };
    await store.putConnection({
      id: "connection_a", workspaceId: workspace.id, ownerAccountId: workspace.ownerUserId,
      provider: "test", scope: "personal", status: "verified",
      createdAt: workspace.createdAt, updatedAt: workspace.updatedAt,
    });
    expect(await store.countFreeTierResources(scope)).toEqual({
      capsules: 0, untouchedDraftCapsules: 1, sources: 1, connections: 1,
    });
    await store.putCapsule({ ...capsule, status: "active" });
    expect(await store.countFreeTierResources(scope)).toEqual({
      capsules: 1, untouchedDraftCapsules: 0, sources: 1, connections: 1,
    });
    await store.putCompatibilityCheckRun({
      id: "in_flight", workspaceId: workspace.id, type: "compatibility_check",
      status: "running", createdBy: workspace.ownerUserId, createdAt: new Date(now).toISOString(),
    });
    const who = { accountId: workspace.ownerUserId, includeRollingEstimate: true };
    expect(await readRunQuotaUsageSummary(store, who, { maxConcurrent: 1, maxPerDay: 1 }, now)).toEqual({
      active: 1, maxConcurrent: 1, usedToday: 1, usedMonth: 1, maxPerDay: 1,
    });
  } finally {
    await client.close();
  }
});

test("incomplete or malformed rolling evidence never becomes an estimate", async () => {
  for (const values of [
    {}, { oldestDayMs: now }, { oldestDayMs: now, oldestMonthMs: -1 },
    { oldestDayMs: now + 1, oldestMonthMs: now },
    { oldestDayMs: now - 86_400_001, oldestMonthMs: now },
    { oldestDayMs: now, oldestMonthMs: NaN },
    { oldestDayMs: now, oldestMonthMs: now, lastDay: 3 },
  ]) {
    const summary = await readRunQuotaUsageSummary({
      countAccountRunQuotaUsage: async () => ({ active: 0, lastDay: 2, lastMonth: 3, ...values }),
    }, account, limits, now);
    expect(summary).not.toHaveProperty("rollingSlotEstimateAt");
    expect(summary).not.toHaveProperty("oldestDayMs");
    expect(summary).not.toHaveProperty("oldestMonthMs");
  }
});

test("only personal usage asks for a rolling estimate, without exposing counted timestamps", async () => {
  let reads = 0;
  const store: RunQuotaStoreReader = {
    countAccountRunQuotaUsage: async (accountId, windows) => {
      expect(accountId).toBe(owner);
      expect(windows.includeRollingEstimate).toBe(true);
      reads++;
      return { active: 0, lastDay: 2, lastMonth: 2, oldestDayMs: now - 1000 };
    },
  };
  const url = new URL("https://example.test/api/v1/usage");
  const ctx = {
    request: new Request(url),
    url,
    operations: {
      accountResources: { listUsage: async () => ({ items: [] }) },
      getRunQuotaStatus: scope => readRunQuotaUsageSummary(store, scope, limits, now),
    },
    session: { subject: owner },
  } as ControlDispatchContext;
  const response = await handleUsage(ctx, ["usage"], "GET");
  expect(response?.status).toBe(200);
  expect(await response!.json()).toEqual({
    usageEvents: [],
    runQuota: { ...limits, usedToday: 2, usedMonth: 2, active: 0, rollingSlotEstimateAt: "2026-12-15T12:00:00.000Z" },
  });
  for (const restriction of [{ workspaceId: "ws_a" }, { appIds: ["app_a"] }]) {
    expect((await handleUsage({ ...ctx, session: { ...ctx.session, ...restriction } }, ["usage"], "GET"))?.status).toBe(403);
  }
  expect(reads).toBe(1);
});
