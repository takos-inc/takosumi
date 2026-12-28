import { reviewedStoreCreation } from "../../deploy/platform/reviewed-store-installations.ts";
import type { OperatorInstallExecutionReview, OperatorInitialInstallBudgetReview, OperatorInitialInstallBudgetReviewInput, OperatorPreparedInstallReview, OperatorPreparedInstallReviewInput } from "takosumi-contract";
import type { ProviderConnection } from "takosumi-contract/connections";
import type { StaticSecretConnectionVault } from "../../core/adapters/vault/mod.ts";
import { OpenTofuControllerError } from "../../core/domains/deploy-control/errors.ts";
import { normalizeTakoformHostOrigin, validatePinnedOciImageRef } from "../../providers/takoform/container-launch.ts";
import type { CloudflareWorkerEnv } from "./bindings.ts";
import type { TakoformEphemeralRunnerLease, TakoformEphemeralRunnerProvisionInput } from "./takoform_ephemeral_runner.ts";
import { deterministicInitialCapsuleId, deterministicPlanRunId } from "../../core/domains/install-plans/source-reservation.ts";

type Binding = NonNullable<CloudflareWorkerEnv["TAKOSUMI_EXECUTION_HOST"]>;
type BaseReview = Parameters<NonNullable<import("../../core/bootstrap.ts").CreateTakosumiServiceOptions["readOperatorInstallExecutionReview"]>>[0];
type AppOperation = "create" | "update" | "destroy";
type AppReview = Omit<BaseReview, "stage" | "appOperation"> & {
  readonly stage: "app_operation";
  readonly appOperation: AppOperation;
  readonly workspaceId: string;
  readonly capsuleId: string;
};
type Review = BaseReview | AppReview;
export type ApprovedPreparation = Review & {
  readonly priceReviewId: string;
  readonly appId: string;
  readonly workId: string;
} & ({ readonly phase: "source_sync" | "compatibility_check"; readonly stage?: "source_preparation" } | {
  readonly stage: "revision";
  readonly phase: "source_sync" | "compatibility_check" | "plan" | "apply";
  readonly installPlanId: string;
  readonly capsuleId: string;
  readonly savedSnapshotOnly?: true;
} | {
  readonly stage: "plan_apply";
  readonly phase: "plan" | "apply";
  readonly installPlanId: string;
  readonly capsuleId: string;
  readonly planRunId: string;
  readonly runnerPreferenceRevision: number;
} | {
  readonly stage: "app_operation";
  readonly phase: "plan" | "apply" | "destroy";
  readonly appOperation: AppOperation;
  readonly capsuleId: string;
  readonly planRunId: string;
} | {
  readonly stage: "app_operation";
  readonly phase: "compatibility_check";
  readonly appOperation: "create" | "update";
  readonly capsuleId: string;
  readonly savedSnapshotOnly: true;
});
type Options = {
  readonly environment?: string;
  readonly binding?: Binding;
  readonly organizationScoped?: boolean;
  readonly endpoint: string;
  readonly profile: string;
  readonly image: string;
  readonly vault: Pick<StaticSecretConnectionVault, "withVerifiedStoredConnection">;
  readonly endpointEnv: string;
  readonly tokenEnv: string;
  readonly select: (input: Review) => Promise<ProviderConnection>;
  readonly approved: (input: TakoformEphemeralRunnerProvisionInput, actorId: string) => Promise<ApprovedPreparation | undefined>;
};
type Unavailable = Exclude<OperatorInstallExecutionReview, { status: "ready" }>["status"];
type Ready = {
  readonly status: "ready";
  readonly priceReviewId: string;
  readonly offer: string;
  readonly organization?: string;
  readonly connectionId: string;
  readonly connectionUpdatedAt: string;
};
const REASONS = {
  unavailable: "runner_host_unavailable",
  connection_required: "takoserver_connection_required",
  connection_unverified: "runner_connection_unverified",
  connection_ambiguous: "runner_connection_ambiguous",
  connection_expired: "runner_connection_expired",
  connection_host_mismatch: "runner_connection_host_mismatch",
  payment_required: "payment_required",
  payment_method_required: "runner_payment_method_required",
  spending_limit_reached: "runner_spending_limit_reached",
  billing_permission_required: "runner_billing_permission_required",
} as const;
const ENDPOINT = "https://execution.internal";
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const closed = (status: Unavailable = "unavailable") =>
  new OpenTofuControllerError("failed_precondition", "Check the execution connection, terms and availability.", {
    reason: REASONS[status],
  });
