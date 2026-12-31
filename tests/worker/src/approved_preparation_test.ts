import { expect, test } from "bun:test";
import { approvedPreparation } from "../../../worker/src/approved_preparation.ts";
import { installSourceSyncEvidence } from "../../../core/domains/install-plans/source-reservation.ts";
import type { StoredGitInstallPlan } from "../../../core/domains/install-plans/store.ts";

test("paid preparation requires the exact, unexpired personal attempt and live original Run", async () => {
  const ws = "ws_test";
  const owner = "account_test";
  const app = "cap_0123456789abcdef";
  const sourceId = "src_0123456789abcdef";
  const runner = "opentofu-default";
  const plan = {
    id:"gip_0123456789abcdef", mode:"attempt", operation:"install", runnerComputeProvider:"operator",
    actorSubject:owner, createdBy:owner, workspaceId:ws, phase:"syncing_source", sourceId,
    requestDigest:"sha256:" + "a".repeat(64), source:{url:"https://example.org/app.git",ref:"main",path:"."},
    options: {runnerProfileId:runner}, expiresAt:new Date(Date.now()+60_000).toISOString(),
    workspaceManagementAuthority:{workspaceId:ws,managementState:"active",managementEpoch:1},
    operatorExecutionReview: {scope:"account",runnerProfileId:runner,runnerPreferenceRevision:2,
      priceReviewId:"prep_"+"a".repeat(64)},
  } as unknown as StoredGitInstallPlan;
  const id = (await installSourceSyncEvidence(plan, sourceId)).runId;
  const source = { id:sourceId, ownerCapsuleId:app, workspaceId:ws, status:"active", createdByInstallPlanId:plan.id };
  const work = { id, workspaceId:ws, status:"running", runnerProfileId:runner, actorAccountId:owner,
    sourceId, ...plan.source, intent:"manual_plan" };
  const workspace = { id:ws, type:"personal", ownerUserId:owner };
  const stale = { revision:2,runnerProfileId:runner };
  const checkId = "ccr_0123456789abcdef";
  const snapshot = { id:"snap_1", sourceId, workspaceId:ws, archiveRef:"apps/app/archive.tar.zst" };
  const check = { ...work,id:checkId,installPlanId:plan.id,sourceSnapshotId:snapshot.id,ownerCapsuleId:app,
    sourceArchiveRef:snapshot.archiveRef, createdBy:"git-install-plan:"+plan.id+":0123456789abcdef" };
  const store = {
    getSourceSyncRun: async()=>work, getCompatibilityCheckRun:async()=>check, getSourceSnapshot:async()=>snapshot,
    getSource:async()=>source, getWorkspace:async()=>workspace, getCapsule:async()=>undefined,
    getRunnerProfile:async()=>({id:runner,executorId:"opentofu.default",lifecycle:{state:"active"},
      availability:{state:"available"}}),
    getWorkspaceManagement:async()=>plan.workspaceManagementAuthority,
  };
  let current=plan;
  const plans={ get:async()=>current, readRunnerPreference:async(account:string,scope?:string)=>
    account===owner && !scope ? stale : {revision:0,runnerProfileId:null} };
  const attempt=(runId:string, action="source_sync", actor=owner, lease=true)=>
    approvedPreparation(store as never, plans as never, async()=>lease, {
      action,runId,runLease:{runId,leaseToken:"fixture-live-lease"},workspaceId:ws,
    },actor);
  expect(await attempt(id)).toMatchObject({workId:plan.id,appId:app,accountId:owner,phase:"source_sync"});
  expect(await attempt(id,"source_sync","other")).toBeUndefined();
  expect(await attempt(id,"source_sync",owner,false)).toBeUndefined();
  workspace.type="shared";
  expect(await attempt(id)).toBeUndefined();
  workspace.type="personal";
  stale.revision++;
  expect(await attempt(id)).toBeUndefined();
  stale.revision--;
  work.id="ssr_other";
  expect(await attempt(work.id)).toBeUndefined();
  current={...plan,phase:"analyzing_compatibility",sourceSnapshotId:snapshot.id};
  expect(await attempt(checkId,"compatibility_check")).toMatchObject({
    phase:"compatibility_check",appId:app,workId:plan.id,
  });
  snapshot.archiveRef="different";
  expect(await attempt(checkId,"compatibility_check")).toBeUndefined();
});
