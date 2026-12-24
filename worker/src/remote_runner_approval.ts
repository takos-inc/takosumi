import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import { refuseConnectionLaunch } from "../../core/domains/deploy-control/connection_launch.ts";
import type { D1RunnerRegistration } from "./d1_connection_runner.ts";
import { readBoundedResponseBytes } from "./runner_artifact_reads.ts";

/** Read an existing execution and spend approval from the enrolled task
 * owner. No task, credential, State or proposed decision crosses this API. */
export function remoteRunnerApproval(remote: {
  readonly origin: string;
  readonly client: { fetch(request: Request): Promise<Response> };
}): D1RunnerRegistration["host"]["authorize"] {
  const { origin, client } = remote;
  const url = URL.parse(origin);
  if (!url || url.protocol !== "https:" || url.origin !== origin || typeof client?.fetch !== "function")
    refuseConnectionLaunch();
  return async (invocation, control) => {
    if (invocation.computeProvider !== undefined || control.runLease?.runId !== invocation.runId ||
        !control.runLease.leaseToken) refuseConnectionLaunch();
    const nonce = crypto.randomUUID();
    const digest = await stableJsonDigest(invocation);
    const deadline = Math.min(Date.now() + 5000, control.deadlineAt ?? Infinity);
    const ms = Math.floor(deadline - Date.now());
    if (!Number.isSafeInteger(ms) || ms <= 0) refuseConnectionLaunch();
    const timeout = AbortSignal.timeout(ms);
    const signal = control.signal ? AbortSignal.any([control.signal, timeout]) : timeout;
    signal.throwIfAborted();
    const response = await client.fetch(new Request(origin + "/v1/tasks/" + digest.slice(7) + "/approval", {
      method: "POST", redirect: "manual", signal, headers: { "content-type": "application/json" },
      body: JSON.stringify({ nonce }),
    }));
    if (response.status !== 200 || response.redirected || response.type === "opaqueredirect" ||
        response.headers.get("content-type") !== "application/json") {
      await response.body?.cancel().catch(() => {});
      refuseConnectionLaunch();
    }
    const value = JSON.parse(new TextDecoder().decode(
      await readBoundedResponseBytes(response, "runner_response", 1024, signal),
    ));
    if (signal.aborted || Date.now() >= deadline || value?.nonce !== nonce || value.invocationDigest !== digest ||
        value.executionApproved !== true || value.spendingApproved !== true ||
        typeof value.approvalId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value.approvalId) ||
        !Number.isSafeInteger(value.expiresAt) || value.expiresAt <= Date.now()) refuseConnectionLaunch();
    return { executionApproved: true, spendingApproved: true, approvalId: value.approvalId, expiresAt: value.expiresAt };
  };
}
