import { expect, test } from "bun:test";
import { D1GitInstallPlanStore } from "../../../../core/domains/install-plans/d1_store.ts";
import {
  assertImmutableScope, assertTransitionGitInstallPlanInput, InMemoryGitInstallPlanStore,
  publicGitInstallPlan, type GitInstallPlanStore, type StoredGitInstallPlan,
} from "../../../../core/domains/install-plans/store.ts";
import {
  deterministicInitialCapsuleId, deterministicInstallSourceId, deterministicPlanRunId,
} from "../../../../core/domains/install-plans/source-reservation.ts";
import { InMemoryOpenTofuControlStore } from "../../../../core/domains/deploy-control/store.ts";
import { createCloudflareD1OpenTofuControlStore, ensureD1OpenTofuLedgerSchema }
  from "../../../../worker/src/d1_opentofu_store.ts";
import { SqliteFakeD1 } from "../../../helpers/deploy-control/sqlite_fake_d1.ts";

const workspaceId = "ws_retry", actor = "owner", planId = "gip_0123456789abcdef";
const profileId = "oci_customer";
const authority = { workspaceId, managementState: "active" as const, managementEpoch: 1 };
const digest = `sha256:${"a".repeat(64)}`;
const archiveDigest = `sha256:${"b".repeat(64)}`;

function failedAttempt(): StoredGitInstallPlan {
  const at = new Date().toISOString();
  return {
    id: planId, workspaceId, workspaceManagementAuthority: authority,
    actorSubject: actor, createdBy: actor, idempotencyKeyHash: "key_retry",
    requestDigest: "request_retry", operation: "install", mode: "attempt",
    phase: "failed", generation: 5, createdAt: at, updatedAt: at, completedAt: at,
    expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
    diagnostic: { code: "install_module_inspection_failed", message: "Inspection did not finish." },
    source: { name: "App", url: "https://example.test/repo.git", ref: "main", path: "." },
    sourceId: deterministicInstallSourceId(planId), sourceSyncRunId: "ssr_original",
    sourceSnapshotId: "snap_original", compatibilityCheckRunId: `ccr_${"1".repeat(16)}`,
    compatibilityReportId: `caprep_${"1".repeat(16)}`, compatibilityRequestDigest: `sha256:${"1".repeat(64)}`,
    capsule: { name: "App", environment: "production" },
    options: { runnerProfileId: profileId, modulePath: "." },
    runnerComputeProvider: "customer", customerApprovalRequired: true,
    customerPreparationConsent: { phase: "source_preparation", scope: "workspace",
      preferenceScope: "account", actorAccountId: actor, workspaceId, runnerProfileId: profileId,
      runnerPreferenceRevision: 8, registrationId: "reg_1", registrationRevision: 2,
      connectionId: "conn_1", connectionRevision: digest },
  };
}

function retry(current: StoredGitInstallPlan, at: string, suffix: string, revision: number): StoredGitInstallPlan {
  const {
    completedAt: _completedAt, diagnostic: _diagnostic,
    compatibilityCheckRunId: _runId, compatibilityReportId: _reportId,
    compatibilityRequestDigest: _requestDigest, ...retained
  } = current;
  return {
    ...retained, phase: "compiling_install", generation: current.generation + 1, updatedAt: at,
    customerPreparationConsent: { ...current.customerPreparationConsent!, runnerPreferenceRevision: revision },
    customerInspectionRetry: { generation: current.generation + 1,
      previousRunId: `ccr_${suffix}`, previousReportId: `caprep_${suffix}`,
      originalPreferenceRevision: current.customerInspectionRetry?.originalPreferenceRevision ?? 8,
      archiveDigest },
  };
}

