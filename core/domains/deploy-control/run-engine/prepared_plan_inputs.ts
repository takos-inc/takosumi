import type {
  DispatchGeneratedRoot,
  DispatchPriorState,
  DispatchRuntimeInputs,
  DispatchStateAdoption,
  InstallConfig,
  PlanRun,
} from "@takosumi/internal/deploy-control-api";
import type { JsonValue } from "takosumi-contract";
import { stableJsonDigest, stableStringify } from "../../../shared/runtime/digest.ts";
import { OpenTofuControllerError } from "../errors.ts";
import type { RunModuleDispatch } from "../runner_contract.ts";
import {
  planRunExecutionInputsDigestMaterial,
  type OpenTofuControlStore,
  type PlanRunInputs,
} from "../store.ts";
import { normalizeVariables } from "../validation.ts";

type PreparedPlanInputReader = Pick<
  OpenTofuControlStore,
  "getPlanRunInputs" | "hasRetiredDependenciesForConsumer" | "getInstallConfig"
>;

/** Refuses historical pins and retained dependency rows before execution. */
export async function assertPlanHasNoRetiredDependencies(
  store: Pick<OpenTofuControlStore, "hasRetiredDependenciesForConsumer">,
  planRun: PlanRun,
): Promise<void> {
  const capsuleId = planRun.capsuleId ?? planRun.capsuleContext?.capsuleId;
  if (
    planRun.dependencySnapshotId === undefined &&
    (!capsuleId || !(await store.hasRetiredDependenciesForConsumer(capsuleId)))
  ) return;
  throw new OpenTofuControllerError(
    "dependency_retired",
    `dependency_retired: plan run ${planRun.id} has retired dependency inputs; create a new plan`,
    { reason: "dependency_retired" },
  );
}

/**
 * Loads and authenticates the exact plaintext preparation bundle committed
 * atomically with a PlanRun. Historical/torn rows deliberately fail closed:
 * neither restart repair nor Apply may synthesize `{}` or a different root.
 */
export async function requirePreparedPlanRunInputs(
  store: PreparedPlanInputReader,
  planRun: PlanRun,
): Promise<PlanRunInputs> {
  await assertPlanHasNoRetiredDependencies(store, planRun);
  const executionInputsDigest = planRun.executionInputsDigest?.trim();
  if (!executionInputsDigest) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `plan_run_inputs_unprepared: plan run ${planRun.id} has no exact preparation digest`,
      { reason: "plan_run_inputs_unprepared" },
    );
  }
  const inputs = await store.getPlanRunInputs(planRun.id);
  if (!inputs) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `plan_run_inputs_missing: plan run ${planRun.id} has no exact prepared inputs`,
      { reason: "plan_run_inputs_missing" },
    );
  }
  if (
    inputs.planRunId !== planRun.id ||
    stableStringify(inputs.runnerAssignment ?? null) !== stableStringify(planRun.runnerAssignment ?? null) ||
    (planRun.runnerAssignment !== undefined && planRun.runnerAssignment.runnerProfileId !== planRun.runnerProfileId) ||
    !Object.prototype.hasOwnProperty.call(inputs, "variables")
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `plan_run_inputs_corrupt: plan run ${planRun.id} inputs do not match their owner`,
      { reason: "plan_run_inputs_corrupt" },
    );
  }
  let variables: Readonly<Record<string, JsonValue>>;
  try {
    variables = normalizeVariables(inputs.variables);
  } catch {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `plan_run_inputs_corrupt: plan run ${planRun.id} variables are not valid JSON input`,
      { reason: "plan_run_inputs_corrupt" },
    );
  }
  const normalizedInputs: PlanRunInputs = { ...inputs, variables };
  if ((await stableJsonDigest(variables)) !== planRun.variablesDigest) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `plan_run_inputs_corrupt: plan run ${planRun.id} variables changed after preparation`,
      { reason: "plan_run_inputs_corrupt" },
    );
  }
  const actualDigest = await stableJsonDigest(
    planRunExecutionInputsDigestMaterial(normalizedInputs),
  );
  if (actualDigest !== executionInputsDigest) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `plan_run_inputs_corrupt: plan run ${planRun.id} exact preparation digest changed`,
      { reason: "plan_run_inputs_corrupt" },
    );
  }
  if (stableStringify(planRun.rollbackInstallConfig ?? null) !==
    stableStringify(inputs.rollbackInstallConfig ?? null) ||
    (planRun.rollbackInstallConfig && !await verifiedRollbackInstallConfig(store, planRun))) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "The earlier version's verified input mapping is no longer available.",
      { reason: "rollback_applied_variables_unproven" },
    );
  }
  return normalizedInputs;
}

