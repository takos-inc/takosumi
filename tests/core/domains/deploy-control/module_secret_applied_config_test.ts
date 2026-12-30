import { expect, test } from "bun:test";
import type { InstallConfig, PlanRun } from "@takosumi/internal/deploy-control-api";
import type { Capsule } from "takosumi-contract/capsules";
import type { StateVersion } from "takosumi-contract/state-versions";
import {
  installConfigSuccessorDigest,
} from "../../../../core/domains/capsules/repository_re_adoption.ts";
import {
  resolveAppliedPlanInstallConfig,
} from "../../../../core/domains/deploy-control/run-engine/prepared_plan_inputs.ts";
import { stableJsonDigest } from "../../../../core/shared/runtime/digest.ts";

const capsule = {
  id: "cap_generation_proof",
  workspaceId: "workspace_generation_proof",
} as Capsule;
const previous = {
  id: "cfg_previous",
  workspaceId: capsule.workspaceId,
  name: "previous",
  variableMapping: {},
  outputAllowlist: {},
  policy: {},
  moduleSecretNames: ["access_passcode"],
  createdAt: "2026-12-30T00:00:00.000Z",
  updatedAt: "2026-12-30T00:00:00.000Z",
} satisfies InstallConfig;

async function successor(
  old: InstallConfig,
  generation: string,
  names: readonly string[] | undefined = old.moduleSecretNames,
): Promise<InstallConfig> {
  const candidate: InstallConfig = {
    ...old,
    id: generation,
    ...(names ? { moduleSecretNames: names } : {}),
    moduleSecretGeneration: generation,
    internal: {
      reason: "per_install_overrides",
      sourceSnapshotId: "snapshot_generation_proof",
      reAdoption: {
        capsuleId: capsule.id,
        actorSubject: "owner_generation_proof",
        reason: "Replace reviewed passcode",
        idempotencyKeyHash: `sha256:${"a".repeat(64)}`,
        requestDigest: `sha256:${"b".repeat(64)}`,
        previousInstallConfigId: old.id,
        previousInstallConfigDigest: await stableJsonDigest(old),
        previousCapsuleStatus: "active",
        previousStateGeneration: 1,
        previousStateVersionId: "state_previous",
        previousExecutionAuthorityEpoch: 1,
        authorityGuard: `sha256:${"c".repeat(64)}`,
        derivedTargetDigest: "",
        baseInstallConfigId: old.id,
        sourceSnapshotId: "snapshot_generation_proof",
      },
    },
  };
  return {
    ...candidate,
    internal: {
      ...candidate.internal!,
      reAdoption: {
        ...candidate.internal!.reAdoption!,
        derivedTargetDigest: await installConfigSuccessorDigest(candidate),
      },
    },
  };
}

test("destroy selects the applied secret generation, not a pending successor", async () => {
  const current = await successor(previous, "cfg_new_generation");
  const selected = await resolveAppliedPlanInstallConfig(
    {
      getInstallConfig: async (id: string) => id === previous.id ? previous : undefined,
    } as Parameters<typeof resolveAppliedPlanInstallConfig>[0],
    capsule,
    current,
    {
      plan: { operation: "create", capsuleExecutionAuthorityEpoch: 1 } as PlanRun,
      producer: {} as StateVersion,
    },
    2,
    "destroy",
  );
  expect(selected?.id).toBe(previous.id);
  expect(selected?.moduleSecretGeneration).toBeUndefined();
});

test("pending protection does not add a secret to teardown of unprotected state", async () => {
  const { moduleSecretNames: _names, ...unprotected } = previous;
  const current = await successor(unprotected, "cfg_new_protection", ["access_passcode"]);
  expect(current.moduleSecretNames).toEqual(["access_passcode"]);
  const selected = await resolveAppliedPlanInstallConfig(
    {
      getInstallConfig: async (id: string) => id === unprotected.id ? unprotected : undefined,
    } as Parameters<typeof resolveAppliedPlanInstallConfig>[0],
    capsule,
    current,
    {
      plan: { operation: "create", capsuleExecutionAuthorityEpoch: 1 } as PlanRun,
      producer: {} as StateVersion,
    },
    2,
    "destroy",
  );
  expect(selected?.moduleSecretNames).toBeUndefined();
  expect(selected?.moduleSecretGeneration).toBeUndefined();
});

test("destroy cannot derive an old generation through a changed successor seal", async () => {
  const current = await successor(previous, "cfg_new_generation");
  const changed = { ...current, moduleSecretGeneration: "cfg_other_generation" };
  await expect(resolveAppliedPlanInstallConfig(
    {
      getInstallConfig: async (id: string) => id === previous.id ? previous : undefined,
    } as Parameters<typeof resolveAppliedPlanInstallConfig>[0],
    capsule,
    changed,
    {
      plan: { operation: "create", capsuleExecutionAuthorityEpoch: 1 } as PlanRun,
      producer: {} as StateVersion,
    },
    2,
    "destroy",
  )).rejects.toThrow();
});
