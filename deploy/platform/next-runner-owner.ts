/** Synthetic, fixed Plan only. No user inputs, actual provider or payment. */
import { OpenTofuRunOwnerObject } from "../../worker/src/durable/OpenTofuRunOwnerObject.ts";
import { openTofuRunOwnerEnqueuer } from "../../worker/src/worker_service.ts";
import { recordRunnerRequest } from "../../worker/src/runner-request-observations.ts";
import {
  ownerAccountId,
  workspaceId,
  openRunnerRehearsal,
  planId,
} from "./next-runner-model.ts";
import type { CloudflareWorkerEnv } from "../../worker/src/bindings.ts";

const trialId = "next_runner_approval_v1";
type Env = Pick<
  CloudflareWorkerEnv,
  "TAKOSUMI_CONTROL_DB" | "RUN_OWNER" | "TAKOSUMI_BILLING_REQUIRED"
>;
type State = ConstructorParameters<typeof OpenTofuRunOwnerObject>[0];
const refuse = async (): Promise<never> => {
  throw Error("owner_trial_refused");
};
const scoped = (env: Env) => ({
  ...env,
  TAKOSUMI_RUNNER_REQUEST_OBSERVATIONS: "1" as const,
});

async function openTrial(env: Env, state?: State) {
  if (!env.RUN_OWNER || env.TAKOSUMI_BILLING_REQUIRED !== "1") return refuse();
  const db = env.TAKOSUMI_CONTROL_DB;
  if (
    (
      await db
        .prepare("select max(version) as head from schema_migrations")
        .first<{ head: number }>()
    )?.head !== 81
  )
    return refuse();
  const enqueue = openTofuRunOwnerEnqueuer(env);
  const approved = async () =>
    (await state?.storage.get("trial-approval")) === trialId;
  return openRunnerRehearsal(
    env,
    false,
    {
      quotaPolicy: {
        async evaluatePlanQuota(input) {
          if (
            !state ||
            input.runId !== trialId ||
            input.workspaceId !== workspaceId ||
            input.billingSubjectId !== ownerAccountId ||
            input.capsuleId !== "cap_operator"
          )
            return refuse();
          if (await approved()) return { reasons: [] };
          if (input.phase !== "before-plan") return refuse();
          let expiry = await state.storage.get<number>("review-until");
          if (!expiry) {
            expiry = Date.now() + 300000;
            await state.storage.put("review-until", expiry);
          }
          if (expiry <= Date.now()) return refuse();
          return {
            reasons: ["runner_approval_pending"],
            audit: { approvalExpiresAt: expiry },
          };
        },
      },
      showbackRater: {
        ratePlan: async (input) =>
          input.runId === trialId && (await approved())
            ? { ratingStatus: "rated", usdMicros: 0 }
            : refuse(),
        rateUsage: refuse,
      },
      billingEnforcement: {
        reservePlanBilling: async (input) =>
          input.runId === trialId &&
          input.estimatedUsdMicros === 0 &&
          (await approved())
            ? { reasons: [] }
            : refuse(),
        assertReservationSatisfied: refuse,
        captureRunBilling: refuse,
        releaseReservation: refuse,
      },
    },
    async (runId, leaseToken) => {
      if (!state || runId !== trialId || !(await approved())) return refuse();
      // Synthetic 1 ms interval only on the dedicated fixture. It has no meter binding.
      if (
        !(await recordRunnerRequest(db, { runId, leaseToken }, runId, {
          action: "plan",
          attemptId: crypto.randomUUID(),
          startedAt: Date.now() - 1,
          durationMs: 1,
        }))
      )
        return refuse();
    },
    "verify-bootstrap",
    async (runId, cause) => {
      if (runId !== trialId) return refuse();
      await enqueue({ workspaceId, runId, action: "plan", cause });
    },
  );
}

