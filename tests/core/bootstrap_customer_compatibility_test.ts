import { expect, test } from "bun:test";
import { createTakosumiService } from "../../core/bootstrap.ts";
import { createDefaultRunnerProfiles } from "../../core/domains/deploy-control/runner_profiles.ts";
import { D1AppOwnershipStore } from "../../core/domains/app-ownership/store.ts";
import { D1GitInstallPlanStore } from "../../core/domains/install-plans/d1_store.ts";
import { deterministicInitialCapsuleId, deterministicInstallSourceId } from "../../core/domains/install-plans/source-reservation.ts";
import { createCloudflareD1OpenTofuControlStore, ensureD1OpenTofuLedgerSchema } from "../../worker/src/d1_opentofu_store.ts";
import { SqliteFakeD1 } from "../helpers/deploy-control/sqlite_fake_d1.ts";

type OwnedRead = (input: {
  readonly runId: string;
  readonly workspaceId: string;
  readonly leaseToken: string;
  readonly sourceSnapshotId: string;
}) => Promise<readonly { readonly path: string; readonly text: string }[]>;

async function runCompatibilityFixture(
  readOwnedCustomerCompatibility?: OwnedRead,
  executorComputeProvider: "customer" | "operator" = "customer",
) {
  const db = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(db);
  const store = createCloudflareD1OpenTofuControlStore(db);
  const planStore = new D1GitInstallPlanStore(db);
  const defaultProfile = createDefaultRunnerProfiles(1)[0]!;
  const profile = { ...defaultProfile, id: `oci-${"b".repeat(64)}`,
    executorId: "oci.customer.test" };
  const jobs: unknown[] = [];
  let defaultReads = 0;
  const defaultRunner = {
    readCapsuleSourceFiles: async () => {
      defaultReads++;
      return [{ path: "main.tf", text: "terraform {}\n" }];
    },
  };
  const runner = {
    computeProvider: executorComputeProvider, customerOwnerAccountId: "owner",
    sourceSync: async () => { throw new Error("not used"); },
    readCapsuleSourceFiles: async (job: unknown, control: unknown) => {
      jobs.push({ job, control });
      return [{ path: "main.tf", text: "terraform {}\n" }];
    },
  };
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined, role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: store, appOwnershipStore: new D1AppOwnershipStore(db, store),
    gitInstallPlanStore: planStore,
    opentofuRunner: defaultRunner as never,
    runnerProfiles: [defaultProfile, profile],
    opentofuRunnerExecutors: new Map([[profile.executorId, runner as never]]),
    ...(readOwnedCustomerCompatibility ? { readOwnedCustomerCompatibility } : {}),
  });
  const workspaceId = "ws_compat", planId = "gip_1234567890abcdef";
  const sourceId = deterministicInstallSourceId(planId);
  const capsuleId = deterministicInitialCapsuleId(planId);
  const at = new Date().toISOString();
  const url = "https://example.test/repo.git";
  await store.putWorkspace({ id: workspaceId, handle: "compat", displayName: "Compat", type: "personal",
    ownerUserId: "owner", createdAt: at, updatedAt: at });
  const authority = await store.getWorkspaceManagement(workspaceId);
  expect(authority?.managementState).toBe("active");
  await store.putRunnerProfile(profile);
  await store.putSource({ id: sourceId, workspaceId, name: "App", url,
    defaultRef: "main", defaultPath: ".", status: "active", ownerCapsuleId: capsuleId,
    createdByInstallPlanId: planId, createdAt: at, updatedAt: at });
  const snapshotId = "snap_compat";
  const archiveRef = `apps/${capsuleId}/sources/${sourceId}/snapshots/${snapshotId}/source.tar.zst`;
  await store.putSourceSnapshot({ id: snapshotId, origin: "git", workspaceId, sourceId,
    url, ref: "main", resolvedCommit: "a".repeat(40), path: ".", archiveRef,
    archiveDigest: `sha256:${"c".repeat(64)}`, archiveSizeBytes: 100,
    fetchedByRunId: "sync_compat", fetchedAt: at });
  const plan = { id: planId, workspaceId, actorSubject: "owner", createdBy: "owner",
    idempotencyKeyHash: "hash", requestDigest: "digest",
    operation: "install", mode: "attempt", phase: "compiling_install", generation: 4,
    sourceId, sourceSnapshotId: snapshotId, source: { name: "App", url, ref: "main", path: "." },
    options: { runnerProfileId: profile.id }, workspaceManagementAuthority: authority,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(), createdAt: at, updatedAt: at };
  await db.prepare(`insert into git_install_plans
    (id,workspace_id,actor_subject,idempotency_key_hash,request_digest,phase,generation,record_json,created_at,updated_at)
    values (?,?,?,?,?,?,?,?,?,?)`).bind(planId,workspaceId,"owner","hash","digest",plan.phase,4,
      JSON.stringify(plan),at,at).run();
  const suffix = "0011223344556677";
  const result = await operations.createSourceCompatibilityCheck(sourceId, {
    sourceSnapshotId: snapshotId, modulePath: ".",
    installPlanIdentity: { runId: `ccr_${suffix}`, reportId: `caprep_${suffix}`,
      createdBy: `git-install-plan:${planId}:${suffix}` },
  }, { kind: "captured", authority });
  return { result, jobs, defaultReads };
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

test("D1 first install delegates only the selected customer Run identity to its owner", async () => {
  const calls: unknown[] = [];
  const { result, jobs, defaultReads } = await runCompatibilityFixture(async (input) => {
    calls.push(input);
    return [{ path: "main.tf", text: "terraform {}\n" }];
  });
  expect(result.run?.status).toBe("succeeded");
  expect(calls).toHaveLength(1);
  expect(calls[0]).toEqual({ runId: "ccr_0011223344556677", workspaceId: "ws_compat",
    leaseToken: expect.any(String), sourceSnapshotId: "snap_compat" });
  expect(jobs).toEqual([]);
  expect(defaultReads).toBe(0);
});

test("an unavailable customer owner never switches compatibility work to the default Runner", async () => {
  const calls: unknown[] = [];
  const { result, jobs, defaultReads } = await runCompatibilityFixture(async (input) => {
    calls.push(input);
    throw new Error("owner unavailable");
  });
  expect(result.run?.status).toBe("failed");
  expect(calls).toHaveLength(1);
  expect(jobs).toEqual([]);
  expect(defaultReads).toBe(0);
});

test("an operator executor keeps its existing lease path when the customer callback is configured", async () => {
  const calls: unknown[] = [];
  const { result, jobs, defaultReads } = await runCompatibilityFixture(async (input) => {
    calls.push(input);
    throw new Error("customer callback must not run");
  }, "operator");
  expect(result.run?.status).toBe("succeeded");
  expect(calls).toEqual([]);
  expect(jobs).toHaveLength(1);
  expect(defaultReads).toBe(0);
});
