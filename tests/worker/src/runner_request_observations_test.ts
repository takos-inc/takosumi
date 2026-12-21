import { expect, test } from "bun:test";
import { auditEvent } from "../../../core/domains/deploy-control/audit_events.ts";
import { ensureD1OpenTofuLedgerSchema, verifyD1OpenTofuLedgerSchemaPredeployed } from "../../../worker/src/d1_opentofu_store.ts";
import { SqliteFakeD1 } from "../../helpers/deploy-control/sqlite_fake_d1.ts";
import { readCancelledRunnerPlan, readFailedRunnerApply, readFailedRunnerPlan, readRunnerRequests, recordRunnerRequest, runnerObservationReady } from "../../../worker/src/runner-request-observations.ts";

const execution = {
  workspaceId:"ws", capsuleId:"app", runnerProfileId:"profile", planRunId:"plan", applyRunId:"apply",
  authorized:true, funding:"official",
};
const lease = { runId:"plan", leaseToken:"private-plan-lease" };
const applyLease = { runId:"apply", leaseToken:"private-apply-lease" };
const plan = {action:"plan",startedAt:1000,durationMs:20,attemptId:"attempt-1"} as const;
const apply = {action:"apply",startedAt:2000,durationMs:40,attemptId:"attempt-2"} as const;
async function fixture(selfManaged = false) {
  const db = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(db,{throughMigrationVersion:80});
  const base = {workspaceId:"ws", capsuleId:"app", runnerProfileId:"profile",status:"running"};
  const row = {...base,id:"plan",executionInputsDigest:"inputs",runnerAssignment:{
    runnerProfileId:"profile",executorId:"executor",selfManaged,
  }};
  for (const [run,auth] of [[row,lease],[{...base,id:"apply",planRunId:"plan"},applyLease]] as const)
    await db.prepare("insert into runs(id,space_id,installation_id,type,status,lease_token,run_json) values(?,'ws','app',?,'running',?,?)")
      .bind(run.id,run.id,auth.leaseToken,JSON.stringify(run)).run();
  await ensureD1OpenTofuLedgerSchema(db);
  return db;
}
async function done(db:SqliteFakeD1,run:string) {
  await db.prepare(`update runs set status='succeeded',lease_token=null,
    run_json=json_set(run_json,'$.status','succeeded') where id=?`).bind(run).run();
  if (run==="apply") await db.prepare("update runs set run_json=json_set(run_json,'$.appliedApplyRunId','apply') where id='plan'").run();
}

test("v81 authenticates physical shape and leaves historical runs unmeasured",async()=>{
  const db = await fixture();
  await verifyD1OpenTofuLedgerSchemaPredeployed(db);
  expect(await db.prepare("select count(*) n from runner_request_observations").first()).toEqual({n:0});
  await db.exec("alter table runner_request_observations drop column disputed");
  await expect(verifyD1OpenTofuLedgerSchemaPredeployed(db)).rejects.toThrow();
});

test("D1 isolates the original lease, funding and approved plan through settlement",async()=>{
  const db = await fixture();
  expect(await runnerObservationReady(db,execution,"admit")).toBe(true);
  expect(await runnerObservationReady(db,execution,"apply")).toBe(false);
  expect(await recordRunnerRequest(db,{...lease,leaseToken:"wrong"},"plan",plan)).toBe(false);
  expect(await recordRunnerRequest(db,applyLease,"plan",apply)).toBe(false);
  expect(await recordRunnerRequest(db,lease,"plan",plan)).toBe(true);
  expect(await recordRunnerRequest(db,lease,"plan",plan)).toBe(true);
  await done(db,"plan");
  expect(await runnerObservationReady(db,execution,"apply")).toBe(true);
  expect(await recordRunnerRequest(db,lease,"plan",plan)).toBe(false);
  expect(await recordRunnerRequest(db,applyLease,"plan",apply)).toBe(true);
  expect(await readRunnerRequests(db,execution)).toBeNull();
  await done(db,"apply");
  const expected=[
    {runId:"plan",action:"plan",startedAt:1000,durationMs:20},
    {runId:"apply",action:"apply",startedAt:2000,durationMs:40},
  ];
  expect(await readRunnerRequests(db,execution)).toEqual(expected);
  for(const patch of [{workspaceId:"other"},{runnerProfileId:"other"},{capsuleId:"other"},{funding:"self"},{authorized:false},{applyRunId:"plan"}])
    expect(await readRunnerRequests(db,{...execution,...patch})).toBeNull();
  const rows = await db.prepare("select * from runner_request_observations").all();
  expect(JSON.stringify(rows.results)).not.toContain("lease");
  await db.prepare("update runs set run_json=json_set(run_json,'$.executionInputsDigest','changed') where id='plan'").run();
  expect(await readRunnerRequests(db,execution)).toBeNull();
});
test("self-managed, overlapping and disputed observations cannot become an official measurement",async()=>{
  expect(await recordRunnerRequest(await fixture(true),lease,"plan",plan)).toBe(false);
  for(const conflict of [true,false]){
    const db = await fixture();
    expect(await recordRunnerRequest(db,lease,"plan",plan)).toBe(true);
    if(conflict){
      expect(await recordRunnerRequest(db,lease,"plan",{...plan,attemptId:"other"})).toBe(false);
      expect(await recordRunnerRequest(db,lease,"plan",plan)).toBe(false);
    }
    await done(db,"plan");
    expect(await recordRunnerRequest(db,applyLease,"plan",{...apply,startedAt:conflict?2000:1019})).toBe(true);
    await done(db,"apply");
    expect(await readRunnerRequests(db,execution)).toBeNull();
  }
});

