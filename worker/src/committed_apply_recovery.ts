import { OpenTofuControllerError } from "../../core/domains/deploy-control/errors.ts";
import type { TakosumiOperations } from "../../core/bootstrap.ts";
import type { RunDispatchControl } from "../../core/domains/deploy-control/mod.ts";
import type { CloudflareContainerOpenTofuRunner } from "./container_runner.ts";

type Operations = Pick<TakosumiOperations, "dispatchQueuedRun">;
type ApplyReceiptReader = Pick<CloudflareContainerOpenTofuRunner, "committedApplyReceiptProbe">;

export type RunOwnerDispatch = (
  dispatch: Parameters<Operations["dispatchQueuedRun"]>[0],
  control?: RunDispatchControl,
) => Promise<void>;

/** Binds the receipt reader owned by the same private RunOwner service. */
export function bindRunOwnerDispatch(
  service: { readonly operations: Operations },
  runner: ApplyReceiptReader,
  connection?: (runId: string, workspaceId: string) => Promise<ReturnType<ApplyReceiptReader["committedApplyReceiptProbe"]> | "hold" | undefined>,
): RunOwnerDispatch {
  return async (dispatch, control = {}) => {
    const operations = service.operations;
    if (dispatch.action !== "apply") return operations.dispatchQueuedRun(dispatch, control);
    const claimed = connection && await connection(dispatch.runId, dispatch.workspaceId);
    // Leave the running ledger row for the owner's observation/repair loop.
    // A retired launcher or revoked assignment cannot attest a failed mutation.
    if (claimed === "hold") return;
    try {
      await operations.dispatchQueuedRun(dispatch, {
        ...control,
        committedApplyReceiptProbe: claimed ?? runner.committedApplyReceiptProbe(dispatch.runId),
      });
    } catch (error) {
      if (claimed && error instanceof OpenTofuControllerError && error.code === "failed_precondition") return;
      throw error;
    }
  };
}