function reason(error: unknown): Unavailable {
  const details = error instanceof OpenTofuControllerError ? error.details : undefined;
  if (details && typeof details === "object" && "reason" in details) {
    for (const key of Object.keys(REASONS) as Unavailable[]) if (REASONS[key] === details.reason) return key;
  }
  return "unavailable";
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (n) => n.toString(16).padStart(2, "0")).join("");
}
async function hash(text: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
}
async function reply(response: Response): Promise<Record<string, unknown>> {
  if (response.redirected || (response.status >= 300 && response.status < 400)) throw closed();
  if (response.status === 401) throw closed("connection_unverified");
  if (response.status === 403) throw closed("billing_permission_required");
  if ((response.status !== 200 && response.status !== 402) ||
    response.headers.get("content-type")?.split(";")[0] !== "application/json") throw closed();
  const body: unknown = await response.json();
  if (!record(body)) throw closed();
  if (response.status === 402) {
    if (body.status === "spending_limit_reached" || body.status === "payment_required" ||
        body.status === "payment_method_required") throw closed(body.status);
    throw closed();
  }
  return body;
}

function validateInitialWork(input: OperatorInitialInstallBudgetReviewInput) {
  if (!Number.isSafeInteger(input.runnerPreferenceRevision) || input.runnerPreferenceRevision < 1 ||
    !/^gip_[A-Za-z0-9]{16}$/u.test(input.installPlanId) ||
    input.capsuleId !== deterministicInitialCapsuleId(input.installPlanId) ||
    input.planRunId !== deterministicPlanRunId(input.installPlanId)) throw closed();
}

