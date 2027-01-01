import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import {
  RUNNER_PROVIDER_LOCK_RESTORE_DIGEST_HEADER, RUNNER_TASK_REFUSAL_NONCE_HEADER,
  runnerTaskRefusalReason, type RunnerTaskRefusalReason,
} from "../../deploy/shared/runner-task-protocol.ts";
import type { ConnectionRunnerInvocation } from "../../core/domains/deploy-control/connection_runner.ts";
import {
  OpenTofuControllerError, OpenTofuRunnerExecutionError, OpenTofuRunnerInfrastructureError,
} from "../../core/domains/deploy-control/errors.ts";
import { readBoundedResponseBytes } from "./runner_artifact_reads.ts";
import { RUNNER_MUTATION_NOT_DISPATCHED_CODE, RUNNER_RUN_BUDGET_MS_HEADER } from "./runner_protocol.ts";
import { connectionContainerLauncher, type ContainerDriver } from "./connection_container_runner.ts";
import type { CloudflareWorkerEnv } from "./bindings.ts";
import type { ContainerHostContext } from "./connection_run_relay.ts";

type RemoteHost = {
  readonly origin: string;
  /** Dedicated, operator-provisioned mTLS binding. Never use global fetch. */
  readonly client: { fetch(request: Request): Promise<Response> };
  readonly contextForRun: (runId: string) => Promise<ContainerHostContext>;
  readonly profileId: string;
  readonly launchAuthority?: "private-container-host-v1";
  readonly accountId?: string;
  readonly imageName?: string;
};

/** Kept back from the job so its result and state can still be read. */
const RESULT_RESERVE_MS = 30_000;

function unavailable(): never {
  throw new Error("Private Runner task unavailable");
}

/** This launcher holds the only launch claim for the Run, and only it can send
 * the job. A failure before that one send therefore changed nothing. Typed
 * failures and cancellation already carry their own meaning. */
function beforeSubmit(input: ConnectionRunnerInvocation, signal: AbortSignal | undefined, error: unknown,
  refusal: RunnerTaskRefusalReason | undefined): unknown {
  if ((input.phase !== "apply" && input.phase !== "destroy") || signal?.aborted ||
    error instanceof OpenTofuControllerError || error instanceof OpenTofuRunnerExecutionError ||
    error instanceof OpenTofuRunnerInfrastructureError) return error;
  return new OpenTofuRunnerExecutionError(error instanceof Error ? error.message : "Private Runner task unavailable",
    { reason: RUNNER_MUTATION_NOT_DISPATCHED_CODE, ...(refusal ? { detail: refusal } : {}), originalError: error });
}

/** A Host refusal is final for a read-only Run: its one launch claim is used.
 * A change that was already sent keeps its own undecided outcome. */
function refusedReadOnlyTask(input: ConnectionRunnerInvocation, signal: AbortSignal | undefined, error: unknown,
  refusal: RunnerTaskRefusalReason | undefined): unknown {
  if (!refusal || input.phase === "apply" || input.phase === "destroy" || signal?.aborted) return error;
  return new OpenTofuRunnerExecutionError("runner request failed (runner_rejected)",
    { reason: "runner_rejected", detail: refusal, originalError: error });
}

/** Carry only the marker produced after the reviewed provider lock was
 * restored. The private Host still compares it with the submitted Plan and
 * its one recorded restore before dispatching Apply or Destroy. */
export function remoteRunnerRelayHeaders(
  request: Request, phase: ConnectionRunnerInvocation["phase"], path: string,
): Headers {
  const headers = new Headers();
  for (const key of ["content-type", "x-takosumi-plan-digest", "x-takosumi-runner-budget-ms",
    "x-takosumi-private-run-files-sequence"]) {
    const value = request.headers.get(key);
    if (value !== null) headers.set(key, value);
  }
  const marker = request.headers.get(RUNNER_PROVIDER_LOCK_RESTORE_DIGEST_HEADER);
  if (marker !== null) {
    if ((phase !== "apply" && phase !== "destroy") || request.method !== "POST" ||
      !/^\/runs\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(path) ||
      !/^sha256:[a-f0-9]{64}$/u.test(marker)) unavailable();
    headers.set(RUNNER_PROVIDER_LOCK_RESTORE_DIGEST_HEADER, marker);
  }
  return headers;
}

