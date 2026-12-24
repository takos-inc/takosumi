import { createCloudflareD1OpenTofuControlStore } from "../../core/adapters/storage/control-d1/store.ts";
import { D1AppOwnershipStore } from "../../core/domains/app-ownership/store.ts";
import { ObjectKeyArtifactReferenceAllocator } from "../../core/adapters/storage/artifact-references.ts";
import { OpenTofuController, createConnectionRunner, createDefaultRunnerProfiles, type OpenTofuRunner } from "../../core/domains/deploy-control/mod.ts";
import type { BillingExtensionFactoryResult } from "takosumi-contract/billing";
import type { CloudflareWorkerEnv } from "../../worker/src/bindings.ts";
import type { OpenTofuControlStore } from "../../core/domains/deploy-control/store.ts";

const authority = {
  controllerArtifact: { digest: `sha256:${"a".repeat(64)}`, immutable: true },
  runnerArtifact: { digest: `sha256:${"b".repeat(64)}`, immutable: true },
  executorArtifact: { digest: `sha256:${"c".repeat(64)}`, immutable: true },
} as const;

export const ownerAccountId = "user_test";
export const workspaceId = "workspace_test";
const executorId = "oci.host";
const connectionId = "conn_existing";
const time = "2026-12-17T00:00:00Z";
export const cases = ["customer", "operator"] as const;
export const planId = (provider: typeof cases[number]) => "next_runner_" + provider + "_v1";

async function prepareApp(store: OpenTofuControlStore, name: typeof cases[number], runnerId: string) {
  const dates = { createdAt: time, updatedAt: time };
  const projectId = "project_next";
  const sourceId = "src_" + name;
  const capsuleId = "cap_" + name;
  const snapshotId = "snap_" + name;
  const installConfigId = "cfg_" + name;
  const url = "https://example.invalid/never-fetched.git";
  if (!await store.getWorkspace(workspaceId)) await store.putWorkspace({
    id: workspaceId, handle: "next-rehearsal", displayName: "Next rehearsal",
    type: "personal", ownerUserId: ownerAccountId, ...dates,
  });
  await store.putProject({ id: projectId, workspaceId, name: "Next", slug: "next", projectJson: {}, ...dates });
  await store.putSource({ id: sourceId, workspaceId, name, url, defaultRef: "main", defaultPath: ".",
    status: "active", hookSecretHash: "no-webhook", autoSync: false, ...dates });
  const capsule = { id: capsuleId, workspaceId, projectId, name, slug: name, sourceId, installConfigId,
    environment: "preview", currentStateGeneration: 0, status: "pending" as const, ...dates };
  const result = await store.createCapsuleInitialAuthority({
    capsule, installConfig: { id: installConfigId, workspaceId, name, runnerId,
      variableMapping: {}, outputAllowlist: {}, policy: {}, ...dates },
    providerBindingSet: { id: "bindings_" + name, workspaceId, capsuleId,
      environment: capsule.environment, bindings: [], ...dates },
  });
  if (result.status !== "created" && result.status !== "replayed") throw new Error("runner_rehearsal_conflict");
  await store.putSourceSnapshot({ id: snapshotId, origin: "git", workspaceId, sourceId, url, ref: "main", path: ".",
    resolvedCommit: "abcdef0123456789abcdef0123456789abcdef01", archiveSizeBytes: 1024,
    archiveRef: `workspaces/${workspaceId}/sources/${sourceId}/snapshots/${snapshotId}/source.tar.zst`,
    archiveDigest: `sha256:${"d".repeat(64)}`, fetchedByRunId: "next_sync_" + name, fetchedAt: time });
  return capsule;
}