async function fixture(kind: "memory" | "d1", initial = failedAttempt()) {
  const at = new Date().toISOString();
  const workspace = { id: workspaceId, handle: "retry", displayName: "Retry", type: "personal" as const,
    ownerUserId: actor, createdAt: at, updatedAt: at };
  let store: GitInstallPlanStore;
  if (kind === "memory") {
    const control = new InMemoryOpenTofuControlStore();
    await control.putWorkspace(workspace);
    store = new InMemoryGitInstallPlanStore(control);
  } else {
    const db = new SqliteFakeD1();
    await ensureD1OpenTofuLedgerSchema(db);
    const control = createCloudflareD1OpenTofuControlStore(db);
    await control.putWorkspace(workspace);
    store = new D1GitInstallPlanStore(db);
  }
  expect((await store.create(initial, authority)).status).toBe("created");
  return { store, initial };
}

for (const kind of ["memory", "d1"] as const) {
  test(`${kind} keeps the first preparation and commits one current selection when returning to Install`, async () => {
    const { completedAt: _done, diagnostic: _failure, ...inspected } = failedAttempt();
    const { initial, store } = await fixture(kind, {
      ...inspected, phase: "awaiting_input", awaitingInput: "inputs", installModulePath: ".",
    });
    const consent = {
      ...initial.customerPreparationConsent!, phase: "plan_apply" as const, runnerPreferenceRevision: 10,
      capsuleId: deterministicInitialCapsuleId(planId), planRunId: deterministicPlanRunId(planId),
      confirmedGeneration: initial.generation,
    };
    const { awaitingInput: _wait, expiresAt: _expiry, ...ready } = initial;
    const at = new Date().toISOString();
    const next: StoredGitInstallPlan = { ...ready, generation: initial.generation + 1, updatedAt: at,
      phase: "creating_capsule", creationAttempted: true, customerPlanApplyConsent: consent };
    const input = { id: planId, expectedPhase: "awaiting_input" as const,
      expectedGeneration: initial.generation, at, plan: next, expectedWorkspaceManagementAuthority: authority };
    for (const changed of [
      { sourceSnapshotId: "other" }, { sourceSyncRunId: "other" }, { installModulePath: "other" },
      { compatibilityReportId: "other" }, { compatibilityCheckRunId: "other" },
      { customerPlanApplyConsent: { ...consent, runnerPreferenceRevision: 7 } },
      { customerPlanApplyConsent: { ...consent, registrationRevision: 3 } },
      { customerPlanApplyConsent: { ...consent, connectionId: "other" } },
      { customerPlanApplyConsent: { ...consent, confirmedGeneration: initial.generation - 1 } },
      { customerPreparationConsent: { ...initial.customerPreparationConsent!, runnerPreferenceRevision: 10 } },
    ]) {
      expect(() => assertTransitionGitInstallPlanInput(initial, { ...input, plan: { ...next, ...changed } }))
        .toThrow("immutable request scope changed");
    }
    expect((await store.transitionUnleased(input)).status).toBe("updated");
    expect((await store.transitionUnleased(input)).status).toBe("conflict");
    const saved = (await store.get(planId))!;
    expect(saved.customerPreparationConsent?.runnerPreferenceRevision).toBe(8);
    expect(saved.customerPlanApplyConsent?.runnerPreferenceRevision).toBe(10);
    expect(publicGitInstallPlan(saved)).not.toHaveProperty("customerPlanApplyConsent");
    expect(() => assertImmutableScope(saved, { ...saved,
      customerPlanApplyConsent: { ...consent, runnerPreferenceRevision: 11 } }))
      .toThrow("immutable request scope changed");
  });

  test(`${kind} permits only a fresh customer inspection on the original snapshot`, async () => {
    const { store, initial } = await fixture(kind);
    const at = new Date(Date.now() + 1_000).toISOString();
    const next = retry(initial, at, "1".repeat(16), 9);
    const input = { id: planId, expectedPhase: "failed" as const, expectedGeneration: initial.generation,
      at, expectedWorkspaceManagementAuthority: authority, plan: next };
    expect(() => assertTransitionGitInstallPlanInput(initial, input)).not.toThrow();
    expect((await store.transitionUnleased(input)).status).toBe("updated");
    expect(await store.get(planId)).toEqual(next);
    expect(publicGitInstallPlan(next)).not.toHaveProperty("customerInspectionRetry");
    expect(() => assertImmutableScope(next, { ...next, customerInspectionRetry: undefined }))
      .toThrow("immutable request scope changed");
    const claimed = await store.claimReconcile({ id: planId, expectedGeneration: next.generation,
      leaseToken: "lease_retry", claimedAt: new Date(Date.now() + 1_500).toISOString(),
      leaseExpiresAt: new Date(Date.now() + 31_500).toISOString(),
      expectedWorkspaceManagementAuthority: authority });
    expect(claimed.status).toBe("claimed");
    if (claimed.status !== "claimed") return;
    const failedAgain = { ...claimed.claim.plan, phase: "failed" as const,
      diagnostic: { code: "generic_opentofu_compatibility_analysis_failed", message: "Retry failed." },
      completedAt: new Date().toISOString(), compatibilityCheckRunId: `ccr_${"2".repeat(16)}`,
      compatibilityReportId: `caprep_${"2".repeat(16)}`, compatibilityRequestDigest: `sha256:${"2".repeat(64)}` };
    expect((await store.completeReconcile({ id: planId,
      expectedGeneration: claimed.claim.plan.generation, leaseToken: claimed.claim.leaseToken,
      plan: failedAgain })).status).toBe("completed");
    const later = new Date(Date.now() + 2_000).toISOString();
    const second = retry(failedAgain, later, "2".repeat(16), 10);
    expect((await store.transitionUnleased({ id: planId, expectedPhase: "failed",
      expectedGeneration: failedAgain.generation, at: later,
      expectedWorkspaceManagementAuthority: authority, plan: second })).status).toBe("updated");
    expect(second.customerInspectionRetry).toMatchObject({ originalPreferenceRevision: 8,
      previousRunId: `ccr_${"2".repeat(16)}` });
    expect(second.expiresAt).toBe(initial.expiresAt);
    expect(second.sourceSnapshotId).toBe(initial.sourceSnapshotId);
  });
}