/** Use this pair together so the approval check and launch share one private endpoint. */
export function enrolledRemoteConnection(env: CloudflareWorkerEnv, host: RemoteHost & { readonly imageDigest: string }) {
  const { profileId, imageDigest } = host;
  const withIsolatedRunner = remoteConnectionLauncher(env, host);
  if (!/^sha256:[a-f0-9]{64}$/.test(imageDigest)) unavailable();
  const launchVerifier = Object.freeze({
    profileId, imageDigest,
    ...(host.launchAuthority ? { verifyBeforeRegistration: true as const } : {}),
    async verify() {
      return verifyRemoteConnectionHost(host);
    },
  });
  return { withIsolatedRunner, launchVerifier };
}

/** The explicit private-host mode requires the exact same proof on both sides. */
export async function verifyRemoteConnectionHost(host: Pick<RemoteHost,
  "origin" | "client" | "profileId" | "launchAuthority" | "accountId" | "imageName"> & { readonly imageDigest: string }): Promise<boolean> {
  const { origin, client, profileId, imageDigest, launchAuthority, accountId, imageName } = host;
  if (launchAuthority !== undefined && launchAuthority !== "private-container-host-v1") return false;
  if (launchAuthority === "private-container-host-v1" &&
    (!accountId || !/^[a-f0-9]{32}$/u.test(accountId) ||
      !imageName || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/u.test(imageName))) return false;
  if (launchAuthority === undefined && (accountId !== undefined || imageName !== undefined)) return false;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "https:" || parsed.origin !== origin || parsed.username || parsed.password ||
      !/^oci-[a-f0-9]{64}$/.test(profileId) || !/^sha256:[a-f0-9]{64}$/.test(imageDigest)) return false;
    const nonce = crypto.randomUUID();
    const signal = AbortSignal.timeout(5_000);
    const response = await client.fetch(new Request(origin + "/v1/tasks/" + profileId.slice(4) + "/verify", {
      method: "POST", redirect: "manual", signal, headers: { "content-type": "application/json" },
      body: JSON.stringify({ imageDigest, nonce, ...(launchAuthority ? { launchAuthority } : {}) }),
    }));
    if (response.status !== 200 || response.redirected || response.type === "opaqueredirect" ||
        response.headers.get("content-type") !== "application/json") {
      await response.body?.cancel().catch(() => {});
      return false;
    }
    const proof = JSON.parse(new TextDecoder().decode(
      await readBoundedResponseBytes(response, "runner_response", 1024, signal),
    ));
    return proof?.capability === "runner.oci.launch" && proof.profileId === profileId &&
      proof.imageDigest === imageDigest && proof.nonce === nonce &&
      proof.launchAuthority === launchAuthority &&
      (launchAuthority === "private-container-host-v1"
        ? proof.accountId === accountId && proof.imageName === imageName
        : proof.accountId === undefined && proof.imageName === undefined) && !signal.aborted;
  } catch { return false; }
}

export function remoteConnectionLauncher(env: CloudflareWorkerEnv, host: RemoteHost) {
  return connectionContainerLauncher(env, remoteContainerDriver(host));
}

