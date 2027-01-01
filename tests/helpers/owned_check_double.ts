import type { ControlPlaneOperations } from "../../accounts/service/src/control-operations.ts";
import { OpenTofuControllerError } from "../../core/domains/deploy-control/errors.ts";
import type { InstallPlanCompatibilityCheckRequest, OwnedCompatibilityCheck } from "../../core/domains/sources/mod.ts";

/** A host whose Run owner takes as long as the test wants for each check. */
export function deferChecksToOwner(
  operations: ControlPlaneOperations,
  onStart: (check: OwnedCompatibilityCheck) => Promise<void> = async () => {},
) {
  const settle = operations.createSourceCompatibilityCheck.bind(operations);
  const checks = new Map<string, "running" | "settled">();
  const starts: OwnedCompatibilityCheck[] = [];
  const contexts: unknown[] = [];
  Object.assign(operations, {
    createSourceCompatibilityCheck: async (...input: Parameters<typeof settle>) => {
      const { runId } = (input[1] as InstallPlanCompatibilityCheckRequest).installPlanIdentity;
      if (checks.get(runId) === "settled") return await settle(...input);
      checks.set(runId, "running");
      contexts.push(input[2]);
      throw new OpenTofuControllerError("failed_precondition", "running", { reason: "compatibility_check_running" });
    },
    followOwnedCompatibilityCheck: async (check: OwnedCompatibilityCheck, options?: { readonly readOnly?: true }) => {
      const status = checks.get(check.runId);
      if (status === "running" && !options?.readOnly) {
        starts.push(check);
        await onStart(check);
      }
      return status;
    },
  });
  return {
    checks, starts, contexts,
    finish: () => { for (const id of checks.keys()) checks.set(id, "settled"); },
  };
}
