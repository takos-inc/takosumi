import { expect, test } from "bun:test";
import {
  ObjectKeyArtifactReferenceAllocator,
  type ArtifactReferenceAllocator,
} from "../../../../core/adapters/storage/artifact-references.ts";
import {
  InMemoryOpenTofuControlStore,
  type OpenTofuControlStore,
  type StoredSource,
} from "../../../../core/domains/deploy-control/store.ts";
import { SqlOpenTofuControlStore } from "../../../../core/domains/deploy-control/store_sql.ts";
import { RunQuotaExceededError } from "../../../../core/domains/deploy-control/errors.ts";
import { SourcesService } from "../../../../core/domains/sources/mod.ts";
import { CloudflareD1OpenTofuControlStore } from "../../../../worker/src/d1_opentofu_store.ts";
import type { D1Database } from "../../../../worker/src/bindings.ts";
import { PGliteSqlClient } from "../../../helpers/deploy-control/pglite_sql_client.ts";
import { SqliteFakeD1 } from "../../../helpers/deploy-control/sqlite_fake_d1.ts";

const NOW = "2026-10-28T00:00:00.000Z";
const WS = "workspace_webhook_race";
const SRC_A = "source_webhook_race_a";
const SRC_B = "source_webhook_race_b";

/**
 * Mirrors Cloudflare D1's single-writer primary transaction queue so concurrent
 * `Promise.all` batch() calls serialize instead of interleaving SQLite BEGIN
 * across microtask yields inside the single-connection in-memory fake.
 */
function serializedBatchFakeD1(): D1Database {
  const inner = new SqliteFakeD1();
  let queue: Promise<unknown> = Promise.resolve();
  return {
    prepare: (query: string) => inner.prepare(query),
    exec: (query: string) => inner.exec(query),
    batch: <T = unknown>(statements: Parameters<D1Database["batch"]>[0]) => {
      const run = queue.then(() => inner.batch<T>(statements));
      queue = run.catch(() => {});
      return run;
    },
  } as unknown as D1Database;
}

async function adapters(): Promise<
  readonly { name: string; store: OpenTofuControlStore; close(): Promise<void> }[]
> {
  const pg = await PGliteSqlClient.create();
  return [
    { name: "memory", store: new InMemoryOpenTofuControlStore(), close: async () => {} },
    { name: "postgres", store: new SqlOpenTofuControlStore({ client: pg }), close: () => pg.close() },
    { name: "d1", store: new CloudflareD1OpenTofuControlStore(serializedBatchFakeD1()), close: async () => {} },
  ];
}

async function seedSources(store: OpenTofuControlStore): Promise<{ a: StoredSource; b: StoredSource }> {
  await store.putWorkspace({
    id: WS,
    handle: WS,
    displayName: WS,
    type: "personal",
    ownerUserId: "owner_webhook_race",
    createdAt: NOW,
    updatedAt: NOW,
  });
  const a: StoredSource = {
    id: SRC_A,
    workspaceId: WS,
    name: "Webhook race A",
    url: "https://github.com/example/webhook-race-a.git",
    defaultRef: "main",
    defaultPath: ".",
    status: "active",
    autoSync: true,
    hookSecretHash: "hash_a",
    createdAt: NOW,
    updatedAt: NOW,
  };
  const b: StoredSource = {
    id: SRC_B,
    workspaceId: WS,
    name: "Webhook race B",
    url: "https://github.com/example/webhook-race-b.git",
    defaultRef: "main",
    defaultPath: ".",
    status: "active",
    autoSync: true,
    hookSecretHash: "hash_b",
    createdAt: NOW,
    updatedAt: NOW,
  };
  await store.putSource(a);
  await store.putSource(b);
  return { a, b };
}

function barrier(participants: number) {
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    async wait(): Promise<void> {
      arrived += 1;
      if (arrived >= participants) release();
      await gate;
    },
  };
}

