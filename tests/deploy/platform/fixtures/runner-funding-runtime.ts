// Local workerd only. Synthetic ownership, no cloud credentials or real executor.
import { openTofuRunOwnerEnqueuer } from "../../../../worker/src/worker_service.ts";
import { OpenTofuRunOwnerObject } from "../../../../worker/src/durable/OpenTofuRunOwnerObject.ts";
import { WorkerEntrypoint } from "cloudflare:workers";
import { readRunnerExecutionWith, resumePlatformRunnerPlan } from "../../../../deploy/platform/worker.ts";
import { recordRunnerRequest, readRunnerRequests } from "../../../../worker/src/runner-request-observations.ts";
import { workerBillingComposition } from "../../../../worker/src/billing_rpc.ts";
import type { CloudflareWorkerEnv } from "../../../../worker/src/bindings.ts";
import { cases, ownerAccountId, workspaceId, openRunnerRehearsal } from "../../../../deploy/platform/next-runner-model.ts";

type Env = Pick<CloudflareWorkerEnv, "RUN_OWNER" | "TAKOSUMI_CONTROL_DB" | "TAKOSUMI_BILLING" | "TAKOSUMI_BILLING_REQUIRED" | "TAKOSUMI_RUNNER_REQUEST_OBSERVATIONS"> & {FIXTURE_START:number;DISPATCH:{fetch(request: Request):Promise<Response>}};
async function open(env: Env, initialize: boolean, onPlan?: Parameters<typeof openRunnerRehearsal>[3]) {
  const ports = await workerBillingComposition(env).billingExtensionFactory!.create();
  return openRunnerRehearsal(env, initialize, ports, onPlan,initialize?"bootstrap":"verify-bootstrap",
    env.RUN_OWNER ? (runId,cause)=>openTofuRunOwnerEnqueuer(env)({runId,cause,workspaceId,action:"plan"}) : undefined);
}

// Use the shipping scheduler, alarm and Run claim. Replace only the
// provider execution with the same measured fixture as the duplicate test.
export class TrialRunOwner extends OpenTofuRunOwnerObject {
  constructor(state: ConstructorParameters<typeof OpenTofuRunOwnerObject>[0], env: Env) {
    super(state,env as CloudflareWorkerEnv,{
      async dispatch(input,_env,control) {
        if(input.workspaceId!==workspaceId || input.runId!=="plan_test" || input.action!=="plan")
          throw Error("unrecognized fixture");
        const {controller}=await open(env,false,async(runId,leaseToken)=>{
          if(!await recordRunnerRequest(env.TAKOSUMI_CONTROL_DB,{runId,leaseToken},runId,{
            action:"plan",attemptId:crypto.randomUUID(),startedAt:env.FIXTURE_START,durationMs:100,
          })) throw Error("missing Plan observation");
        });
        await controller.dispatchQueuedRun(input,control);
      },
      async readRunStatus(input) {
        return (await (await open(env,false)).store.getPlanRun(input.runId))?.status;
      },
      async markRetriesExhausted(){throw Error("unexpected exhaustion");},
    });
  }
}

export class RunnerLedger extends WorkerEntrypoint<Env> {
  async resumeRunnerPlan(input: Parameters<typeof resumePlatformRunnerPlan>[1]) {
    const ports=await workerBillingComposition(this.env).billingExtensionFactory!.create();
    const ops=this.env.RUN_OWNER ? await open(this.env,false) : await openRunnerRehearsal(this.env,false,ports,undefined,"verify-bootstrap",async id=>{
      const ack=await this.env.DISPATCH.fetch(new Request("https://queue.invalid/plan",{method:"POST",body:id}));
      if(ack.status!==202) throw Error("dispatch unavailable");
    });
    return resumePlatformRunnerPlan(this.env,input,async()=>ops);
  }
  async readRunnerExecution(input: Parameters<typeof readRunnerExecutionWith>[1]) {
    return readRunnerExecutionWith(this.env, input, async () => open(this.env, false));
  }
  async readClosedRunnerRequests(input: Parameters<typeof readRunnerExecutionWith>[1]) {
    if (input.phase !== "settle") return null;
    const execution = await this.readRunnerExecution(input);
    if (!execution) return null;
    const windows = await readRunnerRequests(this.env.TAKOSUMI_CONTROL_DB, execution);
    return windows ? { execution, windows } : null;
  }
  async fetch() { return new Response(null, { status: 404 }); }
}