test("the retry transition rejects a broader payer, source, authority or old work", () => {
  const current = failedAttempt();
  const at = new Date(Date.now() + 1_000).toISOString();
  const next = retry(current, at, "1".repeat(16), 8);
  const input = { id: planId, expectedPhase: "failed" as const, expectedGeneration: current.generation,
    at, expectedWorkspaceManagementAuthority: authority, plan: next };
  for (const altered of [
    { ...input, expectedWorkspaceManagementAuthority: undefined },
    { ...input, lease: { token: "other", expiresAt: at } },
    { ...input, plan: { ...next, expiresAt: new Date(Date.now() + 2 * 60 * 60_000).toISOString() } },
    { ...input, plan: { ...next, source: { ...next.source, url: "https://other.test/repo.git" } } },
    { ...input, plan: { ...next, customerPreparationConsent: {
      ...next.customerPreparationConsent!, registrationId: "other" } } },
    { ...input, plan: { ...next, customerInspectionRetry: {
      ...next.customerInspectionRetry!, previousRunId: `ccr_${"9".repeat(16)}` } } },
    { ...input, plan: { ...next, capsuleId: "cap_existing" } },
    { ...input, plan: { ...next, customerInspectionRetry: undefined } },
  ]) expect(() => assertTransitionGitInstallPlanInput(current, altered)).toThrow();
  for (const forbidden of [
    { ...current, compatibilityCheckRunId: undefined },
    { ...current, compatibilityReportId: undefined },
    { ...current, compatibilityRequestDigest: `sha256:${"3".repeat(64)}` },
    { ...current, runnerComputeProvider: "operator" as const },
    { ...current, operation: "revision" as const, revision: {} as never },
    { ...current, delegateCapsuleId: "cap_delegate" },
    { ...current, capsuleId: "cap_existing" },
    { ...current, diagnostic: { code: "plan_run_failed", message: "Do not retry Apply." } },
  ]) expect(() => assertTransitionGitInstallPlanInput(forbidden, {
    ...input, plan: retry(forbidden, at, "1".repeat(16), 8),
  })).toThrow();
});