test("only a committed projection failure with matching State and capture history can settle", async () => {
  const db = await fixture();
  expect(await recordRunnerRequest(db,lease,"plan",plan)).toBe(true);
  await done(db,"plan");
  expect(await recordRunnerRequest(db,applyLease,"plan",apply)).toBe(true);
  await done(db,"apply");
  const projection = {type:"apply.output_projection_failed",data:{stateVersionId:"committed"}};
  const pending = {type:"billing.capture.pending"};
  const completed = {type:"billing.capture.completed"};
  async function read(events:unknown, state = "committed") {
    await db.prepare(`update runs set status='failed',run_json=json_set(run_json,'$.status','failed',
      '$.stateVersionId',?,'$.auditEvents',json(?)) where id='apply'`).bind(state,JSON.stringify(events)).run();
    return readRunnerRequests(db,execution);
  }
  expect(await read([pending])).toBeNull();
  expect(await read([projection])).toBeNull();
  expect(await read([projection,pending],"another")).toBeNull();
  expect(await read([projection,pending])).toHaveLength(2);
  expect(await read([projection,pending,completed])).toHaveLength(2);
  await db.prepare("update runs set lease_token='busy' where id='apply'").run();
  expect(await read([projection,pending])).toBeNull();
});

test("Apply requires the same closed Plan evidence as settlement", async () => {
  const invalid = [
    "update runner_request_observations set plan_id='other'",
    "update runner_request_observations set started_at=" + (Date.now() + 60000),
    "update runs set lease_token='still-held' where id='plan'",
    ...["id", "workspaceId", "capsuleId", "status"].map(field =>
      "update runs set run_json=json_set(run_json,'$." + field + "','other') where id='plan'"),
  ];
  for (const sql of invalid) {
    const db = await fixture();
    expect(await recordRunnerRequest(db, lease, "plan", plan)).toBe(true);
    await done(db, "plan");
    expect(await runnerObservationReady(db, execution, "apply")).toBe(true);
    await db.exec(sql);
    expect(await runnerObservationReady(db, execution, "apply"), sql).toBe(false);
  }
});

test("only a terminal never-started official Plan confirms cancellation",async()=>{
  const request={workspaceId:"ws",planRunId:"plan",phase:"cancelled"} as const;
  async function cancel(db:SqliteFakeD1){
    await db.exec(`update runs set status='cancelled',lease_token=null,
      run_json=json_set(run_json,'$.status','cancelled','$.finishedAt',2500,
        '$.auditEvents',json('[{"type":"plan.cancelled","at":2500}]')) where id='plan'`);
  }
  const db=await fixture();
  expect(await readCancelledRunnerPlan(db,request)).toBeNull();
  await cancel(db);
  expect(await readCancelledRunnerPlan(db,request)).toEqual({
    workspaceId:"ws",planRunId:"plan",capsuleId:"app",runnerProfileId:"profile",
    state:"cancelled-before-start",cancelledAt:2500,
  });
  for(const patch of [{workspaceId:"other"},{planRunId:"other"},{funding:"official"}])
    expect(await readCancelledRunnerPlan(db,{...request,...patch})).toBeNull();
  for(const sql of [
    "update runs set lease_token='busy'",
    "update runs set run_json=json_set(run_json,'$.startedAt',1000)",
    "update runs set run_json=json_set(run_json,'$.appliedApplyRunId','apply')",
    "update runs set run_json=json_set(run_json,'$.auditEvents',json('[]'))",
    "update runs set run_json=json_set(run_json,'$.auditEvents',json('[{\"type\":\"plan.started\"},{\"type\":\"plan.cancelled\",\"at\":2500}]'))",
  ]){
    const other=await fixture();
    await cancel(other);
    await other.exec(sql);
    expect(await readCancelledRunnerPlan(other,request)).toBeNull();
  }
  const used=await fixture();
  expect(await recordRunnerRequest(used,lease,"plan",plan)).toBeTrue();
  await cancel(used);
  expect(await readCancelledRunnerPlan(used,request)).toBeNull();
  const own=await fixture(true);
  await cancel(own);
  expect(await readCancelledRunnerPlan(own,request)).toBeNull();
});

