import { expect, test } from "bun:test";
import { ensureD1OpenTofuLedgerSchema, verifyD1OpenTofuLedgerSchemaPredeployed } from "../../../worker/src/d1_opentofu_store.ts";
import { SqliteFakeD1 } from "../../helpers/deploy-control/sqlite_fake_d1.ts";
import { readCancelledRunnerPlan, readRunnerRequests, recordRunnerRequest, runnerObservationReady } from "../../../worker/src/runner-request-observations.ts";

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
