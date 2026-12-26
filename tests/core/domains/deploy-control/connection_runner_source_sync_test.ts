import { expect, test } from "bun:test";
import { createConnectionRunner, type ConnectionRunnerInvocation } from "../../../../core/domains/deploy-control/connection_runner.ts";
import { createDefaultRunnerProfiles } from "../../../../core/domains/deploy-control/runner_profiles.ts";
import type { OpenTofuSourceSyncJob } from "../../../../core/domains/deploy-control/runner_contract.ts";
import { FIXTURE_EXECUTION_EVIDENCE_AUTHORITY as authority } from "../../../helpers/deploy-control/model_fixture.ts";

test("customer SourceSync uses its pinned connection, approval and one OCI dispatch", async () => {
  const ownerAccountId = "user_source_owner";
  const workspaceId = "workspace_source";
  const target = {
    connectionId: "conn_source", ownerAccountId, workspaceId,
    executorId: "oci.customer", imageDigest: authority.executorArtifact.digest,
  };
  const connection = {
    id: target.connectionId, ownerAccountId, scope: "personal" as const,
    provider: "team/cloud", providerSource: "registry.example/team/cloud",
    status: "verified" as const, materialization: "secret" as const,
    envNames: ["CLOUD_TOKEN"], createdAt: "2026-12-17T00:00:00Z",
    updatedAt: "2026-12-17T00:00:00Z", verifiedAt: "2026-12-17T00:00:00Z",
    credentialVerification: { kind: "takosumi.credential-verification@v1" as const,
      verifierId: "team.cloud", capabilities: ["runner.oci.launch"] },
  };
  let current = connection;
  let spendingApproved = true;
  let calls = 0;
  let invocation: ConnectionRunnerInvocation | undefined;
  const host = {
    sourceSyncSupported: true as const,
    imageArtifact: "executorArtifact" as const,
    getConnection: async () => current,
    getOwnership: async () => undefined,
    canRunInWorkspace: async (account: string, workspace: string) =>
      account === ownerAccountId && workspace === workspaceId,
    authorize: async (input: ConnectionRunnerInvocation) => {
      invocation = input;
      return { executionApproved: true, spendingApproved };
    },
    withIsolatedRunner: async <T>(input: ConnectionRunnerInvocation,
      _control: unknown,
      dispatch: (executor: { sourceSync: (job: OpenTofuSourceSyncJob) => Promise<unknown> },
        receipt: {runId: string; profileId: string; imageDigest: string; isolation: "single-run"}) => Promise<T>) => {
      return dispatch({ sourceSync: async () => {
        calls++;
        return { resolvedCommit: "a".repeat(40), archiveDigest: "sha256:" + "b".repeat(64),
          archiveSizeBytes: 1, repositoryModules: { status: "ready", scopePath: ".", modules: [] } };
      } }, { runId: input.runId, profileId: input.profileId,
        imageDigest: input.imageDigest, isolation: "single-run" });
    },
  };
  const created = await createConnectionRunner(target, host);
  const unsupported = await createConnectionRunner(target, {
    ...host, sourceSyncSupported: undefined,
  });
  expect(unsupported.runner.sourceSync).toBeUndefined();
  expect(unsupported.runner.readCapsuleSourceFiles).toBeUndefined();
  expect(created.runner.readCapsuleSourceFiles).toBeUndefined();
  const compatibility = await createConnectionRunner(target, {
    ...host, compatibilityCheckSupported: true,
  });
  expect(compatibility.runner.readCapsuleSourceFiles).toBeFunction();
  const profile = { ...createDefaultRunnerProfiles(1)[0]!,
    id: created.profileId, executorId: target.executorId,
    executionEvidenceAuthority: authority };
  const job: OpenTofuSourceSyncJob = {
    runId: "sync_source_1", workspaceId, sourceId: "source_1",
    runnerProfileId: profile.id, runnerProfile: profile,
    actorAccountId: ownerAccountId, ownerCapsuleId: "cap_reserved_1",
    source: { url: "https://example.test/team/app.git", ref: "main", path: "." },
    archiveRef: "sources/source_1/archive",
  };
  const control = { runLease: { runId: job.runId, leaseToken: "lease_source_1" } };
  const sourceSync = created.runner.sourceSync;
  if (!sourceSync) throw new Error("SourceSync capability missing");
  expect((await sourceSync(job, control)).archiveSizeBytes).toBe(1);
  expect(invocation).toMatchObject({ phase: "source_sync", sourceId: job.sourceId,
    sourceUrl: job.source.url, sourceRef: job.source.ref,
    sourcePath: job.source.path, sourceArchiveRef: job.archiveRef,
    capsuleId: job.ownerCapsuleId, planRunId: job.runId,
    requestedBy: ownerAccountId, profileId: profile.id });
  expect(calls).toBe(1);
  spendingApproved = false;
  await expect(sourceSync({ ...job, runId: "sync_source_2" },
    { runLease: { runId: "sync_source_2", leaseToken: "lease_source_2" } }))
    .rejects.toThrow("unavailable");
  expect(calls).toBe(1);
  spendingApproved = true;
  await expect(sourceSync({ ...job, actorAccountId: "other" }, control))
    .rejects.toThrow("unavailable");
  await expect(sourceSync(job, { runLease: { runId: job.runId, leaseToken: "" } }))
    .rejects.toThrow("unavailable");
  current = { ...connection, updatedAt: "2026-12-18T00:00:00Z" };
  await expect(sourceSync(job, control)).rejects.toThrow("unavailable");
  expect(calls).toBe(1);
});
