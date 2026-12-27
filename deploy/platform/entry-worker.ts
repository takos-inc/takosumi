import { runnerBillingWorkspaceAllowed } from "../../worker/src/billing_rpc.ts";
import { readCurrentWorkspaceBinding } from "./current-workspace-binding.ts";
import { readCancelledRunnerPlan, readFailedRunnerApply, readFailedRunnerPlan, readRunnerRequests } from "../../worker/src/runner-request-observations.ts";
import platformWorker, {
  LocalSubstrateOpenTofuRunnerProxyObject,
  OpenTofuRunnerObject,
  type CloudflareWorkerEnv,
  type PlatformExecutionContext,
  readPlatformRunnerExecution,
  resumePlatformRunnerPlan,
} from "./worker.ts";
import {
  type PlatformWorkerVersionMetadata,
  withPlatformWorkerVersion,
} from "./version_metadata_response.ts";
import {
  composeTakoserverHostedWorkerEnv,
  OpenTofuRunOwnerObject,
} from "./takoserver_hosted_worker.ts";
import { waitUntil, WorkerEntrypoint } from "cloudflare:workers";
import { useInvocationWaitUntil } from "../../worker/src/own_notification_dispatch.ts";
import {
  createCloudflareTakosumiRuntimeBindingMaterializer,
  type RuntimeBindingMaterializerInput,
  type RuntimeBindingMaterializerCloudflareEnv,
} from "./runtime_binding_materializer.ts";

export { CoordinationObject } from "./coordination-object.ts";
export { StateExportReviewObject } from "./state-export-review.ts";
export {
  LocalSubstrateOpenTofuRunnerProxyObject,
  OpenTofuRunOwnerObject,
  OpenTofuRunnerObject,
};

/**
 * One materializer per environment, resolved at composition.
 *
 * It used to be constructed inside every RPC method, so the derivation key was
 * validated during a live apply rather than when the entrypoint was composed.
 * A malformed key surfaced as a `TypeError` mid-mutation while the other lane,
 * reading the same variable, had already switched itself to the sealed lane.
 */
const materializers = new WeakMap<
  RuntimeBindingMaterializerCloudflareEnv,
  ReturnType<typeof createCloudflareTakosumiRuntimeBindingMaterializer>
>();

function runtimeBindingMaterializerFor(
  env: RuntimeBindingMaterializerCloudflareEnv,
): ReturnType<typeof createCloudflareTakosumiRuntimeBindingMaterializer> {
  const existing = materializers.get(env);
  if (existing) return existing;
  const created = createCloudflareTakosumiRuntimeBindingMaterializer(env);
  materializers.set(env, created);
  return created;
}

/** Named RPC only. No HTTP access or browser-selectable funding source. */
export class PrivateRunnerExecutionWorker extends WorkerEntrypoint<VersionedPlatformEnv> {
  fetch(): Response { return new Response(null, { status: 404 }); }

  async resumeRunnerPlan(input: Parameters<typeof resumePlatformRunnerPlan>[1]) {
    try {
      return await resumePlatformRunnerPlan(composeTakoserverHostedWorkerEnv(this.env),input);
    } catch {
      throw new Error("Runner dispatch unavailable");
    }
  }

  async readClosedRunnerRequests(input: Parameters<typeof closedRunnerRequests>[1]) {
    return closedRunnerRequests(this.env, input);
  }

  async readRunnerExecution(input: Parameters<typeof runnerExecution>[1]) {
    return runnerExecution(this.env, input);
  }
}

// The metering service must not receive the dispatcher's resume capability.
export class PrivateRunnerObservationWorker extends WorkerEntrypoint<VersionedPlatformEnv> {
  fetch(): Response { return new Response(null, { status: 404 }); }

  async readClosedRunnerRequests(input: Parameters<typeof closedRunnerRequests>[1]) {
    return closedRunnerRequests(this.env, input);
  }

  async readRunnerExecution(input: Parameters<typeof runnerExecution>[1]) {
    return runnerExecution(this.env, input);
  }
}

async function closedRunnerRequests(bindings: VersionedPlatformEnv, input: Parameters<typeof readPlatformRunnerExecution>[1]) {
  try {
    const env = composeTakoserverHostedWorkerEnv(bindings);
    if (env.TAKOSUMI_RUNNER_REQUEST_OBSERVATIONS !== "1" || input?.phase !== "settle") return null;
    const execution = await readPlatformRunnerExecution(env, input);
    if (!execution) return null;
    const windows = await readRunnerRequests(env.TAKOSUMI_CONTROL_DB, execution);
    return windows ? { execution, windows } : null;
  } catch {
    throw new Error("Runner observations unavailable");
  }
}

type RunnerExecutionInput = Parameters<typeof readPlatformRunnerExecution>[1]
  | Parameters<typeof readCancelledRunnerPlan>[1]
  | Parameters<typeof readFailedRunnerPlan>[1]
  | Parameters<typeof readFailedRunnerApply>[1];