/** Dedicated rehearsal D1 only. No actual repository, cloud job, credential or payment. */
export async function openRunnerRehearsal(
  env: Pick<CloudflareWorkerEnv, "TAKOSUMI_CONTROL_DB">, initialize: boolean,
  ports: BillingExtensionFactoryResult,
  onPlan?: (runId: string, leaseToken: string) => Promise<void>,
  schemaMode: "bootstrap" | "verify-bootstrap" = "bootstrap",
  onQueuedPlan?: (runId:string, cause?: "controller_retry" | "approval_received")=>Promise<void>,
) {
  const store = createCloudflareD1OpenTofuControlStore(env.TAKOSUMI_CONTROL_DB, { schemaMode });
  const ownership = new D1AppOwnershipStore(env.TAKOSUMI_CONTROL_DB, store);
  if (initialize && !await store.getConnection(connectionId)) await store.putConnection({
    id: connectionId, ownerAccountId, scope: "personal", provider: "team/cloud",
    providerSource: "registry.example/team/cloud", status: "verified", materialization: "secret",
    envNames: [], createdAt: time, updatedAt: time, verifiedAt: time,
    credentialVerification: { kind: "takosumi.credential-verification@v1", verifierId: "fixture",
      capabilities: ["runner.oci.launch"] },
  });
  const launches: string[] = [];
  const profiles = [...createDefaultRunnerProfiles(1)];
  const executors = new Map<string, OpenTofuRunner>();
  for (const computeProvider of cases) {
    const key = executorId + "." + computeProvider;
    const { profileId, runner } = await createConnectionRunner({
      ownerAccountId, workspaceId, connectionId, computeProvider, executorId: key, imageDigest: authority.runnerArtifact.digest,
    }, {
      getConnection: (id) => store.getConnection(id),
      getOwnership: (id) => ownership.getOwnership(id),
      canRunInWorkspace: async (account, workspace) => account === ownerAccountId && workspace === workspaceId,
      authorize: async () => ({ executionApproved: true, spendingApproved: true }),
      withIsolatedRunner: async (input, _control, dispatch) => {
        launches.push(computeProvider);
        const hash = "sha256:" + "7".repeat(64);
        return await dispatch({
          plan: async () => {
            if (onPlan) {
              if (!_control.runLease || _control.runLease.runId !== input.runId) throw new Error("missing trial lease");
              await onPlan(input.runId, _control.runLease.leaseToken);
            }
            return { planDigest: hash, planArtifact: { kind: "runner-local", ref: "fixture-plan", digest: hash } };
          },
          apply: async () => { throw new Error("No mutation in this rehearsal"); },
        }, { runId: input.runId, profileId: input.profileId, imageDigest: input.imageDigest, isolation: "single-run" });
      },
    });
    profiles.push({ ...profiles[0]!, id: profileId, executorId: key, executionEvidenceAuthority: authority });
    executors.set(key, runner);
    if (initialize && !await store.getPlanRun(planId(computeProvider))) {
      const capsule = await prepareApp(store, computeProvider, profileId);
      await ownership.initializeOwnershipIfMissing({ capsuleId: capsule.id, ownerAccountId, ownershipEpoch: 1,
        managementState: "active", managementEpoch: 1, storageRoot: "apps/" + capsule.id });
    }
  }
  const decisions: { provider: string; reasons: readonly string[] }[] = [];
  const controller = new OpenTofuController({
    store, appOwnership: ownership, runnerProfiles: profiles, runnerExecutors: executors,
    ...ports, billingEnforcementRequired: true,
    quotaPolicy: {
      async evaluatePlanQuota(ctx) {
        const decision = await ports.quotaPolicy!.evaluatePlanQuota(ctx);
        if (ctx.phase === "before-plan") decisions.push({ provider: ctx.capsuleId, reasons: decision.reasons });
        return decision;
      },
    },
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(), executionEvidenceAuthority: authority,
    enqueueRun: async dispatch => { if (dispatch.action==="plan") await onQueuedPlan?.(dispatch.runId, dispatch.cause); },
  });
  return { controller, launches, store, decisions };
}
