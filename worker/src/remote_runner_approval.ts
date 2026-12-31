import { stableJsonDigest } from "../../core/shared/runtime/digest.ts";
import { refuseConnectionLaunch } from "../../core/domains/deploy-control/connection_launch.ts";
import type { D1RunnerRegistration } from "./d1_connection_runner.ts";
import { readBoundedResponseBytes } from "./runner_artifact_reads.ts";
import { writeD1CustomerRunnerApproval } from "./d1_customer_runner_approval.ts";
import type { CustomerRunnerRunAuthority } from "./customer_runner_owner.ts";
import type { D1CustomerRunnerHostOption } from "./d1_customer_runner_registrations.ts";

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

/** Explicit host-owner opt-in: an authenticated Control consent is imported
 * over the already-pinned mTLS binding. The host remains a separate authority. */
export function remoteRunnerDelegatedApproval(
  remote: Parameters<typeof remoteRunnerApproval>[0],
  authority: CustomerRunnerRunAuthority,
  hostOption: D1CustomerRunnerHostOption,
): D1RunnerRegistration["host"]["authorize"] {
  const read = remoteRunnerApproval(remote);
  return async (invocation, control) => {
    const issued = await writeD1CustomerRunnerApproval(authority, hostOption, invocation, control);
    const matches = (value: Awaited<ReturnType<typeof read>>) =>
      value.approvalId === issued.approvalId && value.expiresAt === issued.expiresAt;
    const already = await read(invocation, control).catch(() => undefined);
    if (already) {
      if (matches(already)) return already;
      refuseConnectionLaunch();
    }
    const nonce = crypto.randomUUID();
    const digest = await stableJsonDigest(invocation);
    const deadline = Math.min(Date.now() + 5000, control.deadlineAt ?? Infinity, issued.expiresAt);
    const ms = Math.floor(deadline - Date.now());
    if (!Number.isSafeInteger(ms) || ms <= 0) refuseConnectionLaunch();
    const timeout = AbortSignal.timeout(ms);
    const signal = control.signal ? AbortSignal.any([control.signal, timeout]) : timeout;
    signal.throwIfAborted();
    let response: Response | undefined;
    try {
      response = await remote.client.fetch(new Request(remote.origin + "/v1/tasks/" + digest.slice(7) + "/approve", {
        method: "POST", redirect: "manual", signal, headers: { "content-type": "application/json" },
        body: JSON.stringify({ nonce, invocation, approval: issued }),
      }));
      if ((response.status === 200 || response.status === 201) && !response.redirected &&
          response.type !== "opaqueredirect" && response.headers.get("content-type") === "application/json") {
        const value = JSON.parse(new TextDecoder().decode(
          await readBoundedResponseBytes(response, "runner_response", 1024, signal)));
        if (value?.nonce !== nonce || value.invocationDigest !== digest ||
            value.approvalId !== issued.approvalId || value.expiresAt !== issued.expiresAt) {
          refuseConnectionLaunch();
        }
      }
    } finally { await response?.body?.cancel().catch(() => {}); }
    const confirmed = await read(invocation, control);
    if (!matches(confirmed)) refuseConnectionLaunch();
    return confirmed;
  };
}