export function remoteContainerDriver(host: RemoteHost): ContainerDriver {
  const { origin, client, profileId } = host;
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin || !client?.fetch ||
    !/^oci-[a-f0-9]{64}$/.test(profileId)) unavailable();
  return {
    contextForRun: id => host.contextForRun(id),
    async withTask(input, control, approval, use) {
      let submitted = false;
      // The latest Host reply decides, so a refused readiness probe that later
      // succeeded is never reported as the cause.
      let refusal: RunnerTaskRefusalReason | undefined;
      const refusalNonce = crypto.randomUUID();
      const observe = (response: Response) => { refusal = runnerTaskRefusalReason(response, refusalNonce); };
      try {
        if (input.profileId !== profileId || input.computeProvider === "operator" ||
            !approval.executionApproved || !approval.spendingApproved) unavailable();
        if (host.launchAuthority && !await verifyRemoteConnectionHost({ ...host,
          imageDigest: input.imageDigest })) unavailable();
        const digest = await stableJsonDigest(input);
        const root = origin + "/v1/tasks/" + digest.slice(7);
        const expiresAt = Math.floor(Math.min(approval.expiresAt, control.deadlineAt ?? Infinity, Date.now() + 900_000));
        const payload = JSON.stringify({
          profileId, imageDigest: input.imageDigest, runId: input.runId,
          planRunId: input.planRunId, phase: input.phase, expiresAt,
          approvalDigest: await stableJsonDigest(approval.approvalId),
        });
        await control.checkClaim();
        const ms = Math.min(60_000, Math.floor(expiresAt - Date.now()));
        if (ms <= 0) unavailable();
        const timeout = AbortSignal.timeout(ms);
        const signal = control.signal ? AbortSignal.any([timeout, control.signal]) : timeout;
        const opened = await client.fetch(new Request(root + "/open", {
          method: "POST", redirect: "manual", signal, body: payload,
          headers: { "content-type": "application/json", [RUNNER_TASK_REFUSAL_NONCE_HEADER]: refusalNonce },
        }));
        observe(opened);
        if (opened.status !== 201 || opened.redirected || opened.type === "opaqueredirect" ||
            opened.headers.get("content-type") !== "application/json") {
          await opened.body?.cancel().catch(() => {});
          unavailable();
        }
        const receipt = JSON.parse(new TextDecoder().decode(
          await readBoundedResponseBytes(opened, "runner_response", 2048, signal),
        )) as Record<string, unknown>;
        if (receipt.runId !== input.runId || receipt.profileId !== profileId ||
            receipt.imageDigest !== input.imageDigest || receipt.isolation !== "single-run" ||
            receipt.invocationDigest !== digest) unavailable();
        let completed = false;
        try {
          await control.checkClaim();
          const result = await use({
            runId: input.runId, imageDigest: input.imageDigest, profileId, isolation: "single-run",
          }, {
            async fetch(request) {
              const path = new URL(request.url).pathname;
              const submitting = request.method === "POST" && /^\/runs\/[^/]+$/.test(path);
              if (submitting && submitted) unavailable();
              const headers = remoteRunnerRelayHeaders(request, input.phase, path);
              headers.set(RUNNER_TASK_REFUSAL_NONCE_HEADER, refusalNonce);
              // Reuse the relay's bounded stream. A second copy of a 50 MiB
              // source archive would compete with the original in one isolate.
              if (request.method !== "GET" && Date.now() >= expiresAt) unavailable();
              if (submitting) {
                // The host cuts the reply off at expiresAt. Let the job stop
                // itself first, with time left to read its state back.
                const left = Math.max(0, expiresAt - Date.now() - RESULT_RESERVE_MS);
                const asked = headers.get(RUNNER_RUN_BUDGET_MS_HEADER);
                const budget = asked !== null && /^\d{1,9}$/u.test(asked) ? Number(asked) : Infinity;
                headers.set(RUNNER_RUN_BUDGET_MS_HEADER, String(Math.min(budget, left)));
              }
              const init = {
                method: request.method, headers, redirect: "manual" as const, signal: request.signal,
                body: request.body, duplex: "half" as const,
              };
              const outgoing = new Request(root + "/relay" + path, init);
              if (submitting) submitted = true;
              const response = await client.fetch(outgoing);
              observe(response);
              if (response.redirected || response.type === "opaqueredirect" ||
                  (response.status >= 300 && response.status < 400)) {
                await response.body?.cancel().catch(() => {});
                unavailable();
              }
              return response;
            },
          });
          completed = true;
          return result;
        } finally {
          // A missing mutation result retains its task for recovery. Source
          // inspection and sync are read-only, one-claim tasks like Plan.
          if (!submitted || completed || ["plan", "source_sync", "compatibility_check"].includes(input.phase)) {
            const retired = await client.fetch(new Request(root + "/retire", {
              method: "POST", redirect: "manual", signal: AbortSignal.timeout(30_000),
            })).catch(() => undefined);
            await retired?.body?.cancel().catch(() => {});
            if (retired?.status !== 204 || retired.redirected || retired.type === "opaqueredirect") {
              console.warn("Private Runner cleanup pending", { runId: input.runId });
            }
          }
        }
      } catch (error) {
        if (refusal) {
          console.warn("Private Runner Host refused the task", { runId: input.runId, phase: input.phase, reason: refusal });
        }
        const failure = refusedReadOnlyTask(input, control.signal, error, refusal);
        throw submitted ? failure : beforeSubmit(input, control.signal, failure, refusal);
      }
    },
  };
}
