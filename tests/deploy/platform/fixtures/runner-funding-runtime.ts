// Local workerd only. Synthetic ownership, no cloud credentials or real executor.
import { WorkerEntrypoint } from "cloudflare:workers";
import { readPlatformRunnerExecution } from "../../../../deploy/platform/worker.ts";
import { workerBillingComposition } from "../../../../worker/src/billing_rpc.ts";
import type { CloudflareWorkerEnv } from "../../../../worker/src/bindings.ts";
import { cases, ownerAccountId, workspaceId, openRunnerRehearsal } from "../../../../deploy/platform/next-runner-model.ts";

type Env = Pick<CloudflareWorkerEnv, "TAKOSUMI_CONTROL_DB" | "TAKOSUMI_BILLING" | "TAKOSUMI_BILLING_REQUIRED">;
async function open(env: Env, initialize: boolean) {
  const ports = await workerBillingComposition(env).billingExtensionFactory!.create();
  return openRunnerRehearsal(env, initialize, ports);
}

export class RunnerLedger extends WorkerEntrypoint<Env> {
  async readRunnerExecution(input: Parameters<typeof readPlatformRunnerExecution>[1]) {
    return readPlatformRunnerExecution(this.env as CloudflareWorkerEnv, input, async () => open(this.env, false));
  }
  async fetch() { return new Response(null, { status: 404 }); }
}

export default {
  async fetch(request: Request, env: Env) {
    const path = new URL(request.url).pathname;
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
