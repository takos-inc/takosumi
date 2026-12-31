import { expect, test } from "bun:test";
import { resolvePublicHttpsStableSemverTag } from "../../../../core/shared/git_semver_tags.ts";
import {
  isTransientGitTransportError,
  runGitCommandWithTransientRetry,
} from "../../../../runner/lib/source_sync.ts";
import { SourceLifecycleService } from "../../../../core/domains/deploy-control/source_lifecycle.ts";
import { InMemoryOpenTofuControlStore } from "../../../../core/domains/deploy-control/store.ts";
import {
  OpenTofuControllerError,
  OpenTofuRunnerExecutionError,
  OpenTofuRunnerInfrastructureError,
} from "../../../../core/domains/deploy-control/errors.ts";
import { SourcesService } from "../../../../core/domains/sources/mod.ts";
import { ObjectKeyArtifactReferenceAllocator } from "../../../../core/adapters/storage/artifact-references.ts";
import type { ConnectionVault } from "../../../../core/adapters/vault/mod.ts";

const COMMIT_A = "a".repeat(40);
const SMART_HTTP_V1_2_3 = `${COMMIT_A}\trefs/tags/v1.2.3\n`;

test("resolvePublicHttpsStableSemverTag retries transient 429/503 and network errors up to 2 times", async () => {
  const sleeps: number[] = [];
  let calls = 0;
  const resolved = await resolvePublicHttpsStableSemverTag({
    url: "https://github.com/example/app.git",
    random: () => 1,
    sleepImpl: async (ms) => {
      sleeps.push(ms);
    },
    fetchImpl: (async () => {
      calls += 1;
      if (calls === 1) return new Response("rate limited", { status: 429 });
      if (calls === 2) throw new TypeError("fetch failed");
      return new Response(SMART_HTTP_V1_2_3, { status: 200 });
    }) as unknown as typeof fetch,
  });

  expect(resolved).toEqual({ tag: "v1.2.3", commit: COMMIT_A });
  expect(calls).toBe(3);
  expect(sleeps).toEqual([250, 750]);
});

test("Smart HTTP release lookup compares the exact installed commit with annotated and lightweight tags", async () => {
  const installed = "b".repeat(40);
  const latest = "c".repeat(40);
  const refs = `${"a".repeat(40)}\trefs/tags/v1.0.0\n${installed}\trefs/tags/v1.0.0^{}\n${latest}\trefs/tags/v1.1.0\n`;
  const resolved = await resolvePublicHttpsStableSemverTag({
    url: "https://github.com/example/app.git",
    currentCommit: installed,
    fetchImpl: (async () => new Response(refs, { status: 200 })) as unknown as typeof fetch,
  });
  expect(resolved).toEqual({ tag: "v1.1.0", commit: latest,
    currentTag: "v1.0.0", newerThanCurrent: true });
});