/** The web offer and the private Host's approved terms must describe the same work. */
export function operatorExecution(options: Options) {
  const digest = validatePinnedOciImageRef(options.image).digest;
  async function withOffer<T>(
    input: Review, use: (offer: Ready, host: Binding, headers: Record<string, string>) => Promise<T>,
  ): Promise<T> {
    const host = options.binding;
    if (input.runnerProfileId !== options.profile || !input.accountId) throw closed();
    if (input.stage === "plan_apply" &&
      (!input.installPlanId || !input.capsuleId || !input.planRunId || !input.runnerPreferenceRevision)) throw closed();
    if (input.stage === "revision" && (!input.workspaceId || !input.capsuleId)) throw closed();
    if (input.stage === "app_operation" && (!input.workspaceId || !input.capsuleId ||
      !["create", "update", "destroy"].includes(input.appOperation ?? ""))) throw closed();
    const conn = await options.select(input);
    if (!host || typeof host.fetch !== "function") throw closed();
    if (conn.status !== "verified" || conn.credentialRecipe?.id !== "takoform-v1" ||
      (conn.scope === "personal" ? conn.ownerAccountId !== input.accountId :
        conn.scope !== "workspace" || !input.workspaceId || conn.workspaceId !== input.workspaceId)) {
      throw closed("connection_unverified");
    }
    return await options.vault.withVerifiedStoredConnection(conn, input.accountId, async (env) => {
      const endpoint = env[options.endpointEnv];
      const token = env[options.tokenEnv];
      if (!token || !/^[!-~]{1,32768}$/u.test(token)) throw closed("connection_unverified");
      if (!endpoint || normalizeTakoformHostOrigin(endpoint) !== options.endpoint) {
        throw closed("connection_host_mismatch");
      }
      const headers = {
        authorization: "Bearer " + token,
        "x-execution-host": options.endpoint,
        "x-execution-image": digest,
        accept: "application/json",
      };
      const existing = input.planRunId ?? input.installPlanId ??
        (input.stage === "app_operation" && "workId" in input &&
          typeof input.workId === "string" ? input.workId : undefined);
      const data = await reply(await host.fetch(new Request(ENDPOINT + "/v1/compute/review", {
        redirect: "manual", headers: { ...headers, ...(existing ? { "x-execution-work": existing } : {}) },
        signal: AbortSignal.timeout(8_000),
      })));
      if (data.contractRevision !== "takoserver-compute-work-v1" || data.eligible !== true ||
        data.unitMicros !== 10_000 || data.maximumSeconds !== 600 || data.maximumMicros !== 100_000 ||
        data.imageDigest !== digest || typeof data.priceReviewId !== "string" ||
        !/^cpr_[0-9a-f]{64}$/u.test(data.priceReviewId)) throw closed();
      // Only the private Host selects a billing organization. Bind it to the
      // approval without exposing that identifier in the public review.
      const organization = data.organization;
      if (options.organizationScoped
        ? typeof organization !== "string" || !/^org_ts_[a-f0-9]{32}$/u.test(organization)
        : organization !== undefined) throw closed();
      const scope = typeof organization === "string" ? organization : undefined;
      const priceReviewId = "prep_" + await hash(JSON.stringify([
        input.accountId, input.workspaceId ?? null, input.runnerProfileId, conn.id, conn.updatedAt,
        options.endpoint, data.priceReviewId, input.stage ?? "source_preparation",
        ...(scope ? [scope] : []),
        ...(input.stage === "revision" ? [input.capsuleId] : []),
        ...(input.stage === "plan_apply" ? [
          input.installPlanId, input.capsuleId, input.planRunId, input.runnerPreferenceRevision,
        ] : []),
        ...(input.stage === "app_operation" ? [input.capsuleId, input.appOperation] : []),
      ]));
      return await use({ status: "ready", priceReviewId, offer: data.priceReviewId,
        connectionId: conn.id, connectionUpdatedAt: conn.updatedAt,
        ...(scope ? { organization: scope } : {}) }, host, headers);
    });
  }

  return {
    async review(input: Review): Promise<OperatorInstallExecutionReview> {
      try {
        return await withOffer(input, async ({ priceReviewId }) => ({ status: "ready" as const, priceReviewId,
          ...(input.stage === undefined || input.stage === "source_preparation"
            ? { totalInstallMaximumMicros: 200_000 as const } : {}) }));
      } catch (error) {
        return { status: reason(error) };
      }
    },
    async reviewPreparedInstall(input: OperatorPreparedInstallReviewInput): Promise<OperatorPreparedInstallReview> {
      try {
        validateInitialWork(input);
        const release = reviewedStoreCreation(options.environment, options.endpoint, input.installSource);
        if (!release) throw closed();
        // The preparation job is complete. Only quote the exact remaining
        // work. withOffer binds the current Host, payer, connection and image.
        const planApply = await withOffer({ ...input, stage: "plan_apply" }, async (offer) => offer);
        return { status: "ready", planApplyPriceReviewId: planApply.priceReviewId, maximumMicros: 100_000,
          connectionUpdatedAt: planApply.connectionUpdatedAt,
          createScope: { ...release, runnerProfileId: input.runnerProfileId, connectionId: planApply.connectionId } };
      } catch (error) {
        return { status: reason(error) };
      }
    },
    async reviewInitialInstallBudget(input: OperatorInitialInstallBudgetReviewInput): Promise<OperatorInitialInstallBudgetReview> {
      try {
        validateInitialWork(input);
        const preparation = await withOffer({ accountId: input.accountId,
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          runnerProfileId: input.runnerProfileId, stage: "source_preparation" }, async (offer) => offer);
        const planApply = await withOffer({ ...input, stage: "plan_apply" }, async (offer) => offer);
        if (preparation.offer !== planApply.offer || preparation.organization !== planApply.organization ||
          preparation.connectionId !== planApply.connectionId ||
          preparation.connectionUpdatedAt !== planApply.connectionUpdatedAt) throw closed();
        const release = reviewedStoreCreation(options.environment, options.endpoint, input.installSource);
        return { status: "ready", preparationPriceReviewId: preparation.priceReviewId,
          planApplyPriceReviewId: planApply.priceReviewId, totalInstallMaximumMicros: 200_000,
          ...(release ? { createScope: { ...release, runnerProfileId: input.runnerProfileId,
            connectionId: planApply.connectionId } } : {}) };
      } catch (error) {
        return { status: reason(error) };
      }
    },
    async provision(
      input: TakoformEphemeralRunnerProvisionInput, actor: string,
    ): Promise<TakoformEphemeralRunnerLease> {
      const approval = await options.approved(input, actor);
      if (!approval || approval.accountId !== actor || !ID.test(approval.workId) || !ID.test(approval.appId) ||
        !ID.test(input.runId) || (input.action !== approval.phase &&
          !(input.action === "compatibility_check_mirror_only" && approval.phase === "compatibility_check"))) {
        throw closed();
      }
      if (approval.stage === "app_operation" &&
        (approval.appId !== approval.capsuleId ||
          (approval.phase === "compatibility_check"
            ? approval.savedSnapshotOnly !== true ||
              approval.workId !== input.runId || approval.planRunId !== undefined
            : !ID.test(approval.planRunId) || approval.workId !== approval.planRunId ||
              (approval.appOperation === "destroy"
                ? approval.phase !== "plan" && approval.phase !== "destroy"
                : approval.phase !== "plan" && approval.phase !== "apply")))) throw closed();
      try {
        return await withOffer(approval, async ({ priceReviewId, offer, organization }, host, headers) => {
          if (priceReviewId !== approval.priceReviewId) throw closed();
          const taskId = await hash(JSON.stringify([approval.workId, approval.phase, input.runId]));
          const attemptId = crypto.randomUUID();
          const token = hex(crypto.getRandomValues(new Uint8Array(32)));
          const relayTokenHash = await hash(token);
          const scope = organization ? "/organizations/" + organization : "";
          const prefix = ENDPOINT + "/v1" + scope + "/tasks/" + taskId + "/" + attemptId;
          const leaseHeaders = { authorization: "Bearer " + token };
          const cleanup = async () => {
            // Retirement is idempotent. A lost reply leaves the independent Host
            // alarm and the reservation in custody of the operator.
            try {
              const response = await host.fetch(new Request(prefix + "/retire", {
                method: "POST", redirect: "manual", headers: leaseHeaders, signal: AbortSignal.timeout(20_000),
              }));
              await response.body?.cancel();
              if (response.status === 200 || response.status === 204) return;
            } catch { /* Reconciliation is owned by the execution Host. */ }
            console.warn("Execution Host retirement pending", { runId: input.runId });
          };
          const remaining = Math.min(150_000, (input.deadlineAt ?? Infinity) - Date.now());
          if (remaining <= 0 || input.signal?.aborted) throw closed();
          const timeout = AbortSignal.timeout(remaining);
          const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
          const latest = await options.approved(input, actor);
          if (!latest || latest.workId !== approval.workId || latest.appId !== approval.appId ||
            latest.accountId !== approval.accountId || latest.workspaceId !== approval.workspaceId ||
            latest.runnerProfileId !== approval.runnerProfileId || latest.phase !== approval.phase ||
            latest.stage !== approval.stage || latest.capsuleId !== approval.capsuleId ||
            latest.installPlanId !== approval.installPlanId || latest.planRunId !== approval.planRunId ||
            (latest.stage === "app_operation" && approval.stage === "app_operation" &&
              (latest.appOperation !== approval.appOperation ||
                ("savedSnapshotOnly" in latest ? latest.savedSnapshotOnly : undefined) !==
                  ("savedSnapshotOnly" in approval ? approval.savedSnapshotOnly : undefined))) ||
            (latest.stage === "revision" && approval.stage === "revision" &&
              latest.savedSnapshotOnly !== approval.savedSnapshotOnly) ||
            latest.priceReviewId !== priceReviewId || signal.aborted) throw closed();
          try {
            const result = await reply(await host.fetch(new Request(ENDPOINT + "/v1/compute/jobs", {
              method: "POST", redirect: "manual", signal,
              headers: { ...headers, "content-type": "application/json",
                ...(organization ? { "x-execution-organization": organization } : {}) },
              body: JSON.stringify({ taskId, attemptId, relayTokenHash,
                workId: approval.workId, appId: approval.appId, phase: approval.phase, runId: input.runId,
                ...(approval.planRunId ? { planRunId: approval.planRunId } : {}),
                ...(approval.stage === "app_operation" ? { appOperation: approval.appOperation } : {}),
                ...(approval.stage === "app_operation" && approval.phase === "compatibility_check"
                  ? { savedSnapshotOnly: true } : {}),
                ...(approval.stage === "revision" ? { revisionId: approval.installPlanId,
                  ...(approval.savedSnapshotOnly ? { savedSnapshotOnly: true } : {}) } : {}),
                priceReviewId: offer }),
            })));
            if (result.organization !== organization || result.taskId !== taskId || result.attemptId !== attemptId ||
              result.runId !== input.runId || result.phase !== approval.phase || signal.aborted) throw closed();
            while (true) {
              const health = await host.fetch(new Request(prefix + "/relay/healthz", {
                headers: leaseHeaders, redirect: "manual", signal,
              }));
              await health.body?.cancel();
              if (!health.redirected && health.status === 200) break;
              if (health.redirected || health.status !== 503 || signal.aborted) throw closed();
              await new Promise((resolve) => setTimeout(resolve, 750));
            }
            return { runnerUrl: prefix + "/relay", runnerAuthToken: token, resourceUid: taskId, cleanup };
          } catch (error) {
            await cleanup();
            throw error;
          }
        });
      } catch (error) {
        if (input.signal?.aborted) throw input.signal.reason ?? closed();
        throw closed(reason(error));
      }
    },
  };
}