test("scoped observation verifies the original Workspace in the lease write", async () => {
  const db = await fixture();
  expect(await recordRunnerRequest(db, lease, "plan", plan, "other")).toBe(false);
  expect(await db.prepare("select count(*) n from runner_request_observations").first()).toEqual({ n: 0 });
  expect(await recordRunnerRequest(db, lease, "plan", plan, "ws")).toBe(true);
});

test("only one confirmed OpenTofu Plan failure before Apply proves the unmeasured attempt", async () => {
  const request = {workspaceId:"ws",planRunId:"plan",phase:"failed-plan"} as const;
  const db = await fixture();
  const read = () => readFailedRunnerPlan(db,request);
  expect(await read()).toBeNull();
  const failed = {
    id:"plan",workspaceId:"ws",capsuleId:"app",status:"failed",operation:"update",
    runnerProfileId:"profile",executionInputsDigest:"inputs",
    runnerAssignment:{runnerProfileId:"profile",executorId:"executor",selfManaged:false},
    startedAt:1000,finishedAt:2500,updatedAt:2500,
    auditEvents:[
      auditEvent("plan","plan.requested",500,{runnerProfileId:"profile"}),
      auditEvent("plan","plan.policy_evaluated",500,{status:"passed"}),
      auditEvent("plan","plan.started",1000),
      auditEvent("plan","plan.failed",2500,{message:"private failure detail"}),
    ],
    diagnostics:[{severity:"error",code:"opentofu_plan_failed",message:"private failure detail"}],
  };
  async function write(target:SqliteFakeD1, patch:Record<string,unknown> = {}) {
    await target.prepare("update runs set status='failed',lease_token=null,run_json=? where id='plan'")
      .bind(JSON.stringify({...failed,...patch})).run();
  }
  await write(db);
  // Even a separate running Apply without a marker on the Plan rules it out.
  expect(await read()).toBeNull();
  await db.exec("delete from runs where id='apply'");
  expect(await read()).toEqual({
    workspaceId:"ws",planRunId:"plan",capsuleId:"app",runnerProfileId:"profile",
    state:"failed-before-apply",startedAt:1000,finishedAt:2500,
  });
  expect(await readCancelledRunnerPlan(db,{...request,phase:"cancelled"})).toBeNull();
  for (const patch of [{workspaceId:"other"},{planRunId:"other"},{funding:"official"}])
    expect(await readFailedRunnerPlan(db,{...request,...patch})).toBeNull();
  await db.exec("update runs set lease_token='busy'");
  expect(await read()).toBeNull();
  const [requested,passed,started,ended] = failed.auditEvents;
  for (const patch of [
    {id:"other"},{workspaceId:"other"},{capsuleId:"other"},{status:"running"},{operation:"destroy"},
    {executionInputsDigest:""},{runnerProfileId:"other"},{appliedApplyRunId:"apply"},
    {pendingAutoApplyRunId:"apply"},{applyRunId:"apply"},{stateVersionId:"state"},{approval:{}},{planArtifact:{}},{planDigest:"digest"},
    ...[{selfManaged:true},{selfManaged:0},{executorId:""},{runnerProfileId:"other"}]
      .map(fields => ({runnerAssignment:{...failed.runnerAssignment,...fields}})),
    {diagnostics:[]},{diagnostics:[{severity:"error",code:"run_deadline_exceeded"}]},
    {diagnostics:[...failed.diagnostics,{severity:"warning",code:"run_deadline_exceeded"}]},
    {startedAt:undefined},{updatedAt:2501},{finishedAt:2501,updatedAt:2501},
    {auditEvents:[requested,passed,ended]},{auditEvents:[requested,passed,started,started,ended]},
    {auditEvents:[requested,passed,ended,started]},
    {auditEvents:[requested,passed,{...started,at:999},ended]},
    {auditEvents:[requested,passed,started,{...ended,id:"other:plan.failed:2500"}]},
    {auditEvents:[requested,passed,started,{...ended,type:"plan.cancelled"}]},
    ...[900,1000,Date.now()+60000].map(time => ({
      finishedAt:time,updatedAt:time,auditEvents:[requested,passed,started,auditEvent("plan","plan.failed",time)],
    })),
  ]) {
    await write(db,patch);
    expect(await read(),JSON.stringify(patch)).toBeNull();
  }
  const measured = await fixture();
  await measured.exec("delete from runs where id='apply'");
  expect(await recordRunnerRequest(measured,lease,"plan",plan)).toBeTrue();
  await write(measured);
  expect(await readFailedRunnerPlan(measured,request)).toBeNull();
  await measured.exec("update runner_request_observations set run_id='other',disputed=1");
  expect(await readFailedRunnerPlan(measured,request)).toBeNull();
});