test("resolvePublicHttpsStableSemverTag does not retry permanent 404 errors", async () => {
  const sleeps: number[] = [];
  let calls = 0;
  await expect(
    resolvePublicHttpsStableSemverTag({
      url: "https://github.com/example/missing.git",
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      fetchImpl: (async () => {
        calls += 1;
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch,
    }),
  ).rejects.toThrow(/public Git tag discovery failed/);
  expect(calls).toBe(1);
  expect(sleeps).toEqual([]);
});

test("runGitCommandWithTransientRetry retries transient git transport failures up to 2 times and skips permanent auth/404", async () => {
  expect(
    isTransientGitTransportError("fatal: unable to access '...': The requested URL returned error: 503"),
  ).toBe(true);
  expect(
    isTransientGitTransportError("fatal: unable to access '...': The requested URL returned error: 429"),
  ).toBe(true);
  expect(
    isTransientGitTransportError("fatal: repository 'https://github.com/a/b.git' not found (404)"),
  ).toBe(false);
  expect(
    isTransientGitTransportError("fatal: Authentication failed for 'https://github.com/a/b.git'"),
  ).toBe(false);

  const sleeps: number[] = [];
  let transientCalls = 0;
  const recovered = await runGitCommandWithTransientRetry(
    ["git", "ls-remote", "--", "https://github.com/example/app.git", "main"],
    { cwd: "/tmp", context: { env: {} } },
    {
      random: () => 1,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      runCommandImpl: async () => {
        transientCalls += 1;
        if (transientCalls <= 2) {
          return {
            exitCode: 128,
            stdout: "",
            stderr: "error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502",
            timedOut: false,
            outputLimitExceeded: false,
          };
        }
        return {
          exitCode: 0,
          stdout: `${COMMIT_A}\trefs/heads/main\n`,
          stderr: "",
          timedOut: false,
          outputLimitExceeded: false,
        };
      },
    },
  );
  expect(recovered.exitCode).toBe(0);
  expect(transientCalls).toBe(3);
  expect(sleeps).toEqual([400, 1200]);

  let permanentCalls = 0;
  const permanent = await runGitCommandWithTransientRetry(
    ["git", "ls-remote", "--", "https://github.com/example/private.git", "main"],
    { cwd: "/tmp", context: { env: {} } },
    {
      sleepImpl: async () => {
        throw new Error("must not sleep on permanent error");
      },
      runCommandImpl: async () => {
        permanentCalls += 1;
        return {
          exitCode: 128,
          stdout: "",
          stderr: "fatal: Authentication failed for 'https://github.com/example/private.git/'",
          timedOut: false,
          outputLimitExceeded: false,
        };
      },
    },
  );
  expect(permanent.exitCode).toBe(128);
  expect(permanentCalls).toBe(1);
});

test("SourceLifecycleService retries transient runner failures in-place without extra Run rows", async () => {
  const store = new InMemoryOpenTofuControlStore();
  await store.putWorkspace({
    id: "ws_src_retry",
    name: "ws",
    createdAt: new Date(1_000).toISOString(),
  });
  const allocator = new ObjectKeyArtifactReferenceAllocator();
  const sources = new SourcesService({
    store,
    artifactReferenceAllocator: allocator,
    now: () => new Date(1_000),
  });
  const created = await sources.createSource({
    workspaceId: "ws_src_retry",
    name: "app-repo",
    url: "https://github.com/example/app.git",
    defaultRef: "main",
  });
  const syncResp = await sources.createSync(created.source.id, {
    intent: "observe",
  });

  const sleeps: number[] = [];
  let dispatchCalls = 0;
  const lifecycle = new SourceLifecycleService({
    store,
    now: () => 2_000,
    newId: (() => {
      let i = 1;
      return (prefix: string) => `${prefix}_${i++}`;
    })(),
    runRenewalIntervalMs: 0,
    sourcesService: sources,
    requireVault: () => {
      throw new Error("unused");
    },
    shouldProcessRun: (status) => status === "queued",
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 1,
    runner: {
      plan: () => Promise.resolve({}),
      apply: () => Promise.resolve({}),
      sourceSync: async (job) => {
        dispatchCalls += 1;
        if (dispatchCalls === 1) {
          throw new OpenTofuRunnerInfrastructureError("capacity", {
            reason: "capacity_exhausted",
            preDispatch: true,
          });
        }
        if (dispatchCalls === 2) {
          throw new OpenTofuRunnerInfrastructureError("cold start failed", {
            reason: "container_unavailable",
            preDispatch: true,
          });
        }
        return {
          resolvedCommit: COMMIT_A,
          archiveRef: job.archiveRef,
          archiveDigest: `sha256:${"b".repeat(64)}`,
          archiveSizeBytes: 512,
          repositoryInstallMetadata: { status: "absent" },
          repositoryManifest: { status: "absent" },
          repositoryModules: { status: "ready", scopePath: ".", modules: [] },
        };
      },
    },
  });

  const settled = await lifecycle.runQueuedSourceSync(syncResp.run.id);
  expect(settled?.status).toBe("succeeded");
  expect(settled?.id).toBe(syncResp.run.id);
  expect(dispatchCalls).toBe(3);
  expect(sleeps).toEqual([500, 1500]);
  // ZERO extra source_sync Run rows created!
  const allSyncRuns = await store.listSourceSyncRuns(created.source.id);
  expect(allSyncRuns.map((r) => r.id)).toEqual([syncResp.run.id]);

  // Permanent execution errors fail immediately with 0 retries.
  const syncResp2 = await sources.createSync(created.source.id, {
    intent: "observe",
  });
  let permCalls = 0;
  const permLifecycle = new SourceLifecycleService({
    store,
    now: () => 3_000,
    newId: (p) => `${p}_perm`,
    runRenewalIntervalMs: 0,
    sourcesService: sources,
    requireVault: () => ({}) as ConnectionVault,
    shouldProcessRun: (status) => status === "queued",
    sleep: async () => {
      throw new Error("must not sleep on permanent error");
    },
    runner: {
      plan: () => Promise.resolve({}),
      apply: () => Promise.resolve({}),
      sourceSync: async () => {
        permCalls += 1;
        throw new OpenTofuRunnerExecutionError("missing ref", {
          reason: "source_ref_not_found",
        });
      },
    },
  });
  const failed = await permLifecycle.runQueuedSourceSync(syncResp2.run.id);
  expect(failed?.status).toBe("failed");
  expect(permCalls).toBe(1);

  // A paid Host refuses the same task twice; the first failure is the answer.
  const syncResp3 = await sources.createSync(created.source.id, { intent: "observe" });
  let paidCalls = 0;
  const paidLifecycle = new SourceLifecycleService({
    store,
    now: () => 4_000,
    newId: (p) => `${p}_paid`,
    runRenewalIntervalMs: 0,
    sourcesService: sources,
    requireVault: () => ({}) as ConnectionVault,
    shouldProcessRun: (status) => status === "queued",
    sleep: async () => {},
    runner: {
      plan: () => Promise.resolve({}),
      apply: () => Promise.resolve({}),
      sourceSync: async () => {
        paidCalls += 1;
        if (paidCalls === 1) throw new Error("runner failed with status 500: clone failed");
        throw new OpenTofuControllerError("failed_precondition", "refused", { reason: "runner_host_unavailable" });
      },
    },
  });
  const paid = await paidLifecycle.runQueuedSourceSync(syncResp3.run.id);
  expect(paid?.errorCode).toBe("source_sync_failed");
  expect(paidCalls).toBe(2);
});

test("SourcesService compatibility_check retries transient source reads in-place without extra Run rows", async () => {
  const store = new InMemoryOpenTofuControlStore();
  await store.putWorkspace({
    id: "ws_compat_retry",
    name: "ws",
    createdAt: new Date(1_000).toISOString(),
  });
  const sleeps: number[] = [];
  let readCalls = 0;
  const sources = new SourcesService({
    store,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    now: () => new Date(1_000),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 1,
    readCapsuleSourceFiles: async () => {
      readCalls += 1;
      if (readCalls <= 2) {
        throw new OpenTofuRunnerInfrastructureError("container unavailable", {
          reason: "container_unavailable",
          preDispatch: true,
        });
      }
      return [
        {
          path: "main.tf",
          text: `terraform {\n  required_providers {\n    edge = { source = "takos-inc/edge" }\n  }\n}\n`,
        },
      ];
    },
  });
  const created = await sources.createSource({
    workspaceId: "ws_compat_retry",
    name: "compat-repo",
    url: "https://github.com/example/compat.git",
    defaultRef: "main",
  });
  await store.putSourceSnapshot({
    id: "snap_compat_1",
    origin: "git",
    workspaceId: "ws_compat_retry",
    sourceId: created.source.id,
    url: created.source.url,
    ref: "main",
    resolvedCommit: COMMIT_A,
    path: ".",
    archiveRef: "sources/ws_compat_retry/snap_compat_1.tar.zst",
    archiveDigest: `sha256:${"c".repeat(64)}`,
    archiveSizeBytes: 256,
    fetchedByRunId: "sync_1",
    fetchedAt: new Date(1_000).toISOString(),
  });

  const { report, run } = await sources.createCompatibilityCheck(
    created.source.id,
    { snapshotId: "snap_compat_1" },
    { kind: "fresh" },
  );
  expect(run.status).toBe("succeeded");
  expect(report.level).not.toBe("unsupported");
  expect(report.providerPackages.length).toBe(1);
  expect(readCalls).toBe(3);
  expect(sleeps).toEqual([300, 900]);
  // Only ONE compatibility_check Run exists in the store!
  const storedRun = await store.getCompatibilityCheckRun(run.id);
  expect(storedRun?.id).toBe(run.id);
  expect(storedRun?.status).toBe("succeeded");
});

test("[P2] SourcesService compatibility_check stops transient retries when retry budget (10s) would be exceeded", async () => {
  const store = new InMemoryOpenTofuControlStore();
  await store.putWorkspace({
    id: "ws_compat_budget",
    name: "ws",
    createdAt: new Date(1_000).toISOString(),
  });
  let nowMs = 1_000;
  const sleeps: number[] = [];
  let readCalls = 0;
  const sources = new SourcesService({
    store,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    now: () => new Date(nowMs),
    sleep: async (ms) => {
      sleeps.push(ms);
      nowMs += ms;
    },
    random: () => 1,
    readCapsuleSourceFiles: async () => {
      readCalls += 1;
      // Simulate a slow failing call that already consumed 9.8s of the 10s budget.
      nowMs += 9_800;
      throw new OpenTofuRunnerInfrastructureError("container unavailable", {
        reason: "container_unavailable",
        preDispatch: true,
      });
    },
  });
  const created = await sources.createSource({
    workspaceId: "ws_compat_budget",
    name: "compat-budget-repo",
    url: "https://github.com/example/compat-budget.git",
    defaultRef: "main",
  });
  await store.putSourceSnapshot({
    id: "snap_compat_budget_1",
    origin: "git",
    workspaceId: "ws_compat_budget",
    sourceId: created.source.id,
    url: created.source.url,
    ref: "main",
    resolvedCommit: COMMIT_A,
    path: ".",
    archiveRef: "sources/ws_compat_budget/snap_compat_budget_1.tar.zst",
    archiveDigest: `sha256:${"d".repeat(64)}`,
    archiveSizeBytes: 256,
    fetchedByRunId: "sync_budget_1",
    fetchedAt: new Date(1_000).toISOString(),
  });

  const { run } = await sources.createCompatibilityCheck(
    created.source.id,
    { snapshotId: "snap_compat_budget_1" },
    { kind: "fresh" },
  );
  // Aborted immediately without sleeping because 9.8s + 300ms > 10s budget!
  expect(readCalls).toBe(1);
  expect(sleeps).toEqual([]);
  expect(run.status).toBe("failed");
});