async function runnerExecution(bindings: VersionedPlatformEnv, input: RunnerExecutionInput) {
  try {
    const env = composeTakoserverHostedWorkerEnv(bindings);
    if (input?.phase === "cancelled" || input?.phase === "failed-plan" || input?.phase === "failed-apply") {
      if (!runnerBillingWorkspaceAllowed(env, input.workspaceId) || env.TAKOSUMI_RUNNER_REQUEST_OBSERVATIONS !== "1") return null;
      if (input.phase === "failed-apply") return await readFailedRunnerApply(env.TAKOSUMI_CONTROL_DB,input);
      if (input.phase === "failed-plan") return await readFailedRunnerPlan(env.TAKOSUMI_CONTROL_DB,input);
      return await readCancelledRunnerPlan(env.TAKOSUMI_CONTROL_DB,input);
    }
    return await readPlatformRunnerExecution(env, input);
  } catch {
    throw new Error("Runner execution proof unavailable");
  }
}

/** Dedicated service binding. Never expose the directory through default fetch. */
export class PrivateWorkspaceBindingWorker extends WorkerEntrypoint<VersionedPlatformEnv> {
  fetch(): Response { return new Response(null, { status: 404 }); }

  async currentWorkspace(input: unknown) {
    try { return await readCurrentWorkspaceBinding(this.env, input); }
    catch { throw new Error("Workspace directory unavailable"); }
  }
}

/** Private RPC target used only by Takoserver's service binding. */
export class TakosumiRuntimeBindingMaterializerEntrypoint extends WorkerEntrypoint<
  VersionedPlatformEnv & RuntimeBindingMaterializerCloudflareEnv
> {
  async materializeRuntimeBindings(input: RuntimeBindingMaterializerInput) {
    try {
      return await runtimeBindingMaterializerFor(
        this.env,
      ).materializeRuntimeBindings(input);
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "takosumi.runtime_binding_materialization_failed",
          reason: runtimeBindingFailureReason(error),
        }),
      );
      throw error;
    }
  }

  async commitRuntimeBindings(
    input: RuntimeBindingMaterializerInput,
  ): Promise<void> {
    try {
      await runtimeBindingMaterializerFor(this.env).commitRuntimeBindings(
        input,
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "takosumi.runtime_binding_commit_failed",
          reason: runtimeBindingFailureReason(error),
        }),
      );
      throw error;
    }
  }

  rollbackRuntimeBindings(input: {
    readonly request: unknown;
    readonly rollbackReceipt: string;
  }) {
    return runtimeBindingMaterializerFor(this.env).rollbackRuntimeBindings(
      input,
    );
  }
}

const RUNTIME_BINDING_FAILURE_REASONS = new Set([
  "Capsule is already bound to another OIDC client",
  "HTTPS origin is invalid",
  "OIDC binding profile is invalid",
  "OIDC activation authority is invalid",
  "OIDC activation profile is unavailable",
  "OIDC callback path is invalid",
  "OIDC client is already bound to another Capsule",
  "OIDC client activation authority is invalid",
  "clock is invalid",
  "current Accounts OIDC client indexes drifted",
  "current Accounts OIDC client metadata drift is not allowed",
  "generated secret profile is invalid",
  "runtime binding Capsule is not current",
  "runtime binding Capsule execution authority is not current",
  "runtime binding InstallConfig is not current",
  "runtime binding authority contract is invalid",
  "runtime binding authority is invalid",
  "runtime binding authority is not current",
  "runtime binding commit authority changed during confirmation",
  "runtime binding commit requires Apply phase",
  "runtime binding name is invalid",
  "runtime binding phase is invalid",
  "runtime binding profile is invalid",
  "runtime binding profile is missing",
  "runtime binding OIDC grant differs from the DB-owned profile",
  "runtime binding request differs from the DB-owned profile",
  "runtime binding Accounts registration differs from derived values",
  "runtime binding set contains duplicates",
  "runtime binding set is invalid",
  "runtime materialization did not produce the exact binding set",
  "runtime materialization object is not closed",
]);

function runtimeBindingFailureReason(error: unknown): string {
  if (
    error instanceof TypeError &&
    (RUNTIME_BINDING_FAILURE_REASONS.has(error.message) ||
      /^(?:resourceName|scriptName|pairwiseSubjectSecret|derivationKey) is invalid$/u.test(
        error.message,
      ))
  ) {
    return error.message;
  }
  return "dependency_unavailable";
}

// Immediate Takosumi Mobile notifications attach to the invocation that
// records the Activity (a request or a Durable Object call) through the
// runtime's own per-invocation waitUntil (TASK-0119).
useInvocationWaitUntil(waitUntil);

type VersionedPlatformEnv = CloudflareWorkerEnv & {
  readonly TAKOSUMI_VERSION_METADATA?: PlatformWorkerVersionMetadata;
};

export default {
  async fetch(
    request: Request,
    env: VersionedPlatformEnv,
    context?: PlatformExecutionContext,
  ): Promise<Response> {
    const composed = composeTakoserverHostedWorkerEnv(env);
    return withPlatformWorkerVersion(
      await platformWorker.fetch(request, composed, context),
      env.TAKOSUMI_VERSION_METADATA,
    );
  },
  scheduled(
    event: unknown,
    env: VersionedPlatformEnv,
    context?: PlatformExecutionContext,
  ): Promise<void> {
    return platformWorker.scheduled(
      event,
      composeTakoserverHostedWorkerEnv(env),
      context,
    );
  },
};