export default {
  async fetch(request: Request, env: Env) {
    const path = new URL(request.url).pathname;
    if(path==="/consume"){
      const id=await request.text();
      if(id!=="plan_test")throw new Error("unexpected dispatch");
      const {controller,launches}=await open(env,false,async(runId,leaseToken)=>{
        if(!await recordRunnerRequest(env.TAKOSUMI_CONTROL_DB,{runId,leaseToken},runId,{
          action:"plan",attemptId:crypto.randomUUID(),startedAt:env.FIXTURE_START,durationMs:100,
        })) throw new Error("missing Plan observation");
      });
      const result=await controller.runQueuedPlan(id);
      return Response.json({launches,status:result.status});
    }
    if(path==="/await-review"){
      const {controller,launches,store}=await open(env,true);
      const {planRun}=await controller.createCapsulePlan("cap_operator",{actor:ownerAccountId},{planRunId:"plan_test"});
      if(!env.RUN_OWNER)for(let i=0;i<2;i++)await controller.runQueuedPlan(planRun.id);
      const held=await store.getPlanRun(planRun.id);
      if(!held || held.status!=="queued" || held.startedAt!==undefined || launches.length ||
         held.auditEvents.some(e=>e.type==="plan.started"))throw new Error("unapproved Plan claimed");
      return Response.json({queued:true});
    }
    if (path === "/seed-observed" || path === "/seed-projection-failure") {
      const db = env.TAKOSUMI_CONTROL_DB;
      const {store} = await open(env,false);
      const planRun=await store.getPlanRun("plan_test");
      if(planRun?.status!=="succeeded" || planRun.auditEvents.filter(e=>e.type==="plan.started").length!==1)
        throw new Error("approved Plan not completed once");
      const ctx = {workspaceId,billingSubjectId:ownerAccountId,payerAccountId:ownerAccountId,runId:planRun.id,
        capsuleId:"cap_operator",runnerProfileId:planRun.runnerProfileId,now:Date.now()};
      await env.TAKOSUMI_BILLING!.assertReservationSatisfied(ctx);
      // Local synthetic mutation only. No provider or customer State is touched.
      const run = {workspaceId,capsuleId:ctx.capsuleId,runnerProfileId:ctx.runnerProfileId,status:"running",
        id:"apply_test",planRunId:planRun.id,expected:{planRunId:planRun.id,runnerProfileId:ctx.runnerProfileId},
        createdBy:ownerAccountId,operation:"create",createdAt:1,updatedAt:1,auditEvents:[]};
      const lease = {runId:run.id,leaseToken:crypto.randomUUID()};
      await db.prepare(`insert into runs (id,space_id,installation_id,type,status,lease_token,run_json)
        values (?,?,?,'apply','running',?,?)`).bind(run.id,workspaceId,ctx.capsuleId,lease.leaseToken,JSON.stringify(run)).run();
      if (!await recordRunnerRequest(db,lease,planRun.id,{action:"apply",attemptId:crypto.randomUUID(),
        startedAt:env.FIXTURE_START+500,durationMs:100})) throw new Error("missing Apply observation");
      const outcome = path === "/seed-projection-failure" ? {
        ...run,status:"failed",stateVersionId:"committed_state",auditEvents:[
          {id:"projection",type:"apply.output_projection_failed",at:2,data:{stateVersionId:"committed_state"}},
          {id:"pending",type:"billing.capture.pending",at:2,data:{planRunId:planRun.id,providerMutationCommitted:true}},
        ],
      } : {...run,status:"succeeded"};
      await db.batch([
        db.prepare("update runs set status=?,lease_token=null,run_json=? where id=?")
          .bind(outcome.status,JSON.stringify(outcome),run.id),
        db.prepare("update runs set run_json=json_set(run_json,'$.appliedApplyRunId',?) where id=?").bind(run.id,planRun.id),
      ]);
      return Response.json({seeded:true});
    }
    if (path === "/capture-observed") {
      const { store } = await open(env,false);
      const plan = await store.getPlanRun("plan_test");
      if (!plan) throw new Error("missing Plan");
      await env.TAKOSUMI_BILLING!.captureRunBilling({
        workspaceId,billingSubjectId:ownerAccountId,payerAccountId:ownerAccountId,runId:plan.id,capsuleId:"cap_operator",
        runnerProfileId:plan.runnerProfileId,applyRunId:"apply_test",capturedUsdMicros:0,ratingStatus:"rated",now:Date.now(),
      });
      return Response.json({captured:true});
    }
    if (path === "/prepare") {
      const { controller } = await open(env, true);
      const plans = [];
      for (const provider of cases) {
        const { planRun } = await controller.createCapsulePlan("cap_" + provider, { actor: ownerAccountId });
        plans.push(planRun.id);
      }
      return Response.json(plans);
    }
    if (path === "/check") {
      const { store } = await open(env, false);
      const [customerId, operatorId] = await request.json() as string[];
      const customer = await store.getPlanRun(customerId);
      const operator = await store.getPlanRun(operatorId);
      if (!operator || !customer) return new Response(null, { status: 404 });
      const ctx = {
        workspaceId, billingSubjectId: ownerAccountId, payerAccountId: ownerAccountId,
        runId: operator.id, capsuleId: operator.capsuleId!, runnerProfileId: operator.runnerProfileId,
        phase: "before-plan" as const, ratingStatus: "unrated" as const, estimatedUsdMicros: 0, planResourceChanges: [],
      };
      const refused = [];
      for (const patch of [{ runnerProfileId: customer.runnerProfileId }, { capsuleId: customer.capsuleId! },
        { billingSubjectId: "another" }, { workspaceId: "other" }, { runId: "missing" }]) {
        try {
          await env.TAKOSUMI_BILLING!.evaluatePlanQuota({ ...ctx, ...patch });
          refused.push(false);
        } catch { refused.push(true); }
      }
      return Response.json(refused);
    }
    if (path !== "/run") return new Response(null, { status: 404 });
    const { controller, launches, store, decisions } = await open(env, false);
    const results = [];
    for (const planRunId of await request.json() as string[]) {
      const proof = await controller.readRunnerExecution({ phase: "admit", workspaceId, planRunId });
      const result = await controller.runQueuedPlan(planRunId);
      results.push({ funding: proof?.funding, status: result.status,
        recorded: (await store.getPlanRun(planRunId))?.status });
    }
    return Response.json({ launches, results, decisions });
  },
};