export class RehearsalRunOwner extends OpenTofuRunOwnerObject {
  constructor(state: State, env: Env) {
    super(state, scoped(env) as CloudflareWorkerEnv, {
      async dispatch(input, _env, control) {
        if (
          input.runId !== trialId ||
          input.workspaceId !== workspaceId ||
          input.action !== "plan"
        )
          return refuse();
        const { controller } = await openTrial(env, state);
        await controller.dispatchQueuedRun(input, control);
      },
      async readRunStatus() {
        return (await (await openTrial(env, state)).store.getPlanRun(trialId))
          ?.status;
      },
      markRetriesExhausted: refuse,
    });
  }
  override async fetch(request: Request) {
    if (
      new URL(request.url).pathname === "/trial-approve" &&
      request.method === "POST"
    ) {
      const record = await this.state.storage.get<{
        runId: string;
        lastPolledStatus?: string;
      }>("run");
      if (
        record?.runId !== trialId ||
        (record.lastPolledStatus !== "runner_approval_pending" &&
          (await this.state.storage.get("trial-approval")) !== trialId)
      )
        return new Response(null, { status: 409 });
      if ((await this.state.storage.get("trial-approval")) !== trialId) {
        if (
          ((await this.state.storage.get<number>("review-until")) ?? 0) <=
          Date.now()
        )
          return new Response(null, { status: 409 });
        await this.state.storage.put("trial-approval", trialId);
      }
      return new Response(null, { status: 204 });
    }
    return super.fetch(request);
  }
}

export async function checkOwner(
  env: Env,
  step: "prepare" | "approve" | "status",
) {
  if (!env.RUN_OWNER || !["prepare", "approve", "status"].includes(step))
    return refuse();
  const { store, controller } = await openTrial(env);
  if (
    (await store.getPlanRun(planId("operator")))?.status !== "failed" ||
    (await store.getPlanRun(planId("customer")))?.status !== "succeeded"
  )
    return refuse();
  const stub = env.RUN_OWNER.get(env.RUN_OWNER.idFromName(trialId));
  if (step === "prepare" && !(await store.getPlanRun(trialId)))
    await controller.createCapsulePlan(
      "cap_operator",
      { actor: ownerAccountId },
      { planRunId: trialId },
    );
  if (step === "approve") {
    const accepted = await stub.fetch(
      new Request("https://opentofu-run-owner/trial-approve", {
        method: "POST",
      }),
    );
    if (
      !accepted.ok ||
      !(await controller.resumeRunnerPlan({
        workspaceId,
        planRunId: trialId,
        billingSubjectId: ownerAccountId,
      }))
    )
      return refuse();
  }
  const plan = await store.getPlanRun(trialId);
  if (
    !plan ||
    plan.workspaceId !== workspaceId ||
    plan.capsuleId !== "cap_operator" ||
    plan.runnerAssignment?.selfManaged !== false ||
    plan.createdBy !== ownerAccountId
  )
    return refuse();
  const debug = (await (
    await stub.fetch(new Request("https://opentofu-run-owner/debug"))
  ).json()) as {
    record?: { status: string; lastPolledStatus?: string; attempts: number };
    alarmAt?: number;
  };
  const starts = plan.auditEvents.filter(
    (e) => e.type === "plan.started",
  ).length;
  const observation = await env.TAKOSUMI_CONTROL_DB.prepare(
    "select disputed from runner_request_observations where run_id=? and plan_id=? and action='plan'",
  )
    .bind(trialId, trialId)
    .first<{ disputed: number }>();
  if (
    starts > 1 ||
    (observation && observation.disputed !== 0) ||
    plan.status === "failed"
  )
    return refuse();
  if (
    plan.status === "succeeded" &&
    debug.record?.status === "succeeded" &&
    !debug.alarmAt &&
    starts === 1 &&
    observation
  )
    return { state: "completed", starts };
  if (
    plan.status === "queued" &&
    debug.record?.lastPolledStatus === "runner_approval_pending" &&
    debug.record.attempts === 0 &&
    debug.alarmAt &&
    starts === 0 &&
    !observation
  )
    return { state: "waiting", starts };
  return { state: "scheduled", starts };
}