test("concurrent webhook reconciliations atomically deduplicate to one active source_sync run across all stores", async () => {
  const fixtures = await adapters();
  try {
    for (const { name, store } of fixtures) {
      await seedSources(store);
      const syncBarrier = barrier(3);
      const delegate = new ObjectKeyArtifactReferenceAllocator();
      const allocator: ArtifactReferenceAllocator = {
        allocate: async (input) => {
          // Hold all 3 concurrent deliveries past the pre-flight dedupe and quota checks
          // so every caller races directly into beginSourceSyncRun simultaneously.
          await syncBarrier.wait();
          return delegate.allocate(input);
        },
      };
      const enqueued: string[] = [];
      let seq = 0;
      const service = new SourcesService({
        store,
        artifactReferenceAllocator: allocator,
        enqueueSourceSync: async ({ runId }) => {
          enqueued.push(runId);
        },
        now: () => new Date(NOW),
        newId: (prefix) => `${prefix}_${++seq}`,
        runQuota: { maxConcurrent: 1, maxPerDay: 2, maxPerMonth: 2 },
      });

      const results = await Promise.all([
        service.createReconciliationSyncs(SRC_A),
        service.createReconciliationSyncs(SRC_A),
        service.createReconciliationSyncs(SRC_A),
      ]);
      const returnedRunIds = results.map((runs) => runs[0]!.run.id);
      expect(new Set(returnedRunIds).size, name).toBe(1);

      const persisted = await store.listSourceSyncRuns(SRC_A);
      expect(persisted, name).toHaveLength(1);
      expect(persisted[0]!.id, name).toBe(returnedRunIds[0]);
      expect(enqueued.every((id) => id === returnedRunIds[0]), name).toBe(true);

      // Positive control: after the active run completes, a new webhook starts a fresh run.
      await store.putSourceSyncRun({
        ...persisted[0]!,
        status: "succeeded",
        finishedAt: NOW,
        updatedAt: NOW,
      });
      const sequentialService = new SourcesService({
        store,
        artifactReferenceAllocator: delegate,
        enqueueSourceSync: async () => {},
        now: () => new Date(NOW),
        newId: (prefix) => `${prefix}_next_${++seq}`,
        runQuota: { maxConcurrent: 1, maxPerDay: 2, maxPerMonth: 2 },
      });
      const next = await sequentialService.createReconciliationSyncs(SRC_A);
      expect(next[0]!.run.id, name).not.toBe(returnedRunIds[0]);
      expect(await store.listSourceSyncRuns(SRC_A), name).toHaveLength(2);
    }
  } finally {
    await Promise.all(fixtures.map((fixture) => fixture.close()));
  }
}, 30_000);

test("concurrent source_sync admissions across distinct sources cannot bypass run quotas across all stores", async () => {
  const fixtures = await adapters();
  try {
    for (const { name, store } of fixtures) {
      await seedSources(store);
      const raceBarrier = barrier(2);
      const delegate = new ObjectKeyArtifactReferenceAllocator();
      const allocator: ArtifactReferenceAllocator = {
        allocate: async (input) => {
          await raceBarrier.wait();
          return delegate.allocate(input);
        },
      };
      let seq = 0;
      const service = new SourcesService({
        store,
        artifactReferenceAllocator: allocator,
        enqueueSourceSync: async () => {},
        now: () => new Date(NOW),
        newId: (prefix) => `${prefix}_quota_${++seq}`,
        runQuota: { maxConcurrent: 1, maxPerDay: 1, maxPerMonth: 1 },
      });

      const outcomes = await Promise.allSettled([
        service.createReconciliationSyncs(SRC_A),
        service.createReconciliationSyncs(SRC_B),
      ]);
      const fulfilled = outcomes.filter((item) => item.status === "fulfilled");
      const rejected = outcomes.filter((item) => item.status === "rejected");
      expect(fulfilled, name).toHaveLength(1);
      expect(rejected, name).toHaveLength(1);
      expect(rejected[0]!.reason, name).toBeInstanceOf(RunQuotaExceededError);

      const allRuns = [
        ...(await store.listSourceSyncRuns(SRC_A)),
        ...(await store.listSourceSyncRuns(SRC_B)),
      ];
      expect(allRuns, name).toHaveLength(1);
    }
  } finally {
    await Promise.all(fixtures.map((fixture) => fixture.close()));
  }
}, 30_000);
