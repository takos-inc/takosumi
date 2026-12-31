import type {
  DispatchGeneratedRoot,
  DispatchPriorState,
  DispatchRuntimeInputs,
  DispatchStateAdoption,
  InstallConfig,
  InitialInstallCreateScope,
  PlanRun,
} from "@takosumi/internal/deploy-control-api";
import type { JsonValue } from "takosumi-contract";
import type { Capsule } from "takosumi-contract/capsules";
import type { StateVersion } from "takosumi-contract/state-versions";
import { hasValidDerivedTargetSeal } from "../../capsules/repository_re_adoption.ts";
import { stableJsonDigest, stableStringify } from "../../../shared/runtime/digest.ts";
import { OpenTofuControllerError } from "../errors.ts";
import type { RunModuleDispatch } from "../runner_contract.ts";
import {
  planRunExecutionInputsDigestMaterial,
  validInstallerMcpReview,
  type OpenTofuControlStore,
  type PlanRunInputs,
} from "../store.ts";
import { normalizeVariables } from "../validation.ts";
import { readCurrentStatePlanProvenance } from "./applied_state_provenance.ts";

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
    stableStringify(inputs.protectedModuleInputs ?? null) !== stableStringify(planRun.protectedModuleInputs ?? null) ||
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
 * A first install can continue only within the scope of its original click.
 * No extra commands, prior state or apply-time credentials are authorized.
 * A normal launch binding targets only the installer. That same installer
 * can opt into one reviewed app-local MCP interface at the original click.
 * OAuth client authorization is separate from this binding.
 */
