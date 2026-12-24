/** No routes. Only the isolated Hosted rehearsal may bind this named RPC. */
import { ensureD1OpenTofuLedgerSchema } from "../../core/adapters/storage/control-d1/store.ts";
import { checkOwner } from "./next-runner-owner.ts";
export { RehearsalRunOwner } from "./next-runner-owner.ts";
import { WorkerEntrypoint } from "cloudflare:workers";
import { readRunnerExecutionWith } from "./worker.ts";
import { cases, ownerAccountId, workspaceId, openRunnerRehearsal, planId } from "./next-runner-model.ts";
import type { CloudflareWorkerEnv } from "../../worker/src/bindings.ts";

type Env = Pick<CloudflareWorkerEnv, "TAKOSUMI_CONTROL_DB" | "TAKOSUMI_BILLING_REQUIRED">;
type Decision = { planRunId: string; reasons: string[] };
const denied = async (): Promise<never> => { throw new Error("runner_rehearsal_refused"); };
async function open(env: Env, initialize: boolean, decisions?: Decision[]) {
  if (env.TAKOSUMI_BILLING_REQUIRED !== "1" || !env.TAKOSUMI_CONTROL_DB) return denied();
  // Only a brand-new rehearsal database can bootstrap. An RPC must never
  // migrate an existing ledger, including during a rollback.
  const db = env.TAKOSUMI_CONTROL_DB;
  const existing = await db.prepare(
    "select 1 as present from sqlite_master where type='table' and name not glob 'sqlite_*' and name not glob '_cf_*' limit 1",
  ).first();
  if (!existing && !initialize) return denied();
  if (existing) {
    const head = (await db.prepare("select max(version) as head from schema_migrations").first<{head:number}>())?.head;
    if (head !== 80 && head !== 81) return denied();
  } else {
    // The dedicated owner rehearsal has a separate, pinned v80 -> v81
    // release path. Never provision a later Core schema behind its back.
    await ensureD1OpenTofuLedgerSchema(db, { throughMigrationVersion: 81 });
  }
  return openRunnerRehearsal(env, initialize, {
    quotaPolicy: {
      async evaluatePlanQuota(ctx) {
        const decision = decisions?.find((item) => item.planRunId === ctx.runId);
        if (!decision || ctx.workspaceId !== workspaceId || ctx.billingSubjectId !== ownerAccountId) return denied();
        return { reasons: decision.reasons };
      },
    },
    showbackRater: {
      ratePlan: async (ctx) => ctx.runId === planId("customer") ? { ratingStatus: "rated", usdMicros: 0 } : denied(),
      rateUsage: async () => ({ ratingStatus: "unrated", usdMicros: 0 }),
    },
    billingEnforcement: {
      reservePlanBilling: async (ctx) => ctx.runId === planId("customer") && ctx.estimatedUsdMicros === 0
        ? { reasons: [] } : denied(),
      captureRunBilling: denied, releaseReservation: denied, assertReservationSatisfied: denied,
    },
  }, undefined, "verify-bootstrap");
}

export class RunnerLedger extends WorkerEntrypoint<Env> {
  async fetch() { return new Response(null, { status: 404 }); }

  async checkOwner(step: "prepare" | "approve" | "status") { return checkOwner(this.env,step); }

  async prepareRunnerCheck() {
    const { controller, store } = await open(this.env, true);
    const plans = [];
    for (const provider of cases) {
      const planRunId = planId(provider);
      const capsuleId = "cap_" + provider;
      if (!await store.getPlanRun(planRunId)) {
        await controller.createCapsulePlan(capsuleId, { actor: ownerAccountId }, { planRunId });
      }
      const plan = await store.getPlanRun(planRunId);
      if (!plan || plan.capsuleId !== capsuleId || plan.workspaceId !== workspaceId ||
          plan.createdBy !== ownerAccountId || plan.runnerAssignment?.selfManaged !== (provider === "customer")) return denied();
      plans.push({ workspaceId, planRunId, capsuleId, billingSubjectId: ownerAccountId, runnerProfileId: plan.runnerProfileId });
    }
    return plans;
  }

  async readRunnerExecution(input: Parameters<typeof readRunnerExecutionWith>[1]) {
    if (input?.workspaceId !== workspaceId || input.phase !== "admit" ||
        !cases.some((provider) => planId(provider) === input.planRunId)) return null;
    return readRunnerExecutionWith(this.env, input, () => open(this.env, false));
  }

  async finishRunnerCheck(decisions: Decision[]) {
    if (!Array.isArray(decisions) || decisions.length !== 2 || !cases.every((provider, i) => {
      const decision = decisions[i];
      return decision && decision.planRunId === planId(provider) &&
        JSON.stringify(decision.reasons) === (i ? '["payment_required"]' : "[]");
    })) return denied();
    const { controller, launches, store } = await open(this.env, false, decisions);
    for (const provider of cases) await controller.runQueuedPlan(planId(provider));
    if (launches.some((provider) => provider !== "customer")) return denied();
    return { customer: (await store.getPlanRun(planId("customer")))?.status,
      operator: (await store.getPlanRun(planId("operator")))?.status, launches: launches.length };
  }
}

export default { fetch: () => new Response(null, { status: 404 }) };