test("a provider failure retaining State must match the sole measured Plan and its historical payer", async () => {
  const db = await fixture();
  const request = {workspaceId:"ws",planRunId:"plan",phase:"failed-apply"} as const;
  const read = () => readFailedRunnerApply(db,request);
  expect(await recordRunnerRequest(db,lease,"plan",plan)).toBeTrue();
  await done(db,"plan");
  const common = {workspaceId:"ws",capsuleId:"app",runnerProfileId:"profile",operation:"create",createdBy:"payer"};
  const digest = "sha256:" + "a".repeat(64);
  const artifact = {digest,immutable:true};
  const billing = {identityVersion:1,capsuleId:"app",payerAccountId:"payer",blocked:false};
  const reviewed = {
    ...common,id:"plan",status:"succeeded",runnerAssignment:{runnerProfileId:"profile",executorId:"executor",selfManaged:false},
    executionInputsDigest:"inputs",appliedApplyRunId:"apply",planDigest:digest,planArtifact:{digest},
    sourceDigest:digest,variablesDigest:digest,policyDecisionDigest:digest,policy:{status:"passed"},
    capsuleContext:{workspaceId:"ws",capsuleId:"app",environment:"test"},
    capsuleCurrentStateVersionId:null,baseStateGeneration:0,startedAt:800,finishedAt:1500,
    auditEvents:[
      auditEvent("plan","plan.requested",500,{runnerProfileId:"profile"}),
      auditEvent("plan","plan.policy_evaluated",500,{status:"passed"}),
      auditEvent("plan","plan.started",800),
      auditEvent("plan","plan.policy_evaluated",1500,{policyDecisionDigest:digest,status:"passed",billing}),
      auditEvent("plan","plan.completed",1500,{planDigest:digest,planArtifactDigest:digest}),
    ],
  };
  const evidence = {
    format:"takosumi.run-execution-evidence/v1",runId:"apply",planRunId:"plan",action:"apply",
    outcome:"provider_failed_state_persisted",commit:{stateVersionId:"state"},
    receipt:{operationId:"apply",version:1,fence:1},committedAt:new Date(2400).toISOString(),
    plan:{digest,artifactDigest:digest},authority:{runnerProfileId:"profile",executorId:"executor",
      runnerArtifact:artifact,executorArtifact:artifact,controllerArtifact:artifact,providerArtifacts:[]},
  };
  const failed = {
    ...common,id:"apply",planRunId:"plan",status:"failed",stateVersionId:"state",
    expected:{planRunId:"plan",capsuleId:"app",currentStateVersionId:null,runnerProfileId:"profile",
      sourceDigest:digest,variablesDigest:digest,policyDecisionDigest:digest,planDigest:digest,planArtifactDigest:digest},
    startedAt:2000,updatedAt:2500,finishedAt:2500,executionEvidence:evidence,
    auditEvents:[
      auditEvent("apply","apply.queued",1600,{planRunId:"plan",runnerProfileId:"profile"}),
      auditEvent("apply","apply.started",2000),
      auditEvent("apply","apply.provider_installation_evaluated",2500),
      auditEvent("apply","apply.failed",2500,{providerDispatched:true,providerApplySucceeded:false,
        statePersistence:"persisted",stateVersionId:"state"}),
    ],
  };
  async function write(patchPlan = {},patchApply = {}) {
    for (const run of [{...reviewed,...patchPlan},{...failed,...patchApply}])
      await db.prepare("update runs set status=?,lease_token=null,run_json=? where id=?")
        .bind(run.status,JSON.stringify(run),run.id).run();
  }
  await write();
  expect(await read()).toBeNull();
  await db.prepare(`insert into state_versions
    (id,space_id,installation_id,environment,generation,object_key,digest,created_by_run_id,created_at)
    values ('state','ws','app','test',1,'key',?,'apply',?)`).bind(digest,new Date(2500).toISOString()).run();
  expect(await read()).toEqual({
    workspaceId:"ws",planRunId:"plan",capsuleId:"app",runnerProfileId:"profile",state:"provider-failed-with-state",
    startedAt:1000,finishedAt:2500,applyRunId:"apply",stateVersionId:"state",billingSubjectId:"payer",
  });
  for (const fields of [{workspaceId:"other"},{planRunId:"other"},{applyRunId:"apply"}])
    expect(await readFailedRunnerApply(db,{...request,...fields})).toBeNull();
  for (const patch of [
    {appliedApplyRunId:"other"},{runnerAssignment:{...reviewed.runnerAssignment,selfManaged:true}},
    {executionInputsDigest:"changed"},{createdBy:"other"},{policyDecisionDigest:"other"},{finishedAt:1001},
    ...[{identityVersion:2},{payerAccountId:"other"},{capsuleId:"other"},{blocked:true}].map(change => ({
      auditEvents:reviewed.auditEvents.map((e,i) => i===3 ? {...e,data:{...e.data,billing:{...billing,...change}}} : e),
    })),
  ]) {
    await write(patch);
    expect(await read(),JSON.stringify(patch)).toBeNull();
  }
  for (const patch of [
    {planRunId:"other"},{createdBy:"other"},{outputId:"output"},{expected:{...failed.expected,sourceDigest:"other"}},
    {stateVersionId:"other"},{status:"succeeded"},{executionEvidence:undefined},
    ...[{outcome:"committed"},{planRunId:"other"},{commit:{stateVersionId:"state",outputId:"output"}},
      {authority:{...evidence.authority,executorId:"other"}},{receipt:{...evidence.receipt,operationId:"other"}},
      {committedAt:new Date(2600).toISOString()}].map(change => ({executionEvidence:{...evidence,...change}})),
    ...[{providerDispatched:false},{providerApplySucceeded:true},{stateVersionId:"other"},{statePersistence:"unavailable"}]
      .map(change => ({auditEvents:failed.auditEvents.map((e,i) => i===3 ? {...e,data:{...e.data,...change}} : e)})),
    ...["billing.capture.pending","billing.capture.completed","apply.output_projection_failed"].map(type =>
      ({auditEvents:[...failed.auditEvents,auditEvent("apply",type,2500,{stateVersionId:"state"})]})),
  ]) {
    await write({},patch);
    expect(await read(),JSON.stringify(patch)).toBeNull();
  }
  await write();
  for (const [sql,restore] of [
    ["update runs set lease_token='held' where id='plan'", "update runs set lease_token=null"],
    ["update runs set lease_token='held' where id='apply'", "update runs set lease_token=null"],
    ["update state_versions set created_by_run_id='other'", "update state_versions set created_by_run_id='apply'"],
    ["update state_versions set generation=2", "update state_versions set generation=1"],
    ["update runner_request_observations set disputed=1", "update runner_request_observations set disputed=0"],
    [`insert into runs(id,space_id,installation_id,type,status,run_json)
      select 'duplicate',space_id,installation_id,type,status,run_json from runs where id='apply'`,
      "delete from runs where id='duplicate'"],
  ] as const) {
    await db.exec(sql);
    expect(await read(),sql).toBeNull();
    await db.exec(restore);
    expect(await read(),restore).not.toBeNull();
  }
  await db.exec("update runs set status='running',lease_token='private-apply-lease',run_json=json_set(run_json,'$.status','running') where id='apply'");
  expect(await recordRunnerRequest(db,applyLease,"plan",apply)).toBeTrue();
  await write();
  expect(await read()).toBeNull();
});