export async function initialInstallInputsMatchReview(
  inputs: PlanRunInputs,
  ownerAccountId?: string,
  installerMcp?: InitialInstallCreateScope["installerMcp"],
): Promise<boolean> {
  const empty = (value: unknown) => value === undefined || (Array.isArray(value) && value.length === 0);
  if (inputs.operatorModule !== undefined || inputs.sourceBuild !== undefined ||
    !empty(inputs.lifecycleActions) || !empty(inputs.runtimeInputs) || !empty(inputs.privateRunFileSlots) ||
    inputs.stateAdoption !== undefined || inputs.priorState !== undefined ||
    !validInstallerMcpReview(installerMcp)) return false;
  const interfaces = inputs.interfaceMaterialization;
  if (interfaces === undefined) return !installerMcp;
  if (!Array.isArray(interfaces?.blueprints)) return false;
  let matchedMcp = false;
  for (const blueprint of interfaces.blueprints) {
    if (!blueprint) return false;
    if (installerMcp && blueprint.spec?.type === "mcp.server") {
      const { bindings, ...definition } = blueprint;
      const { access, inputs } = definition.spec;
      // Pin the complete mapping as compiled from the reviewed module. Never
      // infer an endpoint from the name of an OpenTofu output.
      const inputName = access?.resourceUriInput;
      if (!ownerAccountId || matchedMcp || access?.visibility !== "workspace" ||
        access.policyRef !== undefined || !inputName || inputs?.[inputName]?.source !== "capsule_output" ||
        stableStringify(bindings) !== stableStringify([{
          key: "installer", subjectRef: { kind: "Principal", id: ownerAccountId },
          permissions: ["mcp.invoke"], delivery: { type: "oauth2" },
        }]) || await stableJsonDigest(definition) !== installerMcp.definitionDigest) return false;
      matchedMcp = true;
      continue;
    }
    if (empty(blueprint.bindings)) continue;
    const binding = blueprint.bindings?.[0];
    if (!ownerAccountId || blueprint.spec?.type !== "interface.ui.surface" ||
      blueprint.spec.version !== "1" || blueprint.spec.access?.visibility !== "workspace" ||
      Object.keys(blueprint.spec.access).length !== 1 ||
      !Array.isArray(blueprint.bindings) || blueprint.bindings.length !== 1 ||
      binding?.subjectRef?.kind !== "Principal" || binding.subjectRef.id !== ownerAccountId ||
      binding.subject !== undefined || !Array.isArray(binding.permissions) ||
      binding.permissions.length !== 1 || binding.permissions[0] !== "ui.open" ||
      binding.delivery?.type !== "none" || Object.keys(binding.delivery).length !== 1) return false;
  }
  return matchedMcp === (installerMcp !== undefined);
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

type AppliedConfigReader =
  & Parameters<typeof readCurrentStatePlanProvenance>[0]
  & Pick<OpenTofuControlStore, "getInstallConfig">;

/**
 * Selects the immutable InstallConfig that supplied an authenticated applied
 * StateVersion. A later re-adoption may already be current while teardown
 * still needs the old module and secret generation. This is shared with the
 * credential broker so Plan and dispatch make the same selection.
 */
export async function resolveAppliedPlanInstallConfig(
  store: AppliedConfigReader,
  capsule: Capsule,
  currentConfig: InstallConfig,
  appliedState: { readonly plan: PlanRun; readonly producer: StateVersion },
  executionEpoch: number | undefined,
  operation: "destroy" | "rollback",
): Promise<InstallConfig | undefined> {
  const receipt = currentConfig.internal?.reAdoption;
  if (!appliedState.plan.rollbackInstallConfig && !currentConfig.internal?.workspacePolicyBake &&
    !receipt?.previousStateVersionId) return;

  const unavailable = () => new OpenTofuControllerError(
    "failed_precondition",
    "The applied input mapping for this app cannot be verified.",
    { reason: `${operation}_applied_variables_unproven` },
  );
  let state = appliedState;
  // A partial destroy advances state without adopting any saved settings.
  // Follow its verified predecessor after resolving any Restore edges.
  while (state.plan.operation === "destroy") {
    const { plan, producer } = state;
    if (!plan.capsuleCurrentStateVersionId || !plan.baseStateGeneration ||
      plan.baseStateGeneration + 1 !== producer.generation) throw unavailable();
    const previous = await readCurrentStatePlanProvenance(store, {
      ...capsule,
      currentStateVersionId: plan.capsuleCurrentStateVersionId,
      currentStateGeneration: plan.baseStateGeneration,
    });
    if (!previous) throw unavailable();
    state = previous;
  }

  if (state.plan.rollbackInstallConfig) {
    const historical = await verifiedRollbackInstallConfig(store, state.plan);
    if (!historical) throw unavailable();
    return historical;
  }

  const appliedEpoch = state.plan.capsuleExecutionAuthorityEpoch ?? 1;
  if (typeof executionEpoch !== "number" || !Number.isSafeInteger(appliedEpoch) ||
    appliedEpoch < 1 || appliedEpoch > executionEpoch) throw unavailable();
  let config = currentConfig;
  const seen = new Set<string>();
  while (true) {
    const reAdoption = config.internal?.reAdoption;
    const policyBake = reAdoption ? undefined : config.internal?.workspacePolicyBake;
    const predecessor = reAdoption ?? policyBake;
    if (!predecessor) break;
    if (seen.has(config.id) || config.workspaceId !== capsule.workspaceId) throw unavailable();
    seen.add(config.id);
    if (reAdoption) {
      const previousEpoch = reAdoption.previousExecutionAuthorityEpoch;
      if (reAdoption.capsuleId !== capsule.id || !Number.isSafeInteger(previousEpoch) ||
        previousEpoch < 1 || previousEpoch >= executionEpoch ||
        !await hasValidDerivedTargetSeal(config)) throw unavailable();
      if (previousEpoch < appliedEpoch) break;
      executionEpoch = previousEpoch;
    }
    const previous = await store.getInstallConfig(predecessor.previousInstallConfigId);
    if (!previous || previous.id !== predecessor.previousInstallConfigId ||
      (previous.workspaceId !== undefined && previous.workspaceId !== capsule.workspaceId) ||
      await stableJsonDigest(previous) !== predecessor.previousInstallConfigDigest) throw unavailable();
    if (policyBake && (policyBake.workspaceId !== capsule.workspaceId ||
      stableStringify([config.variableMapping, config.installContextVariableMapping]) !==
        stableStringify([previous.variableMapping, previous.installContextVariableMapping]))) throw unavailable();
    config = previous;
  }
  return config;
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