/**
 * Initial-install continuation is safe only when the reviewed inputs carry no
 * additional Apply-time values, credentials, historical state, or commands.
 * The app can publish a screen and revalidate non-secret module values.
 * Creating Interface bindings would grant access and needs review.
 */
export function initialInstallApplyInputsAreSideEffectFree(
  inputs: PlanRunInputs,
  ownerAccountId?: string,
): boolean {
  const empty = (value: unknown) => value === undefined || (Array.isArray(value) && value.length === 0);
  const interfaces = inputs.interfaceMaterialization;
  return inputs.operatorModule === undefined && inputs.sourceBuild === undefined &&
    empty(inputs.lifecycleActions) && empty(inputs.runtimeInputs) &&
    empty(inputs.privateRunFileSlots) &&
    inputs.stateAdoption === undefined && inputs.priorState === undefined &&
    (interfaces === undefined || (Array.isArray(interfaces?.blueprints) &&
      interfaces.blueprints.every((blueprint) => blueprint &&
        (empty(blueprint.bindings) ||
          (ownerAccountId !== undefined && blueprint.spec.type === "interface.ui.surface" &&
            blueprint.spec.version === "1" &&
            blueprint.spec.access?.visibility === "workspace" &&
            Object.keys(blueprint.spec.access).length === 1 &&
            Array.isArray(blueprint.bindings) && blueprint.bindings.length === 1 &&
            blueprint.bindings[0]?.subjectRef?.kind === "Principal" &&
            blueprint.bindings[0].subjectRef.id === ownerAccountId &&
            blueprint.bindings[0].subject === undefined &&
            blueprint.bindings[0].permissions.length === 1 &&
            blueprint.bindings[0].permissions[0] === "ui.open" &&
            blueprint.bindings[0].delivery?.type === "none" &&
            Object.keys(blueprint.bindings[0].delivery).length === 1)))));
}

export async function verifiedRollbackInstallConfig(
  store: Pick<OpenTofuControlStore, "getInstallConfig">,
  plan: PlanRun,
): Promise<InstallConfig | undefined> {
  const reference = plan.rollbackInstallConfig;
  if (!reference || plan.origin?.kind !== "rollback") return undefined;
  // Workspace-owned settings are insert-only. Shared templates can be
  // patched after detachment and cannot serve as durable rollback evidence.
  const config = await store.getInstallConfig(reference.id);
  return config?.id === reference.id && config.workspaceId === plan.workspaceId &&
    await stableJsonDigest(config) === reference.digest ? config : undefined;
}

/**
 * Reads module dispatch fields off the persisted plan-run-inputs sidecar.
 * Defensive copies are not needed because the store hands back its own records
 * and the runner job only reads.
 */
export function moduleDispatchFromInputs(
  inputs:
    | {
        readonly generatedRoot?: DispatchGeneratedRoot;
        readonly operatorModule?: RunModuleDispatch["operatorModule"];
        readonly workspaceOutputAllowlist?: InstallConfig["outputAllowlist"];
        readonly outputAllowlist?: InstallConfig["outputAllowlist"];
        readonly sourceBuild?: InstallConfig["sourceBuild"];
        readonly lifecycleActions?: InstallConfig["lifecycleActions"];
        readonly stateAdoption?: DispatchStateAdoption;
        readonly priorState?: DispatchPriorState;
        readonly runtimeInputs?: readonly DispatchRuntimeInputs[];
        readonly privateRunFileSlots?: InstallConfig["privateRunFiles"];
      }
    | undefined,
): RunModuleDispatch {
  if (!inputs) return {};
  return {
    ...(inputs.generatedRoot ? { generatedRoot: inputs.generatedRoot } : {}),
    ...(inputs.operatorModule
      ? {
          operatorModule: inputs.operatorModule,
          legacySourcelessDestroyRecovery: true as const,
        }
      : {}),
    ...(inputs.workspaceOutputAllowlist
      ? { workspaceOutputAllowlist: inputs.workspaceOutputAllowlist }
      : {}),
    ...(inputs.outputAllowlist
      ? { outputAllowlist: inputs.outputAllowlist }
      : {}),
    ...(inputs.sourceBuild ? { sourceBuild: inputs.sourceBuild } : {}),
    ...(inputs.lifecycleActions
      ? { lifecycleActions: inputs.lifecycleActions }
      : {}),
    ...(inputs.stateAdoption ? { stateAdoption: inputs.stateAdoption } : {}),
    ...(inputs.priorState ? { priorState: inputs.priorState } : {}),
    ...(inputs.runtimeInputs && inputs.runtimeInputs.length > 0
      ? { runtimeInputs: inputs.runtimeInputs }
      : {}),
    ...(inputs.privateRunFileSlots && inputs.privateRunFileSlots.length > 0
      ? { privateRunFileSlots: inputs.privateRunFileSlots }
      : {}),
  };
}
