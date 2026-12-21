import type { ConnectionRunnerApproval, ConnectionRunnerInvocation } from "./connection_runner.ts";
import { OpenTofuControllerError } from "./errors.ts";
import type { RunExecutionControl } from "./runner_contract.ts";
import { stableJsonDigest } from "../../shared/runtime/digest.ts";

export interface LaunchApproval extends ConnectionRunnerApproval {
  /** A globally unique, single-use identifier issued by the host, never a credential. */
  readonly approvalId: string;
  readonly expiresAt: number;
}

export function refuseConnectionLaunch(): never {
  throw new OpenTofuControllerError("failed_precondition", "Runner launch was not admitted.",
    { reason: "runner_launch_not_admitted" });
}

/** Both storage adapters consume these identities before opening an OCI task. */
export async function prepareConnectionLaunch(
  input: ConnectionRunnerInvocation, control: RunExecutionControl, approval: LaunchApproval,
) {
  const lease = control.runLease;
  const deadline = Math.min(approval.expiresAt, control.deadlineAt ?? Infinity);
  if (!lease?.leaseToken || lease.runId !== input.runId ||
      approval.executionApproved !== true || approval.spendingApproved !== true ||
      typeof approval.approvalId !== "string" || !approval.approvalId.trim() ||
      approval.approvalId !== approval.approvalId.trim() || approval.approvalId.length > 256 ||
      !Number.isSafeInteger(approval.expiresAt) || !Number.isFinite(deadline) || deadline <= Date.now()) refuseConnectionLaunch();
  control.signal?.throwIfAborted();
  const approvalDigest = await stableJsonDigest(approval.approvalId);
  const invocationDigest = await stableJsonDigest(input);
  return { lease, approvalDigest, invocationDigest, deadline };
}
